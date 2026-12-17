// A decided situation step is told to the next decision, replaced openly, or run (a7 Task 5, Design B).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, type Step } from "../actions.ts";
import { ModelUnavailable } from "../chat-model.ts";
import type { WorkDecision, WorkInput } from "../mind.ts";
import { situationEventPart } from "../prompt-parts.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { scriptedMind } from "../testing.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import { ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import type { SituationKind } from "./situations.ts";
import { newWork } from "./work.ts";

const step = (value: Step): WorkDecision => ({ kind: "step", step: value, thought: "" });
const CARRY_ON: WorkDecision = { kind: "done", summary: "carry on" };
const SLEEP = step({ skill: "sleep" });
const HOME_STEP = { skill: "go_to", x: 100, y: 64, z: 0 } as const;
const NIGHT_STEP = step(HOME_STEP);
const ORDER_STEP = step({ skill: "eat", food: "bread" });
const EAT = step({ skill: "eat", food: "bread" });
const DIG = { skill: "dig_shelter" } as const;
const ORDINARY_STEP: Step = { skill: "get_items", items: [{ item: "oak_log", count: 2 }] };
const ORDINARY = step(ORDINARY_STEP);
const DRY = { onGround: true, inWater: false, inLava: false };
const WATER = { onGround: true, inWater: true, inLava: false };
const at = (timeOfDay: number, sleeping = false): NonNullable<BotSnapshot["clock"]> => ({ timeOfDay, phase: dayPhase(timeOfDay), minutesUntilChange: null, sleeping });
const BED = { name: "white_bed", count: 1, families: ["bed"] };

type Gate = { readonly promise: Promise<void>; open(): void };
const gate = (): Gate => { let open!: () => void; const promise = new Promise<void>((resolve) => { open = resolve; }); return { promise, open }; };

/**
 * The real agent with a scripted mind: the ordinary work asks for `ordinary` steps, each situation kind answers
 * `answers[kind]` (held until its gate opens when listed in `held`), a pushed event's later call answers `later[kind]`
 * and an order answers its own step once. `random: 0.999` puts the dusk point at the end of dusk, so a sample at 12 600
 * raises bedtime alone and the first sample past 13 188 raises the night (and bedtime too, if it was not raised before).
 */
function rig(clock: FakeClock, answers: Partial<Record<SituationKind, WorkDecision>>, held: SituationKind[] = [], later: Partial<Record<SituationKind, WorkDecision>> = {}) {
  const gates = new Map<SituationKind, Gate>(held.map((kind) => [kind, gate()]));
  const asked: WorkInput[] = [];
  const laterAsked: WorkInput[] = [];
  const unavailable = new Set<SituationKind>();
  const orderAnswered = new Set<string>();
  const mind = scriptedMind().mind;
  mind.next = async (input) => {
    const situation = input.situation;
    if (situation === undefined) {
      if (input.objective.requester === null) return ORDINARY;
      if (orderAnswered.has(input.objective.text)) return { kind: "done", summary: "done" };
      orderAnswered.add(input.objective.text);
      return ORDER_STEP;
    }
    const kind = situation.info.kind;
    if (!situation.deciding) { laterAsked.push(input); return later[kind] ?? CARRY_ON; }
    asked.push(input);
    await gates.get(kind)?.promise;
    if (unavailable.delete(kind)) throw new ModelUnavailable("[LLM_UNAVAILABLE] action: the model server did not answer");
    return answers[kind] ?? CARRY_ON;
  };
  const h = setup(clock, { random: () => 0.999, mind });
  h.runtime.durations.sleep = 100_000;
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [...h.runtime.snapshot.inventory, BED], health: 20 };
  const stopsHeld = gate();
  const decisions = h.agent["situations"];
  const checkStop = decisions["checkStop"].bind(decisions);
  decisions["checkStop"] = async (stop) => { await stopsHeld.promise; return checkStop(stop); };
  // The status read `advance` makes before it runs a planned step, held once while nothing else runs.
  let armed: { readonly reached: () => void; readonly release: Promise<void> } | null = null;
  const status = h.runtime.status.bind(h.runtime);
  h.runtime.status = async () => {
    const top = h.stack.at(-1);
    const planBeforeDispatch = top?.situation != null && top.planned !== null && top.running === null && !h.stack.some((work) => work.running !== null);
    if (armed !== null && planBeforeDispatch) {
      const hold = armed; armed = null; hold.reached(); await hold.release;
    }
    return status();
  };
  const holdDispatch = () => {
    const reached = gate(), release = gate();
    armed = { reached: reached.open, release: release.promise };
    return { reached: reached.promise, release: release.open };
  };
  const ran = (tool: string, x?: number) => h.runtime.submitted.some((call) => call.tool === tool && (x === undefined || call.input.x === x));
  const journaled = (event: string, kind?: SituationKind) => h.situations().filter((entry) => entry.event === event && (kind === undefined || entry.situation === kind));
  /** Ordinary work running its long step, then bedtime raised and held (or answered), then the night raised behind it by the host (the watch holds it: `raiseNight` false). */
  const bedtimeThenNight = async (raiseNight = true) => {
    ordinary(h);
    await h.start();
    await reaches(clock, () => ran("collect_block"));
    await h.sample({ clock: at(12_600) });
    await reaches(clock, () => asked.some((input) => input.situation?.info.kind === "bedtime"));
    await h.sample({ clock: at(13_300) });
    // The watch holds a night behind a bedtime question (plan 2026-12-13-l6fix-nightfall T1): this raise keeps the host's replace-and-tell rules tested.
    if (raiseNight) h.agent["situations"].raise({ kind: "night", cause: "Night has just fallen", raisedAt: clock.now() }, h.runtime.snapshot);
  };
  return { ...h, gates, asked, laterAsked, unavailable, stopsHeld, holdDispatch, ran, journaled, bedtimeThenNight };
}

