// Situation combat stance and low health in the prompt.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { DEFAULT_COMBAT_POLICY } from "../../../src/survival/policy/combat/contract.ts";
import { scriptedMind, testPersona } from "../testing.ts";
import { CARRY, FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

/** A survival policy the runtime would report before any stance edit: revision r1, critical health 20. */
const STANCE_POLICY = { revision: "r1", digStraightDown: false, criticalHealth: 20, combatDefaults: DEFAULT_COMBAT_POLICY, combatSet: { critical_health: 20 } };

test("a night respawn bypasses the draw and offers digging beside the fight reflex", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock, { persona: testPersona({ boldness: "bold" }) });
  ordinary(h);
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    await h.sample({ clock: { timeOfDay: 13_000, phase: "night", minutesUntilChange: 2, sleeping: false }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.24 } });
    h.agent["situations"].raise({ kind: "respawn", cause: "respawn", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.situations().some((entry) => entry.event === "decided" && entry.situation === "respawn"));
    const raised = h.situations().find((entry) => entry.event === "raised" && entry.situation === "respawn")!;
    assert.equal(raised.options?.length, 3);
    assert.ok(raised.offeredForms?.includes('{"skill":"dig_shelter"}'));
    assert.ok(raised.options?.some((label) => label.startsWith("change how your fight reflex acts")));
  } finally { await h.stop(); }
});

test("polling a situation never sets the combat policy", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, CARRY);
  h.hold()();
  const answer = h.hold();
  const signals: AbortSignal[] = [];
  const next = h.mind.next.bind(h.mind);
  h.mind.next = (input, signal) => { if (input.situation?.deciding && signal) signals.push(signal); return next(input, signal); };
  const calls: unknown[] = [];
  const set = h.runtime.setCombatPolicy.bind(h.runtime);
  h.runtime.setCombatPolicy = (...args: Parameters<typeof set>) => { calls.push(args); return set(...args); };
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.sample({ policy: STANCE_POLICY, health: 7 });
    await reaches(clock, () => h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"));
    assert.equal(h.situations().some((entry) => entry.event === "decided" && entry.situation === "low_health"), false);
    await h.sample({ health: 6 });
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.aborted, false, "polling does not abort the pending model request");
    assert.equal(h.situations().some((entry) => entry.event === "decided" && entry.situation === "low_health"), false);
    assert.deepEqual(calls, [], "no keep or set call while the situation is polled and held");
    answer();
    await reaches(clock, () => h.situations().some((entry) => entry.event === "decided" && entry.situation === "low_health"));
  } finally { await h.stop(); }
});

for (const [health, raises] of [[12, false], [11.9, true]] as const) test(`defend_and_run at criticalHealth 12 raises low health at ${health}: ${raises}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(HOME);
  try {
    await h.start();
    await h.sample({ policy: STANCE_POLICY });
    await h.agent["stanceKeeper"].choose("defend_and_run");
    await h.sample({ health });
    if (raises) await reaches(clock, () => h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"));
    else await clock.settle(h.agent["situations"].settled(), 500);
    assert.equal(h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"), raises);
  } finally { await h.stop(); }
});

test("the raised situation input carries the combat stance view of its raise snapshot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.fights = [{ at: "2026-11-27T10:00:01.000Z", response: "fight", outcome: "target_died", threats: ["Zombie"], healthBefore: 20, healthAfter: 16, policyRevision: null, killedTargetIds: [7] }];
  ordinary(h);
  h.action.reply(HOME);
  const next = h.mind.next.bind(h.mind);
  const seen: Parameters<typeof next>[0][] = [];
  h.mind.next = (input, signal) => { seen.push(input); return next(input, signal); };
  try {
    await h.start();
    await h.sample({ health: 7 });
    await reaches(clock, () => h.situations().some((entry) => entry.event === "raised" && entry.situation === "low_health"));
    const deciding = seen.find((input) => input.situation?.deciding === true);
    assert.ok(deciding, "the raise asked the model");
    assert.equal(deciding.combatStance?.name, h.agent["stanceKeeper"].chosen);
    assert.equal(deciding.combatStance?.inForce, false);
    assert.equal(deciding.combatStance?.fights, "last 1 fights: other stance won 1, lost 4 health");
    const raised = h.situations().find((entry) => entry.event === "raised" && entry.situation === "low_health")!;
    assert.ok(raised.options?.some((label) => label.includes("last 1 fights: other stance won 1, lost 4 health")));
  } finally { await h.stop(); }
});

test("the fight reflex option, taken at low health, runs combat_stance in place and the ordinary work goes on", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.fights = [{ at: "2026-11-27T10:00:01.000Z", response: "fight", outcome: "target_died", threats: ["Zombie"], healthBefore: 20, healthAfter: 16, policyRevision: null, killedTargetIds: [7] }];
  const work = ordinary(h);
  h.runtime.durations.navigate = 0;
  h.runtime.walkOnNavigate = true;
  const next = h.mind.next.bind(h.mind);
  const seen: Parameters<typeof next>[0][] = [];
  h.mind.next = (input, signal) => { seen.push(input); return next(input, signal); };
  h.action.reply(FETCH, { step: { skill: "combat_stance", stance: "defend_and_run" } }, CARRY, HOME, { done: "home" });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    h.runtime.durations.collect_block = 0;
    await h.sample({ policy: STANCE_POLICY });
    await h.sample({ health: 7 });
    await reaches(clock, () => h.situations().some((entry) => entry.event === "ended" && entry.situation === "low_health"));
    assert.equal(h.agent["stanceKeeper"].chosen, "defend_and_run");
    const later = seen.find((input) => input.situation?.deciding === false);
    assert.ok(later?.situation?.view.options.some((option) => option.label.startsWith("change how your fight reflex acts (now defend_and_run, in force")));
    assert.ok(later?.situation?.view.options.some((option) => option.label.includes("last 1 fights: other stance won 1, lost 4 health")));
    assert.equal(later?.situation?.objective?.text, "get 2 oak logs");
    assert.equal(h.stack.some((work) => work.situation !== null), false, "the reflex is gone");
    await reaches(clock, () => work.steps.some((step) => step.outcome === "done" && step.step === "go to 100 64 0"));
    assert.equal(h.runtime.snapshot.position.x, 100);
  } finally { await h.stop(); }
});

test("a night answer journals the offered form it matched, or its raw step when it is off the menu", async () => {
  const cases = [
    { step: { skill: "dig_shelter", minutes: 5 }, choiceForm: '{"skill":"dig_shelter"}' },
    { step: { skill: "go_to", x: 101, y: 64, z: 0 }, choiceForm: '{"skill":"go_to","x":101,"y":64,"z":0}' },
  ] as const;
  for (const { step, choiceForm } of cases) {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const mind = scriptedMind().mind;
    mind.next = async () => ({ kind: "step" as const, step, thought: "" });
    const h = setup(clock, { mind, persona: { ...testPersona(), boldness: "cautious" }, random: () => 0 });
    const decisions = h.agent["situations"];
    ordinary(h);
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 }, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } };
    decisions.underCover = async () => true;
    try {
      await decisions.watch.observe(h.runtime.snapshot);
      decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
      await clock.settle(decisions.settled(), 20_000);
      const decided = h.situations().find((entry) => entry.event === "decided" && entry.situation === "night")!;
      assert.equal(decided.choiceForm, choiceForm, JSON.stringify(step));
    } finally { decisions.stopFor(null); await h.stop(); }
  }
});
