// A zombie in contact hits a health-7 actor: the fight hands over to the reflex's hide or evade, or fights on when none is open.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import { readRecentEventsResultSchema } from "../../../src/actions/read-recent-events/contract.ts";
import { REGENERATION_HUNGER } from "../../../src/world/food.ts";
import type { ScenarioContext } from "../scenario.ts";
import { observeDeaths } from "./deaths.ts";
import { waitServerTicks } from "./server-ticks.ts";

export const paramsSchema = z.strictObject({
  expect: z.enum(["handover", "fight_on"]),
  response: z.enum(["evade", "hide"]).optional(),
  dropTo: z.number().positive(),
  food: z.number().int().min(0).max(20).optional(),
  policy: z.strictObject({ retreat: z.boolean(), hide: z.enum(["never", "when_recovery_possible", "when_exposed"]) }).optional(),
  observeTicks: z.number().int().positive(),
});

export type ContactParams = z.output<typeof paramsSchema>;

/** One recorded survival event as `read_recent_events` returns it: its read position, kind, source and evidence. */
export interface RecordedEvent {
  readonly eventId: number;
  readonly type: string;
  readonly observedAt: string;
  readonly payload: { readonly kind: string; readonly source: string; readonly evidence: unknown };
}

export interface ContactVerdictInput {
  readonly zombieId: number;
  readonly expect: ContactParams["expect"];
  readonly response?: "evade" | "hide";
  /**
   * The read position taken before the summon, so before the whole fight (the page's `readThroughEventId`): events with a larger `eventId`
   * were recorded after it. A position, not a clock: the reads and the server's clock are not one clock.
   */
  readonly afterEventId: number;
  /** The server's world age at the drop: a status sample at or before it is not the response's. */
  readonly dropAge: number;
  /**
   * The active response read from `view_status` while the bot observed. A `survival_claim` is never stored as a bot
   * event (`src/survival/evidence/receipts.ts` stores outcomes only), so the response's start is read here.
   */
  readonly samples: readonly ResponseSample[];
  /** Blows the actor landed on the zombie after the drop. */
  readonly blows: number;
}

/** One `view_status` reading: the server's world age and `survival.response.kind` (null when no response is active). */
export interface ResponseSample {
  readonly age: number;
  readonly kind: string | null;
}

export interface ContactVerdict {
  readonly pass: boolean;
  readonly detail: string;
}

/** The handover text `engagement.ts` (`handoverObservation`) writes into a disengaged outcome (plan 2026-12-13-l6fix-fight-health Task 2). */
const HANDOVER_TEXT = "under critical_health";

/**
 * Judge one drop from the recorded events. A handover: the fight ends `disengaged` for the zombie under
 * critical_health after the cut (the read position taken before the summon, not at the drop), then the reflex's response starts (the status shows it, or its settled outcome) and does
 * not fail. A fight on: no such outcome, and the actor
 * kept hitting.
 */