const askedOf = (r: { asked: WorkInput[] }, kind: SituationKind) => r.asked.filter((input) => input.situation?.info.kind === kind);
const only = <T>(list: readonly T[]): T => { assert.equal(list.length, 1); return list[0]!; };

// In water the ordinary step stays running (no safe point) until a dry sample; then the newer step runs (T13, safe-point timing).
for (const footing of [DRY, WATER]) test(`a night asked behind a waiting bedtime choice is told of it, replaces it, and only the night's step runs (${footing.inWater ? "in water" : "on dry land"})`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: SLEEP, night: NIGHT_STEP }, ["bedtime"]);
  try {
    r.runtime.snapshot = { ...r.runtime.snapshot, footing };
    await r.bedtimeThenNight();
    r.gates.get("bedtime")!.open();
    await reaches(clock, () => askedOf(r, "night").length === 1);
    const night = only(askedOf(r, "night")).situation!;
    assert.equal(night.chosen, "sleep");
    assert.equal(night.running, describeStep(ORDINARY_STEP), "it names the ordinary step that runs, not the waiting one");
    assert.ok(night.view.options[0]!.label.startsWith("carry on with the step chosen just before: sleep"), night.view.options[0]!.label);
    assert.ok(situationEventPart(night).render(0).includes(" Chosen just before, not started yet: sleep. Another step replaces it; carry on lets it run."));
    await reaches(clock, () => r.journaled("dropped").length === 1);
    const dropped = only(r.journaled("dropped"));
    assert.deepEqual([dropped.situation, dropped.answer, dropped.detail], ["bedtime", "sleep", "replaced by the night choice"]);
    const ended = only(r.journaled("ended", "bedtime"));
    assert.equal(ended.detail, "replaced by the night choice");
    r.stopsHeld.open();
    if (footing.inWater) {
      await r.sample({ footing });
      assert.equal(r.runtime.cancelled.length, 0, "water is no safe point");
      assert.equal(r.ran("navigate", 100), false);
      await r.sample({ footing: DRY });
    }
    await reaches(clock, () => r.ran("navigate", 100));
    assert.equal(r.ran("sleep"), false, "the replaced choice never runs");
    assert.ok(r.runtime.cancelled.length >= 1, "the ordinary step was aborted once its footing was safe");
    await r.sample({ clock: at(23_459) });
    await reaches(clock, () => r.runtime.submitted.filter((call) => call.tool === "collect_block").length >= 2);
    assert.equal(r.journaled("ended", "night").at(-1)?.detail, "day came");
  } finally { await r.stop(); }
});

