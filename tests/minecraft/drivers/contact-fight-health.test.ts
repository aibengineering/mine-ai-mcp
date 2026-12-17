// The contact-fight health scenes read a fight's handover (or its absence) from the recorded survival events.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { contactFightVerdict, fightRecorded, paramsSchema, sampleResponses, type RecordedEvent } from "./contact-fight-health.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

const ZOMBIE = 7;
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);
const at = (ms: number) => new Date(T0 + ms).toISOString();
/** The read position taken before the summon, never between the blow and the drop: events with a larger eventId were recorded after it. */
const CUT = 5;
/** The world age of the drop: status samples at or before it are not the response's. */
const DROP_AGE = 100;
const base = { zombieId: ZOMBIE, afterEventId: CUT, dropAge: DROP_AGE, samples: [] as readonly { age: number; kind: string | null }[] };
const HANDOVER_ERROR = "Health 7.0 is under critical_health 8: the reflex's evade takes over.";

/**
 * The fight's recorded purpose, as the combat decision carries it. The wrapper around `purpose` is (unverified): no
 * survival_decision of source combat is in the hide run's DB (2026-12-13); the reflex outcome's nesting (`decision.selection.purpose`)
 * is measured. The verdict searches at any depth, so only the `kind` and `targetId` keys matter.
 */
function purposeEvent(eventId: number, kind = "contact_defence", targetId = ZOMBIE): RecordedEvent {
  return { eventId, type: "survival_decision", observedAt: at(eventId * 10), payload: { kind: "decision", source: "combat",
    evidence: { kind: "response", evidence: { purpose: { kind, targetId }, inputs: {} } } } };
}

/** The reflex's settled fight outcome: `outcome` names the result, `threats` the zombies it fought. */
function fightOutcome(eventId: number, outcome: string, error: string | null, threats: number[] = [ZOMBIE]): RecordedEvent {
  return { eventId, type: "survival_outcome", observedAt: at(eventId * 10), payload: { kind: "outcome", source: "hostile_reflex",
    evidence: { response: "fight", cancelled: false, outcome: { response: "fight", outcome, reason: error ?? "",
      threats: threats.map(id => ({ id })) } } } };
}

/** The reflex's fight that chose its own defence (`automatic`, which names no target) against these zombies. */
function reflexOutcome(eventId: number, threats: number[]): RecordedEvent {
  return { eventId, type: "survival_outcome", observedAt: at(eventId * 10), payload: { kind: "outcome", source: "hostile_reflex",
    evidence: { response: "fight", decision: { selection: { purpose: { kind: "automatic", quarry: [] } } },
      outcome: { response: "fight", outcome: "fighting", threats: threats.map(id => ({ id })) } } } };
}

/**
 * One `view_status` reading while the bot observes: the active response's kind (`survival.response.kind`), null when
 * none. A `survival_claim` is never a stored bot event (`receipts.ts` stores outcomes only), so the response's start
 * is read from the status, not from the events.
 */
const reading = (age: number, kind: string | null) => ({ age, kind });
const evading = [reading(DROP_AGE + 10, "fight"), reading(DROP_AGE + 20, "evade")];
const hiding = [reading(DROP_AGE + 10, "fight"), reading(DROP_AGE + 20, "hide")];

/** A settled hide or evade: `outcome` names its result (`safe_separation`, `hidden`, `capability_limit`, `failed`). */
function responseOutcome(eventId: number, response: string, outcome: string): RecordedEvent {
  return { eventId, type: "survival_outcome", observedAt: at(eventId * 10), payload: { kind: "outcome", source: "hostile_reflex",
    evidence: { response, outcome: { response, outcome, threats: [{ id: ZOMBIE }] } } } };
}

/** A reflex limit: `reflex-registration.ts` `#limitOutcome` publishes `outcome: { kind: "limit", ... }` with no `outcome` string. */
function limitedResponse(eventId: number, response: string): RecordedEvent {
  return { eventId, type: "survival_outcome", observedAt: at(eventId * 10), payload: { kind: "outcome", source: "hostile_reflex",
    evidence: { response, cancelled: false, outcome: { kind: "limit", limit: "no_progress", elapsedMs: 20_000, elapsedTicks: 400, lastProgress: null } } } };
}

