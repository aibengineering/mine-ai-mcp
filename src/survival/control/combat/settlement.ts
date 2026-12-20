import type { ResponseContinuation } from "../contract.js";
import type { AnsweredEntry, Facts } from "../../state/answered.js";
import type {
  DeflectResponseResult, EvadeResponseResult, FightResponseResult, HostileResponseResult, HostileSettlement,
} from "./response-result.js";
import { evadeDetail } from "../../responses/evade-detail.js";
import { chainSuffix } from "../../state/threat-chains.js";
import { stallReason } from "../../state/request-stall.js";

/** An occupied shell hands back only after a confirmed kill or separation. */
function settledResponse(physical: HostileResponseResult): HostileResponseResult {
  if (physical.response !== "hide" || physical.healthAfter <= 0 || !physical.followUp) return physical;
  const next = physical.followUp;
  return next.healthAfter > 0 && (next.response === "fight" ? next.result.kind === "died" : next.result.kind === "separated")
    ? next : physical;
}

export function completeResponse(physical: HostileResponseResult, signal: AbortSignal): HostileSettlement {
  const { result: _result, response, ...evidence } = settledResponse(physical);
  const common = { response, physical, evidence, chain: null, stall: null };
  return signal.aborted
    ? {
        ...common,
        kind: "cancelled",
        reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason),
      }
    : { ...common, kind: "completed" };
}

function responseSummary(physical: HostileResponseResult): { outcome: string; error: string | null } {
  switch (physical.response) {
    case "evade":
      if (physical.result.kind === "reconsidered")
        return { outcome: "reconsidered", error: `A ranged contact joined: the evade stopped for a ${physical.result.hide.reason} hide; the next hostile decision reads it again` };
      return physical.result.kind === "separated"
        ? { outcome: "safe_separation", error: null }
        : { outcome: physical.result.kind === "failed" ? "failed" : "capability_limit", error: physical.result.reason };
    case "deflect":
      return {
        outcome: physical.result.kind === "reflected" ? "projectile_reflected" : "capability_limit",
        error: physical.result.kind === "reflected" ? null : physical.result.observation,
      };
    case "hide":
      return {
        outcome: physical.result.kind === "failed" ? "capability_limit" : "hidden",
        error:
          physical.result.kind === "recovered"
            ? null
            : physical.result.kind === "held"
              ? `Hidden, but health is still ${physical.healthAfter}: ${physical.result.error}.`
              : `Emergency hide failed: ${physical.result.error}.`,
      };
    case "fight": {
      const result = physical.result;
      switch (result.kind) {
        case "died":
          return { outcome: "target_died", error: null };
        case "contact_ended":
          return { outcome: "contact_ended", error: null };
        case "target_lost":
          return { outcome: "target_lost", error: `Target ${result.targetId} disappeared without an observed death.` };
        case "goal_met":
          // Reported as `target_lost` since the reflex's request ended its fights through `satisfied` (the receipt's `released` names why).
          return { outcome: "target_lost", error: `Target ${result.targetId} was left alive: the request that owned the fight ended it.` };
        case "unreachable":
          return { outcome: "target_unreachable", error: result.observation };
        case "capability_blocked":
          return { outcome: "capability_limit", error: `${result.reason}: ${result.observation}` };
        case "defence_required":
        case "handed_over":
          return { outcome: "disengaged", error: result.observation };
        case "failed":
          return { outcome: "failed", error: result.observation };
        case "bot_died":
          return { outcome: "bot_died", error: "The bot died during combat." };
        case "cancelled":
          return { outcome: "cancelled", error: "Combat stopped after a policy change." };
        case "called_off":
          return { outcome: "cancelled", error: "Combat was called off by its caller." };
      }
    }
  }
}

/** Only the receipt boundary flattens response-specific results into operator vocabulary. */
export function encounterReceipt(settlement: HostileSettlement) {
  const effective = settlement.physical ? settledResponse(settlement.physical) : null;
  const summary =
    settlement.kind === "completed"
      ? responseSummary(settledResponse(settlement.physical))
      : { outcome: settlement.kind, error: settlement.reason };
  return {
    ...settlement.evidence,
    response: settlement.response,
    chain: settlement.chain ? { ...settlement.chain } : null,
    stall: settlement.stall ? { ...settlement.stall,
      threats: settlement.stall.threats.map((threat) => ({ ...threat })) } : null,
    outcome: summary.outcome,
    ...(settlement.released ? { released: settlement.released } : {}),
    ...(summary.error === null ? {} : { error: summary.error }),
    ...(effective?.response === "evade" ? {
      ends: effective.ends.map((end) => ({ ...end })),
      startPosition: { ...effective.startPosition }, elapsedMs: effective.elapsedMs,
      elapsedTicks: effective.elapsedTicks,
      goalRefreshes: effective.goalRefreshes,
      ...(settlement.kind === "completed" && effective.result.kind === "separated"
        ? { detail: evadeDetail(effective.ends) } : {}),
    } : {}),
    hide: settlement.physical?.response === "hide" ? settlement.physical.result : null,
    followUp: settlement.physical?.response === "hide" ? settlement.physical.followUp : null,
  };
}

/** A successful chain keeps its receipt too; only unsuccessful outcomes need the failure detail. */
function settlementReason(settlement: HostileSettlement, resumed = false): string {
  const receipt = encounterReceipt(settlement);
  const detail = resumed ? "" : `: ${receipt.error ?? receipt.reason}`;
  const chain = settlement.chain && settlement.chain.responses >= 2 ? chainSuffix(settlement.chain) : "";
  return `[HOSTILE_SETTLED] ${receipt.response} ended with ${receipt.outcome} at health ${receipt.healthAfter}${detail}${chain}.`;
}

