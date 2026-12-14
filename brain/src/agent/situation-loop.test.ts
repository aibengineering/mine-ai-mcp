// Concurrent situation decisions and the work loop's fences around their answers.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { scriptedMind, testPersona } from "../testing.ts";
import { CARRY, FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { ModelQueue } from "../model-queue.ts";
import { LlmMind } from "../llm-mind.ts";
import { ModelUnavailable } from "../chat-model.ts";
import type { KnownPlace, WorkDecision, WorkInput } from "../mind.ts";
import type { SituationKind } from "./situations.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import { shelterRuntime } from "../skills/dig-shelter.test.ts";

for (const tps of [20, 10]) for (const [start, later, offered] of [[11_900, 13_000, true], [14_000, 23_500, false]] as const) test(`${tps} tps: a waiting low-health decision is asked with the night's menu at the request (${start})`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: start });
  const mind = scriptedMind().mind;
  let calls = 0;
  mind.next = async (input) => { if (input.situation?.info.kind === "low_health" && ++calls === 1) throw new ModelUnavailable("away"); return { kind: "done", summary: "carry on" }; };
  const h = setup(clock, { mind });
  const work = ordinary(h), decisions = h.agent["situations"];
  const observe = () => { h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } }; decisions.observe(h.runtime.snapshot); };
  const removeTime = server.onTimePacket(observe);
  try {
    observe();
    await decisions.watch.observe(h.runtime.snapshot);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => calls === 1);
    server.setDayTime(later); observe();
    await clock.settle(decisions.settled(), 20_000);
    const rows = h.situations().filter((e) => e.situation === "low_health");
    const raised = rows.find((e) => e.event === "raised")!;
    const requests = rows.filter((e) => e.event === "requested");
    assert.equal(requests.length, 2);
    assert.equal(requests[1]!.eventId, raised.eventId);
    assert.equal(requests[1]!.offeredForms?.includes('{"skill":"dig_shelter"}'), offered);
    if (!offered) assert.equal(requests[1]!.hidden, undefined, "an empty hidden list is omitted");
    assert.equal(work.running, null);
    assert.deepEqual(h.runtime.cancelled, []);
  } finally { removeTime(); server.stop(); decisions.stopFor(null); await h.stop(); }
});

test("a low-health event at night with no ground is still asked, the dig withheld", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const blocksIn = h.runtime.blocksIn.bind(h.runtime);
  h.runtime.blocksIn = async (min, max) => {
    const area = await blocksIn(min, max);
    return max.x - min.x !== 14 ? area : { blocks: new Map([...area.blocks].map(([key, name]) => [key, name === "dirt" ? "water" : name])), kinds: { ...area.kinds, water: { tool: null, solid: false, fullCube: false, harvest: null, fluid: true } } };
  };
  h.action.reply(CARRY);
  try {
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
    decisions.underCover = async () => true;
    await decisions.watch.observe(h.runtime.snapshot);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const requested = h.situations().find((e) => e.event === "requested" && e.situation === "low_health")!;
    assert.ok(requested.noGround);
    assert.equal(requested.offeredForms?.includes('{"skill":"dig_shelter"}'), false);
    assert.equal(h.action.requests.length, 1);
  } finally { decisions.stopFor(null); await h.stop(); }
});