/** A response a higher reflex or a policy change stopped: `cancelled: true` and the settled outcome `cancelled` with its error. */
function stoppedResponse(eventId: number, response: string): RecordedEvent {
  return { eventId, type: "survival_outcome", observedAt: at(eventId * 10), payload: { kind: "outcome", source: "hostile_reflex",
    evidence: { response, cancelled: true, outcome: { response, outcome: "cancelled", error: "Combat stopped after a policy change.", threats: [{ id: ZOMBIE }] } } } };
}

/** A response whose settlement carries no outcome: `kind` and `why` only (a cancelled hide, as the incident shows it). */
function unsettledResponse(eventId: number, response: string, kind: string, why: string): RecordedEvent {
  return { eventId, type: "survival_outcome", observedAt: at(eventId * 10), payload: { kind: "outcome", source: "hostile_reflex",
    evidence: { response, kind, why } } };
}

function shelterEvent(eventId: number, closes: boolean): RecordedEvent {
  return { eventId, type: "survival_decision", observedAt: at(eventId * 10),
    payload: { kind: "decision", source: "combat", evidence: { kind: "response", evidence: { shelter: { closes, why: null } } } } };
}

/** The reflex's handover: the fight ends disengaged under critical_health. */
const handover = (eventId: number) => fightOutcome(eventId, "disengaged", HANDOVER_ERROR);

const handoverPasses: { name: string; events: RecordedEvent[]; samples: typeof evading; response: "evade" | "hide" }[] = [
  { name: "the evade is the active response after the handover", response: "evade", samples: evading,
    events: [purposeEvent(2), handover(6)] },
  { name: "the hide is the active response after the handover and the shell closes", response: "hide", samples: hiding,
    events: [purposeEvent(2), shelterEvent(6, true), handover(7)] },
  { name: "the evade ended safe_separation", response: "evade", samples: evading,
    events: [purposeEvent(2), handover(6), responseOutcome(7, "evade", "safe_separation")] },
  { name: "the hide settled hidden (health still low is its own answer)", response: "hide", samples: hiding,
    events: [purposeEvent(2), shelterEvent(6, true), handover(7), responseOutcome(8, "hide", "hidden")] },
  { name: "a handover read after the drop counts even when its wall time is before it", response: "evade", samples: evading,
    events: [purposeEvent(2), { ...handover(6), observedAt: at(-100) }] },
  { name: "an evade shorter than the sampling cadence is proven by its settled outcome", response: "evade", samples: [],
    events: [purposeEvent(2), handover(6), responseOutcome(7, "evade", "safe_separation")] },
  { name: "a hide proven by its settled outcome when no sample caught it", response: "hide", samples: [],
    events: [purposeEvent(2), shelterEvent(6, true), handover(7), responseOutcome(8, "hide", "hidden")] },
];
for (const row of handoverPasses) {
  test(`a handover passes: ${row.name}`, () => {
    const verdict = contactFightVerdict(row.events, { ...base, expect: "handover", response: row.response, samples: row.samples, blows: 3 });
    assert.equal(verdict.pass, true, verdict.detail);
  });
}

