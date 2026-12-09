/**
 * What the bot hears of a player it fights or who hits it (task T1, plan 2026-12-05-pvp-by-relationship-w1). Measured on Mine Labs
 * 1.21.4 (scenario `player-hits-seen`: 8 runs at 20 tps after the landing wait, 2026-12-05, and 3 at 10 tps, 2026-12-09; the batch
 * lines are in the fact file `survival-pvp.md`): a stone sword hit on a player at 16 health takes it to 11 (the `health`
 * metadata is there: the player's health is visible to the bot, and it comes after the hit's `damage_event`, under one server
 * tick later), the other is pushed 1.988 to 1.989 blocks in 10 ticks, and the damage types and sources are as the asserts state.
 * The other player's death is heard as `entityDead` then `entityGone`, and the same entity id comes back. Thorns and an arrow
 * name the other as cause and direct source; `on_fire` names none.
 */
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { ContractCheck } from "../checks.ts";
import { damageSourceEntity } from "../../../../src/runtime/damage-source.ts";
import { ANSWER_WALL_MS, afterServerTicks, answerArrives } from "../server-answer.ts";
import { type ContractSubject, holdsWithin } from "../subject.ts";
import { createMeasureReader } from "./combat-data-measure.ts";
import { type DamageEvent, type PacketListening, healthOf } from "./combat-scene.ts";

const OTHER = "Other";
/** The other's health after `/damage Other 4` (from full health). */
const OTHER_HEALTH_AFTER_SETUP = 16;
/** A stone sword's damage (5) at full swing strength. */
const SWORD_DAMAGE = 5;
/** The swing's recharge in server ticks: a hit sent later has its full strength (the sword's 12.5). */
const RECHARGE_TICKS = 21;
/**
 * Ticks the bot waits after a hurt before it sends the next one, so the game does not ignore it. The game's own window is about
 * ten ticks (vanilla's invulnerable time; unverified in this check); 21 clears it with margin.
 */
const HURT_WINDOW_TICKS = 21;
/** Ticks after the swing at which the health and the displacement are read. */
const OBSERVE_TICKS = 10;
/** The other's displacement after one stone-sword hit, in blocks: measured 1.988 to 1.989 at 20 tps (draft runs, 2026-12-05; no run count logged). */
const KNOCKBACK_BLOCKS = { min: 1.98, max: 2.0 } as const;
/** The server's ticks the other's death takes to be told back: the same entity id comes back at the bot after it. */
const RESPAWN_TICKS = 40;
/** Ticks after the swing with pvp off in which no damage to the other may come (plan 2026-12-05-pvp-by-relationship-w1 step 7). */
const NO_HIT_TICKS = 40;

type Other = Awaited<ReturnType<ContractSubject["joinPlayer"]>>;

/**
 * The registry name of a damage type id (the index of `minecraft:damage_type`'s entries in the login data). Not `damageSourceName`
 * (`src/world/damage-registry.ts`): that list is filled only by the runtime's observer (`bot-capabilities.ts`), and this check runs
 * the bare bot (`withoutRuntime`), so the list would be empty.
 */
function damageTypeName(registry: unknown, id: number): string {
  const { loginPacket } = registry as { loginPacket?: { dimensionCodec?: Record<string, { entries?: { key: string }[] }> } };
  return loginPacket?.dimensionCodec?.["minecraft:damage_type"]?.entries?.[id]?.key ?? `unknown ${id}`;
}

/** The entity id a `damage_event`'s cause or direct field names, null for none. */
function sourceIdOf(bot: Bot, encoded: number): number | null {
  return damageSourceEntity(bot, encoded)?.id ?? null;
}

/** The other's health metadata as the bot holds it, undefined when it holds none. */
function healthIfKnown(bot: Bot, entity: Entity): number | undefined {
  try {
    return healthOf(bot, entity);
  } catch {
    return undefined;
  }
}

/** The other's entity as the bot holds it now, undefined while it holds none. */
function trackedOther(bot: Bot): Entity | undefined {
  return bot.players[OTHER]?.entity ?? undefined;
}

/** Walks the other to 2 blocks off, hurts it to 16 health and waits out the recharge: returns the entity the swing is aimed at. */
async function setUpOther(subject: ContractSubject, other: Other): Promise<Entity> {
  const { bot } = subject;
  const landing = subject.world([2.5, -60, 0.5]);
  await other.moveTo(landing);
  // the answer to the move is the other standing at the landing: the tracked entity exists at the login spot before it
  await answerArrives(subject, () => (trackedOther(bot)?.position.distanceTo(landing) ?? Infinity) < 0.5, `${OTHER} did not reach 2 blocks off`);
  const target = trackedOther(bot)!;
  await other.hurt(20 - OTHER_HEALTH_AFTER_SETUP);
  assert.ok(
    await holdsWithin(subject, () => healthIfKnown(bot, target) === OTHER_HEALTH_AFTER_SETUP, ANSWER_WALL_MS),
    `${OTHER} has ${healthIfKnown(bot, target)} health, not ${OTHER_HEALTH_AFTER_SETUP}`,
  );
  await afterServerTicks(subject, RECHARGE_TICKS, "the recharge");
  return target;
}

