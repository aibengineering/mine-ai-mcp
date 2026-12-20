// What the hostile reflex does once it holds the body: equip a shield, or execute the directed response and settle it.
import type { Bot, BotEvents } from "mineflayer";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { executeHostileResponse } from "../control/combat/respond.js";
import { diedHideResult, noHideProgress, type HideProgress } from "../responses/hide.js";
import { observeCombatDecision } from "../control/combat/observation.js";
import { encounterBaseline, type EncounterEvidence, type HostileResponseResult, type HostileSettlement } from "../control/combat/response-result.js";
import { completeResponse } from "../control/combat/settlement.js";
import { combatDecisionEvidence } from "../policy/combat/decision.js";
import { decideEvadeReconsideration, type EvadeReconsideration } from "../policy/combat/evade-reconsider-a3.js";
import type { HostileResponse } from "../policy/combat/response.js";
import type { Facts } from "../state/answered.js";
import { shieldInOffHand } from "../weapons/equipment.js";
import { carriedShields, messageOf, type HostileScene } from "./hostile-scene.js";
import { seatedAtSea } from "../../actions/navigate/boat-seated-response.js";
import { respondToHostileFromBoat } from "./hostile-boat-response.js";
import { monotonicNow } from "../../utils/index.js";
import type { RequestSnapshot } from "../../session/request.js";
import { recordCoverObligations, type CoverCapture } from "./hostile-cover.js";

interface ResponseStart extends CoverCapture {
  readonly request: RequestSnapshot | null;
  readonly generation: number;
  readonly startedAtMs: number;
  readonly firstDistances: ReadonlyMap<number, number>;
  /** Why the request ended this response, set by the fight's `satisfied` read the first time it answers true. */
  released: HostileSettlement["released"] | null;
  /** The policy revision at entry: every evidence this response settles with names it, whatever changed meanwhile. */
  readonly policyRevision: string;
}

/** The request each scene last released a fight for: one goal-met release per request, so no claim loop can form. */
const goalReleases = new WeakMap<HostileScene, string>();

/** The request this response began on, as it runs now; null once it ended, was replaced, or its life was cleared. */
function continuedRequest(scene: HostileScene, start: ResponseStart): RequestSnapshot | null {
  const running = scene.driver.runner.request();
  return start.request && running?.id === start.request.id && scene.chains.generation === start.generation ? running : null;
}

/**
 * Why the request this fight continues ends it at its next decision, or null. A request whose own goal is met ends it
 * once per request (this read spends that release, so no claim loop can form); the request resumes and settles itself.
 * A stalled request ends it too: the finalize counts the fight and returns the request at the limit, not at the
 * fight's end, and the running fight is counted as the one it will be when it ends.
 */
function takeFightEndReason(scene: HostileScene, running: RequestSnapshot, generation: number): NonNullable<ResponseStart["released"]> | null {
  if (running.evidence?.goalMet === true && goalReleases.get(scene) !== running.id) {
    goalReleases.set(scene, running.id);
    return "goal_met";
  }
  return scene.stalls.limitIfCounted(running, generation, scene.bot.time.age ?? null, monotonicNow()) === null ? null : "stalled";
}

/** The fight's `satisfied` read: the first reason its request gave to end it stays the settlement's `released`. */
function requestEndsFight(scene: HostileScene, start: ResponseStart): boolean {
  if (start.released !== null) return true;
  const running = continuedRequest(scene, start);
  const reason = running && takeFightEndReason(scene, running, start.generation);
  if (!reason) return false;
  start.released = reason;
  return true;
}

/** A fight the request ended through its `satisfied` read is settled as released, and no failure is remembered for its target. */
function withRelease(start: ResponseStart, settlement: HostileSettlement): HostileSettlement {
  return start.released && settlement.kind === "completed" && settlement.physical.response === "fight"
    && (settlement.physical.result.kind === "goal_met" || settlement.physical.result.kind === "target_lost")
    ? { ...settlement, released: start.released } : settlement;
}