const handoverFails: { name: string; events: RecordedEvent[]; samples: typeof evading; response: "evade" | "hide"; detail: RegExp }[] = [
  { name: "the old code's shape: the fight ends target_died and the response never starts",
    events: [purposeEvent(2), fightOutcome(6, "target_died", null)], samples: [reading(DROP_AGE + 10, "fight")], response: "evade",
    detail: /target_died|no handover/ },
  { name: "a hide whose shell does not close",
    events: [purposeEvent(2), shelterEvent(6, false), handover(7)], samples: hiding, response: "hide", detail: /shelter/ },
  { name: "a handover whose response is another one",
    events: [purposeEvent(2), shelterEvent(6, true), handover(7)], samples: evading, response: "hide", detail: /no hide response.*fight, evade/ },
  { name: "no status sample at all",
    events: [purposeEvent(2), handover(6)], samples: [], response: "evade", detail: /no evade response.*0 status samples/ },
  { name: "the response was active at or before the drop only",
    events: [purposeEvent(2), handover(6)], samples: [reading(DROP_AGE, "evade"), reading(DROP_AGE - 5, "evade")], response: "evade",
    detail: /no evade response/ },
  { name: "a handover recorded before the cut does not count",
    events: [purposeEvent(2), handover(4)], samples: evading, response: "evade", detail: /no handover/ },
  { name: "the response started and failed: the evade settled failed",
    events: [purposeEvent(2), handover(6), responseOutcome(7, "evade", "failed")], samples: evading, response: "evade", detail: /evade.*failed/ },
  { name: "the response started and failed: the hide settled capability_limit",
    events: [purposeEvent(2), shelterEvent(6, true), handover(7), responseOutcome(8, "hide", "capability_limit")], samples: hiding,
    response: "hide", detail: /hide.*capability_limit/ },
  { name: "the response ended with a kind and a why and no outcome (a cancelled hide)",
    events: [purposeEvent(2), shelterEvent(6, true), handover(7), unsettledResponse(8, "hide", "cancelled", "interrupted by a higher reflex")],
    samples: hiding, response: "hide", detail: /hide.*cancelled.*interrupted/ },
  { name: "the response hit a reflex limit and stood down (outcome kind limit)",
    events: [purposeEvent(2), handover(6), limitedResponse(7, "evade")], samples: evading, response: "evade", detail: /evade.*limit.*no_progress/ },
  { name: "the response was cancelled (cancelled true, outcome cancelled)",
    events: [purposeEvent(2), shelterEvent(6, true), handover(7), stoppedResponse(8, "hide")], samples: hiding, response: "hide",
    detail: /hide.*cancelled/ },
  { name: "a failure one event after the handover counts",
    events: [purposeEvent(2), handover(6), responseOutcome(7, "evade", "failed")], samples: [], response: "evade", detail: /evade.*failed/ },
  { name: "no sample and a settled outcome of another response",
    events: [purposeEvent(2), handover(6), responseOutcome(7, "hide", "hidden")], samples: [], response: "evade", detail: /no evade response/ },
];
for (const row of handoverFails) {
  test(`a handover fails: ${row.name}`, () => {
    const verdict = contactFightVerdict(row.events, { ...base, expect: "handover", response: row.response, samples: row.samples, blows: 2 });
    assert.equal(verdict.pass, false);
    assert.match(verdict.detail, row.detail);
  });
}

test("an outcome of the other response does not fail this one; a failure before the handover does not count", () => {
  const other = contactFightVerdict([purposeEvent(2), handover(6), responseOutcome(7, "hide", "capability_limit")],
    { ...base, expect: "handover", response: "evade", samples: evading, blows: 1 });
  assert.equal(other.pass, true, other.detail);
  const before = contactFightVerdict([purposeEvent(2), responseOutcome(3, "evade", "failed"), handover(6)],
    { ...base, expect: "handover", response: "evade", samples: evading, blows: 1 });
  assert.equal(before.pass, true, before.detail);
  const justBefore = contactFightVerdict([purposeEvent(2), responseOutcome(6, "evade", "failed"), handover(7)],
    { ...base, expect: "handover", response: "evade", samples: evading, blows: 1 });
  assert.equal(justBefore.pass, true, justBefore.detail);
});

test("a handover at the cut exactly does not count; the event after it does", () => {
  const atCut = contactFightVerdict([purposeEvent(2), handover(CUT)],
    { ...base, expect: "handover", response: "evade", samples: evading, blows: 1 });
  assert.equal(atCut.pass, false);
  const afterCut = contactFightVerdict([purposeEvent(2), handover(CUT + 1)],
    { ...base, expect: "handover", response: "evade", samples: evading, blows: 1 });
  assert.equal(afterCut.pass, true, afterCut.detail);
});

