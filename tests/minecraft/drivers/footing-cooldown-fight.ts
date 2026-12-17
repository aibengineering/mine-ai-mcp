// A bot on a one-block pedestal, hit by a zombie: each knockback owes a footing recovery, which must not restart the swing cooldown.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import type { ClientCompletion } from "mine-labs/client";
import type { Entity } from "prismarine-entity";
import { z } from "zod";
import { readRecentEventsResultSchema } from "../../../src/actions/read-recent-events/contract.ts";
import { serverTickPace } from "../../../src/world/server-tick-pace.ts";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import type { ScenarioContext } from "../scenario.ts";
import { observeDeaths } from "./deaths.ts";
import { putStartingItemInBag } from "./fixture-bag.ts";
import { waitServerTicks } from "./server-ticks.ts";

/**
 * The first blow must follow the first hit within this many server ticks, as `serverTickPace` credits them (it reads time
 * packets, which come every 20 ticks, so a delay is known to about 20 ticks). With the recovery's restart removed it
 * measured 5.5 to 50.3 over 31 reached runs of the pre-merge tree (8.3 to 49.3 and 27.1 to 38.2 with it skipped).
 * With the restart, before the fight handover of the level-5 track, the bot never struck in any reached run (11 of 11
 * here, 24 of 24 in the spike) and died about 120 ticks after the first hit; on the merged tree the handover saves it
 * at health 5 and its first blow comes at 88.2 to 113.6 ticks (18 of 18 reached runs, both rates, plan
 * 2026-12-13-l6fix-fight-health Task 7a correction): 70 is between the two sets, 1.4 times the largest measured delay
 * of the fix and under the smallest of the old code.
 */
export const FIRST_BLOW_BOUND_TICKS = 70;
/**
 * The knockback packet and the health update of one hit arrive within this many records of each other, either way round.
 * Measured on the old code (plan 2026-12-13-l6fix-fight-health Task 7a step 5a): the health update came first in 11 of 11
 * reached runs (records: hurt, knockback, ...), so one step after the hurt is the usual place.
 */
const KNOCKBACK_STEPS = 1;

export const paramsSchema = z.strictObject({ observeTicks: z.number().int().positive() });

// Empty equipment prevents finalizeSpawn from randomly changing the measured encounter (P4-06a T6).
const EMPTY_MOB = "{PersistenceRequired:1b,IsBaby:0b,HandItems:[{},{}],ArmorItems:[{},{},{},{}]}";

/** One thing the actor saw: records are ordered by arrival (`order`), because the world age moves in steps of 20 ticks. */
export interface FootingRecord {
  readonly kind: "hurt" | "blow" | "knockback";
  readonly order: number;
  /** Server ticks credited since the run's mark (`serverTickPace`), never a difference of two world ages. */
  readonly serverTicks: number;
  readonly health?: number;
}

export interface FootingVerdictInput {
  readonly records: readonly FootingRecord[];
  readonly actorDied: boolean;
  readonly zombieDied: boolean;
  readonly finalHealth: number;
}

export interface FootingVerdict {
  readonly pass: boolean;
  /** `reached`: the zombie hit and knocked the bot before its first blow, so the swing cooldown could be restarted. */
  readonly situation: "reached" | "missed";
  readonly detail: string;
}

/**
 * Judge one run. A run that never reached the situation (the bot struck first) proves nothing and passes aside, listed as
 * `missed`; it still fails on a death. A reached run must strike within `FIRST_BLOW_BOUND_TICKS` of the first hit.
 */
export function footingFightVerdict(input: FootingVerdictInput): FootingVerdict {
  const { records } = input;
  const hurt = records.find(record => record.kind === "hurt");
  const blow = records.find(record => record.kind === "blow");
  const knockbacks = records.filter(record => record.kind === "knockback");
  const reached = hurt !== undefined && (blow === undefined || hurt.order < blow.order) &&
    knockbacks.some(record => Math.abs(record.order - hurt.order) <= KNOCKBACK_STEPS);
  const delay = reached && hurt !== undefined && blow !== undefined ? blow.serverTicks - hurt.serverTicks : null;
  const situation = reached ? "reached" : "missed";
  const facts = JSON.stringify({ situation, healthAtFirstHurt: hurt?.health ?? null, firstBlowDelayTicks: delay,
    blows: records.filter(record => record.kind === "blow").length, knockbacks: knockbacks.length,
    finalHealth: input.finalHealth, zombieDied: input.zombieDied, order: records.slice(0, 3).map(record => record.kind) });
  const verdict = (pass: boolean, message: string | null): FootingVerdict =>
    ({ pass, situation, detail: message === null ? facts : `${message}: ${facts}` });
  if (!reached) return input.actorDied ? verdict(false, "the actor died before the situation was reached") : verdict(true, null);
  if (delay === null || delay > FIRST_BLOW_BOUND_TICKS)
    return verdict(false, `no blow within ${FIRST_BLOW_BOUND_TICKS} ticks of the first hit: the swing cooldown is restarted after each knockback`);
  if (input.actorDied) return verdict(false, "the actor died");
  // Whether the zombie died is in the detail only: the older low-health rule may end the fight and evade a zombie that
  // lives (an alive actor at 11 health, plan 2026-12-13-l6fix-fight-health Task 7b); the bug this scene proves is a bot
  // that never hits back.
  return verdict(true, null);
}

