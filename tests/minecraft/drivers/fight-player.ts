// The fight_player scenarios (plan 2026-12-05-pvp-by-relationship-w1 T6a). The actor is the bot: it runs fight_player (and
// call_off_fight) and the scenario's goal reads its result. The target is a player client that idles and waits for the actor's
// witnesses, a `tellraw` only it can read, so it stays connected until the fight is over. Every wait is paced by server ticks.
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { TARGET_FARTHER_THAN_MIN_BLOCKS, callOffFightResultSchema, fightPlayerResultSchema } from "../../../src/actions/fight-player/contract.ts";
import { readRecentEventsResultSchema, type ReadRecentEventsResult } from "../../../src/actions/read-recent-events/contract.ts";
import type { FightOutcome, StopWhenField } from "../../../src/bot-data/fight-vocabulary.ts";
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";
import { entityHealth } from "../../../src/world/end-fight.ts";
import { STALE_AGE_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import type { ScenarioCall, ScenarioContext, ScenarioRun } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS, waitServerTicks } from "./server-ticks.ts";
import { pollWithinServerTicks } from "./toss-trace.ts";

/** The places in the scenario's `players` list: the bot, and the player it fights. */
const places = { actor: z.number().int().nonnegative(), target: z.number().int().nonnegative() };

/** The fight's `stop_when.target_farther_than`, in the contract's range. */
const fartherThan = z.number().min(TARGET_FARTHER_THAN_MIN_BLOCKS).max(64);

const stopOnDistanceSchema = z.strictObject({
  scenario: z.literal("stop_on_distance"),
  ...places,
  target_farther_than: fartherThan,
  /** How far the target is teleported after the first confirmed hit: beyond the stop, so the stop holds at once. */
  teleport_blocks: z.number().positive(),
  /** The most the bot may close on the target between the teleport and the result, in blocks (measured over the runs, S2). */
  max_travel_blocks: z.number().nonnegative(),
}).refine((params) => params.teleport_blocks > params.target_farther_than, { message: "the teleport must land beyond the distance stop" });

const stopOnHitsSchema = z.strictObject({
  scenario: z.literal("stop_on_hits"),
  ...places,
  hits_landed: z.number().int().min(1),
  /** A distance stop beside the hits: the fight's own knockback must not trip it. */
  target_farther_than: fartherThan.optional(),
});

const callOffNoHitBackSchema = z.strictObject({
  scenario: z.literal("call_off_no_hit_back"),
  ...places,
  /** The server ticks the quiet window lasts after the damage the target's player does to the bot. */
  quiet_ticks: z.number().int().positive(),
});

export const fightScenarioSchema = z.union([stopOnDistanceSchema, stopOnHitsSchema, callOffNoHitBackSchema]);
export type FightScenario = z.output<typeof fightScenarioSchema>;
type StopOnDistance = z.output<typeof stopOnDistanceSchema>;
type StopOnHits = z.output<typeof stopOnHitsSchema>;
type CallOffNoHitBack = z.output<typeof callOffNoHitBackSchema>;

type Vec = readonly [number, number, number];

/** The target's teleport spot: `blocks` east of the bot's feet, at the same height and on the same line. */
export function teleportSpot(botFeet: Vec, blocks: number): Vec {
  return [botFeet[0] + blocks, botFeet[1], botFeet[2]];
}

/** How many blocks a move from `from` to `to` closes on `target` (the horizontal distance; negative when it opens it). */
export function closingTowardTarget(from: Vec, to: Vec, target: Vec): number {
  const dx = target[0] - from[0];
  const dz = target[2] - from[2];
  const length = Math.hypot(dx, dz);
  if (length === 0) return 0;
  return ((to[0] - from[0]) * dx + (to[2] - from[2]) * dz) / length;
}

/** The problem of a close beyond the scenario's bound, in words; none when the bot stayed within it (or moved away). */
export function travelProblemsOf(travel: number, maximum: number, target: string): string[] {
  return travel > maximum ? [`the bot closed ${travel.toFixed(2)} blocks on ${target}, more than ${maximum}`] : [];
}