for (const chosen of ["go_to", "carry on"] as const) test(`a night held behind a bedtime question is raised once the bedtime choice ${chosen === "go_to" ? "runs" : "is carried on"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: chosen === "go_to" ? NIGHT_STEP : CARRY_ON }, ["bedtime"]);
  try {
    await r.bedtimeThenNight(false);
    assert.equal(r.journaled("raised", "night").length, 0, "the night waits while the bedtime is asked");
    r.stopsHeld.open();
    r.gates.get("bedtime")!.open();
    if (chosen === "go_to") await reaches(clock, () => r.ran("navigate", 100));
    await r.sample({ clock: at(13_301) });
    await reaches(clock, () => r.journaled("raised", "night").length === 1);
    assert.equal(askedOf(r, "bedtime").length, 1, "the bedtime is asked once");
  } finally { await r.stop(); }
});

test("a night that carries on leaves the waiting bedtime choice to run", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: SLEEP }, ["bedtime"]);
  try {
    await r.bedtimeThenNight();
    r.gates.get("bedtime")!.open();
    await reaches(clock, () => askedOf(r, "night").length === 1);
    r.stopsHeld.open();
    await reaches(clock, () => r.ran("sleep"));
    assert.equal(r.journaled("dropped").length, 0);
  } finally { await r.stop(); }
});

test("a night choice that waits for dispatch is told to a low-health question, replaced by its step, and asked again afterwards", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { night: NIGHT_STEP, low_health: EAT }, [], { night: step({ skill: "go_to", x: 200, y: 64, z: 0 }) });
  try {
    ordinary(r);
    await r.start();
    await reaches(clock, () => r.ran("collect_block"));
    r.stopsHeld.open();
    await r.sample({ clock: at(12_600) });
    const held = r.holdDispatch();
    await r.sample({ clock: at(13_300) });
    await clock.settle(held.reached, 20_000);
    assert.equal(r.ran("navigate", 100), false, "the night's step has not started");
    await r.sample({ health: 4 });
    await reaches(clock, () => askedOf(r, "low_health").length === 1);
    assert.equal(only(askedOf(r, "low_health")).situation!.chosen, describeStep(HOME_STEP));
    await reaches(clock, () => r.journaled("dropped").length === 1);
    assert.deepEqual([only(r.journaled("dropped")).situation, only(r.journaled("dropped")).detail], ["night", "replaced by the low_health choice"]);
    held.release();
    await reaches(clock, () => r.ran("eat_food"));
    assert.equal(r.ran("navigate", 100), false, "only the newer step runs");
    assert.equal(r.journaled("ended", "night").length, 0, "a night stays on the stack");
    await r.sample({ health: 20 });
    await reaches(clock, () => r.ran("navigate", 200));
    const again = only(r.laterAsked.filter((input) => input.situation?.info.kind === "night"));
    assert.equal(again.situation!.chosen, undefined, "the later question carries no chosen step");
    assert.equal(r.ran("navigate", 100), false, "the answered, replaced step never runs");
  } finally { await r.stop(); }
});

test("a low-health step replaces a waiting bedtime choice, which then ends and is not asked again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: SLEEP, low_health: EAT });
  try {
    ordinary(r);
    await r.start();
    await reaches(clock, () => r.ran("collect_block"));
    r.stopsHeld.open();
    const held = r.holdDispatch();
    await r.sample({ clock: at(12_600) });
    await clock.settle(held.reached, 20_000);
    r.runtime.snapshot = { ...r.runtime.snapshot, health: 4 };
    r.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, r.runtime.snapshot);
    await reaches(clock, () => r.journaled("dropped").length === 1);
    assert.equal(only(r.journaled("dropped")).situation, "bedtime");
    assert.equal(only(r.journaled("ended", "bedtime")).detail, "replaced by the low_health choice");
    held.release();
    await reaches(clock, () => r.ran("eat_food"));
    assert.equal(r.ran("sleep"), false);
    assert.equal(askedOf(r, "bedtime").length, 1, "no second bedtime question");
  } finally { await r.stop(); }
});

// A bedtime asks the running shelter to exit (true) when its step waits; a replaced choice of either kind withdraws what it asked (false).
for (const older of ["bedtime", "night"] as const) test(`a replaced ${older} choice over a running shelter withdraws its stop, and the newer question describes the shelter that runs`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const olderStep = older === "bedtime" ? SLEEP : NIGHT_STEP;
  const r = rig(clock, { [older]: olderStep, low_health: EAT });
  const work = ordinary(r);
  const exits: boolean[] = [];
  work.running = { step: DIG, controller: new AbortController(), requestShelterExit: (requested) => { exits.push(requested); } };
  r.runtime.snapshot = { ...r.runtime.snapshot, clock: at(12_600), footing: DRY };
  r.stopsHeld.open();
  try {
    r.agent["situations"].raise({ kind: older, cause: "the older event", raisedAt: 0 }, r.runtime.snapshot);
    await clock.settle(r.agent["situations"].settled(), 20_000);
    if (older === "bedtime") await reaches(clock, () => exits.includes(true));
    r.runtime.snapshot = { ...r.runtime.snapshot, health: 4 };
    r.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, r.runtime.snapshot);
    await clock.settle(r.agent["situations"].settled(), 20_000);
    const low = only(askedOf(r, "low_health")).situation!;
    assert.deepEqual(exits, older === "bedtime" ? [true, false] : [false], "what the waiting choice asked of the shelter is withdrawn");
    assert.equal(low.running, describeStep(DIG));
    assert.equal(low.objective, work.objective, "it describes the work that runs, not the waiting choice");
    assert.equal(low.chosen, describeStep(olderStep.kind === "step" ? olderStep.step : DIG));
  } finally { await r.stop(); }
});

test("a bedtime question over a waiting night choice and a running shelter shows the shelter that runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { night: NIGHT_STEP });
  const work = ordinary(r);
  work.running = { step: DIG, controller: new AbortController() };
  r.runtime.snapshot = { ...r.runtime.snapshot, clock: at(12_600), footing: DRY };
  r.stopsHeld.open();
  try {
    r.agent["situations"].raise({ kind: "night", cause: "the older event", raisedAt: 0 }, r.runtime.snapshot);
    await clock.settle(r.agent["situations"].settled(), 20_000);
    r.agent["situations"].raise({ kind: "bedtime", cause: "Beds work now", raisedAt: 0 }, r.runtime.snapshot);
    await clock.settle(r.agent["situations"].settled(), 20_000);
    const bedtime = only(askedOf(r, "bedtime")).situation!;
    assert.equal(bedtime.chosen, describeStep(HOME_STEP));
    assert.ok(bedtime.view.facts.some((fact) => fact.startsWith("dig_shelter is running;")), "the menu knows the shelter that runs");
  } finally { await r.stop(); }
});

test("the stops of a replaced choice pass to the newer event, which aborts the step they waited on at the next safe sample", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: SLEEP, low_health: EAT });
  const work = ordinary(r);
  const running = new AbortController();
  work.running = { step: ORDINARY_STEP, controller: running };
  r.runtime.snapshot = { ...r.runtime.snapshot, clock: at(12_600), footing: WATER };
  r.stopsHeld.open();
  try {
    r.agent["situations"].raise({ kind: "bedtime", cause: "Beds work now", raisedAt: 0 }, r.runtime.snapshot);
    await clock.settle(r.agent["situations"].settled(), 20_000);
    r.runtime.snapshot = { ...r.runtime.snapshot, health: 4 };
    r.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, r.runtime.snapshot);
    await clock.settle(r.agent["situations"].settled(), 20_000);
    assert.equal(r.journaled("dropped").length, 1);
    assert.equal(running.signal.aborted, false, "water is no safe point");
    // Before dusk, so the observation raises no bedtime of its own.
    r.runtime.snapshot = { ...r.runtime.snapshot, clock: at(11_900), footing: DRY };
    r.agent["situations"].observe(r.runtime.snapshot);
    await reaches(clock, () => running.signal.aborted);
    assert.equal(running.signal.aborted, true);
  } finally { await r.stop(); }
});

for (const bedtime of [false, true]) test(`a player's order over a waiting ${bedtime ? "bedtime" : "night"} choice ${bedtime ? "leaves it to its own fence" : "replaces it openly"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // The 13 300 sample raises the bedtime too (its window opens at 12 542); the night variant lets it carry on, so only the night's choice waits.
  const r = rig(clock, bedtime ? { bedtime: SLEEP } : { night: NIGHT_STEP });
  try {
    ordinary(r);
    await r.start();
    await reaches(clock, () => r.ran("collect_block"));
    r.stopsHeld.open();
    const held = r.holdDispatch();
    await r.sample({ clock: at(bedtime ? 12_600 : 12_100) });
    if (!bedtime) await r.sample({ clock: at(13_300) });
    await clock.settle(held.reached, 20_000);
    r.agent["take"]({ text: "bring cobblestone", requester: "Bob", purpose: null });
    held.release();
    await reaches(clock, () => r.ran("eat_food"));
    assert.equal(r.journaled("dropped").length, bedtime ? 0 : 1);
    if (!bedtime) assert.equal(only(r.journaled("dropped")).detail, "replaced by an order");
    await r.sample({});
    if (bedtime) {
      await reaches(clock, () => r.journaled("ended", "bedtime").length === 1);
      assert.equal(r.journaled("ended", "bedtime")[0]!.detail, "no longer eligible");
    } else await reaches(clock, () => r.laterAsked.some((input) => input.situation?.info.kind === "night"));
    assert.equal(r.ran(bedtime ? "sleep" : "navigate", bedtime ? undefined : 100), false, "the old choice never runs");
  } finally { await r.stop(); }
});