export function contactFightVerdict(events: readonly RecordedEvent[], input: ContactVerdictInput): ContactVerdict {
  // The fight's purpose is recorded when the fight starts, at its first blow, which is before the drop: so the
  // purpose is searched in every event, not only the ones after the drop. A pursuit of the zombie is the bot's own
  // choice, so it fails.
  const pursued = events.some(event => containsPurpose(event.payload.evidence, input.zombieId, "pursuit"));
  if (pursued) return { pass: false, detail: `the bot chose to pursue the zombie ${input.zombieId}, not a reflex fight` };
  const purposeSeen = events.some(event => fightPurposeRecorded(event, input.zombieId));
  if (!purposeSeen) return { pass: false, detail: `the fight was not recorded with a reflex purpose against ${input.zombieId}` };
  const after = events.filter(event => event.eventId > input.afterEventId);
  const outcomes = after.filter(event => isFightOutcome(event, input.zombieId));
  const disengaged = outcomes.filter(event => fightOutcomeName(event) === "disengaged");
  if (input.expect === "fight_on") {
    if (disengaged.length > 0) return { pass: false, detail: `the fight was disengaged: ${JSON.stringify(disengaged[0]!.payload.evidence)}` };
    if (input.blows < 1) return { pass: false, detail: "the actor landed 0 blows after the drop: it stood still" };
    return { pass: true, detail: `fight on: ${input.blows} blows after the drop` };
  }
  const handover = disengaged.find(event => JSON.stringify(event.payload.evidence).includes(HANDOVER_TEXT));
  if (!handover) {
    const ended = outcomes.map(event => fightOutcomeName(event)).join(", ") || "none";
    return { pass: false, detail: `no handover: no disengaged outcome under critical_health (fight outcomes: ${ended})` };
  }
  const shelterClosed = after.some(event => containsShelterClosed(event.payload.evidence));
  if (input.response === "hide" && !shelterClosed) return { pass: false, detail: "the shelter estimate does not close: no hide can start" };
  const response = input.response!;
  const settled = after.filter(event => event.eventId > handover.eventId && responseEnd(event, response) !== null);
  // A response that started and then failed is no hide or evade, whether a sample caught it or not.
  const failure = settled.map(event => responseEnd(event, response)!).find(end => end.failure !== null);
  if (failure) return { pass: false, detail: `the ${response} failed after the handover: ${failure.failure}` };
  // The response is proven by the active response of a status sample after the drop (a hide can outlast the
  // observation, so its outcome may come after the scene ends), or by its settled success (an evade can be shorter
  // than the sampling cadence). The handover outcome and the response are two facts: a response that started
  // without a handover fails above.
  const samples = input.samples.filter(sample => sample.age > input.dropAge);
  const started = samples.find(sample => sample.kind === response);
  if (started) return { pass: true, detail: `handover at ${handover.observedAt}, ${response} active at world age ${started.age}, ${started.age - input.dropAge} ticks after the drop` };
  const done = settled.find(event => responseEnd(event, response)?.failure === null);
  if (done) return { pass: true, detail: `handover at ${handover.observedAt}, ${response} settled at ${done.observedAt} (no status sample caught it)` };
  const kinds = [...new Set(samples.map(sample => sample.kind ?? "none"))].join(", ") || "none";
  return { pass: false, detail: `no ${response} response after the handover at ${handover.observedAt} (${samples.length} status samples, kinds: ${kinds})` };
}

/**
 * How a hostile-reflex outcome of this response ended: `failure` is why it did not do its work, null when it did.
 * Null for an event that is not an outcome of this response. The shapes are the ones `reflex-registration.ts` publishes:
 * a settled outcome (`outcome.outcome`), a reflex limit (`outcome.kind` "limit"), a cancel (`cancelled`, or `outcome`
 * "cancelled"), and an exception (`kind` and `why`, no outcome).
 */
function responseEnd(event: RecordedEvent, response: string): { readonly failure: string | null } | null {
  if (event.payload.kind !== "outcome" || event.payload.source !== "hostile_reflex") return null;
  const parsed = z.object({
    response: z.string(), cancelled: z.boolean().optional(), kind: z.string().optional(), why: z.string().optional(),
    outcome: z.object({ outcome: z.string().optional(), kind: z.string().optional(), limit: z.string().optional(), error: z.string().nullish() }).optional(),
  }).safeParse(event.payload.evidence);
  if (!parsed.success || parsed.data.response !== response) return null;
  const { cancelled, kind, why, outcome } = parsed.data;
  if (!outcome) return { failure: `${kind ?? "unsettled"}${why ? `: ${why}` : ""}` };
  if (outcome.kind === "limit") return { failure: `limit ${outcome.limit ?? "unknown"}` };
  const name = outcome.outcome ?? "unknown";
  if (cancelled === true || FAILED_OUTCOMES.has(name)) return { failure: `${cancelled === true ? "cancelled" : name}${outcome.error ? `: ${outcome.error}` : ""}` };
  return SETTLED_OUTCOMES.has(name) ? { failure: null } : null;
}