/** What the quiet window of a call-off saw: a swing of the bot at this client, or the target's own health moving; null when neither. */
export function quietWindowVerdict(window: { swings: number; healthBefore: number | undefined; healthAfter: number | undefined }): string | null {
  if (window.swings > 0) return `${window.swings} swing${window.swings === 1 ? "" : "s"} of the bot reached this client in the quiet window`;
  if (window.healthBefore !== window.healthAfter) return `health ${window.healthBefore} became ${window.healthAfter} in the quiet window`;
  return null;
}

/** What the actor tells the target in private (a `tellraw` only the target reads): the fight is over, or the quiet window opens and closes. */
const WITNESS = { fightOver: "pvp-fight-over", quietStart: "pvp-quiet-start", quietEnd: "pvp-quiet-end" } as const;
/** Server ticks the actor waits for the target to load with its health visible, and for the first confirmed hit. */
const LOAD_BUDGET_TICKS = 400;
const HIT_BUDGET_TICKS = 600;
/** Server ticks the target waits for the actor's next witness: far longer than the actor's whole scenario. */
const WITNESS_BUDGET_TICKS = 2400;
/** The damage the target's player does to the bot in the call-off scenario: a stone sword's worth, from the bot's own health. */
const CALL_OFF_DAMAGE = 2;
/** A stone sword's damage on an unarmored player at full swing strength (contract check `player-hits-seen`). */
const STONE_SWORD_DAMAGE = 5;

interface Names {
  readonly actor: string;
  readonly target: string;
}

/** The actor and the target's names in this run (a lane renames the players, so the YAML names their places). */
function namesOf(context: ScenarioContext, scenario: FightScenario): Names {
  return { actor: nameAt(context, scenario.actor), target: nameAt(context, scenario.target) };
}

function nameAt(context: ScenarioContext, place: number): string {
  const name = context.scenario.players[place]?.name;
  if (name === undefined) throw new Error(`params name player ${place}, but the scenario declares ${context.scenario.players.length}`);
  return name;
}

export const run: ScenarioRun = async (context) => {
  const scenario = fightScenarioSchema.parse(context.scenario.params);
  if (context.username === undefined) throw new Error("The client host gave this driver no username.");
  const names = namesOf(context, scenario);
  if (context.username === names.actor) return fightAsActor(context, scenario, names);
  if (context.username === names.target) return awaitAsTarget(context, scenario, names);
  throw new Error(`${context.username} is neither ${names.actor} nor ${names.target}`);
};

/** The target's part: idle while the fight runs (the witnesses), or watch the quiet window of a call-off. */
async function awaitAsTarget(context: ScenarioContext, scenario: FightScenario, names: Names): Promise<ClientCompletion> {
  if (scenario.scenario === "call_off_no_hit_back") return watchQuietWindow(context, names);
  const heard = await awaitWitness(context, [WITNESS.fightOver]);
  return heard !== undefined
    ? { status: "succeeded", detail: `${names.actor} ended the fight` }
    : { status: "failed", detail: `${names.actor} never said the fight was over` };
}

/** The actor's part: wait for the target, run the scenario's fight, and always tell the target when the fight is over. */
async function fightAsActor(context: ScenarioContext, scenario: FightScenario, names: Names): Promise<ClientCompletion> {
  try {
    const loaded = await pollWithinServerTicks(context.bot, LOAD_BUDGET_TICKS, 1, async () => (healthOfPlayer(context.bot, names.target) !== undefined ? true : undefined));
    if ("ended" in loaded) return { status: "failed", detail: `${names.target} did not load near the bot with its health visible (${loaded.ended})` };
    if (scenario.scenario === "stop_on_distance") return await stopOnDistance(context, scenario, names);
    if (scenario.scenario === "stop_on_hits") return await stopOnHits(context, scenario, names);
    return await callOffNoHitBack(context, scenario, names);
  } finally {
    tellTarget(context, names.target, WITNESS.fightOver);
  }
}