/** The fight outcomes the reflex recorded against this zombie, for the detail only. */
async function fightOutcomes(context: ScenarioContext, zombieId: number): Promise<{ outcome: string; attacks: number }[]> {
  const schema = z.object({ outcome: z.object({ outcome: z.string(), attacks: z.number(), threats: z.array(z.object({ id: z.number() })) }) });
  const found: { outcome: string; attacks: number }[] = [];
  let remaining: number;
  do {
    const page = readRecentEventsResultSchema.parse((await context.call("read_recent_events", { limit: 100 })).result);
    assert.equal(page.status, "succeeded");
    for (const event of page.events) {
      if (event.type !== "survival_outcome" || event.payload.source !== "hostile_reflex") continue;
      const parsed = schema.safeParse(event.payload.evidence);
      if (parsed.success && parsed.data.outcome.threats.some(threat => threat.id === zombieId))
        found.push({ outcome: parsed.data.outcome.outcome, attacks: parsed.data.outcome.attacks });
    }
    remaining = page.remainingEventCount;
  } while (remaining > 0);
  return found;
}

/** Everything is relative to the actor (`~`), so the scene runs in any lane. */
export async function run(context: ScenarioContext, sleep: (ms: number) => Promise<void> = delay): Promise<ClientCompletion> {
  const params = paramsSchema.parse(context.scenario.params);
  const { bot } = context;
  const deaths = observeDeaths(bot);
  const records: FootingRecord[] = [];
  let zombieId: number | null = null;
  let zombieDied = false;
  let lastHealth = bot.health;
  const pace = serverTickPace(bot);
  let mark = pace.mark();
  const record = (kind: FootingRecord["kind"], health?: number) =>
    records.push({ kind, order: records.length, serverTicks: pace.creditedSince(mark), ...(health === undefined ? {} : { health }) });
  const onHealth = () => {
    if (bot.health < lastHealth) record("hurt", bot.health);
    lastHealth = bot.health;
  };
  // Nothing else damages the zombie in this scene, so its hurt is the actor's blow.
  const onEntityHurt = (entity: Entity) => { if (entity.id === zombieId) record("blow"); };
  const onEntityDead = (entity: Entity) => { if (entity.id === zombieId) zombieDied = true; };
  const onVelocity = (packet: { entityId: number }) => { if (packet.entityId === bot.entity.id) record("knockback"); };
  bot.on("health", onHealth);
  bot.on("entityHurt", onEntityHurt);
  bot.on("entityDead", onEntityDead);
  bot._client.on("entity_velocity", onVelocity);
  try {
    const weapon = bot.heldItem?.name;
    assert.ok(weapon, "the scene's actor carries no starting weapon");
    await putStartingItemInBag(context, weapon, sleep);
    const startY = bot.entity.position.y;
    const pedestal = bot.entity.position.floored().offset(3, 0, 0);
    bot.chat("/execute at @s run setblock ~3 ~ ~ stone");
    const placed = await waitServerTicks(bot, SERVER_ANSWER_TICKS, { until: () => bot.blockAt(pedestal)?.name === "stone", sleep });
    assert.notEqual(placed, "stalled", "the server's clock stood still while placing the pedestal");
    assert.equal(bot.blockAt(pedestal)?.name, "stone", "the pedestal block was not placed");
    bot.chat("/tp @s ~3 ~1 ~");
    const standing = await waitServerTicks(bot, SERVER_ANSWER_TICKS, {
      until: () => bot.entity.onGround && Math.abs(bot.entity.position.y - (startY + 1)) < 0.1, sleep });
    assert.notEqual(standing, "stalled", "the server's clock stood still while the actor climbed onto the pedestal");
    assert.ok(bot.entity.onGround && Math.abs(bot.entity.position.y - (startY + 1)) < 0.1,
      `the actor does not stand on the pedestal (y ${bot.entity.position.y}, expected ${startY + 1})`);
    // The measurement starts here: the pedestal's own landing is not a hit.
    records.length = 0;
    lastHealth = bot.health;
    mark = pace.mark();
    bot.chat(`/execute at @s run summon minecraft:zombie ~1 ~-1 ~ ${EMPTY_MOB}`);
    const seen = await waitServerTicks(bot, SERVER_ANSWER_TICKS, {
      until: () => (zombieId = Object.values(bot.entities).find(entity => entity.name === "zombie")?.id ?? null) !== null, sleep });
    assert.notEqual(seen, "stalled", "the server's clock stood still while waiting for the summoned zombie");
    assert.notEqual(zombieId, null, "the summoned zombie was never seen");
    const observed = await waitServerTicks(bot, params.observeTicks, {
      until: () => deaths.deaths.length > 0 || zombieDied, sleep });
    assert.notEqual(observed, "stalled", "the server's clock stood still during the encounter");
    const verdict = footingFightVerdict({ records, actorDied: deaths.deaths.length > 0, zombieDied, finalHealth: bot.health });
    const outcomes = await fightOutcomes(context, zombieId!);
    const detail = `${verdict.detail}; fight outcomes: ${JSON.stringify(outcomes)}`;
    return verdict.pass ? { status: "succeeded", detail } : { status: "failed", detail };
  } finally {
    bot.off("health", onHealth);
    bot.off("entityHurt", onEntityHurt);
    bot.off("entityDead", onEntityDead);
    bot._client.off("entity_velocity", onVelocity);
    deaths.dispose();
  }
}