/** The settled outcomes of a hide or evade that mean it did not do its work (`settlement.ts` `responseSummary`). */
const FAILED_OUTCOMES: ReadonlySet<string> = new Set(["failed", "capability_limit", "cancelled"]);
/** The settled outcomes that mean it did its work: an evade that separated, a hide that hid. */
const SETTLED_OUTCOMES: ReadonlySet<string> = new Set(["safe_separation", "hidden"]);

/** Has the reflex recorded a fight against this zombie (its purpose, or its outcome naming the zombie) in these events? */
export function fightRecorded(events: readonly RecordedEvent[], zombieId: number): boolean {
  return events.some(event => fightPurposeRecorded(event, zombieId));
}

/**
 * Does this event record the fight's purpose against this zombie? A contact defence or a pursuit names its target. The
 * reflex's own defence (`automatic`) names none, so it counts only on a fight outcome whose threats include the zombie.
 */
function fightPurposeRecorded(event: RecordedEvent, zombieId: number): boolean {
  if (containsPurpose(event.payload.evidence, zombieId, "contact_defence")) return true;
  return isFightOutcome(event, zombieId) && containsPurpose(event.payload.evidence, zombieId, "automatic");
}

/** The first `kind` purpose in the evidence that is `automatic`, or one of `kinds` aimed at this zombie. */
function containsPurpose(value: unknown, zombieId: number, ...kinds: string[]): boolean {
  return findObject(value, (object) => typeof object.kind === "string" && kinds.includes(object.kind) &&
    (object.kind === "automatic" || object.targetId === zombieId)) !== null;
}

function containsShelterClosed(value: unknown): boolean {
  return findObject(value, (object) => isRecord(object.shelter) && object.shelter.closes === true) !== null;
}

function isFightOutcome(event: RecordedEvent, zombieId: number): boolean {
  if (event.payload.kind !== "outcome" || event.payload.source !== "hostile_reflex") return false;
  const outcome = outcomeOf(event);
  return outcome !== null && outcome.threats.some(threat => threat.id === zombieId);
}

function fightOutcomeName(event: RecordedEvent): string | null {
  return outcomeOf(event)?.outcome ?? null;
}

function outcomeOf(event: RecordedEvent): { outcome: string; threats: { id: number }[] } | null {
  const parsed = z.object({ outcome: z.object({ outcome: z.string(), threats: z.array(z.object({ id: z.number() })) }) })
    .safeParse(event.payload.evidence);
  return parsed.success ? parsed.data.outcome : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** The first object in `value` (depth first) that satisfies `test`; null when none does. */
function findObject(value: unknown, test: (object: Record<string, unknown>) => boolean): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (!Array.isArray(value) && test(value)) return value;
  for (const child of Object.values(value)) {
    const found = findObject(child, test);
    if (found) return found;
  }
  return null;
}

// Empty equipment prevents finalizeSpawn from randomly changing the measured encounter (P4-06a T6).
const EMPTY_MOB = "{PersistenceRequired:1b,IsBaby:0b,HandItems:[{},{}],ArmorItems:[{},{},{},{}]}";
/** Quiet time the actor needs after its last hurt before the drop: the invulnerability window. */
const INVULNERABLE_TICKS = 10;
/** Re-reads after the fight, each one answer's ticks apart, for the reflex's record of the fight. */
const SETTLE_ROUNDS = 5;

