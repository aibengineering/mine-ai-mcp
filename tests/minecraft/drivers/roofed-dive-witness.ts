// Witness a short roofed dive's seal, action-owned return to air and next navigation.
import { Vec3 } from "vec3";
import { z } from "zod";
import { liveBlockReader, standsOnDryGround } from "../../../src/navigation/index.ts";
import { subscribeServerBlockChanges, type ServerBlockChange } from "../../../src/navigation/mineflayer/server-block-changes.ts";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import { readAirSupply } from "../../../src/world/air-supply.ts";
import { botEyesInWater, hasQualifiedEyeWaterSample } from "../../../src/world/eyes-in-water.ts";
import { SERVER_ANSWER_TICKS, waitForServerTicks } from "../../../src/world/world-age.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { run as runSequence } from "./action-sequence.ts";

type Point = readonly [number, number, number];
type Position = { readonly x: number; readonly y: number; readonly z: number };
type NavObserver = Parameters<NonNullable<ScenarioContext["onNavigationEvent"]>>[0];
type WitnessEvent = Extract<NavigationEvent, { kind: "route_committed" | "world_change" | "run_settled" | "goal_arrived" }>;
type NavSample<E = WitnessEvent> = { event: E; owner: Parameters<NavObserver>[1]; order: number; pose: Pose };
type Pose = { local: Point; eyes: "wet" | "dry" | "unknown"; dryPool: boolean };
type SealSample = { position: Vec3; stateId: number; order: number; pose: Pose; air: number | null };
type AirSample = { pose: Pose; order: number; age: number; atMs: number; ticks: number; minimum: number };

const cell = z.tuple([z.number().int(), z.number().int(), z.number().int()]);
const witnessParams = z.looseObject({
  seal: z.tuple([cell, cell]).refine(([a, b]) => a.some((coordinate, index) => coordinate !== b[index]), "seal cells must differ"),
  alternateFollowTarget: cell.optional(),
});
const PRIMARY_ARRIVAL = "roofed_dive_primary_arrival";
const ALTERNATE_ARRIVAL = "roofed_dive_alternate_arrival";

class WitnessFailure extends Error {}

/** Compare cells without applying an arena offset to observations that are already world positions. */
function sameCell(a: Position, b: Position): boolean {
  return a.x === b.x && a.y === b.y && a.z === b.z;
}

/** The open pool and the one-cell-wide roofed corridor are the short fixture's two regions. */
function inPool([x, , z]: Point): boolean {
  return x >= -6 && x < 0 && z >= -2 && z < 3;
}

function inTunnel([x, y, z]: Point, sealX: number): boolean {
  return x >= 0 && x < sealX + 1 && y >= -61 && y < -59 && z >= 0 && z < 1;
}

/** Snapshot the same float-rounded eye cells used by the measured water rule. */
function samplePose({ bot, arena }: ScenarioContext): Pose {
  const { position, onGround } = bot.entity;
  const local = arena.local([position.x, position.y, position.z]);
  const eyeHeight = Reflect.get(bot.entity, "eyeHeight");
  const eye = position.offset(0, Math.fround(eyeHeight), 0);
  if (!hasQualifiedEyeWaterSample(bot) || !bot.blockAt(eye) || !bot.blockAt(eye.offset(0, 1, 0))) {
    return { local, eyes: "unknown", dryPool: false };
  }
  if (botEyesInWater(bot)) return { local, eyes: "wet", dryPool: false };
  const feet = position.floored();
  const atSurface = bot.blockAt(feet)?.name === "water" || bot.blockAt(feet.offset(0, -1, 0))?.name === "water";
  const supported = onGround && standsOnDryGround(liveBlockReader(bot), feet);
  return { local, eyes: "dry", dryPool: inPool(local) && (atSurface || supported) };
}

/** Log per-trial evidence in callback order so a failed leg is diagnosable independently. */
function log(context: ScenarioContext, boundary: string, evidence: object): void {
  context.log?.(`roofed dive ${boundary} ${JSON.stringify(evidence)}`);
}

/** Read only a reported own-air value. */
function reportedAir(context: ScenarioContext): number | null {
  const reading = readAirSupply(context.bot);
  return reading.kind === "reported" ? reading.ticks : null;
}