test("with no choice waiting the night's input has no chosen step and its options and event line are today's", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { night: NIGHT_STEP });
  try {
    ordinary(r);
    await r.start();
    await reaches(clock, () => r.ran("collect_block"));
    await r.sample({ clock: at(12_100) });
    await r.sample({ clock: at(13_300) });
    await reaches(clock, () => askedOf(r, "night").length === 1);
    const night = only(askedOf(r, "night")).situation!;
    assert.equal(night.chosen, undefined);
    assert.equal(night.view.options[0]!.label, 'carry on with "get 2 oak logs"');
    const line = situationEventPart(night).render(0).split("\n")[0];
    assert.equal(line, `- Event: ${night.info.cause}. Running now: ${night.running} for "get 2 oak logs".`);
  } finally { await r.stop(); }
});

test("a retried request still tells of the choice that waits", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: SLEEP, night: NIGHT_STEP }, ["bedtime"]);
  try {
    await r.bedtimeThenNight();
    r.unavailable.add("night");
    r.gates.get("bedtime")!.open();
    await reaches(clock, () => askedOf(r, "night").length === 2);
    for (const input of askedOf(r, "night")) assert.equal(input.situation!.chosen, "sleep");
  } finally { await r.stop(); }
});

test("a retry after the waiting choice stopped waiting no longer tells of it and describes the captured work again", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: SLEEP, night: NIGHT_STEP }, ["bedtime", "night"]);
  try {
    await r.bedtimeThenNight();
    r.unavailable.add("night");
    r.gates.get("bedtime")!.open();
    await reaches(clock, () => askedOf(r, "night").length === 1);
    assert.equal(only(askedOf(r, "night")).situation!.chosen, "sleep");
    // An order on top ends the waiting (the bedtime's own fence ends it later), while the night's first try is held.
    r.agent["take"]({ text: "bring cobblestone", requester: "Bob", purpose: null });
    r.gates.get("night")!.open();
    await reaches(clock, () => askedOf(r, "night").length === 2);
    const retry = askedOf(r, "night")[1]!.situation!;
    assert.equal(retry.chosen, undefined);
    assert.equal(retry.running, describeStep(ORDINARY_STEP), "the work captured at the raise");
    assert.equal(retry.view.options[0]!.label.startsWith("carry on with the step chosen just before"), false);
  } finally { await r.stop(); }
});

