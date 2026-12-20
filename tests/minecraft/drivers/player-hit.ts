// Player-hit scenarios (plan 2026-12-05-pvp-by-relationship-w1 T6b): the actor fights or is hit by a player; the target's client
// judges what it saw. Both declared players run this driver: the actor (`params.actor`) plays the scenario, the target
// (`params.target`) records the actor's swings and its own hurts, and judges them once the actor marks `done`.
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { ClientCompletion } from "mine-labs/client";
import { z } from "zod";
import { readRecentEventsResultSchema } from "../../../src/actions/read-recent-events/contract.ts";
import { fightPlayerResultSchema } from "../../../src/actions/fight-player/contract.ts";
import { entityHealth } from "../../../src/world/end-fight.ts";
import { STALE_AGE_TICKS } from "../../../src/world/world-age.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { handOverRolesOf, type HandOverRoles } from "./hand-over-roles.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks the target is neither hit nor swung at after the actor's control hit (the unhit window). */
export const UNHIT_WINDOW_TICKS = 200;
/** Server ticks in which the bot must swing at the target after the target hit it while marked (the retaliation). */
export const RETALIATE_TICKS = 100;
/** Bound, not a measured span: ticks for one hit to show in the health it lowers (the wait also ends when the fight settles). */
const HIT_LANDING_BOUND_TICKS = 200;
/** Bound, not a measured span: ticks for the summoned zombie to die (every passing run killed it within its window). */
const ZOMBIE_DEATH_BOUND_TICKS = 600;
/** Ticks the actor waits after the target loads before its first mark, so the target's recorder is up (a margin, not a proof). */
const TARGET_READY_TICKS = 40;
/** Ticks the actor waits for the summoned zombie to be seen next to the bot. */
const ZOMBIE_SEEN_TICKS = 40;
/**
 * Server ticks between two hurts of the bot: the game ignores a hurt inside its invulnerability window after the last one
 * (about ten ticks, mechanism unverified; contract check `player-hits-seen` waits 21). A thorns hit sent right after the attack
 * was ignored (run 2026-12-06, 3/3 red), so the thorns waits for the zombie's death and this window before it is sent.
 */
const HURT_WINDOW_TICKS = 21;
/** Blocks the target is teleported away to end a fight by distance, and back into contact range after it. */
const TARGET_FAR_BLOCKS = 12;
const TARGET_NEAR_BLOCKS = 2;
/** The fight stops once the target is farther than this (`target_farther_than`). */
const FIGHT_STOP_DISTANCE = 8;
/** The chat line the actor marks each phase with; the target reads it from its own client (a tellraw to its name, lane-private). */
const MARK_PREFIX = "pvp-watch ";
/** The mark that ends the target's watch. */
const DONE = "done";
/** The marks the retaliation judgement needs, in the order the actor sends them. */
const RETALIATION_MARKS = ["control", "control-end", "back", "back-end", "retaliate", DONE] as const;
/** A summoned zombie with no equipment, as `combat-margin.ts` summons its mob (the equipment would change the encounter). */
const EMPTY_ZOMBIE = "{PersistenceRequired:1b,IsBaby:0b,HandItems:[{},{}],ArmorItems:[{},{},{},{}]}";

const paramsSchema = z.strictObject({
  /** Places in the scenario's `players` list: the actor (who plays the scenario) and the target (who is hit or fought). */
  actor: z.number().int().nonnegative(),
  target: z.number().int().nonnegative(),
  scene: z.enum(["retaliation", "pvp_off", "misattributed"]),
  /** Server ticks the target waits for the actor's `done` mark before its watch fails. */
  watch_ticks: z.number().int().positive(),
});

type Params = z.output<typeof paramsSchema>;

/**
 * The target's record of one run, in world ages (`bot.time.age`, which lags the server by up to `STALE_AGE_TICKS`). Both the
 * marks and the swings are read at that lagging age, so a window edge can move by up to that lag.
 */
export interface PlayerHitTimeline {
  /** Each phase mark's first receipt. */
  readonly marks: ReadonlyMap<string, number>;
  /** Each arm swing the actor's entity made, as the target's client heard it (at the bot's swings at the zombie too). */
  readonly swings: readonly number[];
  /** Each hurt of the target's own entity. */
  readonly hurts: readonly number[];
}

/** The phase a chat line marks (`pvp-watch <phase>`), or null for any other line. */
export function phaseOf(text: string): string | null {
  const match = /^pvp-watch ([a-z-]+)$/u.exec(text.trim());
  return match?.[1] ?? null;
}