/** Attach observations for action 2, retaining actor identity through action 3. */
function watchDive(context: ScenarioContext, cells: readonly Vec3[], listeners: DisposableStack) {
  const { bot, signal } = context;
  const actor = bot.entity;
  const seals: SealSample[] = [];
  const navigation: NavSample[] = [];
  const rises: AirSample[] = [];
  let bodyLost = false;
  let observing = true;
  let aborted = false;
  let order = 0;
  let minimum = Infinity;
  let previous: number | null = null;
  const loseBody = () => { bodyLost = true; };
  const stopOnAbort = () => { aborted = true; };
  const alive = () => {
    bodyLost ||= bot.entity !== actor || bot.health <= 0;
    return !bodyLost;
  };
  const accepts = () => observing && !aborted && !signal?.aborted && alive();
  const nextOrder = () => ++order;
  const observeBlock = (change: ServerBlockChange) => {
    if (change.kind !== "cell" || !accepts()) return;
    const position = cells.find((cell) => sameCell(cell, change));
    if (!position || seals.some((seal) => sameCell(seal.position, position))) return;
    const block = bot.blockAt(position);
    if (block?.name !== "stone") return;
    const air = reportedAir(context);
    if (air !== null) minimum = Math.min(minimum, air);
    previous ??= air;
    const sample = { position, stateId: block.stateId, order: nextOrder(), pose: samplePose(context), air };
    seals.push(sample);
    log(context, "seal", sample);
  };
  const observeAir = () => {
    if (!accepts() || seals.length === 0) return;
    const ticks = reportedAir(context);
    const last = previous;
    previous = ticks;
    if (ticks === null) return;
    minimum = Math.min(minimum, ticks);
    const pose = samplePose(context);
    if (last === null || ticks <= last || ticks <= minimum || !pose.dryPool) return;
    const sample = { pose, ticks, minimum, order: nextOrder(), age: bot.time.age, atMs: performance.now() };
    rises.push(sample);
    log(context, "air rise", sample);
  };
  const observeNavigation: NavObserver = (event, owner) => {
    if (!accepts() || (event.kind !== "route_committed" && event.kind !== "run_settled" &&
        event.kind !== "world_change" && event.kind !== "goal_arrived")) return;
    if (event.kind === "world_change" && !cells.some((cell) => sameCell(cell, event.change.position))) return;
    const pose = samplePose(context);
    const order = nextOrder();
    navigation.push({ event, owner, order, pose });
    log(context, "navigation", { ...navigationEvidence(event), owner, order, pose });
  };
  bot.on("death", loseBody);
  listeners.defer(() => bot.off("death", loseBody));
  bot.on("respawn", loseBody);
  listeners.defer(() => bot.off("respawn", loseBody));
  bot.on("breath", observeAir);
  listeners.defer(() => bot.off("breath", observeAir));
  signal?.addEventListener("abort", stopOnAbort);
  listeners.defer(() => signal?.removeEventListener("abort", stopOnAbort));
  listeners.defer(subscribeServerBlockChanges(bot, observeBlock));
  const unsubscribeNavigation = context.onNavigationEvent?.(observeNavigation);
  if (unsubscribeNavigation) listeners.defer(unsubscribeNavigation);
  return {
    seals, navigation, rises, alive, nextOrder,
    stopRecording() { observing = false; },
  };
}

/** Keep the run and plan IDs plus the route or invalidation facts relevant to this fixture. */
function navigationEvidence(event: WitnessEvent) {
  const { kind, runId } = event;
  if (event.kind === "route_committed") {
    return { kind, runId, planId: event.planId, start: event.plan.start, end: event.plan.end,
      steps: event.plan.steps.map(({ kind, to }) => ({ kind, to })) };
  }
  if (event.kind === "world_change") {
    const { position, after } = event.change;
    return { kind, runId, position, stateId: after.kind === "loaded" ? after.stateId : null, classification: event.classification };
  }
  return { kind, runId, outcome: event.kind === "run_settled" ? event.outcome : event.result };
}

type DiveWatch = ReturnType<typeof watchDive>;

/** Narrow the trace without losing callback order, pose or ownership. */
function isEvent<K extends WitnessEvent["kind"]>(sample: NavSample, kind: K): sample is NavSample<Extract<WitnessEvent, { kind: K }>> {
  return sample.event.kind === kind;
}

/** Match a packet with the invalidation on the committed outbound run in either callback order. */
function matchesInvalidation(sample: NavSample, seals: readonly SealSample[], runId: string): boolean {
  if (!isEvent(sample, "world_change")) return false;
  const { event } = sample;
  const { after, position } = event.change;
  return event.runId === runId && event.classification === "invalidating" && after.kind === "loaded" &&
    seals.some((seal) => sameCell(position, seal.position) && seal.stateId === after.stateId);
}