test("a death while the newer decision is held ends both events and runs nothing", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { bedtime: SLEEP, night: NIGHT_STEP }, ["night"]);
  try {
    await r.bedtimeThenNight();
    await reaches(clock, () => askedOf(r, "night").length === 1);
    assert.equal(only(askedOf(r, "night")).situation!.chosen, "sleep");
    await r.sample({ health: 0 });
    await flush();
    assert.deepEqual(r.journaled("ended").map((entry) => [entry.situation, entry.detail]).sort(), [["bedtime", "died"], ["night", "died"]]);
    assert.equal(r.journaled("dropped").length, 0);
    r.gates.get("night")!.open();
    r.stopsHeld.open();
    await flush();
    assert.equal(r.ran("sleep") || r.ran("navigate", 100), false);
  } finally { await r.stop(); }
});

test("a situation work with no step planned (its later question) is no waiting choice: the newer question has no chosen step and its answer is applied", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const r = rig(clock, { low_health: EAT });
  ordinary(r);
  r.stack.push(newWork({ text: "night has fallen", requester: null, purpose: null }, null, { info: { kind: "night", cause: "Night", raisedAt: 0 }, order: null, told: false }));
  r.runtime.snapshot = { ...r.runtime.snapshot, health: 4 };
  try {
    r.agent["situations"].raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, r.runtime.snapshot);
    await clock.settle(r.agent["situations"].settled(), 20_000);
    assert.equal(only(askedOf(r, "low_health")).situation!.chosen, undefined);
    const top = r.stack.at(-1)!;
    assert.deepEqual([top.situation?.info.kind, top.planned?.kind === "step" ? top.planned.step.skill : null], ["low_health", "eat"], "its answer is applied, not counted unusable");
    assert.equal(r.journaled("dropped").length, 0);
  } finally { await r.stop(); }
});