/** Stops when the target is farther than the scenario's distance: first a confirmed hit, then the teleport away, then the result. */
async function stopOnDistance(context: ScenarioContext, scenario: StopOnDistance, names: Names): Promise<ClientCompletion> {
  const { fight, hit } = await startFightAfterHit(context, names, { target_farther_than: scenario.target_farther_than });
  if (!hit) return verdict(await fight, [`no hit was confirmed before the fight ended`]);
  const from = positionOf(context.bot);
  const spot = teleportSpot(from, scenario.teleport_blocks);
  context.bot.chat(`/tp ${names.target} ${spot.join(" ")}`);
  const output = await fight;
  const travel = closingTowardTarget(from, positionOf(context.bot), spot);
  const travelProblems = travelProblemsOf(travel, scenario.max_travel_blocks, names.target);
  const problems = [...fightProblems(output, { outcome: "goal_met", met: "target_farther_than", marked: true }), ...travelProblems];
  return verdict(output, problems, `the bot closed ${travel.toFixed(2)} blocks on ${names.target} after the teleport`);
}

/** Stops after the scenario's hits: the server's confirmed count, read in the result, with the health those hits leave the target. */
async function stopOnHits(context: ScenarioContext, scenario: StopOnHits, names: Names): Promise<ClientCompletion> {
  const distance = scenario.target_farther_than === undefined ? {} : { target_farther_than: scenario.target_farther_than };
  // every stop_on_hits scenario arms the bot with a stone sword and turns natural regeneration off, so the loss stays
  const targetHealth = visibleHealthOf(context.bot, names.target) - scenario.hits_landed * STONE_SWORD_DAMAGE;
  const pushes = measurePushes(context.bot, names.target);
  let output: ScenarioCall;
  try {
    output = await context.call("fight_player", { player: names.target, stop_when: { hits_landed: scenario.hits_landed, ...distance } });
  } finally {
    pushes.stop();
  }
  const problems = fightProblems(output, { outcome: "goal_met", met: "hits_landed", hitsLanded: scenario.hits_landed, marked: true, targetHealth });
  return verdict(output, problems, `expected target health ${targetHealth}; ${pushes.note()}`);
}

/**
 * A measure only (no wait and no bound reads it, S1): the time between the server's damage events on the target, and the farthest
 * the target was seen from where each hit found it. The fight's walk-up numbers rest on these two (`fight-watch.ts`).
 */
function measurePushes(bot: Bot, target: string): { note(): string; stop(): void } {
  const entity = bot.players[target]?.entity;
  const hits: { readonly at: number; readonly from: Entity["position"]; farthest: number }[] = [];
  const onDamage = (packet: { readonly entityId: number }) => {
    if (entity && packet.entityId === entity.id) hits.push({ at: monotonicNow(), from: entity.position.clone(), farthest: 0 });
  };
  const onMoved = (moved: Entity) => {
    const last = hits.at(-1);
    if (last && moved.id === entity?.id) last.farthest = Math.max(last.farthest, moved.position.distanceTo(last.from));
  };
  bot._client.on("damage_event", onDamage);
  bot.on("entityMoved", onMoved);
  return {
    note() {
      const gaps = hits.slice(1).map((hit, index) => Math.round(hit.at - hits[index]!.at));
      return `hit gaps ms ${gaps.join(", ")}; pushes blocks ${hits.map((hit) => hit.farthest.toFixed(2)).join(", ")}`;
    },
    stop() {
      bot._client.removeListener("damage_event", onDamage);
      bot.off("entityMoved", onMoved);
    },
  };
}

/** A call-off after the first hit, then the target's player hits the bot: the bot must not swing back during the quiet window. */
async function callOffNoHitBack(context: ScenarioContext, scenario: CallOffNoHitBack, names: Names): Promise<ClientCompletion> {
  const { fight, hit } = await startFightAfterHit(context, names, undefined);
  if (!hit) return verdict(await fight, ["no hit was confirmed before the fight ended"]);
  const calledOff = await context.call("call_off_fight", { player: names.target });
  const parsedOff = callOffFightResultSchema.safeParse(calledOff.result);
  const offProblems = parsedOff.success && parsedOff.data.wasMarked && parsedOff.data.fightEnded ? [] : [`call_off_fight did not end the fight: ${calledOff.summary}`];
  const output = await fight;
  const problems = [...offProblems, ...fightProblems(output, { outcome: "called_off", marked: false })];
  const before = (await readEventPage(context)).readThroughEventId;
  tellTarget(context, names.target, WITNESS.quietStart);
  context.bot.chat(`/damage ${names.actor} ${CALL_OFF_DAMAGE} minecraft:player_attack by ${names.target}`);
  const waited = await waitServerTicks(context.bot, scenario.quiet_ticks);
  tellTarget(context, names.target, WITNESS.quietEnd);
  if (waited === "stalled") problems.push("the server's clock stood still in the quiet window");
  const rows = hurtRowsSince(await readEventPage(context), before, names.target);
  if (rows.length !== 1) problems.push(`expected one hurt_by row from ${names.target} after the call-off, got ${rows.length}`);
  return verdict(output, problems);
}