/** Require a seal-driven failed outbound run followed by a distinct completed return of the same request. */
function ownedReturn(context: ScenarioContext, watch: DiveWatch, receipt: ScenarioCall, lower: Vec3): number {
  const [sealX] = context.arena.local([lower.x, lower.y, lower.z]);
  const firstSeal = Math.min(...watch.seals.map(({ order }) => order));
  const lastSeal = Math.max(...watch.seals.map(({ order }) => order));
  const own = watch.navigation.filter(({ owner }) => receipt.requestId !== undefined &&
    owner?.requestId === receipt.requestId && owner.current === receipt.action);
  const commits = own.filter((sample) => isEvent(sample, "route_committed"));
  const settlements = own.filter((sample) => isEvent(sample, "run_settled"));
  const outbound = commits.find(({ event, order }) => order < firstSeal &&
    event.plan.steps.some((step) => sameCell(step.to, lower)) && event.plan.steps.some(({ kind, to }) =>
      kind === "swim" && inTunnel(context.arena.local([to.x, to.y, to.z]), sealX)));
  if (!outbound) throw new WitnessFailure("action 2: missing committed outbound dive");
  const runId = outbound.event.runId;
  const stopped = settlements.find(({ event }) => event.runId === runId);
  if (stopped?.event.outcome !== "failed" || stopped.order <= lastSeal || own.some((sample) =>
    isEvent(sample, "goal_arrived") && sample.event.runId === runId && sample.event.result === "completed")) {
    throw new WitnessFailure("action 2: outbound dive did not settle unsuccessfully after the seal");
  }
  if (!own.some((sample) => outbound.order < sample.order && sample.order < stopped.order && matchesInvalidation(sample, watch.seals, runId))) {
    throw new WitnessFailure("action 2: missing seal invalidation");
  }
  if (!watch.seals.every(({ pose }) => pose.eyes === "wet" && inTunnel(pose.local, sealX))) {
    throw new WitnessFailure("action 2: seal did not catch a qualified wet actor in the tunnel");
  }
  const returned = commits.find(({ event, order, pose }) => event.runId !== runId && order > stopped.order &&
    pose.eyes === "wet" && inTunnel(pose.local, sealX) && inPool(context.arena.local([event.plan.end.x, event.plan.end.y, event.plan.end.z])));
  const completed = returned && settlements.find(({ event, order }) => event.runId === returned.event.runId && order > returned.order);
  if (completed?.event.outcome !== "completed" || !inPool(completed.pose.local)) {
    throw new WitnessFailure("action 2: missing owned dive return");
  }
  return completed.order;
}

/** Reject generic action errors and interruptions that can hide a reflex-owned ascent. */
function isFailedDive(receipt: ScenarioCall): boolean {
  const { result } = receipt;
  return receipt.action === "navigate" && result.status === "failed" && !("kind" in result) &&
    result.error.startsWith("[NAVIGATION_STOPPED]") && !result.error.includes("[BREATH]") &&
    !receipt.interruptions?.some((reason) => reason.includes("[BREATH]"));
}

/** Verify the failed navigation while keeping late breath packets attributable to the return. */
async function verifyDive(context: ScenarioContext, watch: DiveWatch, receipt: ScenarioCall, lower: Vec3) {
  const received = { order: watch.nextOrder(), age: context.bot.time.age, atMs: performance.now() };
  const error = receipt.result.status === "succeeded" ? undefined : receipt.result.error;
  log(context, "receipt", { ...received, requestId: receipt.requestId, status: receipt.result.status,
    code: error?.split(" ", 1)[0], interruptions: receipt.interruptions, pose: samplePose(context), air: reportedAir(context) });
  if (watch.seals.length !== 2) throw new WitnessFailure(`action 2: missing authoritative tunnel seal (${watch.seals.length}/2 cells)`);
  if (!watch.alive()) throw new WitnessFailure("action 2: actor died or changed body");
  if (!isFailedDive(receipt)) throw new WitnessFailure("action 2: missing failed navigation receipt");
  const returnedAt = ownedReturn(context, watch, receipt, lower);
  // The poll checks a ready answer first, so enforce expiry on the packet's own observation age too.
  const rise = () => watch.rises.find(({ order, age }) => order > returnedAt && age - received.age <= SERVER_ANSWER_TICKS);
  const waited = await waitForServerTicks(context.bot, SERVER_ANSWER_TICKS, {
    signal: context.signal,
    until: () => !watch.alive() || rise() !== undefined,
  });
  if (!watch.alive()) throw new WitnessFailure("action 2: actor died or changed body");
  const sample = rise();
  if (!sample || !samplePose(context).dryPool) throw new WitnessFailure(`action 2: missing dry pool air rise (${waited})`);
  log(context, "handoff", { receiptOrder: received.order, returnOrder: returnedAt, airOrder: sample.order,
    receiptToRiseMs: sample.atMs - received.atMs, receiptToRiseAge: sample.age - received.age, pose: samplePose(context) });
  watch.stopRecording();
}