/** Hits the reflex's preparation spends taking back a boat she stands on (about 4.5 s): a mob attacks meanwhile, and the next movement action takes it back with the full time bound (run 20). */
export const HOSTILE_TAKE_BACK_HITS = 15;

export type ShieldPrepared = { readonly kind: "shield_prepared"; readonly equipped: boolean; readonly error: string | null };

/** Put an available shield in the off-hand; a failure is the outcome, not an exception. */
export async function prepareShield(scene: HostileScene, signal: AbortSignal): Promise<ShieldPrepared> {
  const { bot, policy } = scene;
  let error: string | null = null;
  try {
    signal.throwIfAborted();
    const shield = policy.combat.shield && !bot.usingHeldItem && !bot.currentWindow && !shieldInOffHand(bot) ? carriedShields(bot)[0] : undefined;
    if (shield) {
      await bot.equip(shield, "off-hand");
      if (!shieldInOffHand(bot)) error = "Shield equip did not settle in the off-hand.";
    }
  } catch (cause) {
    error = messageOf(cause);
  }
  return { kind: "shield_prepared", equipped: shieldInOffHand(bot), error };
}

/** Where and how far from each loaded entity the bot was at its death, taken at the first `death` event. */
function deathCapture(bot: Bot) {
  const death: {
    value: { position: EncounterEvidence["finalPosition"]; health: number; food: number; distances: Map<number, number> } | null;
  } = { value: null };
  const capture = () => {
    death.value ??= {
      position: { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z },
      health: bot.health,
      food: bot.food,
      distances: new Map(
        Object.values(bot.entities).map((entity) => [entity.id, entity.position.distanceTo(bot.entity.position)]),
      ),
    };
  };
  return { death, capture };
}

/** The settlement of a response that threw or was aborted before it produced one. */
function abandonedEvidence(
  bot: Bot,
  directive: HostileResponse,
  healthBefore: number,
  cause: unknown,
  signal: AbortSignal,
): HostileSettlement {
  return {
    response: directive.kind,
    kind: signal.aborted && cause === signal.reason ? "cancelled" : "failed",
    reason: messageOf(cause),
    physical: null,
    chain: null,
    stall: null,
    evidence: {
      ...encounterBaseline(bot, directive, healthBefore),
      killedTargetIds: [],
      attacks: 0,
      combatStyles: [],
      weaponsUsed: [],
      shieldRaisedSwings: 0,
      projectileGuards: 0,
      explosions: 0,
    },
  };
}

/**
 * A settlement rewritten for a bot that died during the response, with the distances at the moment of death. A hide that
 * never returned (the reflex aborted it on the death) keeps what it built: its `progress` becomes the receipt's `hide`.
 * A response that died before `hideInPlace` ran (in the preparation, or a seated hide) built nothing and keeps no `hide`.
 */
function diedDuring(
  settlement: HostileSettlement,
  atDeath: NonNullable<ReturnType<typeof deathCapture>["death"]["value"]>,
  progress: HideProgress | undefined,
): HostileSettlement {
  const evidence = {
    ...settlement.evidence,
    healthAfter: atDeath.health,
    finalPosition: atDeath.position,
    finalDistances: settlement.evidence.threats.map((threat) => ({
      id: threat.id,
      distance:
        atDeath.distances.get(threat.id) ??
        Math.hypot(
          threat.position.x - atDeath.position.x,
          threat.position.y - atDeath.position.y,
          threat.position.z - atDeath.position.z,
        ),
    })),
  };
  return {
    ...settlement,
    kind: "bot_died",
    reason: "The bot died during this response.",
    physical: settlement.physical ?? (progress?.started ? { ...evidence, response: "hide", knocks: progress.knocks, followUp: null,
      result: diedHideResult(progress, atDeath.health, atDeath.food) } : null),
    evidence,
  };
}