/** The target's watch: no swing of the bot reaches its client and its health holds through the quiet window. */
async function watchQuietWindow(context: ScenarioContext, names: Names): Promise<ClientCompletion> {
  // The swing listener is on from the start: the swings before the window (the fight's own) are counted apart, as the control
  // that this client sees the bot's swings at all.
  let open = false;
  let fightSwings = 0;
  let quietSwings = 0;
  const onSwing = (entity: Entity) => {
    if (entity.id !== context.bot.players[names.actor]?.entity?.id) return;
    if (open) quietSwings += 1;
    else fightSwings += 1;
  };
  context.bot.on("entitySwingArm", onSwing);
  let healthBefore: number | undefined;
  let closed: string | undefined;
  try {
    // The fight may end before the window opens (a refused or failed call-off): then the fight-over witness comes first.
    const opened = await awaitWitness(context, [WITNESS.quietStart, WITNESS.fightOver]);
    if (opened !== WITNESS.quietStart) return { status: "failed", detail: `${names.actor} ended the fight before the quiet window opened` };
    open = true;
    healthBefore = context.bot.health;
    // The actor's fight-over word also ends the wait: a throw in the window then reads as the actor's failure, not a timeout here.
    closed = await awaitWitness(context, [WITNESS.quietEnd, WITNESS.fightOver]);
  } finally {
    context.bot.off("entitySwingArm", onSwing);
  }
  if (closed === undefined) return { status: "failed", detail: `${names.actor} never closed the quiet window` };
  if (closed !== WITNESS.quietEnd) return { status: "failed", detail: `${names.actor} ended the fight before the quiet window closed` };
  // The control: a fight in which this client saw no swing of the bot proves nothing about the quiet window's silence.
  if (fightSwings === 0) {
    return { status: "failed", detail: `No swing of ${names.actor} reached ${names.target}'s client during the fight, so the quiet window cannot show one` };
  }
  const problem = quietWindowVerdict({ swings: quietSwings, healthBefore, healthAfter: context.bot.health });
  return problem === null
    ? { status: "succeeded", detail: `No swing of ${names.actor} in the quiet window (${fightSwings} swings of it seen during the fight, the control) and no health change of ${names.target}.` }
    : { status: "failed", detail: `${problem} (${fightSwings} swings of it seen during the fight)` };
}

/**
 * Starts the fight and waits (in server ticks) for its first confirmed hit or its end. Without a hit the fight is called off, so
 * the caller never waits on a fight that runs on; `fight` is the pending result either way.
 */
async function startFightAfterHit(context: ScenarioContext, names: Names, stopWhen: Record<string, number> | undefined): Promise<{ fight: Promise<ScenarioCall>; hit: boolean }> {
  const startHealth = visibleHealthOf(context.bot, names.target);
  let ended = false;
  const request = stopWhen === undefined ? { player: names.target } : { player: names.target, stop_when: stopWhen };
  const fight = context.call("fight_player", request).finally(() => void (ended = true));
  // A rejected fight is read when it is awaited; this handler only keeps the rejection from being unhandled while the hit is waited for.
  fight.catch(() => undefined);
  await pollWithinServerTicks(context.bot, HIT_BUDGET_TICKS, 1, async () => (ended || hitLanded(context.bot, names.target, startHealth) ? true : undefined));
  const hit = hitLanded(context.bot, names.target, startHealth);
  if (!hit && !ended) await context.call("call_off_fight", { player: names.target });
  return { fight, hit };
}