test("a status sample one tick after the drop counts; one at the drop does not", () => {
  const at1 = contactFightVerdict([purposeEvent(2), handover(6)],
    { ...base, expect: "handover", response: "evade", samples: [reading(DROP_AGE + 1, "evade")], blows: 1 });
  assert.equal(at1.pass, true, at1.detail);
  const atDrop = contactFightVerdict([purposeEvent(2), handover(6)],
    { ...base, expect: "handover", response: "evade", samples: [reading(DROP_AGE, "evade")], blows: 1 });
  assert.equal(atDrop.pass, false);
});

/** A context whose `view_status` answers `survival.response.kind` from `kinds` (the last one repeats), counting the reads. */
function samplingScene(rate: number, kinds: readonly (string | null)[], survival = true) {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate }, overrides: { chat: () => {} } });
  let reads = 0;
  const context = scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ params: {}, goal: { kind: "completion" } }),
    call: async () => {
      const kind = kinds[Math.min(reads++, kinds.length - 1)] ?? null;
      return (survival ? { survival: { response: kind === null ? null : { kind } } } : {}) as never;
    } });
  return { clock, bot, server, context, reads: () => reads };
}

for (const rate of [20, 10]) {
  test(`the response sampler reads the active response until the observe bound, at ${rate} tps`, async () => {
    const scene = samplingScene(rate, ["fight", null, "evade"]);
    using _timers = scene.clock.install();
    const dropAge = scene.bot.time.age;
    const pending = sampleResponses(scene.context, dropAge, 200, () => false, scene.clock.sleep);
    const samples = await scene.clock.settle(pending, 60_000);
    assert.deepEqual(samples.slice(0, 3).map(sample => sample.kind), ["fight", null, "evade"]);
    assert.ok(samples.length >= 4 && samples.length <= 6, `${samples.length} samples over 200 server ticks`);
    assert.ok(samples.at(-1)!.age - dropAge >= 200, "the last sample reached the bound");
    assert.ok(samples.at(-2)!.age - dropAge < 200, "no sample was taken past the bound");
    assert.ok(samples.every((sample, index) => index === 0 || sample.age > samples[index - 1]!.age), "world age moves between samples");
  });
}

test("the response sampler stops once the fight ended, at most one reading after it", async () => {
  const scene = samplingScene(20, ["fight"]);
  using _timers = scene.clock.install();
  let ended = false;
  const pending = sampleResponses(scene.context, scene.bot.time.age, 2_000, () => ended, scene.clock.sleep);
  scene.clock.after(1_000, () => { ended = true; });
  const samples = await scene.clock.settle(pending, 60_000);
  assert.ok(samples.length >= 1 && samples.length <= 3, `${samples.length} samples`);
  assert.equal(scene.reads(), samples.length);
});