export function responseContinuation(settlement: HostileSettlement): ResponseContinuation {
  if (settlement.stall?.limit) return { kind: "return", reason: stallReason(settlement.stall) };
  // Observed separation or a completed defence permits current-condition
  // validation; an exhausted response leaves the reflex's next decision open (P4-29 a6).
  if (settlement.kind === "completed" && settlement.evidence.healthAfter > 0) {
    const physical = settledResponse(settlement.physical);
    const resume =
      physical.response === "fight"
        ? ["died", "target_lost", "goal_met", "unreachable", "contact_ended"].includes(physical.result.kind)
        : physical.response === "hide"
          ? physical.result.kind === "recovered"
          : physical.response === "evade"
            ? physical.result.kind === "separated"
            : physical.result.kind === "reflected";
    if (resume) return settlement.chain && settlement.chain.responses >= 2
      ? { kind: "resume", reason: settlementReason(settlement, true) } : { kind: "resume" };
    // A fight handed over for health leaves its request waiting: the reflex's next decision is the hide or evade it named.
    if (physical.response === "fight" && physical.result.kind === "handed_over")
      return { kind: "hold", reason: settlementReason(settlement) };
    if (physical.response === "evade" && (physical.result.kind === "exhausted" || physical.result.kind === "reconsidered")
      || physical.response === "deflect" && physical.result.kind !== "reflected")
      return { kind: "hold", reason: settlementReason(settlement) };
  }
  return { kind: "return", reason: settlementReason(settlement) };
}

/**
 * An unseparated second flight is spent however it ended; a first one that ran out of clock or route is told apart (D5).
 * A clock that ended on its wall backstop (a stopped or very slow server) spent no game ticks: `flight_wall_expired`.
 * A result with no `clockEnd` (a P4-26 receipt) keeps `flight_ran_out`.
 */
function flightFailure({ reason, result }: EvadeResponseResult): AnsweredEntry["failure"] | null {
  if (result.kind === "separated" || result.kind === "reconsidered") return null;
  if (reason === "second_flight") return { kind: "second_flight_spent", why: result.reason };
  if (result.kind === "exhausted" && result.endedBy === "clock" && result.clockEnd === "wall")
    return { kind: "flight_wall_expired", why: result.reason };
  const ranOut = result.kind === "exhausted" && (result.endedBy === "clock" || result.endedBy === "route_completed");
  return { kind: ranOut ? "flight_ran_out" : result.kind, why: result.reason };
}

export function responseFailure(settlement: HostileSettlement): AnsweredEntry["failure"] | null {
  // The request ended this fight, so the target is no lost target: the next decision is the one after any fight.
  if (settlement.released) return null;
  if (settlement.kind !== "completed")
    return settlement.kind === "failed" ? { kind: "failed", why: settlement.reason } : null;
  const physical = settledResponse(settlement.physical);
  switch (physical.response) {
    case "fight": {
      const result = physical.result;
      if (["died", "contact_ended", "cancelled", "called_off", "goal_met", "bot_died", "handed_over"].includes(result.kind)) return null;
      return {
        kind: result.kind === "unreachable" && result.premise ? result.premise : result.kind,
        why: "observation" in result ? result.observation : "The target left observation without a death.",
      };
    }
    case "hide":
      return physical.result.kind === "failed"
        ? { kind: "enclosure_failed", why: physical.result.error ?? "The enclosure could not be completed." }
        : null;
    case "evade":
      return flightFailure(physical);
    case "deflect":
      return physical.result.kind === "reflected"
        ? null
        : { kind: "deflection_unobserved", why: physical.result.observation };
  }
}

/** A non-hide result as plain facts: a handed-over evade carries its hide's threats as copies, like every other threat list here. */
function resultFacts(result: FightResponseResult["result"] | EvadeResponseResult["result"] | DeflectResponseResult["result"]): Facts {
  return result.kind === "reconsidered"
    ? { ...result, hide: { ...result.hide, threats: result.hide.threats.map(threat => ({ ...threat, position: { ...threat.position } })) } }
    : { ...result };
}

export function describeResponse(settlement: HostileSettlement): Facts {
  const receipt = encounterReceipt(settlement);
  return {
    ...receipt,
    followUp: receipt.followUp ? {
      ...(receipt.followUp.response === "evade" ? {
        ...receipt.followUp,
        startPosition: { ...receipt.followUp.startPosition }, ends: receipt.followUp.ends.map(end => ({ ...end })),
      } : receipt.followUp),
      result: resultFacts(receipt.followUp.result),
      finalPosition: { ...receipt.followUp.finalPosition },
      threats: receipt.followUp.threats.map(threat => ({ ...threat, position: { ...threat.position } })),
      finalDistances: receipt.followUp.finalDistances.map(entry => ({ ...entry })),
    } : null,
    error: receipt.error ?? null,
    threats: receipt.threats.map((threat) => ({ ...threat, position: { ...threat.position } })),
    finalPosition: { ...receipt.finalPosition },
    finalDistances: receipt.finalDistances.map((entry) => ({ ...entry })),
    hide: receipt.hide ? { ...receipt.hide, error: receipt.hide.error ?? null } : null,
    physical: settlement.physical
      ? {
          response: settlement.physical.response,
          result:
            settlement.physical.response === "hide"
              ? { ...settlement.physical.result, error: settlement.physical.result.error ?? null }
              : resultFacts(settlement.physical.result),
        }
      : null,
  };
}