for (const tps of [20, 10]) test(`${tps} tps: a dig chosen on a low-health event at night shelters until dawn, then the next step runs`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: 14_000 });
  const runtime = shelterRuntime(14_000), mind = scriptedMind().mind;
  mind.next = async () => ({ kind: "step", step: { skill: "dig_shelter" }, thought: "" });
  const h = setup(clock, { runtime, mind });
  const decisions = h.agent["situations"];
  const observe = () => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } }; decisions.observe(runtime.snapshot); };
  const removeTime = server.onTimePacket(observe);
  let running: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let work: (typeof h.stack)[number] | undefined;
  try {
    decisions.underCover = async () => true;
    runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } };
    await decisions.watch.observe(runtime.snapshot);
    assert.equal(h.situations().filter((e) => e.event === "raised" && e.situation === "night").length, 0);
    runtime.snapshot = { ...runtime.snapshot, health: 6 };
    await decisions.watch.observe(runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const raised = h.situations().find((e) => e.event === "raised" && e.situation === "low_health")!;
    assert.ok(raised.offeredForms?.includes('{"skill":"dig_shelter"}'));
    work = h.stack.at(-1)!;
    assert.equal(work.situation?.info.kind, "low_health");
    running = h.agent["advance"](work);
    await reaches(clock, () => h.agent["memory"].shelter !== null);
    const captured = work.running!;
    controller = captured.controller;
    assert.equal(captured.step.skill, "dig_shelter");
    assert.equal(runtime.snapshot.position.y, 61);
    const age = server.age; await clock.advance(2_000); assert.equal(server.age - age, tps * 2);
    runtime.snapshot = { ...runtime.snapshot, health: 20 }; await decisions.watch.observe(runtime.snapshot);
    assert.equal(captured.controller.signal.aborted, false);
    decisions.underCover = async () => false;
    assert.equal(decisions.answeringNight(), "night");
    server.setDayTime(13_400); observe(); await decisions.watch.observe(runtime.snapshot);
    assert.equal(h.situations().filter((e) => e.event === "raised" && e.situation === "night").length, 0);
    server.setDayTime(23_459); observe();
    await clock.settle(running, 20_000);
    await decisions.settled();
    assert.ok(work.steps.some((step) => step.step === "dig in and wait for the day" && step.outcome === "done"));
    assert.equal(runtime.snapshot.position.y, 63);
    assert.equal(h.situations().filter((e) => e.event === "ended" && e.situation === "low_health").length, 1);
    assert.equal(h.stack.includes(work), false);
    assert.equal((await h.agent["body"].act("navigate", { x: 2, y: 64, z: 0, range: 0 }, "leave shelter")).status, "succeeded");
  } finally {
    removeTime(); server.stop(); decisions.stopFor(null);
    controller ??= work?.running?.controller;
    controller?.abort();
    h.agent["stopAll"]();
    if (running !== undefined) await clock.settle(running, 20_000);
    await h.stop();
    const calls = runtime.submitted.length;
    const records = h.events.length;
    await clock.advance(600_000, 15_000);
    assert.equal(runtime.submitted.length, calls);
    assert.equal(h.events.length, records);
    assert.equal(clock.pendingGlobalTimers(), 0);
    if (controller !== undefined) assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }
});

test("night journal records close, far and absent homes for each menu", async () => {
  for (const [distance, expected] of [[3, { distance: 3, closeLimit: 114, class: "close" }], [200, { distance: 200, closeLimit: 114, class: "far" }], [null, null]] as const) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = setup(clock, { persona: { ...testPersona(), boldness: "cautious" }, random: () => 0 });
    const decisions = h.agent["situations"];
    const places: KnownPlace[] = distance === null ? [] : [{ name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x: distance, y: 64, z: 0 }, facing: "north", materials: {} } }];
    h.agent["memory"].knownPlaces = () => places;
    h.runtime.snapshot = { ...h.runtime.snapshot, position: { x: 0, y: 64, z: 0 }, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .3 } };
    h.action.reply(CARRY);
    try {
      await decisions.watch.observe(h.runtime.snapshot);
      decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
      await clock.settle(decisions.settled(), 20_000);
      for (const phase of ["raised", "requested", "decided"]) {
        const row = h.situations().find((event) => event.event === phase);
        assert.ok(row, phase);
        assert.deepEqual(Reflect.get(row, "home"), expected, `${distance} ${phase}`);
      }
    } finally { decisions.stopFor(null); await h.stop(); }
  }
});