test("the response sampler fails by its own message on a stopped server clock", async () => {
  const scene = samplingScene(20, ["fight"]);
  using _timers = scene.clock.install();
  scene.server.stop();
  const pending = sampleResponses(scene.context, scene.bot.time.age, 200, () => false, scene.clock.sleep);
  const rejected = assert.rejects(pending, /server's clock stood still/);
  await scene.clock.settle(rejected, DRIVER_CLOCK_STOPPED_MS + 1_000);
});

test("the response sampler refuses a status with no survival field instead of reading no response", async () => {
  const scene = samplingScene(20, ["fight"], false);
  using _timers = scene.clock.install();
  const pending = sampleResponses(scene.context, scene.bot.time.age, 200, () => false, scene.clock.sleep);
  const rejected = assert.rejects(pending, /no survival field/);
  await scene.clock.settle(rejected, 60_000);
});

const fightOnPasses: { name: string; blows: number }[] = [
  { name: "a fight on with exactly one blow after the drop passes", blows: 1 },
  { name: "a fight on that keeps blowing passes when no handover happened", blows: 2 },
];
for (const row of fightOnPasses) {
  test(row.name, () => {
    const verdict = contactFightVerdict([purposeEvent(2)], { ...base, expect: "fight_on", blows: row.blows });
    assert.equal(verdict.pass, true, verdict.detail);
  });
}

const fightOnFails: { name: string; events: RecordedEvent[]; blows: number; detail: RegExp }[] = [
  { name: "a fight on fails with 0 blows after the drop", events: [purposeEvent(2)], blows: 0, detail: /blow/ },
  { name: "a fight on fails when the fight was disengaged", events: [purposeEvent(2), handover(6)], blows: 3, detail: /disengaged/ },
  { name: "a fight on fails when the reflex's automatic purpose names another zombie",
    events: [reflexOutcome(2, [8])], blows: 2, detail: /not recorded/ },
  { name: "a fight on fails when a contact defence is recorded against another zombie",
    events: [purposeEvent(2, "contact_defence", 8)], blows: 3, detail: /not recorded/ },
];
for (const row of fightOnFails) {
  test(row.name, () => {
    const verdict = contactFightVerdict(row.events, { ...base, expect: "fight_on", blows: row.blows });
    assert.equal(verdict.pass, false);
    assert.match(verdict.detail, row.detail);
  });
}

test("a reflex fight recorded with the automatic purpose against this zombie passes when it keeps blowing", () => {
  const verdict = contactFightVerdict([reflexOutcome(2, [ZOMBIE])], { ...base, expect: "fight_on", blows: 2 });
  assert.equal(verdict.pass, true, verdict.detail);
});

test("the settle waits for a fight record that names this zombie: none, an empty-threat purpose, or another zombie do not count", () => {
  assert.equal(fightRecorded([], ZOMBIE), false);
  assert.equal(fightRecorded([reflexOutcome(2, [])], ZOMBIE), false);
  assert.equal(fightRecorded([reflexOutcome(2, [8])], ZOMBIE), false);
  assert.equal(fightRecorded([reflexOutcome(2, [ZOMBIE])], ZOMBIE), true);
  assert.equal(fightRecorded([purposeEvent(2)], ZOMBIE), true);
});

test("a verdict fails when the bot chose to pursue the zombie", () => {
  const verdict = contactFightVerdict([purposeEvent(2, "pursuit")], { ...base, expect: "fight_on", blows: 3 });
  assert.equal(verdict.pass, false);
  assert.match(verdict.detail, /pursue/);
});

test("the three scenes' params parse and an unknown key is refused", () => {
  const evade = paramsSchema.parse({ expect: "handover", response: "evade", dropTo: 7, food: 14, observeTicks: 200 });
  assert.equal(evade.response, "evade");
  const hide = paramsSchema.parse({ expect: "handover", response: "hide", dropTo: 7, observeTicks: 200 });
  assert.equal(hide.food, undefined);
  const cornered = paramsSchema.parse({ expect: "fight_on", dropTo: 7, policy: { retreat: false, hide: "never" }, observeTicks: 200 });
  assert.deepEqual(cornered.policy, { retreat: false, hide: "never" });
  assert.throws(() => paramsSchema.parse({ expect: "fight_on", dropTo: 7, observeTicks: 200, mob: "zombie" }));
});

test("the params bounds: food 0 and 20 parse, -1 and 21 are refused", () => {
  const scene = { expect: "fight_on", dropTo: 7, observeTicks: 200 } as const;
  assert.equal(paramsSchema.parse({ ...scene, food: 0 }).food, 0);
  assert.equal(paramsSchema.parse({ ...scene, food: 20 }).food, 20);
  assert.throws(() => paramsSchema.parse({ ...scene, food: -1 }));
  assert.throws(() => paramsSchema.parse({ ...scene, food: 21 }));
});

test("the params bounds: observeTicks 1 parses, 0 is refused; dropTo 0 is refused", () => {
  assert.equal(paramsSchema.parse({ expect: "fight_on", dropTo: 7, observeTicks: 1 }).observeTicks, 1);
  assert.throws(() => paramsSchema.parse({ expect: "fight_on", dropTo: 7, observeTicks: 0 }));
  assert.throws(() => paramsSchema.parse({ expect: "fight_on", dropTo: 0, observeTicks: 200 }));
});