/**
 * The retaliation run's judgement: the target saw no swing inside the control window or the back window, and a swing within the
 * retaliation bound after the hit. A window is `[from, to)`; the retaliation bound takes the stale-age margin (both ages lag).
 */
export function judgeRetaliation(watch: PlayerHitTimeline): string[] {
  const missing = RETALIATION_MARKS.filter(name => !watch.marks.has(name)).map(name => `the actor never marked ${name}`);
  if (missing.length > 0) return missing;
  const at = (name: string) => watch.marks.get(name)!;
  const problems: string[] = [];
  const quietWindow = (window: string, from: number, to: number) => {
    if (watch.swings.some(age => age >= from && age < to)) problems.push(`the bot swung at the target inside the ${window} window`);
  };
  quietWindow("control", at("control"), at("control-end"));
  quietWindow("back", at("back"), at("back-end"));
  const hit = at("retaliate");
  if (!watch.swings.some(age => age >= hit && age <= hit + RETALIATE_TICKS + STALE_AGE_TICKS))
    problems.push(`the bot did not swing at the target within ${RETALIATE_TICKS} ticks of the retaliate mark`);
  return problems;
}

/** The judgement of a run in which the target must not be hurt at all (`pvp=false`, a misattributed hit), once the actor is done. */
export function judgeTargetUnhurt(watch: PlayerHitTimeline): string[] {
  if (!watch.marks.has(DONE)) return ["the actor never marked done"];
  const count = watch.hurts.length;
  return count === 0 ? [] : [`the target was hurt ${count} time${count === 1 ? "" : "s"}, none was expected`];
}

/** The target's client records the actor's swings, its own hurts and the marks, until its watch stops. */
function recordTarget(bot: Bot, actorName: string) {
  const marks = new Map<string, number>();
  const swings: number[] = [];
  const hurts: number[] = [];
  const onMessage = (text: string) => {
    const phase = phaseOf(text);
    if (phase !== null && !marks.has(phase)) marks.set(phase, bot.time.age);
  };
  const onSwing = (entity: Entity) => {
    if (entity.username === actorName) swings.push(bot.time.age);
  };
  const onHurt = (entity: Entity) => {
    if (entity === bot.entity) hurts.push(bot.time.age);
  };
  bot.on("messagestr", onMessage);
  bot.on("entitySwingArm", onSwing);
  bot.on("entityHurt", onHurt);
  return {
    timeline: { marks, swings, hurts } satisfies PlayerHitTimeline,
    dispose() {
      bot.off("messagestr", onMessage);
      bot.off("entitySwingArm", onSwing);
      bot.off("entityHurt", onHurt);
    },
  };
}

/** Waits up to `ticks` server ticks for `until`, ending early when the scenario aborts; a stopped clock or an unmet condition fails the run. */
async function awaitServer(context: ScenarioContext, ticks: number, what: string, until?: () => boolean): Promise<void> {
  const options = until === undefined ? { signal: context.signal } : { until, signal: context.signal };
  const waited = await waitServerTicks(context.bot, ticks, options);
  assert.notEqual(waited, "stalled", `the server's clock stood still while ${what}`);
  assert.ok(until === undefined || until(), `${what}: not reached within ${ticks} server ticks`);
}

/** Marks a phase to the target: a tellraw to its name, so only that player's client reads it. */
function markPhase(bot: Bot, target: string, phase: string): void {
  bot.chat(`/tellraw ${target} ${JSON.stringify({ text: `${MARK_PREFIX}${phase}` })}`);
}

/** The bot's hurt by the target as a player's attack, or as thorns, by the target's name. */
function hurtBy(bot: Bot, target: string, amount: number, type: "player_attack" | "thorns"): void {
  bot.chat(`/damage ${bot.username} ${amount} minecraft:${type} by ${target}`);
}

/** The target's health as the actor's client holds it (the health metadata), null while the client cannot see it. */
function seenHealthOf(bot: Bot, target: string): number | null {
  const entity = bot.players[target]?.entity;
  return entity === undefined ? null : entityHealth(bot, entity);
}

/** Moves the target `dx` blocks east of the bot: the far end of a fight, or back into contact range. */
function placeTargetEast(bot: Bot, target: string, dx: number): void {
  const spot = bot.entity.position.offset(dx, 0, 0);
  bot.chat(`/tp ${target} ${spot.x} ${spot.y} ${spot.z}`);
}