/** Prepare only where leaving the boat is safe; deep water keeps the response in its seat. */
async function executeResponse(scene: HostileScene, directive: HostileResponse, healthBefore: number, signal: AbortSignal, start: ResponseStart, progress: HideProgress | undefined) {
  signal.throwIfAborted();
  const { bot, policy, navigation, controller, context } = scene;
  if (seatedAtSea(bot, policy.combat.evade_safe_range))
    return respondToHostileFromBoat(scene, directive, healthBefore, signal);
  await prepareBotForMovement(bot, navigation, signal, { takeBackHits: HOSTILE_TAKE_BACK_HITS });
  signal.throwIfAborted();
  const reads: ReconsiderationReads = {};
  const physical = await executeHostileResponse(bot, navigation, controller,
    directive.kind === "fight" ? { ...directive, caller: { satisfied: () => requestEndsFight(scene, start) } }
      : directive.kind === "evade" ? { ...directive, reconsider: evadeReconsideration(scene, directive, reads) }
        : directive.kind === "hide" ? { ...directive, progress } : directive,
    context, healthBefore, signal);
  return withSelection(physical, reads);
}

/** The first and the latest `evade_reconsider` capture of one on-foot evade: the read that stopped its route and the settled one. */
interface ReconsiderationReads { candidate?: Facts; settled?: Facts }

/**
 * An on-foot evade's fresh reading of the combat decision (plan 2026-12-04-combat-a3 T1): the same observation and
 * automatic purpose the next hostile tick would use, with the policy's quarry as it stands at each read, never a
 * quarry-less purpose. Each hide it selects is captured at the `evade_reconsider` replay boundary with its own facts.
 */
function evadeReconsideration(scene: HostileScene, directive: Extract<HostileResponse, { kind: "evade" }>,
  reads: ReconsiderationReads): EvadeReconsideration {
  const selectedIds = directive.threats.map((threat) => threat.id);
  return () => {
    const facts = observeCombatDecision(scene.bot, scene.context);
    const purpose = { kind: "automatic", quarry: [...scene.policy.quarry] } as const;
    const hide = decideEvadeReconsideration(facts, purpose, selectedIds);
    if (hide) {
      const capture: Facts = { boundary: "evade_reconsider", selectedIds, selection: combatDecisionEvidence(facts, purpose, hide) };
      reads.candidate ??= capture;
      reads.settled = capture;
    } else {
      // A candidate that vanished ends that attempt: a later handoff's candidate is the read that stopped its own route.
      reads.candidate = undefined;
      reads.settled = undefined;
    }
    return hide;
  };
}

/** A handed-over evade carries the captures of the reads that selected its hide. */
function withSelection(physical: HostileResponseResult, { candidate, settled }: ReconsiderationReads): HostileResponseResult {
  if (physical.response !== "evade" || physical.result.kind !== "reconsidered" || !candidate) return physical;
  return { ...physical, result: { ...physical.result, selection: { candidate, settled: settled ?? candidate } } };
}

/** Record each response once, refusing late work from a life or dimension that has ended. */
function finalizeHostileResponse(scene: HostileScene, start: ResponseStart, settlement: HostileSettlement): HostileSettlement {
  const { generation, startedAtMs, firstDistances } = start;
  const endedAtMs = monotonicNow();
  const age = scene.bot.time.age ?? null;
  // The request as it stands now: progress made during the response counts, and a request that was replaced or ended
  // meanwhile, or a life that was reset (invalidating in-flight work before the next response has observed the new
  // generation), is not what this response continued, so it counts nothing for the request that replaced it.
  const continued = continuedRequest(scene, start);
  if (continued) scene.stalls.observe(continued, generation, age, endedAtMs);
  const stall = continued && settlement.kind === "completed" && (settlement.response === "fight" || settlement.response === "evade")
    ? scene.stalls.recordResponse(continued, generation, settlement.response, settlement.evidence.threats, age, endedAtMs) : null;
  recordCoverObligations(scene, start, settlement);
  return { ...settlement, evidence: { ...settlement.evidence, policyRevision: start.policyRevision }, stall,
    chain: scene.chains.record({ generation, startedAtMs, endedAtMs, settlement,
      firstDistances: settlement.physical?.response === "evade"
        ? new Map(settlement.physical.ends.map((end) => [end.id, end.firstDistance])) : firstDistances }) };
}