test("night raise records literal scaled chances and strict draw boundaries, including unknown gear", async () => {
  const rows = [[1, .95, .90, .85], [.98, .940909091, .872727273, .786363636], [.89, .90, .75, .50], [.84, .80, .50, .20], [.62, .6625, .3625, .096875], [.52, .60, .30, .05], [.24, .15, .05, 0], [.19, 0, 0, 0], [null, .95, .90, .85]] as const;
  const failures: string[] = [];
  for (const [exposure, ...chances] of rows) for (const [index, boldness] of (["cautious", "steady", "bold"] as const).entries()) for (const draw of [0, .999999, ...(exposure === .24 ? [index === 0 ? .1 : .03, chances[index]!, .8] : [])]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = setup(clock, { persona: { ...testPersona(), boldness }, random: () => draw });
    const decisions = h.agent["situations"];
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, ...(exposure === null ? {} : { exposure }) } };
    decisions.underCover = async () => true;
    h.action.reply(CARRY);
    try {
      await decisions.watch.observe(h.runtime.snapshot);
      decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
      await clock.settle(decisions.settled(), 20_000);
      const opportunity = h.situations().find((event) => event.event === "raised" || event.event === "skipped")!;
      assert.ok(opportunity.caution, `${boldness}/${exposure}/${draw}: missing evidence`);
      assert.equal(opportunity.caution.chance, chances[index]!);
      assert.equal(opportunity.caution.exposure, exposure);
      assert.equal(opportunity.caution.boldness, boldness);
      assert.equal(opportunity.caution.danger, 1); assert.equal(opportunity.caution.factor, 1);
      assert.equal(opportunity.caution.draw, draw); assert.equal(opportunity.caution.playSafe, draw < chances[index]!);
      assert.deepEqual(opportunity.offeredForms, ['{"done":"carry on"}', ...(draw < chances[index]! ? ['{"skill":"dig_shelter"}'] : [])]);
      assert.equal(h.action.requests.length, draw < chances[index]! ? 1 : 0);
      assert.ok(opportunity.eventId?.startsWith("risk-curve/v1/"));
    } catch (error) { failures.push(`${boldness}/${exposure}/${draw}: ${String(error)}`); }
    finally { decisions.stopFor(null); await h.stop(); }
  }
  assert.deepEqual(failures, []);
});

test("retry, queued night and pushed views retain the draw while facts and a new event change", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const inputs: WorkInput[] = [];
  let release!: () => void, draws = 0;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const mind = scriptedMind().mind;
  mind.next = async (input) => { inputs.push(input); if (input.situation?.info.kind === "low_health") { await held; return { kind: "done", summary: "carry on" }; } if (inputs.filter((i) => i.situation?.info.kind === "night").length === 1) throw new ModelUnavailable("away"); return { kind: "step", step: HOME.step, thought: "" }; };
  const h = setup(clock, { mind, persona: { ...testPersona(), boldness: "cautious" }, random: () => { draws++; return .1; } });
  const decisions = h.agent["situations"];
  ordinary(h);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: .24 } };
  try {
    decisions.underCover = async () => true;
    await decisions.watch.observe(h.runtime.snapshot); draws = 0;
    decisions.raise({ kind: "low_health", health: 4, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    const raised = h.situations().find((event) => event.event === "raised" && event.situation === "night")!;
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 12, inventory: [{ name: "arbitrary", count: 1, families: ["bed"] }], combat: { ...h.runtime.snapshot.combat!, exposure: 1 }, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } };
    decisions.observe(h.runtime.snapshot);
    release(); await clock.settle(decisions.settled(), 20_000);
    for (const input of inputs.filter((entry) => entry.situation?.info.kind === "night")) {
      assert.equal(input.snapshot.health, 12);
      assert.ok(input.situation!.view.options.some((option) => option.form === '{"skill":"sleep"}'), "the queued and retried request sees the acquired bed");
      assert.equal(input.situation!.view.caution, raised.caution);
    }
    const event = h.stack.find((work) => work.situation?.info.kind === "night")!;
    const later = (await decisions.laterInput(event, h.runtime.snapshot))!;
    assert.equal(later.view.caution, raised.caution); assert.equal(later.view.caution?.chance, .15);
    assert.ok(later.view.options.some((option) => option.form === '{"skill":"sleep"}'));
    assert.equal(later.view.weigh[2], "health 12/20");
    const requests = h.situations().filter((entry) => entry.event === "requested" && entry.situation === "night");
    assert.equal(requests.length, 2); assert.equal(new Set(requests.map((entry) => entry.eventId)).size, 1);
    assert.ok(requests.every((entry) => entry.offeredForms?.includes('{"skill":"sleep"}')));
    const decided = h.situations().find((entry) => entry.event === "decided" && entry.situation === "night")!;
    assert.equal(decided.eventId, raised.eventId); assert.equal(decided.caution, raised.caution);
    assert.equal(decided.choiceForm, '{"skill":"go_to","x":100,"y":64,"z":0}');
    assert.equal(draws, 2, "one caution draw and existing retry jitter only");
    assert.equal(inputs.filter((i) => i.situation?.info.kind === "night").every((i) => i.situation?.view.caution === raised.caution), true);
    decisions.end("night", "day came", h.runtime.snapshot);
    assert.equal(h.situations().at(-1)?.eventId, raised.eventId);
    decisions.raise({ kind: "night", cause: "Next night", raisedAt: 1 }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const fresh = h.situations().find((entry) => entry.event === "raised" && entry.text === "Next night")!;
    assert.notEqual(fresh.eventId, raised.eventId); assert.equal(fresh.caution?.chance, .95); assert.equal(draws, 3);
  } finally { release(); decisions.stopFor(null); await h.stop(); }
});