/** One of a swing's two answers as it reached the bot, on the subject's clock. */
interface SwingAnswer {
  readonly what: "damage_event" | "health";
  readonly atMs: number;
}

/**
 * Lists, in arrival order, the first `damage_event` for `target` and the first update at which its health reads what the sword
 * leaves, until `stop`. A measure of the time between the two: no wait reads it.
 */
function timeSwingAnswers(subject: ContractSubject, target: Entity): { readonly arrived: readonly SwingAnswer[]; stop(): void } {
  const { bot } = subject;
  const client = bot._client as unknown as PacketListening;
  const arrived: SwingAnswer[] = [];
  const record = (what: SwingAnswer["what"]) => {
    if (!arrived.some((answer) => answer.what === what)) arrived.push({ what, atMs: subject.now() });
  };
  const onDamage = (event: DamageEvent) => {
    if (event.entityId === target.id) record("damage_event");
  };
  const onUpdate = (entity: Entity) => {
    if (entity.id === target.id && healthIfKnown(bot, entity) === OTHER_HEALTH_AFTER_SETUP - SWORD_DAMAGE) record("health");
  };
  client.on("damage_event", onDamage);
  bot.on("entityUpdate", onUpdate);
  return {
    arrived,
    stop() {
      client.off("damage_event", onDamage);
      bot.off("entityUpdate", onUpdate);
    },
  };
}

/** Asserts the `damage_event` came first (a hit is heard before the health it left) and says how long the health took after it. */
function healthLagNote(arrived: readonly SwingAnswer[]): string {
  const [first, second] = arrived;
  assert.equal(first?.what, "damage_event", "the health metadata came before the damage_event");
  assert.ok(second !== undefined, "no entityUpdate told the other's health after the hit");
  return `hit health ${Math.round(second.atMs - first!.atMs)} ms after its damage_event`;
}

/** Steps 1 to 3: the bot swings at the other in reach; its damage event, its health and its displacement. Returns the health's lag. */
async function swingAt(subject: ContractSubject, target: Entity, hits: DamageEvent[]): Promise<string> {
  const { bot } = subject;
  const before = target.position.clone();
  hits.length = 0;
  let lag: string;
  const answers = timeSwingAnswers(subject, target);
  try {
    bot.attack(target);
    assert.ok(await holdsWithin(subject, () => hits.some((event) => event.entityId === target.id), ANSWER_WALL_MS), "no damage_event for the other after the swing");
    const hit = hits.find((event) => event.entityId === target.id)!;
    assert.equal(damageTypeName(bot.registry, hit.sourceTypeId), "minecraft:player_attack", "the swing's damage type");
    assert.equal(sourceIdOf(bot, hit.sourceCauseId), bot.entity.id, "the swing's cause names the bot");
    assert.equal(sourceIdOf(bot, hit.sourceDirectId), bot.entity.id, "the swing's direct source names the bot");
    await afterServerTicks(subject, OBSERVE_TICKS, "after the swing");
    assert.equal(healthIfKnown(bot, target), OTHER_HEALTH_AFTER_SETUP - SWORD_DAMAGE, "the other's health metadata after the hit");
    lag = healthLagNote(answers.arrived);
  } finally {
    answers.stop();
  }
  const displaced = target.position.distanceTo(before);
  assert.ok(displaced > KNOCKBACK_BLOCKS.min && displaced < KNOCKBACK_BLOCKS.max, `the other moved ${displaced} blocks, not ${KNOCKBACK_BLOCKS.min} to ${KNOCKBACK_BLOCKS.max}`);
  await afterServerTicks(subject, HURT_WINDOW_TICKS, "the hurt window");
  return lag;
}

/** Steps 4 and 5: the other hurts the bot by its own attack, by thorns and an arrow; then fire, named by no one. */
async function otherHurtsBot(subject: ContractSubject, target: Entity, hits: DamageEvent[]): Promise<void> {
  const { bot } = subject;
  const cases = [
    { label: "player_attack by other", amount: 2, source: target.id, type: "player_attack", cause: target.id, direct: target.id },
    { label: "thorns by other", amount: 1, source: target.id, type: "thorns", cause: target.id, direct: target.id },
    { label: "arrow by other", amount: 2, source: target.id, type: "arrow", cause: target.id, direct: target.id },
    { label: "on_fire", amount: 1, source: null, type: "on_fire", cause: null, direct: null },
  ] as const;
  for (const { label, amount, source, type, cause, direct } of cases) {
    hits.length = 0;
    await subject.hurtBot(amount, source, undefined, type);
    const event = hits.find((candidate) => candidate.entityId === bot.entity.id);
    assert.ok(event !== undefined, `${label}: no damage_event for the bot`);
    assert.equal(damageTypeName(bot.registry, event.sourceTypeId), `minecraft:${type}`, `${label}: the damage type`);
    assert.equal(sourceIdOf(bot, event.sourceCauseId), cause, `${label}: the cause`);
    assert.equal(sourceIdOf(bot, event.sourceDirectId), direct, `${label}: the direct source`);
    await afterServerTicks(subject, HURT_WINDOW_TICKS, "the hurt window");
  }
}