/** Waits until the target is loaded near the actor, then a margin for its recorder to attach before the first mark. */
async function awaitTargetLoaded(context: ScenarioContext, target: string): Promise<void> {
  await awaitServer(context, ZOMBIE_SEEN_TICKS, `waiting for ${target} to load`, () => context.bot.players[target]?.entity !== undefined);
  await awaitServer(context, TARGET_READY_TICKS, "the target's recorder to attach");
}

/** The retaliation: a control hit that must not be answered, a fight that ends by distance, then a hit that must be answered. */
async function actRetaliation(context: ScenarioContext, roles: HandOverRoles): Promise<void> {
  const { bot } = context;
  const target = roles.receiver;
  await awaitTargetLoaded(context, target);
  markPhase(bot, target, "control");
  const healthBeforeControl = bot.health;
  hurtBy(bot, target, 2, "player_attack");
  await awaitServer(context, HIT_LANDING_BOUND_TICKS, "the control hit on the bot", () => bot.health < healthBeforeControl);
  await awaitServer(context, UNHIT_WINDOW_TICKS, "the control window");
  markPhase(bot, target, "control-end");
  let fightSettled = false;
  const fight = context.call("fight_player", { player: target, stop_when: { target_farther_than: FIGHT_STOP_DISTANCE } });
  fight.then(() => { fightSettled = true; }, () => { fightSettled = true; });
  // The teleport waits for the bot's first hit to show in the target's health: a teleport sent with the fight's start came before
  // the fight engaged, and the bot killed the target with four hits without the distance stop ever holding (2026-12-06, 3/3 red).
  const startHealth = seenHealthOf(bot, target);
  assert.ok(startHealth !== null, "the actor cannot see the target's health");
  const firstHitLanded = () => (seenHealthOf(bot, target) ?? startHealth) < startHealth;
  hurtBy(bot, target, 2, "player_attack");
  await awaitServer(context, HIT_LANDING_BOUND_TICKS, "the bot's first hit on the target", () => firstHitLanded() || fightSettled);
  assert.ok(firstHitLanded(), "the fight ended before the bot's first hit on the target");
  placeTargetEast(bot, target, TARGET_FAR_BLOCKS);
  const fought = fightPlayerResultSchema.parse((await fight).result).fight;
  assert.equal(fought?.outcome, "goal_met", `the fight ended as ${fought?.outcome}, not goal_met`);
  assert.equal(fought?.met, "target_farther_than", "the fight did not stop on the distance");
  assert.equal(fought?.marked, true, "the fight did not keep the mark");
  assert.ok((fought?.hitsTaken ?? 0) >= 1, "the target's hit on the bot during the fight was not counted");
  placeTargetEast(bot, target, TARGET_NEAR_BLOCKS);
  markPhase(bot, target, "back");
  await awaitServer(context, UNHIT_WINDOW_TICKS, "the marked, unhitting window");
  markPhase(bot, target, "back-end");
  markPhase(bot, target, "retaliate");
  hurtBy(bot, target, 2, "player_attack");
  await awaitServer(context, RETALIATE_TICKS, "the retaliation window");
  markPhase(bot, target, DONE);
}

/** The server forbids fighting players: a fight with no stop condition ends as `no_damage` and nothing hurts the target. */
async function actPvpOff(context: ScenarioContext, roles: HandOverRoles): Promise<void> {
  const { bot } = context;
  const target = roles.receiver;
  await awaitTargetLoaded(context, target);
  const fought = fightPlayerResultSchema.parse((await context.call("fight_player", { player: target })).result).fight;
  assert.equal(fought?.outcome, "no_damage", `the fight ended as ${fought?.outcome}, not no_damage`);
  assert.match(fought?.reason ?? "", /^\[FIGHT_NO_DAMAGE\]/u, "the fight's reason does not start with the no-damage code");
  markPhase(bot, target, DONE);
}

/** The id of the zombie loaded within 4 blocks of the bot, or undefined. */
function zombieNearId(bot: Bot): number | undefined {
  return Object.values(bot.entities).find(entity => entity.name === "zombie" && entity.position.distanceTo(bot.entity.position) < 4)?.id;
}

/**
 * The misattributed hit: a player's attack and its thorns hit the bot beside a zombie; the zombie dies, the target is never hit.
 * The summoned zombie is killed in `finally` when the run fails before it dies, so no zombie outlives the run.
 */
