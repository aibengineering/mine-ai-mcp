// Measures the first kept evade of a flight from mobs. It records what the evade did and judges only that it happened:
// the scenes of `scenarios/measure/evade/` are one batch that tells apart the number of mobs, the place, the swings
// while retreating (policy `melee`) and the shape of the path (plan 2026-12-11-l5-hurt-no-food-a4, report
// `reports/2026-12-12-l5-evade-timeout-analysis.md` section 6). A death is a result, not a failure.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import type { Bot } from "mineflayer";
import { z } from "zod";
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";
import { SERVER_ANSWER_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { observeDeaths } from "./deaths.ts";
import { flightEvents, setFlightPolicy, waitForNavigationStart } from "./evade-flight-policy.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

/** Resistance level 4 (amplifier 3): damage falls to a fifth, so a mob's hits do not end the measured evade by a death. */
const RESISTANCE_AMPLIFIER = 3;
/** The longest the first evade may take to appear and end: the evade's own budget is 300 ticks, plus the mob's approach. */
const MAX_WAIT_TICKS = 900;
/** One poll of the event stream per this many server ticks. */
const POLL_TICKS = 20;
/** The path is sampled every second client tick (10 Hz). */
const SAMPLE_EVERY_TICKS = 2;
/** The sample nearest the evade's start or end position must be this close to count as that moment. */
const MATCH_BLOCKS = 1.5;

export function measureParams(arena: ArenaFrame) {
  return z.strictObject({ mob: z.string().regex(/^[a-z_]+$/u), place: z.enum(["open", "tunnel", "stepped"]), melee: z.boolean(),
    health: z.number().int().min(1).max(19), mobSpeed: z.number().positive().max(1).optional(), target: arenaPoint(arena), spawns: z.array(arenaPoint(arena)).min(1).max(6) });
}

const point = z.object({ x: z.number(), y: z.number(), z: z.number() });
const receiptSchema = z.object({ response: z.literal("evade"), outcome: z.string(), reason: z.string().optional(),
  healthBefore: z.number().optional(), healthAfter: z.number().optional(),
  elapsedTicks: z.number().nullable().optional(), elapsedMs: z.number().optional(), goalRefreshes: z.number().optional(),
  attacks: z.number().optional(), knocks: z.number().optional(), startPosition: point.optional(), finalPosition: point.optional(),
  ends: z.array(z.object({ id: z.number(), name: z.string(), distance: z.number(), firstDistance: z.number().optional(),
    gained: z.number().optional(), advancing: z.boolean().nullable().optional(), basis: z.string().nullable() })).optional() });
export type EvadeMeasureReceipt = z.output<typeof receiptSchema>;

/** Every evade receipt in the order the event stream gives it; a cancelled one followed by a footing recovery is skipped, as `flightEvidence` does. */
export function evadeReceipts(events: readonly unknown[]): { readonly receipt: EvadeMeasureReceipt; readonly skip: boolean }[] {
  const eventSchema = z.object({ type: z.literal("survival_outcome"), payload: z.object({ source: z.string(),
    evidence: z.object({ outcome: z.unknown() }) }) });
  const outcomes = events.flatMap((event) => { const parsed = eventSchema.safeParse(event); return parsed.success ? [parsed.data] : []; });
  return outcomes.flatMap((event, index) => {
    if (event.payload.source !== "hostile_reflex") return [];
    const parsed = receiptSchema.safeParse(event.payload.evidence.outcome);
    return parsed.success ? [{ receipt: parsed.data, skip: parsed.data.outcome === "cancelled" &&
      outcomes[index + 1]?.payload.source === "recover_footing" }] : [];
  });
}

export interface PathSample {
  /** Client tick index since the summons began. */
  readonly n: number;
  /** Monotonic wall ms since the first sample (a record, never a clock the run waits on). */
  readonly ms: number;
  /** The cached world age at the sample (it moves once a second). */
  readonly age: number | null;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Each loaded mob of the measured species: `[entity id, x, y, z]`. */
  readonly mobs: readonly (readonly [number, number, number, number])[];
}

export interface PathMetrics {
  readonly samples: number;
  readonly spanMs: number;
  /** Length of the polyline of the sampled positions, blocks (3-D). */
  readonly pathLength: number;
  /** Straight-line distance between the evade's first and last sample. */
  readonly displacement: number;
  /** `displacement / pathLength`: 1 is a straight route. */
  readonly straightness: number;
  /** Height gained (negative: lost) and the span of heights between the first and last sample. */
  readonly rise: number;
  readonly heightSpan: number;
  /** The nearest mob's distance over the window: smallest, and at the last sample. */
  readonly nearestMin: number | null;
  readonly nearestEnd: number | null;
  /** Samples with a mob within 2 blocks (the mob is in reach). */
  readonly inReach: number;
}

const dist = (a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/**
 * The sampled path between the evade's start and final positions (the receipt's own): from the first sample within
 * `MATCH_BLOCKS` of the start to the nearest later sample to the final position. Null when the start is never sampled.
 */
export function pathMetrics(samples: readonly PathSample[], start: { x: number; y: number; z: number } | undefined,
  end: { x: number; y: number; z: number } | undefined): { readonly from: number; readonly to: number; readonly metrics: PathMetrics } | null {
  if (!start || !end) return null;
  const from = samples.findIndex((sample) => dist(sample, start) <= MATCH_BLOCKS);
  if (from < 0) return null;
  let to = from;
  for (let i = from; i < samples.length; i++) if (dist(samples[i]!, end) < dist(samples[to]!, end)) to = i;
  const window = samples.slice(from, to + 1);
  let pathLength = 0;
  for (let i = 1; i < window.length; i++) pathLength += dist(window[i - 1]!, window[i]!);
  const first = window[0]!;
  const last = window.at(-1)!;
  const displacement = dist(first, last);
  const nearest = (sample: PathSample) => sample.mobs.length === 0 ? null : Math.min(...sample.mobs.map(([, x, y, z]) => dist(sample, { x, y, z })));
  const nearestAll = window.map(nearest).filter((value): value is number => value !== null);
  const heights = window.map((sample) => sample.y);
  return { from, to, metrics: { samples: window.length, spanMs: last.ms - first.ms, pathLength, displacement,
    straightness: pathLength > 0 ? displacement / pathLength : 1, rise: last.y - first.y, heightSpan: Math.max(...heights) - Math.min(...heights),
    nearestMin: nearestAll.length ? Math.min(...nearestAll) : null, nearestEnd: nearest(last),
    inReach: nearestAll.filter((value) => value <= 2).length } };
}

const round = (value: number) => Math.round(value * 10) / 10;

async function waitUntil(context: ScenarioContext, until: () => boolean, what: string): Promise<void> {
  const result = await waitForWorldAge(context.bot, SERVER_ANSWER_TICKS, { wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS, signal: context.signal, until });
  if (result !== "until") throw new Error(`${what}: ${result}`);
}

/** An effect on the actor, read back before any mob exists: resistance keeps it alive through the measured evade. */
async function giveEffect(context: ScenarioContext, name: string, amplifier: number): Promise<void> {
  const { bot } = context;
  bot.chat(`/effect give ${bot.username} minecraft:${name} 180 ${amplifier} true`);
  await waitUntil(context, () => Object.values(bot.entity.effects).some((effect) =>
    bot.registry.effects[effect.id]?.name?.toLowerCase() === name && effect.amplifier === amplifier), `${name} effect`);
}

function observePath(bot: Bot, mob: string, samples: PathSample[], startedAtMs: () => number) {
  let n = 0;
  let first: number | null = null;
  const onTick = () => {
    n++;
    if (n % SAMPLE_EVERY_TICKS !== 0) return;
    const now = startedAtMs();
    first ??= now;
    const { x, y, z } = bot.entity.position;
    const mobs = Object.values(bot.entities).filter((entity) => entity.name === mob && entity.isValid && entity.position.distanceTo(bot.entity.position) < 100)
      .map((entity) => [entity.id, round(entity.position.x), round(entity.position.y), round(entity.position.z)] as const);
    samples.push({ n, ms: Math.round(now - first), age: typeof bot.time.age === "number" ? bot.time.age : null, x: round(x), y: round(y), z: round(z), mobs });
  };
  bot.on("physicsTick", onTick);
  return { dispose: () => { bot.off("physicsTick", onTick); } };
}

/** Start the order, summon the mobs behind the actor, wait for the first kept evade receipt and record it with the path. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = measureParams(context.arena).parse(context.scenario.params);
  const { bot, signal } = context;
  // Hurt on purpose: a healthy bot with melee on fights a zombie and never evades (probe 2026-12-12: 5 of 5 melee-on cells, no evade),
  // so the evade's trigger is the same "hurt" in both arms. A declared 20 would wait for a health update the server never sends.
  assert.equal(bot.health, params.health, "the actor starts at the scene's health");
  const healthStart = bot.health;
  await giveEffect(context, "resistance", RESISTANCE_AMPLIFIER);
  // A mob that stays in reach is what makes a swing possible: on a route the actor outruns (the first batch, 5.5 blocks a second
  // against a zombie's about 4) no mob reaches it. A slowness effect on the actor did not slow the client's bot (batch 2026-12-12:
  // 5.5 blocks a second in every slowed cell), so a scene that needs contact makes the mobs faster instead (`mobSpeed`).
  const attributes = params.mobSpeed === undefined ? "" : `,attributes:[{id:"minecraft:movement_speed",base:${params.mobSpeed}}]`;
  // Melee off and bow off together: the decision then evades from any contact, and the retreat swings (`defendWhileRetreating`) stop.
  // Melee on keeps bow off too, so the two arms differ in the swings only.
  await setFlightPolicy(context, { melee: params.melee, bow: false });
  const deaths = observeDeaths(bot);
  const samples: PathSample[] = [];
  const path = observePath(bot, params.mob, samples, monotonicNow);
  try {
    const [x, y, z] = params.target;
    const start = bot.entity.position.clone();
    let ended = false;
    const order = context.call("navigate", { x, y, z, range: 2 });
    void order.then(() => { ended = true; }, () => { ended = true; });
    await waitForNavigationStart(bot, start, () => ended);
    for (const spawn of params.spawns) bot.chat(`/summon minecraft:${params.mob} ${spawn.join(" ")} {PersistenceRequired:1b${attributes}}`);
    let kept: ReturnType<typeof evadeReceipts>[number] | undefined;
    let all = evadeReceipts(await flightEvents(context));
    for (let waited = 0; waited <= MAX_WAIT_TICKS; waited += POLL_TICKS) {
      kept = all.find((entry) => !entry.skip);
      if (kept || ended) break;
      const paced = await waitForWorldAge(bot, POLL_TICKS, { wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS, signal });
      if (paced !== "moved") throw new Error(`evade wait: ${paced}`);
      all = evadeReceipts(await flightEvents(context));
    }
    const receipt = kept?.receipt;
    const base = { mob: params.mob, place: params.place, melee: params.melee, count: params.spawns.length, healthStart,
      resistanceAmplifier: RESISTANCE_AMPLIFIER, mobSpeed: params.mobSpeed ?? null, deaths: deaths.deaths.length, orderEnded: ended, evades: all.length };
    if (!receipt) return { status: "failed", detail: JSON.stringify({ ...base, reason: "not exercised: no evade receipt" }) };
    const found = pathMetrics(samples, receipt.startPosition, receipt.finalPosition);
    const window = found ? samples.slice(found.from, found.to + 1) : [];
    const evade = { outcome: receipt.outcome, reason: receipt.reason, healthBefore: receipt.healthBefore, healthAfter: receipt.healthAfter,
      elapsedTicks: receipt.elapsedTicks, elapsedMs: receipt.elapsedMs, goalRefreshes: receipt.goalRefreshes, attacks: receipt.attacks,
      knocks: receipt.knocks, startPosition: receipt.startPosition, finalPosition: receipt.finalPosition, ends: receipt.ends };
    return { status: "succeeded", detail: JSON.stringify({ ...base, evade, path: found?.metrics ?? null,
      window: window.map((sample) => [sample.n, sample.ms, sample.age, sample.x, sample.y, sample.z, sample.mobs]) }) };
  } finally { path.dispose(); deaths.dispose(); }
}