/** Execute one directed response with the body, and settle it: died, cancelled, or what the physical response did. */
export async function respondToHostile(
  scene: HostileScene,
  directive: HostileResponse,
  signal: AbortSignal,
): Promise<HostileSettlement> {
  const { bot, policy, perception } = scene;
  const request = scene.driver.runner.request();
  const generation = scene.chains.generation;
  const startedAtMs = monotonicNow();
  scene.stalls.observe(request, generation, bot.time.age ?? null, startedAtMs);
  const firstDistances = new Map(directive.threats.map((threat) => [threat.id, threat.distance]));
  const answered = new Map(directive.threats.map((threat) => [threat.id, bot.entities[threat.id]]));
  const policyRevision = policy.snapshot().revision;
  const start: ResponseStart = { request, generation, startedAtMs, firstDistances, released: null, policyRevision,
    safeRange: directive.kind === "evade" ? directive.safeRange : null };
  const finalize = (settlement: HostileSettlement) => finalizeHostileResponse(scene, start, settlement);
  const { resolvedIds, attackerIds } = perception;
  scene.activeResponse = directive.kind;
  policy.observeResponse({
    kind: directive.kind,
    revision: policyRevision,
    reason: directive.kind === "fight" ? "Permitted response to hostile contact." : directive.reason,
  });
  const healthBefore = bot.health;
  const { death, capture } = deathCapture(bot);
  // Only a hide builds anything a death can leave unreported: its record is read when the bot dies (`diedDuring`).
  const progress = directive.kind === "hide" ? noHideProgress() : undefined;
  const answeredAttackers = new Set(
    directive.threats.filter((threat) => attackerIds.has(threat.id)).map((threat) => threat.id),
  );
  const preserveNewAttack: BotEvents["entityHurt"] = (entity, source) => {
    if (entity.id === bot.entity.id && source) answeredAttackers.delete(source.id);
  };
  bot.on("death", capture);
  if (directive.kind === "evade" || directive.kind === "hide") bot.on("entityHurt", preserveNewAttack);
  try {
    let settlement: HostileSettlement;
    try {
      const physical = await executeResponse(scene, directive, healthBefore, signal, start, progress);
      settlement = completeResponse(physical, signal);
    } catch (cause) {
      settlement = abandonedEvidence(bot, directive, healthBefore, cause, signal);
    }
    if (death.value) return finalize(diedDuring(settlement, death.value, progress));
    if (signal.aborted && settlement.kind !== "failed")
      return finalize({ ...settlement, kind: "cancelled", reason: messageOf(signal.reason) });
    for (const id of settlement.evidence.killedTargetIds) {
      // A killed player comes back under the same entity id: only the body that died is resolved, never the new one or an id already gone.
      if (bot.entities[id] !== answered.get(id)) continue;
      resolvedIds.add(id);
      attackerIds.delete(id);
    }
    const physical = settlement.physical;
    const evade = physical?.response === "hide" ? physical.followUp : physical;
    if (settlement.kind === "completed" && settlement.response === "evade"
      && evade?.response === "evade" && evade.result.kind === "separated")
      for (const id of answeredAttackers) attackerIds.delete(id);
    return finalize(withRelease(start, settlement));
  } finally {
    bot.off("death", capture);
    bot.off("entityHurt", preserveNewAttack);
    scene.activeResponse = null;
    policy.observeResponse(null);
  }
}