function healthOfPlayer(bot: Bot, username: string): number | undefined {
  const entity = bot.players[username]?.entity;
  return entity ? (entityHealth(bot, entity) ?? undefined) : undefined;
}

/** The player's health as a fight starts; throws when the bot cannot see it. */
function visibleHealthOf(bot: Bot, username: string): number {
  const health = healthOfPlayer(bot, username);
  if (health === undefined) throw new Error(`${username}'s health is not visible to the bot`);
  return health;
}

function hitLanded(bot: Bot, username: string, startHealth: number): boolean {
  const health = healthOfPlayer(bot, username);
  return health !== undefined && health < startHealth;
}

function positionOf(bot: Bot): Vec {
  const { x, y, z } = bot.entity.position;
  return [x, y, z];
}

function tellTarget(context: ScenarioContext, target: string, word: string): void {
  context.bot.chat(`/tellraw ${target} ${JSON.stringify({ text: word })}`);
}

/**
 * Waits (in server ticks, bounded when the clock stops) for a chat line holding one of `words`: the first one heard, or undefined
 * when the budget ends first.
 */
async function awaitWitness(context: ScenarioContext, words: readonly string[]): Promise<string | undefined> {
  let heard: string | undefined;
  const onMessage = (message: string) => {
    heard ??= words.find((word) => message.includes(word));
  };
  context.bot.on("messagestr", onMessage);
  try {
    await waitForWorldAge(context.bot, WITNESS_BUDGET_TICKS + STALE_AGE_TICKS, {
      wallMs: Number.POSITIVE_INFINITY,
      stallMs: DRIVER_CLOCK_STOPPED_MS,
      signal: context.signal,
      until: () => heard !== undefined,
    });
    return heard;
  } finally {
    context.bot.off("messagestr", onMessage);
  }
}

async function readEventPage(context: ScenarioContext) {
  return readRecentEventsResultSchema.parse((await context.call("read_recent_events", { limit: 100 })).result);
}

/** The `hurt_by` rows a player made after the event id `after`. */
function hurtRowsSince(page: ReadRecentEventsResult, after: number, attacker: string) {
  return page.events.filter((event) => event.type === "hurt_by" && event.eventId > after && event.payload.attacker === attacker);
}

/** The result's problems against what the scenario expects: the end, the stop field that held, the hits, the target's health and the mark. */
function fightProblems(output: ScenarioCall, want: { outcome: FightOutcome; met?: StopWhenField; hitsLanded?: number; targetHealth?: number; marked: boolean }): string[] {
  const parsed = fightPlayerResultSchema.safeParse(output.result);
  if (!parsed.success || parsed.data.fight === null) return [`no fight began: ${output.summary}`];
  const { fight } = parsed.data;
  const problems: string[] = [];
  if (fight.outcome !== want.outcome) problems.push(`expected ${want.outcome}, got ${fight.outcome}`);
  if (want.met !== undefined && fight.met !== want.met) problems.push(`expected met ${want.met}, got ${fight.met}`);
  if (want.hitsLanded !== undefined && fight.hitsLanded !== want.hitsLanded) problems.push(`expected ${want.hitsLanded} hits landed, got ${fight.hitsLanded}`);
  if (want.targetHealth !== undefined && fight.targetHealth !== want.targetHealth) problems.push(`expected target health ${want.targetHealth}, got ${fight.targetHealth}`);
  if (fight.marked !== want.marked) problems.push(`expected marked ${want.marked}, got ${fight.marked}`);
  if (fight.targetHealth === null) problems.push(`${fight.target}'s health was never seen`);
  else if (fight.targetHealth <= 0) problems.push(`${fight.target} is dead (health ${fight.targetHealth})`);
  return problems;
}

/** The scenario's answer: passed when no problem was found; the detail carries the fight's own summary and any `note` (a measure). */
function verdict(output: ScenarioCall, problems: string[], note?: string): ClientCompletion {
  const measure = note === undefined ? "" : `${note}; `;
  return problems.length === 0
    ? { status: "succeeded", detail: `${measure}${output.summary}` }
    : { status: "failed", detail: `${problems.join("; ")}; ${measure}${output.summary}` };
}
