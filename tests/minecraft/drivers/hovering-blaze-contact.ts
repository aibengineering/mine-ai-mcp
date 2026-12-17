// A blaze held above melee reach: the admitted hunt must kill its own probe and hand off safely.
import { z } from "zod";
import { Vec3 } from "vec3";
import type { Entity } from "prismarine-entity";
import type { ClientCompletion } from "mine-labs/client";
import { viewStatusResultSchema } from "@aibengineering/mine-ai-mcp";
import { huntMobResultSchema } from "../../../src/actions/hunt-mob/contract.ts";
import { registryNameSchema } from "../../../src/actions/registry-name.ts";
import { survivalStatusSchema } from "../../../src/survival/evidence/contract.ts";
import { MS_PER_ON_TIME_TICK } from "../../../src/world/world-age.ts";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Server ticks the probe blaze may take to appear after its summon (a time packet's margin and the spawn packet). */
const APPEAR_TICKS = 200;
/** The probe is found at its summon within this many blocks of the summon point (`params.blaze`), not of the bot. */
const SUMMON_NEAR_BLOCKS = 8;
/** The hunt walks the bot off during its hold (up to 13 blocks in a trial, unverified): the probe is tracked to this driver's 32-block bound (the hunt has no search radius: `hunt-mob.ts:359`). */
const TRACK_BLOCKS = 32;
/** Server ticks asked for each one-block descent step after the release (waitServerTicks pads it to a 40-tick age threshold; the wait can end earlier on settle or a probe ending). */
const DESCENT_STEP_TICKS = 5;
/** A probe above the bot's feet by more than this is held above the bot, not on its level (the fixture's blaze hovers 5 above). */
const ABOVE_BLOCKS = 3;
const ACTION = "collect_mob_drop";

type Parameters = { blaze: [number, number, number]; mob_name: string; drop_name: string; count: number; heldTicks: number; settleTicks: number };
type Outcome = { output: ScenarioCall; error?: never } | { error: string; output?: never };

/** Read action and survival independently; an absent envelope is not evidence of an idle body. */
async function statusOf(context: ScenarioContext, owner: string | null): Promise<{ ok: boolean; detail: unknown }> {
  try {
    const answer = await context.call("view_status", {});
    const result = viewStatusResultSchema.safeParse(answer.result);
    const survival = survivalStatusSchema.safeParse(answer.survival);
    const action = result.success && result.data.status === "succeeded" ? result.data.situation.activity.activeAction : undefined;
    const ok = result.success && result.data.status === "succeeded" && survival.success &&
      (owner === null ? action === null : action?.action === owner) && survival.data.owner.current === owner &&
      survival.data.owner.reserved === null && (owner !== null || survival.data.vitals.health > 0);
    return { ok, detail: { result: answer.result, survival: answer.survival } };
  } catch (error) { return { ok: false, detail: String(error) }; }
}

/** Attach the result handler immediately, including synchronous refusals and rejections. */
function startHunt(context: ScenarioContext, params: Parameters) {
  let settled = false;
  const input = arenaActionInput({ mob_name: params.mob_name, drop_name: params.drop_name, count: params.count,
    observe_for_ms: APPEAR_TICKS * MS_PER_ON_TIME_TICK }, context.arena);
  let call: Promise<ScenarioCall>;
  try { call = context.call(ACTION, input); } catch (error) { call = Promise.reject(error); }
  const outcome: Promise<Outcome> = call.then(
    output => { settled = true; return { output }; }, error => { settled = true; return { error: String(error) }; });
  return { outcome, settled: () => settled };
}

/** Collect new local identities and keep the selected identity's death and removal separate. */
function watchProbe(context: ScenarioContext, params: Parameters) {
  const { bot } = context;
  const baselineIds = new Set(Object.values(bot.entities).map(entity => entity.id));
  const baselineUuids = new Set(Object.values(bot.entities).map(entity => entity.uuid).filter(Boolean));
  const candidates: Entity[] = [];
  const species = bot.registry.entitiesByName[registryNameSchema.parse(params.mob_name)]?.name;
  const point = new Vec3(...params.blaze);
  const deadIds = new Set<string>(), goneIds = new Set<string>();
  let probe: Entity | undefined, dead = false, gone = false;
  const spawn = (entity: Entity) => {
    if (entity.name === species && !baselineIds.has(entity.id) && !baselineUuids.has(entity.uuid) &&
        entity.position.distanceTo(point) < SUMMON_NEAR_BLOCKS) candidates.push(entity);
  };
  const matches = (entity: Entity) => probe !== undefined && entity.id === probe.id && entity.uuid === probe.uuid;
  const key = (entity: Entity) => `${entity.id}:${entity.uuid}`;
  const onDead = (entity: Entity) => { deadIds.add(key(entity)); if (matches(entity)) dead = true; };
  const onGone = (entity: Entity) => { goneIds.add(key(entity)); if (matches(entity)) gone = true; };
  bot.on("entitySpawn", spawn); bot.on("entityDead", onDead); bot.on("entityGone", onGone);
  return {
    candidates, bind: () => {
      if (candidates.length === 1 && candidates[0]?.isValid && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(candidates[0].uuid ?? "")) probe = candidates[0];
      if (probe) { dead = deadIds.has(key(probe)); gone = goneIds.has(key(probe)); }
      return probe;
    },
    dead: () => dead, ended: () => dead || gone || probe === undefined || bot.entities[probe.id] !== probe || !probe.isValid,
    close: () => { bot.off("entitySpawn", spawn); bot.off("entityDead", onDead); bot.off("entityGone", onGone); },
  };
}

/** Hold and lower only the admitted hunt's observed live probe. */
async function releaseProbe(context: ScenarioContext, params: Parameters, probe: Entity, watch: ReturnType<typeof watchProbe>, hunt: ReturnType<typeof startHunt>) {
  const { bot, signal } = context, startAge = bot.time.age;
  const held = await waitServerTicks(bot, params.heldTicks, { signal, until: () => watch.ended() || hunt.settled() });
  const heldTicks = bot.time.age - startAge, settledBeforeRelease = hunt.settled();
  if (watch.ended() && !hunt.settled()) await waitServerTicks(bot, params.settleTicks, { signal, until: hunt.settled });
  if (held !== "moved" || watch.ended() || settledBeforeRelease) return { heldTicks, settledBeforeRelease, status: "held", clock: held };
  if (probe.position.y <= bot.entity.position.y + ABOVE_BLOCKS || probe.position.distanceTo(bot.entity.position) >= TRACK_BLOCKS)
    return { heldTicks, settledBeforeRelease, status: "probe_left", clock: held };
  bot.chat(`/data merge entity ${probe.uuid} {NoGravity:0b}`);
  // The release alone left the NoAI blaze at its summon height in the green runs (5.1 blocks at the trial's end, unverified): the
  // driver lowers it one block per step to the bot's feet. A step is one waitServerTicks of 5 (a 40-tick age threshold with its margin; it can end earlier).
  for (let y = params.blaze[1] - 1; y >= Math.floor(bot.entity.position.y) && !hunt.settled() && !watch.ended(); y--) {
    bot.chat(`/tp ${probe.uuid} ${params.blaze[0]} ${y} ${params.blaze[2]}`);
    const step = await waitServerTicks(bot, DESCENT_STEP_TICKS, { signal, until: () => hunt.settled() || watch.ended() });
    if (step === "stalled" || step === "timeout") return { heldTicks, settledBeforeRelease, status: "descent", clock: step };
  }
  const released = await waitServerTicks(bot, params.settleTicks, { signal, until: hunt.settled });
  return { heldTicks, settledBeforeRelease, status: released === "until" ? "settled" : "pending", clock: released };
}

/** Validate the hunt evidence and the subsequent idle observation. */
async function finishHunt(context: ScenarioContext, outcome: Outcome, held: Awaited<ReturnType<typeof releaseProbe>>, probe: Entity, ownDeath: boolean): Promise<ClientCompletion> {
  if (!outcome.output) return failure({ ...held, stage: "hunt", error: outcome.error });
  const output = outcome.output, hunted = huntMobResultSchema.safeParse(output.result);
  const gained = hunted.success ? hunted.data.hunt.gained : 0, deaths = hunted.success ? hunted.data.hunt.targetDeathsObserved : 0;
  const handoff = hunted.success ? hunted.data.handoff.kind : "none", termination = hunted.success ? hunted.data.termination : "none";
  const error = output.result.status === "succeeded" ? undefined : output.result.error;
  const idle = await statusOf(context, null);
  const detail = { ...held, status: output.result.status, gained, deaths, handoff, termination, error,
    admission: ACTION, probeId: probe.id, probeUuid: probe.uuid, ownDeath, idle: idle.ok, idleDetail: idle.ok ? undefined : idle.detail };
  const approachStopped = termination === "targets_unreachable" || (error ?? "").includes("HUNT_APPROACH_STOPPED");
  return !held.settledBeforeRelease && ownDeath && deaths >= 1 && handoff === "safe" && !approachStopped && idle.ok &&
    (output.result.status === "succeeded" || output.result.status === "partial") ? { status: "succeeded", detail: JSON.stringify(detail) } : failure(detail);
}

/** Admit the real hunt before summoning, then prove identity, death and safe handoff. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = z.strictObject({ blaze: arenaPoint(context.arena), mob_name: z.string().min(1), drop_name: z.string().min(1),
    count: z.number().int().positive(), heldTicks: z.number().int().positive(), settleTicks: z.number().int().positive() }).parse(context.scenario.params);
  context.signal?.throwIfAborted();
  const hunt = startHunt(context, params);
  const admission = await statusOf(context, ACTION);
  if (!admission.ok || hunt.settled()) return failure({ stage: "admission", status: "not_admitted", admission: admission.detail,
    outcome: hunt.settled() ? await hunt.outcome : undefined });
  context.signal?.throwIfAborted();
  const watch = watchProbe(context, params);
  try {
    context.bot.chat(`/summon minecraft:${registryNameSchema.parse(params.mob_name)} ${params.blaze.join(" ")} {NoAI:1b,NoGravity:1b,PersistenceRequired:1b,Tags:["hovering_probe"]}`);
    const appeared = await waitServerTicks(context.bot, APPEAR_TICKS, { signal: context.signal, until: () => watch.candidates.length > 0 || hunt.settled() });
    const probe = watch.bind();
    if (appeared !== "until" || !probe || hunt.settled()) return failure({ stage: "appearance", status: "no_probe", clock: appeared,
      candidates: watch.candidates.map(entity => ({ id: entity.id, uuid: entity.uuid })), outcome: hunt.settled() ? await hunt.outcome : undefined });
    const held = await releaseProbe(context, params, probe, watch, hunt);
    if (held.status !== "settled") return failure({ ...held, stage: "release", probeId: probe.id, probeUuid: probe.uuid, ownDeath: watch.dead(),
      outcome: hunt.settled() ? await hunt.outcome : undefined });
    return await finishHunt(context, await hunt.outcome, held, probe, watch.dead());
  } finally { watch.close(); }
}

/** Keep failure details machine-readable for the scenario report. */
function failure(detail: Record<string, unknown>): ClientCompletion { return { status: "failed", detail: JSON.stringify(detail) }; }