for (const tps of [20, 10, 0]) for (const ending of ["dawn", "death", "stop"] as const) test(`${tps || "stopped"} tps: a real held model slot records requested but no dispatch or late choice after ${ending}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps || 20, timeOfDay: 11_900 });
  const queue = new ModelQueue({ slots: 1, file: null });
  const models = scriptedMind();
  const release = models.action.hold(); models.action.reply(CARRY);
  const tracked = queue.track(models.action, "test");
  const occupying = tracked.complete([], new AbortController().signal);
  const h = setup(clock, { mind: new LlmMind({ chat: models.chat, planner: models.planner, action: tracked }) });
  const decisions = h.agent["situations"];
  const removeTime = server.onTimePacket(() => { h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } }; decisions.observe(h.runtime.snapshot); });
  try {
    server.setDayTime(12_100);
    await reaches(clock, () => queue.waiting() === 1);
    assert.equal(h.situations().filter((event) => event.event === "requested").length, 1);
    if (tps === 0) server.stop();
    const age = server.age;
    await clock.advance(2_000);
    assert.equal(server.age - age, tps === 0 ? 0 : tps * 2);
    if (ending === "dawn") decisions.end("night", "day came", h.runtime.snapshot);
    if (ending === "death") decisions.observe({ ...h.runtime.snapshot, health: 0 });
    if (ending === "stop") decisions.stopFor(null);
    await clock.settle(decisions.settled(), 20_000); await flush();
    assert.equal(queue.waiting(), 0);
    release(); await occupying; await flush();
    assert.equal(models.action.requests.length, 1, "only the occupying call dispatched");
    assert.equal(h.situations().filter((event) => event.event === "decided").length, 0);
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 1);
    assert.equal(queue.inFlight(), 0);
    const records = h.situations().length;
    await clock.advance(60_000);
    assert.equal(h.situations().length, records, "no late journal or choice");
    assert.equal(clock.pendingGlobalTimers(), 0);
    if (tps === 0) assert.equal(server.age, age);
  } finally { release(); removeTime(); server.stop(); decisions.stopFor(null); await occupying; await h.stop(); }
});

test("a situation answer waits for a deferred combat stance choice and its following step finishes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.navigate = 0;
  h.runtime.walkOnNavigate = true;
  const keeper = h.agent["stanceKeeper"];
  const choose = keeper.choose.bind(keeper);
  let release = () => {};
  let begun = false;
  const held = new Promise<void>((resolve) => { release = resolve; });
  keeper.choose = async (name) => { begun = true; await held; return choose(name); };
  h.action.reply({ step: { skill: "combat_stance", stance: "balanced" } }, HOME, { done: "home" });
  try {
    await h.start();
    await reaches(clock, () => begun || work.steps.length > 0);
    assert.equal(begun, true, "the stance choice began");
    const running = work.running;
    assert.ok(running);
    await h.night();
    await reaches(clock, () => h.situations().some((event) => event.event === "decided"));
    assert.equal(running.controller.signal.aborted, false);
    assert.equal(work.steps.length, 0, "the choice is still finishing");
    assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false);
    release();
    await reaches(clock, () => h.events.some((event) => event.kind === "step" && event.step === "go to 100 64 0" && event.outcome === "done"));
    assert.equal(work.steps[0]?.outcome, "done");
    assert.match(work.steps[0]?.detail ?? "", /^combat stance balanced /u);
    assert.equal(h.runtime.snapshot.position.x, 100);
    assert.equal(h.runtime.cancelled.length, 0);
  } finally { release(); keeper.choose = choose; await h.stop(); }
});

test("a skipped one-option night journals normal or low vitals, finishes work and lets the next night raise", async () => {
  for (const low of [false, true]) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const h = setup(clock, { persona: { ...testPersona(), boldness: "bold" } });
    h.runtime.durations.collect_block = 100;
    h.runtime.snapshot = { ...h.runtime.snapshot, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } };
    const work = ordinary(h);
    h.action.reply(FETCH, CARRY);
    try {
      await h.start();
      await reaches(clock, () => work.running !== null);
      const running = work.running;
      if (low) await h.sample({ health: 8, food: 5, foods: [] });
      const requests = h.action.requests.length;
      await h.night();
      assert.equal(h.action.requests.length, requests);
      assert.equal(work.running, running);
      assert.equal(running?.controller.signal.aborted, false);
      const last = h.situations().at(-1);
      assert.equal(last?.event, "skipped");
      assert.equal(last?.reason, "one option");
      assert.deepEqual(last?.offeredForms, ['{"done":"carry on"}']);
      assert.deepEqual(last?.caution, { curveVersion: "overworld-v1", danger: 1, factor: 1, chance: 0, draw: 0, playSafe: false, boldness: "bold", exposure: .24 });
      assert.deepEqual(last?.hidden, ["dig an emergency shelter here: chance 0, draw 0: off"]);
      assert.deepEqual(last?.weigh, ["boldness bold (cautious, steady or bold)", "gear: armour 0 points, bare hands; risk with this gear 24% (100% = no gear)", low ? "health 8/20" : "health 20/20", low ? "food 5/20, you do not heal by yourself, you cannot sprint, no food carried" : "food 20/20, no food carried", "your own goal"]);
      await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
      await h.sample({ clock: { timeOfDay: 2_000, phase: "day", minutesUntilChange: 10, sleeping: false }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } });
      await h.night();
      assert.equal(h.situations().some((event) => event.event === "raised" && event.situation === "night"), true);
    } finally { await h.stop(); }
  }
});

test("night respawn with recoverable things is raised despite high gear", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: { ...testPersona(), boldness: "bold" } });
  h.runtime.snapshot = { ...h.runtime.snapshot, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } };
  ordinary(h);
  h.action.reply(FETCH, CARRY, CARRY);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { dimension: "overworld", position: { x: 10, y: 64, z: 0 }, observedAt: "2026-11-16T10:00:00Z", minutesAgo: 1, cause: "death", worldTicksAgo: null, carried: null } };
    h.agent["situations"].raise({ kind: "respawn", cause: "respawn", raisedAt: 0 }, h.runtime.snapshot);
    const raised = h.situations().find((event) => event.event === "raised" && event.situation === "respawn");
    assert.ok(raised?.options?.includes("go back for your things"));
    assert.equal(raised?.hidden, undefined);
    assert.ok(raised?.offeredForms?.includes('{"skill":"dig_shelter"}'));
  } finally { await h.stop(); }
});

for (const ending of ["dawn", "stop", "death"] as const) test(`${ending} drops a held decision at once and tells its captured requester once`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h, "Bob");
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH);
  h.chat.reply({ say: "The event ended." });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    if (ending === "death") await h.sample({ health: 7 }); else await h.night();
    assert.equal(h.action.requests.length, 2);
    if (ending === "dawn") await h.sample({ clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 13_083 / 1_200, sleeping: false } });
    if (ending === "death") await h.sample({ health: 0 });
    if (ending === "stop") h.agent["stopWorkOf"]("Bob");
    await clock.settle(h.agent["situations"].settled(), 500);
    await reaches(clock, () => h.chat.requests.length === 1);
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 1);
    assert.equal(h.situations().at(-1)?.detail, ending === "dawn" ? "day came" : ending === "death" ? "died" : "stopped by Bob");
    const notification = h.chat.requests[0]?.at(-1)?.content ?? "";
    assert.doesNotMatch(notification, /You are working on|Now you start/u, "event endings never claim the stopped order is active or starting a phase");
    assert.doesNotMatch(notification, /reply with an empty say/u, "the captured requester must hear the event");
    assert.ok(notification.includes(ending === "dawn" ? "day came" : ending === "death" ? "died" : "stopped by Bob"));
    h.action.reply(HOME);
    answer();
    await flush();
    assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false, "the detached answer submits nothing");
    assert.equal(h.chat.requests.length, 1);
  } finally { await h.stop(); }
});

for (const reply of ["done", "give_up", "limit"] as const) test(`model ${reply} closes the situation once, keeps later context and resumes work`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.navigate = 100;
  h.runtime.walkOnNavigate = true;
  h.action.reply(FETCH, HOME, reply === "give_up" ? { give_up: "home" } : reply === "done" ? { done: "home" } : { step: { ...HOME.step, x: 200 } }, FETCH);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.at(-1)?.situation !== null && h.runtime.submitted.some((call) => call.tool === "navigate"));
    const event = h.stack.at(-1)!;
    if (reply === "limit") event.taken = h.agent["options"].persona.settings.maxStepsPerObjective;
    await reaches(clock, () => h.runtime.submitted.filter((call) => call.tool === "collect_block").length === 2);
    const prompt = h.action.requests[2]?.at(-1)?.content ?? "";
    assert.match(prompt, /leave this event/u);
    assert.match(prompt, /Set aside: "get 2 oak logs"/u);
    assert.match(prompt, /Weigh: boldness steady/u);
    assert.doesNotMatch(prompt, /"skill":"wait"/u);
    assert.deepEqual(h.stack, [work]);
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
    h.agent["situations"].closed(event, "duplicate close");
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
  } finally { await h.stop(); }
});

// Plan 2026-12-13-l6fix-nightfall T2 (spec D2): a night or bedtime question stops the work call it makes stale.
const carryOn: WorkDecision = { kind: "done", summary: "carry on" };
const homeStep: WorkDecision = { kind: "step", step: HOME.step, thought: "" };
const bedInventory = [{ name: "arbitrary", count: 1, families: ["bed"] }];

/** A scripted mind whose work-tier calls (no situation) wait for their signal and are counted; each situation kind answers `answers[kind]` (carry on by default), held while `gate` is set. */
function stoppableMind(answers: Partial<Record<SituationKind, WorkDecision>> = {}, gate?: Promise<void>, rejection: (reason: unknown) => unknown = (reason) => reason) {
  const workSignals: AbortSignal[] = [];
  const mind = scriptedMind().mind;
  mind.next = async (input, signal) => {
    const kind = input.situation?.info.kind;
    if (kind === undefined) {
      workSignals.push(signal);
      await new Promise<never>((_, reject) => { signal.addEventListener("abort", () => reject(rejection(signal.reason)), { once: true }); });
    }
    if (gate !== undefined) await gate;
    return answers[kind!] ?? carryOn;
  };
  return { mind, workSignals };
}

test("a night raised during a work call aborts it with WORK_CALL_STOPPED and the night's step runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { mind, workSignals } = stoppableMind({ night: homeStep });
  const h = setup(clock, { mind });
  ordinary(h);
  const decisions = h.agent["situations"];
  try {
    await h.start();
    await reaches(clock, () => workSignals.length === 1);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 12_100, minutesUntilChange: null, sleeping: false } };
    decisions.raise({ kind: "night", cause: "night", raisedAt: clock.now() }, h.runtime.snapshot);
    assert.equal(workSignals[0]!.aborted, true, "the work call is stopped at the raise");
    assert.match(String((workSignals[0]!.reason as Error).message), /^\[WORK_CALL_STOPPED\]/u);
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.equal(h.stack.at(-1)?.situation?.info.kind, "night", "the night's step runs on top of the work");
  } finally { decisions.stopFor(null); await h.stop(); }
});

test("a bedtime raised by the observation inside advance starts no work call", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  let workCalls = 0;
  const mind = scriptedMind().mind;
  const h = setup(clock, { mind });
  h.runtime.durations.navigate = 0;
  // The status read of the second `advance` is the first reading to see bedtime: the clock turns right after its goal-pace wait (the step run's own reads would raise it earlier).
  const guards = h.agent["guards"], paced = guards.waitForGoalBudget.bind(guards);
  guards.waitForGoalBudget = async () => {
    const ok = await paced();
    if (workCalls === 1) h.runtime.snapshot = { ...h.runtime.snapshot, inventory: bedInventory, clock: { phase: "night", timeOfDay: 12_600, minutesUntilChange: null, sleeping: false } };
    return ok;
  };
  mind.next = async (input) => {
    if (input.situation?.info.kind === "bedtime") { await opened; return carryOn; }
    return ++workCalls === 1 ? homeStep : carryOn;
  };
  ordinary(h);
  try {
    await h.start();
    await reaches(clock, () => h.situations().some((event) => event.situation === "bedtime" && event.event === "raised"));
    await flush();
    await flush();
    assert.equal(workCalls, 1, "no second work call while the bedtime question is open");
    open();
    await reaches(clock, () => workCalls === 2);
  } finally { open(); h.agent["situations"].stopFor(null); await h.stop(); }
});

test("a carry-on answer after the abort asks the work step again once, counting no bad reply", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { mind, workSignals } = stoppableMind();
  const h = setup(clock, { mind });
  const work = ordinary(h);
  const decisions = h.agent["situations"];
  const interval = 60_000 / testPersona().settings.goalCallsPerMinute;
  try {
    await h.start();
    await reaches(clock, () => workSignals.length === 1);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 12_100, minutesUntilChange: null, sleeping: false } };
    decisions.raise({ kind: "night", cause: "night", raisedAt: clock.now() }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    await flush();
    assert.equal(workSignals.length, 1, "the goal pace holds the next work call back");
    await clock.advance(interval);
    await reaches(clock, () => workSignals.length === 2);
    assert.equal(workSignals[1]!.aborted, false);
    assert.deepEqual([work.badReplies, work.sentBacks], [0, 0]);
    assert.ok(h.stack.includes(work), "the objective is not ended");
  } finally { decisions.stopFor(null); await h.stop(); }
});

// Spec O1: only a night or bedtime question makes the work call stale; low health and respawn stop nothing.
for (const [kind, stops] of [["night", true], ["bedtime", true], ["low_health", false], ["respawn", false]] as const) test(`a ${kind} raise ${stops ? "stops" : "does not stop"} the work call`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { mind, workSignals } = stoppableMind();
  const h = setup(clock, { mind });
  ordinary(h);
  const decisions = h.agent["situations"];
  try {
    await h.start();
    await reaches(clock, () => workSignals.length === 1);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 4, inventory: bedInventory, clock: { phase: "night", timeOfDay: 12_600, minutesUntilChange: null, sleeping: false } };
    decisions.raise({ kind, cause: kind, raisedAt: clock.now(), ...(kind === "low_health" ? { health: 4 } : {}) }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    assert.equal(workSignals[0]!.aborted, stops);
    if (stops) assert.match(String((workSignals[0]!.reason as Error).message), new RegExp(`^\\[WORK_CALL_STOPPED\\] a ${kind} question`, "u"));
  } finally { decisions.stopFor(null); await h.stop(); }
});

test("a stop right after the night raise: the work asks again after the goal pace, counting no bad reply", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { mind, workSignals } = stoppableMind();
  const h = setup(clock, { mind });
  const work = ordinary(h);
  const decisions = h.agent["situations"];
  try {
    await h.start();
    await reaches(clock, () => workSignals.length === 1);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 12_100, minutesUntilChange: null, sleeping: false } };
    decisions.raise({ kind: "night", cause: "night", raisedAt: clock.now() }, h.runtime.snapshot);
    decisions.stopFor(null);
    await clock.advance(60_000 / testPersona().settings.goalCallsPerMinute);
    await reaches(clock, () => workSignals.length === 2);
    assert.deepEqual([work.badReplies, work.sentBacks], [0, 0]);
  } finally { await h.stop(); }
});

test("an order's work asks again at once after the stopped call (no goal pace)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { mind, workSignals } = stoppableMind();
  const h = setup(clock, { mind });
  const work = ordinary(h, "Bob");
  const decisions = h.agent["situations"];
  try {
    await h.start();
    await reaches(clock, () => workSignals.length === 1);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 12_100, minutesUntilChange: null, sleeping: false } };
    decisions.raise({ kind: "night", cause: "night", raisedAt: clock.now() }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    await flush();
    await flush();
    assert.equal(workSignals.length, 2, "asked again without waiting for the goal pace");
    assert.deepEqual([work.badReplies, work.sentBacks], [0, 0]);
  } finally { decisions.stopFor(null); await h.stop(); }
});

test("a stopped call whose model reports the server away counts no failure: the stop wins", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { mind, workSignals } = stoppableMind({}, undefined, () => new ModelUnavailable("away"));
  const h = setup(clock, { mind });
  ordinary(h, "Bob");
  const decisions = h.agent["situations"];
  try {
    await h.start();
    await reaches(clock, () => workSignals.length === 1);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 12_100, minutesUntilChange: null, sleeping: false } };
    decisions.raise({ kind: "night", cause: "night", raisedAt: clock.now() }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    await reaches(clock, () => workSignals.length === 2);
    assert.equal(h.logs.some((line) => line.includes("model unavailable")), false, "no failure of the model server is counted or logged");
  } finally { decisions.stopFor(null); await h.stop(); }
});