/** Spawn the zombie, drop the actor to `dropTo` after its first blow, then judge the fight from the recorded events. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = paramsSchema.parse(context.scenario.params);
  const { bot } = context;
  const deaths = observeDeaths(bot);
  let targetId: number | null = null;
  let zombieDead = false;
  let actorHurtAge = bot.time.age;
  let landed = 0;
  let blowsAfterDrop = 0;
  let dropDone = false;
  const onZombieDead = (entity: Entity) => { if (entity.id === targetId) zombieDead = true; };
  const onHurt = (entity: Entity) => {
    if (entity.id === bot.entity.id) actorHurtAge = bot.time.age;
    else if (entity.id === targetId) { landed++; if (dropDone) blowsAfterDrop++; }
  };
  bot.on("entityDead", onZombieDead);
  bot.on("entityHurt", onHurt);
  try {
    if (params.policy) await setCombatPolicy(context, params.policy);
    if (params.food !== undefined) await lowerFood(context, params.food);
    // A hide needs the actor to recover once it is hidden: recovery starts at regeneration hunger (src/world/food.ts).
    if (params.response === "hide") {
      assert.ok(bot.food >= REGENERATION_HUNGER, `the hide scene needs food ${REGENERATION_HUNGER} or more to recover; the actor has ${bot.food}`);
    }
    // The read position before the fight is the cut: events with a larger id were recorded after it. Read here, never
    // between the first blow and the drop: a knocked-back zombie ends the fight `contact_ended` 20 physics ticks later
    // (`CONTACT_GRACE_TICKS`; 12 server ticks of knockback are 24 at 10 tps), and a slow read there let the fight end
    // before the drop (incident of run t00294: contact_ended at 20 health, then an automatic hide, no handover).
    const history: RecordedEvent[] = [];
    const afterEventId = await readEventsInto(context, history);
    bot.chat(`/execute at @s run summon minecraft:zombie ~2 ~ ~ ${EMPTY_MOB}`);
    const seen = await waitServerTicks(bot, SERVER_ANSWER_TICKS, {
      until: () => (targetId = Object.values(bot.entities).find(entity => entity.name === "zombie")?.id ?? null) !== null,
    });
    assert.notEqual(seen, "stalled", "the server's clock stood still while waiting for the summoned zombie");
    assert.notEqual(targetId, null, "the summoned zombie was never seen");
    const firstBlow = await waitServerTicks(bot, SERVER_ANSWER_TICKS * 10, { until: () => landed > 0 });
    assert.notEqual(firstBlow, "stalled", "the server's clock stood still before the first blow");
    assert.ok(landed > 0, "the actor never landed a blow on the zombie");
    await waitServerTicks(bot, INVULNERABLE_TICKS, { until: () => bot.time.age - actorHurtAge >= INVULNERABLE_TICKS });
    const dropResult = await drop(context, params.dropTo);
    dropDone = true;
    const samples = await sampleResponses(context, dropResult.age, params.observeTicks, () => zombieDead);
    assert.equal(deaths.deaths.length, 0, "the actor died during the fight");
    await readEventsInto(context, history);
    // The reflex writes its fight's record a few ticks after the zombie's death: re-read in bounded rounds until the
    // record names the zombie (five answers at most; a record that never comes fails the verdict below).
    for (let round = 0; round < SETTLE_ROUNDS && !fightRecorded(history, targetId!); round++) {
      const settled = await waitServerTicks(bot, SERVER_ANSWER_TICKS);
      assert.notEqual(settled, "stalled", "the server's clock stood still while the fight's record was written");
      await readEventsInto(context, history);
    }
    const verdict = contactFightVerdict(history, {
      zombieId: targetId!, expect: params.expect, response: params.response, afterEventId, dropAge: dropResult.age,
      samples, blows: blowsAfterDrop,
    });
    const detail = JSON.stringify({ healthAtDrop: dropResult.health, dropAge: dropResult.age, afterEventId, expect: params.expect,
      response: params.response ?? null, blowsAfterDrop, zombieDead, samples: samples.map(sample => `${sample.age - dropResult.age}:${sample.kind}`),
      verdict: verdict.detail });
    assert.ok(verdict.pass, `${verdict.detail}; ${detail}`);
    return { status: "succeeded", detail };
  } finally {
    bot.off("entityDead", onZombieDead);
    bot.off("entityHurt", onHurt);
    deaths.dispose();
  }
}

/**
 * Read the active response (`survival.response.kind` of `view_status`, an information call that waits for no body) once
 * per time packet's worth of server ticks until `observeTicks` have passed since the drop or `ended()`. The server's
 * clock paces the loop (S1); a stopped clock fails by its own message.
 */