async function actMisattributed(context: ScenarioContext, roles: HandOverRoles): Promise<void> {
  const { bot } = context;
  const target = roles.receiver;
  await awaitTargetLoaded(context, target);
  // West of the bot: the target stands 2 blocks east of it, and a zombie summoned there hit the target at 10 tps (2026-12-06).
  bot.chat(`/execute at @s run summon minecraft:zombie ~-2 ~ ~ ${EMPTY_ZOMBIE}`);
  const seen: { id: number | undefined } = { id: undefined };
  await awaitServer(context, ZOMBIE_SEEN_TICKS, "the summoned zombie", () => {
    seen.id = zombieNearId(bot);
    return seen.id !== undefined;
  });
  const zombieId = seen.id!;
  let zombieDied = false;
  const onDead = (entity: Entity) => { if (entity.id === zombieId) zombieDied = true; };
  bot.on("entityDead", onDead);
  try {
    hurtBy(bot, target, 2, "player_attack");
    await awaitServer(context, ZOMBIE_DEATH_BOUND_TICKS, "the zombie dying", () => zombieDied);
    await awaitServer(context, HURT_WINDOW_TICKS, "the hurt window after the zombie's last hit");
    const healthBeforeThorns = bot.health;
    hurtBy(bot, target, 1, "thorns");
    await awaitServer(context, HIT_LANDING_BOUND_TICKS, "the thorns hit on the bot", () => bot.health < healthBeforeThorns);
    const rows = await readHurtByRows(context);
    assert.ok(rows.some(row => row.kind === "player_attack" && row.near.includes("zombie")), "no player_attack hurt_by row with the zombie beside");
    assert.ok(rows.some(row => row.kind === "thorns"), "no thorns hurt_by row");
    markPhase(bot, target, DONE);
  } finally {
    bot.off("entityDead", onDead);
    if (!zombieDied) bot.chat("/kill @e[type=minecraft:zombie,sort=nearest,limit=1]");
  }
}

/** Every `hurt_by` row the bot logged (the event page is read until it is empty): its kind and the hostiles beside it. */
async function readHurtByRows(context: ScenarioContext): Promise<{ kind: string | undefined; near: string[] }[]> {
  const payloadSchema = z.object({ kind: z.string().optional(), near: z.array(z.string()).optional() });
  const rows: { kind: string | undefined; near: string[] }[] = [];
  let remaining: number;
  do {
    const page = readRecentEventsResultSchema.parse((await context.call("read_recent_events", { limit: 100 })).result);
    assert.equal(page.status, "succeeded");
    for (const event of page.events) {
      if (event.type !== "hurt_by") continue;
      const parsed = payloadSchema.safeParse(event.payload);
      if (parsed.success) rows.push({ kind: parsed.data.kind, near: parsed.data.near ?? [] });
    }
    remaining = page.remainingEventCount;
  } while (remaining > 0);
  return rows;
}

const ACTOR_PARTS: Record<Params["scene"], (context: ScenarioContext, roles: HandOverRoles) => Promise<void>> = {
  retaliation: actRetaliation,
  pvp_off: actPvpOff,
  misattributed: actMisattributed,
};

const TARGET_JUDGES: Record<Params["scene"], (watch: PlayerHitTimeline) => string[]> = {
  retaliation: judgeRetaliation,
  pvp_off: judgeTargetUnhurt,
  misattributed: judgeTargetUnhurt,
};

/** The target's part: record until the actor marks done (or the watch's bound), then judge what it saw. */
async function watchActorAsTarget(context: ScenarioContext, params: Params, roles: HandOverRoles): Promise<ClientCompletion> {
  const recorder = recordTarget(context.bot, roles.giver);
  try {
    await awaitServer(context, params.watch_ticks, "waiting for the actor's done mark", () => recorder.timeline.marks.has(DONE));
    const problems = TARGET_JUDGES[params.scene](recorder.timeline);
    return problems.length === 0
      ? { status: "succeeded", detail: `${params.scene}: the target saw what the scene expects` }
      : { status: "failed", detail: problems.join("; ") };
  } finally {
    recorder.dispose();
  }
}

export const run: ScenarioRun = async (context) => {
  const params = paramsSchema.parse(context.scenario.params);
  const roles = handOverRolesOf(context, { giver: params.actor, receiver: params.target });
  if (roles.isGiver) {
    await ACTOR_PARTS[params.scene](context, roles);
    return { status: "succeeded", detail: `${params.scene}: the actor ran its part` };
  }
  return watchActorAsTarget(context, params, roles);
};