/** Require the selected exact cell on the same live body and in an actor-private server answer. */
async function followUp(context: ScenarioContext, watch: DiveWatch, action: string, input: Record<string, unknown>, alternate: Point) {
  const { bot, signal } = context;
  const before = bot.entity.position.floored();
  if (!watch.alive() || !samplePose(context).dryPool) throw new WitnessFailure("action 3: lost the live dry pool actor");
  const fromPrimary = before.x === input.x && before.y === input.y && before.z === input.z;
  const [x, y, z] = fromPrimary ? alternate : cell.parse([input.x, input.y, input.z]);
  const target = { x, y, z };
  const arrival = fromPrimary ? ALTERNATE_ARRIVAL : PRIMARY_ARRIVAL;
  let confirmedAt: number | undefined;
  const onMessage: Parameters<typeof bot.on<"messagestr">>[1] = (message, channel) => {
    if (!signal?.aborted && watch.alive() && channel === "system" && message === arrival) confirmedAt ??= bot.time.age;
  };
  using listeners = new DisposableStack();
  bot.on("messagestr", onMessage);
  listeners.defer(() => bot.off("messagestr", onMessage));
  signal?.throwIfAborted();
  const receipt = await context.call(action, { ...input, ...target });
  signal?.throwIfAborted();
  const receiptAge = bot.time.age;
  if (receipt.result.status === "succeeded" && !sameCell(before, target) && watch.alive()) {
    const confirmed = () => confirmedAt !== undefined && confirmedAt - receiptAge <= SERVER_ANSWER_TICKS;
    const waited = confirmed() ? "until" : await waitForServerTicks(bot, SERVER_ANSWER_TICKS, {
      signal, until: () => !watch.alive() || confirmed(),
    });
    if (!confirmed()) throw new WitnessFailure(`action 3: missing server confirmation of the selected cell (${waited})`);
  }
  signal?.throwIfAborted();
  const after = bot.entity.position.floored();
  const pose = samplePose(context);
  log(context, "follow-up", { requestId: receipt.requestId, status: receipt.result.status, before, target: [x, y, z], after,
    pose, receiptAge, confirmedAt });
  if (!watch.alive() || receipt.result.status !== "succeeded" || !pose.dryPool ||
      sameCell(before, after) || !sameCell(after, target)) {
    throw new WitnessFailure(`action 3: missing successful moving dry pool follow-up; ${receipt.summary}`);
  }
  return receipt;
}

/** Preserve the sequence's input framing and initial wait while witnessing its dive and handoff. */
export async function run(context: ScenarioContext) {
  const { seal, alternateFollowTarget, ...params } = witnessParams.parse(context.scenario.params);
  const cells = seal.map((point) => new Vec3(...context.arena.world(point)));
  const lower = cells[0]!.y < cells[1]!.y ? cells[0]! : cells[1]!;
  const alternate = alternateFollowTarget && context.arena.world(alternateFollowTarget);
  const scenario = { ...context.scenario, params };
  using listeners = new DisposableStack();
  let index = 0;
  let watch: DiveWatch | undefined;
  try {
    const completed = await runSequence({ ...context, scenario, async call(action, input) {
      context.signal?.throwIfAborted();
      index++;
      if (index > 3 || action !== "navigate") throw new WitnessFailure("expected three navigation legs");
      if (index === 3) {
        if (!watch || !alternate) throw new WitnessFailure("action 3: missing witnessed return or alternate target");
        return await followUp(context, watch, action, input, alternate);
      }
      if (index === 2) {
        log(context, "watched cells", { cells, pose: samplePose(context) });
        if (!cells.every((cell) => context.bot.blockAt(cell)?.name === "water")) {
          throw new WitnessFailure("action 2: both seal cells must start as loaded water");
        }
        watch = watchDive(context, cells, listeners);
      }
      const receipt = await context.call(action, input);
      context.signal?.throwIfAborted();
      if (index === 1 && receipt.result.status !== "succeeded") throw new WitnessFailure("action 1: missing successful pool navigation");
      if (index === 2 && watch) await verifyDive(context, watch, receipt, lower);
      return receipt;
    } });
    if (completed.status === "succeeded" && index !== 3) throw new WitnessFailure("missing three witnessed navigation legs");
    return completed;
  } catch (error) {
    context.signal?.throwIfAborted();
    if (error instanceof WitnessFailure) return { status: "failed" as const, detail: error.message };
    throw error;
  }
}