/** Step 6: the other dies beside the bot and comes back with the same id. */
async function deathAndRespawn(subject: ContractSubject, other: Other, target: Entity): Promise<void> {
  const { bot } = subject;
  const order: string[] = [];
  const onDead = (entity: Entity) => void (entity.id === target.id && order.push("entityDead"));
  const onGone = (entity: Entity) => void (entity.id === target.id && order.push("entityGone"));
  bot.on("entityDead", onDead);
  bot.on("entityGone", onGone);
  try {
    await other.kill();
    assert.ok(await holdsWithin(subject, () => order.includes("entityGone"), ANSWER_WALL_MS), `${OTHER} was not removed after its death`);
    assert.ok(await holdsWithin(subject, () => order.includes("entityGone") && trackedOther(bot) !== undefined, ANSWER_WALL_MS), `${OTHER} did not come back`);
    await afterServerTicks(subject, RESPAWN_TICKS, "after the other's respawn");
    assert.deepEqual(order, ["entityDead", "entityGone"], "the order of the death at the bot");
    assert.equal(trackedOther(bot)?.id, target.id, "the other's entity id after respawn");
  } finally {
    bot.off("entityDead", onDead);
    bot.off("entityGone", onGone);
  }
}

export const playerHitsSeen: ContractCheck = {
  name: "player-hits-seen",
  fixture: { cells: {}, carried: { stone_sword: 1 }, position: [0.5, -60, 0.5], difficulty: "normal", naturalRegeneration: false },
  withoutRuntime: true,
  /**
   * The same answers at both server rates on the fake (`test-writing` T14). The real scenario is exclusive, so it runs at 20 tps
   * even with `--tick-rate 10`: a 10 tps run takes a copy with `tick rate 10` in its `setup:`.
   */
  fakeTickRates: [20, 10],
  exclusive: "a second player joins the server and the bot fights it (natural regeneration off)",
  async run(subject: ContractSubject) {
    const { bot } = subject;
    const hits: DamageEvent[] = [];
    const onDamage = (event: DamageEvent) => void hits.push(event);
    const client = bot._client as unknown as PacketListening;
    // registered after the join: a join that fails leaves no listener behind (nothing reads `hits` before the swing)
    const other = await subject.joinPlayer(OTHER);
    client.on("damage_event", onDamage);
    try {
      const target = await setUpOther(subject, other);
      const lag = await swingAt(subject, target, hits);
      await otherHurtsBot(subject, target, hits);
      await deathAndRespawn(subject, other, target);
      return lag;
    } finally {
      client.off("damage_event", onDamage);
      await other.leave();
    }
  },
};

/**
 * Plan step 7: the same swing on a server with `pvp` off (the scenario sets `server: properties: pvp: "false"`). No damage reaches
 * the other within `NO_HIT_TICKS`, and its health is still `OTHER_HEALTH_AFTER_SETUP` by the server's own answer, not only the
 * bot's metadata. Real server only: the fake does not model pvp, so it would hurt the player.
 */
export const playerHitsSeenPvpOff: ContractCheck = {
  name: "player-hits-seen-pvp-off",
  fixture: { cells: {}, carried: { stone_sword: 1 }, position: [0.5, -60, 0.5], difficulty: "normal", naturalRegeneration: false },
  withoutRuntime: true,
  waitsForFake: "the fake does not model pvp=false: it would hurt the player the bot attacks; the real server runs this check (plan 2026-12-05-pvp-by-relationship-w1 step 7)",
  exclusive: "a second player joins a server with pvp off and the bot attacks it",
  async run(subject: ContractSubject) {
    const { bot } = subject;
    const hits: DamageEvent[] = [];
    const onDamage = (event: DamageEvent) => void hits.push(event);
    const client = bot._client as unknown as PacketListening;
    // registered after the join: a join that fails leaves no listener behind (nothing reads `hits` before the swing)
    const other = await subject.joinPlayer(OTHER);
    client.on("damage_event", onDamage);
    try {
      const target = await setUpOther(subject, other);
      hits.length = 0;
      bot.attack(target);
      await afterServerTicks(subject, NO_HIT_TICKS, "the no-hit window");
      assert.equal(hits.some((event) => event.entityId === target.id), false, "a damage_event for the other with pvp off");
      assert.equal(healthIfKnown(bot, target), OTHER_HEALTH_AFTER_SETUP, "the other's health metadata with pvp off");
      const [health] = await createMeasureReader(subject).read([`run data get entity ${OTHER} Health`]);
      assert.equal(health!.present, true, "the other's Health on the server");
      assert.equal(health!.raw, OTHER_HEALTH_AFTER_SETUP, "the other's server health with pvp off");
    } finally {
      client.off("damage_event", onDamage);
      await other.leave();
    }
  },
};