export async function sampleResponses(context: ScenarioContext, dropAge: number, observeTicks: number, ended: () => boolean,
  sleep?: (ms: number) => Promise<void>): Promise<ResponseSample[]> {
  const { bot } = context;
  const samples: ResponseSample[] = [];
  while (bot.time.age - dropAge < observeTicks && !ended()) {
    const waited = await waitServerTicks(bot, 1, { until: ended, sleep });
    assert.notEqual(waited, "stalled", "the server's clock stood still during the fight after the drop");
    const status = await context.call("view_status", {});
    // A status with no survival field would read as "no response" and blame the reflex: it fails by its own message (S6).
    assert.ok(status.survival, "view_status carries no survival field");
    samples.push({ age: bot.time.age, kind: status.survival.response?.kind ?? null });
  }
  return samples;
}

/** Lower the actor's food with a hunger effect, read it, and clear the effect; the food is asserted before the summon. */
async function lowerFood(context: ScenarioContext, food: number): Promise<void> {
  const { bot } = context;
  bot.chat("/effect give @s minecraft:hunger 30 255 true");
  const reached = await waitServerTicks(bot, SERVER_ANSWER_TICKS * 10, { until: () => bot.food <= food });
  bot.chat("/effect clear @s minecraft:hunger");
  assert.notEqual(reached, "stalled", "the server's clock stood still while lowering food");
  assert.ok(bot.food <= food, `the actor's food is ${bot.food}, not ${food} or less`);
}

/** Set the combat policy for this scene; the effective values are read back before the summon. */
async function setCombatPolicy(context: ScenarioContext, policy: { retreat: boolean; hide: string }): Promise<void> {
  const status = await context.call("view_status", {});
  const revision = z.object({ revision: z.string() }).parse(status.survivalPolicy).revision;
  const set = await context.call("set_survival_policy", { operation: "set", expected_revision: revision,
    changes: { combat: { retreat: policy.retreat, hide: policy.hide } }, lifetime: { kind: "session" },
    reason: "Measure a contact fight below critical health with this scene's permissions" });
  assert.equal(set.result.status, "succeeded", set.summary);
  const after = await context.call("view_status", {});
  assert.ok(findObject(after.survivalPolicy, object => object.retreat === policy.retreat && object.hide === policy.hide) !== null,
    `the survival policy does not read retreat ${policy.retreat}, hide ${policy.hide}`);
}

/** Damage the actor to `dropTo` health (the amount read at the send), re-sending the difference once if it lagged. */
async function drop(context: ScenarioContext, dropTo: number): Promise<{ health: number; age: number }> {
  const { bot } = context;
  assert.ok(bot.health > dropTo, `the actor is at ${bot.health} health, not above ${dropTo}`);
  bot.chat(`/damage @s ${bot.health - dropTo} minecraft:generic`);
  await waitServerTicks(bot, SERVER_ANSWER_TICKS, { until: () => bot.health <= dropTo });
  if (bot.health > dropTo) bot.chat(`/damage @s ${bot.health - dropTo} minecraft:generic`);
  await waitServerTicks(bot, SERVER_ANSWER_TICKS, { until: () => bot.health <= dropTo });
  assert.ok(bot.health > dropTo - 1 && bot.health <= dropTo, `the drop landed at ${bot.health}, not ${dropTo}`);
  return { health: bot.health, age: bot.time.age };
}

/**
 * Append every survival event recorded so far to `history`, read to the end of the stream (the same reader as
 * combat-margin's). Returns the read position after the last page: the cut the verdict uses.
 */
async function readEventsInto(context: ScenarioContext, history: RecordedEvent[]): Promise<number> {
  let through = 0;
  let remaining: number;
  do {
    const page = readRecentEventsResultSchema.parse((await context.call("read_recent_events", { limit: 100 })).result);
    assert.equal(page.status, "succeeded");
    for (const event of page.events) {
      if (!event.type.startsWith("survival_")) continue;
      history.push({ eventId: event.eventId, type: event.type, observedAt: event.observedAt,
        payload: event.payload as RecordedEvent["payload"] });
    }
    through = Math.max(through, page.readThroughEventId);
    remaining = page.remainingEventCount;
  } while (remaining > 0);
  return through;
}
