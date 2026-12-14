// Strict inputs and physical response boundaries for P4-26.
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ActionRunnerStatus } from "../../../src/session/action-runner.ts";
import type { FootingRecoverySnapshot } from "../../../src/survival/responses/footing.ts";
import { objectOf, trialOutcome } from "./receipt-trials.ts";
export interface TraceSample { readonly ordinal: number; readonly worldAge: number; readonly monotonicMs: number;
  readonly requestId: number | null; readonly session: ActionRunnerStatus; readonly footing: FootingRecoverySnapshot | null;
  readonly phase: "center" | "shaft_dig" | null }
export interface TraceEvent { readonly ordinal: number; readonly sample: TraceSample }
declare global { interface P426TraceSample extends TraceSample {} var __p426Trace: ((sample: P426TraceSample) => void) | undefined; var __p426Phase: P426TraceSample["phase"] | undefined; }
/** Every position is transformed exactly once, at the YAML boundary. */
export function trialParams(frame: ArenaFrame) {
  return z.strictObject({ mode: z.enum(["knock", "hold", "arm", "second_flight", "shell"]),
    // A shell scene's expected first response (`qualifyShell`) and the inventory its preconditions must show (`prepareTrial`).
    expect: z.enum(["hide", "no_hide"]).optional(), inventory: z.array(z.strictObject({ item: z.string(), count: z.number().int().positive() })).optional(),
    hide_policy: z.enum(["when_exposed", "never", "when_recovery_possible"]),
    mobs: z.array(z.strictObject({ type: z.enum(["zombie", "skeleton"]), at: arenaPoint(frame),
      speed: z.number().positive().optional(), attack_damage: z.number().positive().optional() })).min(1),
    observe_ticks: z.number().int().positive().default(600), target: arenaPoint(frame), next_target: arenaPoint(frame),
    successor_ticks: z.number().int().positive(), foreground_ticks: z.number().int().positive().default(1100),
    evade_timeout_ms: z.number().positive().optional(), evade_clear_range: z.number().positive().optional(), recovery_timeout_ms: z.number().positive().optional(),
    remove_threat_ticks: z.number().int().positive().optional(), drain_food: z.number().int().min(1).max(4).optional(), no_knockback: z.boolean().optional(),
    slowness: z.number().int().min(0).max(5).optional(),
    // Extra pursuers sent after a fight that did not witness the second flight, while the observation window lasts.
    repursuits: z.number().int().positive().optional() })
    .refine(p => p.target.some((value, i) => value !== p.next_target[i]), "successor target must be distinct")
    .refine(p => p.mode !== "shell" || p.expect !== undefined, "a shell scene declares expect")
    .refine(p => p.mode === "shell" || (p.expect === undefined && p.inventory === undefined), "expect and inventory belong to a shell scene");
}
export type TrialParams = z.output<ReturnType<typeof trialParams>>;
type TrialVerdict = { status: "succeeded" | "failed"; proof: string; cause?: string };
/** A scene that exists to prove its path never passes without that proof; the proof is kept for the counts. */
function unproven(mode: TrialParams["mode"], proof: string, cause = `the ${mode} scene's proof is ${proof}`): TrialVerdict {
  return { status: "failed", proof, cause };
}
/** Report the trial outcome: an arm only records its window, every other declared mode passes on a green proof alone. */
export function trialStatus(mode: TrialParams["mode"], proof: string, horizon: { died: boolean }, lateDeath: boolean,
  successor: { arrived: boolean; observationError: string | null; late?: boolean } | null): TrialVerdict {
  // A shell scene is an arm: its verdict is the proof (`qualifyShell`), read from the detail, not the status. A death is named
  // beside the decision (`; died`), so a count of the proofs shows it; the verdict rule stays (review 2026-12-12 hide F1).
  if (mode === "shell") return { status: "succeeded", proof: horizon.died || lateDeath ? `${proof}; died` : proof };
  if (mode === "arm") return { status: "succeeded", proof };
  if (horizon.died || lateDeath) return { status: "failed", proof: "red", cause: "died" };
  if (proof === "red") return { status: "failed", proof: "red" };
  if (proof !== "green") return unproven(mode, proof);
  if (successor?.arrived) return { status: "succeeded", proof: "green" };
  if (successor?.observationError) return unproven(mode, "not_counted", successor.observationError);
  return { status: "failed", proof: "red", cause: `next action did not arrive: ${JSON.stringify(successor)}` };
}
export interface TrialEvent { readonly ordinal: number; readonly worldAge: number; readonly receipt: SurvivalReceipt; readonly position?: { readonly x: number; readonly y: number; readonly z: number } }
/** Evade's existing 300-tick bound includes its final tick. */
export function responseEnded(o: Record<string, unknown>): boolean {
  return o.response === "hide" ? ["hidden", "capability_limit"].includes(String(o.outcome))
    : o.response === "evade" && ["safe_separation", "capability_limit"].includes(String(o.outcome)) &&
      typeof o.elapsedTicks === "number" && Number.isFinite(o.elapsedTicks) && o.elapsedTicks >= 0 && o.elapsedTicks <= 300;
}
/** Adjacent claim/terminal receipts must share a non-null request and response. */
function paired(claim: TrialEvent | undefined, end: TrialEvent | undefined): end is TrialEvent {
  return !!claim && !!end && claim.receipt.kind === "claim" && end.receipt.kind === "outcome" && claim.ordinal < end.ordinal &&
    claim.receipt.status.request?.requestId != null && claim.receipt.status.request.requestId === end.receipt.status.request?.requestId &&
    objectOf(claim.receipt.evidence).response === trialOutcome(end.receipt).response;
}
/** Qualification consumes ordered trace intervals, not collection success. */
export function qualifyKnock(events: readonly TrialEvent[], trace: readonly TraceEvent[], response: string): string {
  const claims = events.filter(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "claim");
  const claim = claims.find(e => objectOf(e.receipt.evidence).response === response);
  if (!claim) return "not_counted";
  const next = claims.find(e => e.ordinal > claim.ordinal)?.ordinal ?? Infinity;
  const end = events.find(e => e.ordinal > claim.ordinal && e.ordinal < next && e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome");
  const request = claim.receipt.status.request?.requestId;
  if (!paired(claim, end)) return "not_counted";
  const samples = trace.filter(e => e.ordinal > claim.ordinal && e.ordinal < end.ordinal && e.sample.requestId === request &&
    e.sample.session.owner === "takeover" && e.sample.session.activeAction?.action === "hostile_reflex").map(e => e.sample);
  if (new Set(samples.map(s => s.session.activeAction?.startedAt)).size !== 1) return "not_counted";
  if (!samples.some(s => s.footing?.phase === "pending" && (response !== "hide" || s.phase === "center" || s.phase === "shaft_dig"))) return "not_exercised";
  const outcome = trialOutcome(end.receipt);
  return responseEnded(outcome) && Number(outcome.knocks ?? 0) >= 1 ? "green" : "red";
}
/** The first admission's pair: its claim, and its terminal outcome only when no second claim comes before that outcome. */
function firstAdmissionPair(events: readonly TrialEvent[]): { claim: TrialEvent; end: TrialEvent } | null {
  const claim = events.find(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "claim");
  const end = claim && events.find(e => e.ordinal > claim.ordinal && e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome");
  if (claim && end && events.some(e => e.ordinal > claim.ordinal && e.ordinal < end.ordinal && e.receipt.source === "hostile_reflex" && e.receipt.kind === "claim")) return null;
  return claim && paired(claim, end) ? { claim, end } : null;
}
/** The terminal decision must belong to the first admission, even when cleanup collected it after the horizon. */
export function qualifyArm(events: readonly TrialEvent[], combat: unknown): string {
  const pair = firstAdmissionPair(events);
  if (!pair) return "not_counted";
  const inputs = objectOf(objectOf(objectOf(objectOf(pair.end.receipt.evidence).decision).selection).inputs);
  return inputs.recoveryAvailable === false && isDeepStrictEqual(inputs.policy, combat) ? "counted" : "not_counted";
}
/** The first admission's terminal outcome, when it is counted as a shell scene's: no second claim, and no recovery source. */
function shellFirstOutcome(events: readonly TrialEvent[]): Record<string, unknown> | null {
  const pair = firstAdmissionPair(events);
  if (!pair) return null;
  const inputs = objectOf(objectOf(objectOf(objectOf(pair.end.receipt.evidence).decision).selection).inputs);
  return inputs.recoveryAvailable === false ? trialOutcome(pair.end.receipt) : null;
}
/**
 * A shell scene's first admission with no recovery source: `no_hide` is red when the bot hid, `hide` is green when it hid. The
 * decision is the verdict; whether the shell then closed is `qualifyShellEnd`. The shell is the scene's subject: a pair whose
 * decision inputs lack `recoveryAvailable: false` proves nothing.
 */
export function qualifyShell(events: readonly TrialEvent[], expect: "hide" | "no_hide"): string {
  const outcome = shellFirstOutcome(events);
  if (!outcome) return "not_counted";
  const hid = outcome.response === "hide";
  if (expect === "no_hide") return hid ? "red" : "green";
  return hid ? "green" : "red";
}
/** Whether a counted shell scene's first admission ended `hidden` (the shell closed), or how it ended otherwise. */
export function qualifyShellEnd(events: readonly TrialEvent[]): "hidden" | "not_hidden" | "not_counted" {
  const outcome = shellFirstOutcome(events);
  if (!outcome) return "not_counted";
  return outcome.response === "hide" && outcome.outcome === "hidden" ? "hidden" : "not_hidden";
}
/** The block cell a position is in: the answered record keys a flight by it (`responseScope`), and a bot coasts a tenth of a block between receipts. */
function cellOf(position: unknown): string | null {
  const { x, y, z } = objectOf(position);
  return [x, y, z].every(v => typeof v === "number" && Number.isFinite(v)) ? [x, y, z].map(v => Math.floor(v as number)).join(",") : null;
}
/**
 * The second flight and the contact defence that follow it directly (claim and outcome of each, one request), and an earlier
 * flight that ended in the cell the second one started in. The cells chain: the first flight ends at A, the second moves A to
 * B, the fight claim is in B and B's answered record holds the spent second flight. The earlier flight need not be the pair
 * directly before: a pursuer can fight in A first, and the next one meets the second flight there (11 of 78 measured greens).
 */
function isSecondFlightWitness(rows: readonly TrialEvent[], fightOutcome: number): boolean {
  const [secondClaim, second, fightClaim, fight] = rows.slice(fightOutcome - 3, fightOutcome + 1);
  if (!fight || !paired(secondClaim, second) || !paired(fightClaim, fight)) return false;
  const request = secondClaim!.receipt.status.request!.requestId;
  if (fightClaim!.receipt.status.request!.requestId !== request) return false;
  const b = trialOutcome(second.receipt), f = trialOutcome(fight.receipt);
  const decision = objectOf(objectOf(objectOf(second.receipt.evidence).decision).selection);
  const defence = objectOf(objectOf(objectOf(fight.receipt.evidence).decision).selection);
  const answered = objectOf(defence.inputs).answered;
  const firstFlight = rows.slice(0, fightOutcome - 3).some((end, k) => k > 0 && paired(rows[k - 1], end) && end.receipt.status.request!.requestId === request &&
    trialOutcome(end.receipt).response === "evade" && cellOf(trialOutcome(end.receipt).finalPosition) !== null &&
    cellOf(trialOutcome(end.receipt).finalPosition) === cellOf(b.startPosition));
  return firstFlight && b.response === "evade" && f.response === "fight" && objectOf(decision.decision).kind === "evade" && objectOf(decision.decision).reason === "second_flight" &&
    cellOf({ ...fightClaim!.position }) !== null && cellOf({ ...fightClaim!.position }) === cellOf(b.finalPosition) && cellOf(b.startPosition) !== cellOf(b.finalPosition) &&
    objectOf(defence.decision).kind === "fight" && Array.isArray(answered) && answered.includes("evade_second");
}
/**
 * A later fight is contact defence only after two distinct, consecutive evade endpoints (cells: a flight ends where the next
 * begins). A bot that left its cell between flights opened ordinary first flights in the new cells (`responseScope` keys a
 * flight by its cell): those rows, other fights and a pursuer's later waves are other scopes and do not fail the witness.
 */
export function qualifySecondFlight(events: readonly TrialEvent[]): string {
  const rows = events.filter(e => e.receipt.source === "hostile_reflex" && ["claim", "outcome"].includes(e.receipt.kind));
  return rows.some((e, i) => e.receipt.kind === "outcome" && trialOutcome(e.receipt).response === "fight" && isSecondFlightWitness(rows, i)) ? "green" : "red";
}
/** A closed, continuously observed hold ends on its own terminal tick, never on successor time. */
export function qualifyHold(events: readonly TrialEvent[], p: TrialParams, hold: { began: number | undefined;
  removedAt: number | undefined; broken: boolean; readings: { tick: number; closed: boolean; near: boolean }[] } | undefined): string {
  const rows = events.filter(e => e.receipt.source === "hostile_reflex" && ["claim", "outcome"].includes(e.receipt.kind));
  const end = rows[1];
  if (rows.length !== 2 || !paired(rows[0], end)) return "red";
  return hold?.began !== undefined && !hold.broken && hold.readings.length > 0 &&
    hold.readings.every(r => r.closed && (r.near || r.tick >= (hold.removedAt ?? Infinity))) &&
    objectOf(trialOutcome(end!.receipt).hide).kind === "held" && end!.worldAge - hold.began >= (p.remove_threat_ticks ?? p.recovery_timeout_ms! / 50) &&
    (!p.remove_threat_ticks || (hold.removedAt !== undefined && hold.removedAt - hold.began >= p.remove_threat_ticks && end!.worldAge >= hold.removedAt &&
      !end!.receipt.status.answered.some(a => a.capability === "combat.protective_hold"))) &&
    objectOf(objectOf(trialOutcome(end!.receipt).hide).recovery).stop === (p.remove_threat_ticks ? "unavailable" : "exhausted") ? "green" : "red";
}
