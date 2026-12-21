// `fight_player`: fight one named player through the shared combat controller, ending on the caller's stop conditions (plan 2026-12-05-pvp-by-relationship-w1 T4).
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import type { FightEvents } from "../../bot-data/fight-events.js";
import { emptyCombatEvidence } from "../../survival/control/combat/mob.js";
import type { CombatHandoff } from "../../survival/control/combat/handoff.js";
import type { CombatController, CombatOutcome } from "../../survival/index.js";
import { HOSTILE_CONTACT_RANGE } from "../../survival/perception/combat/threats.js";
import type { CombatPerception } from "../../survival/perception/combat/observations.js";
import type { FoeMarks } from "../../survival/state/foe-marks.js";
import { defineAction, type ActionContext } from "../action.js";
import { executionCheckpointSchema } from "../checkpoint-schemas.js";
import {
  FIGHT_PLAYER,
  FIGHT_PLAYER_DESCRIPTION,
  fightPlayerAnnotations,
  fightPlayerInputSchema,
  fightPlayerOutcomes,
  fightPlayerResultSchema,
  parseFightPlayerRequest,
  type FightPlayerRequest,
  type FightPlayerResult,
} from "./contract.js";
import type { FightRegistry } from "./fight-registry.js";
import { describeFightEnd, formatFightPlayerResult, statusOfEnd, type FightEnd } from "./fight-result.js";
import { watchFight, type FightWatch } from "./fight-watch.js";

/** What the action stands on: the bot, its one combat controller, its marks and its one registry of fights. */
export interface FightPlayerDependencies {
  readonly bot: Bot;
  readonly combat: CombatController;
  readonly foes: FoeMarks;
  readonly perception: Pick<CombatPerception, "forgetAttacker">;
  readonly registry: FightRegistry;
  readonly events: FightEvents;
}

type Admission = { readonly target: Entity } | { readonly refusal: string };

/** The loaded player the request names, or the refusal that says why not (spec D1): not you, loaded, in contact range, not known to be unhurtable. */
function admitFight({ bot, registry }: FightPlayerDependencies, player: string): Admission {
  if (player === bot.username) return { refusal: fightPlayerOutcomes.self(player) };
  const target = bot.players[player]?.entity;
  if (target === undefined || !target.isValid) return { refusal: fightPlayerOutcomes.notLoaded(player) };
  const distance = target.position.distanceTo(bot.entity.position);
  if (distance > HOSTILE_CONTACT_RANGE) return { refusal: fightPlayerOutcomes.tooFar(player, distance) };
  const earlier = registry.noDamage(target.id);
  if (earlier !== null) return { refusal: fightPlayerOutcomes.noDamageStands(player, earlier.swings, earlier.ticks) };
  return { target };
}

function refused(error: string): FightPlayerResult {
  return { status: "failed", error, fight: null, handoff: null };
}

/** Hand the body back as the hunt does; a stopped request has nothing to hand over to, and says so. */
async function handOffBody(combat: CombatController, signal: AbortSignal): Promise<CombatHandoff | { readonly kind: "interrupted"; readonly reason: string }> {
  if (signal.aborted) return { kind: "interrupted", reason: String(signal.reason) };
  try {
    return await combat.finish(signal);
  } catch (cause) {
    if (!signal.aborted) throw cause;
    return { kind: "interrupted", reason: String(signal.reason) };
  }
}

/** The engagement's end; a request stopped from outside while the controller was starting or tearing down is a `cancelled` end. */
async function engageTarget(
  { combat }: FightPlayerDependencies,
  target: Entity,
  signal: AbortSignal,
  watch: FightWatch,
  callOff: AbortSignal,
): Promise<CombatOutcome> {
  try {
    return await combat.engage(target.id, signal, "pursue", { satisfied: watch.satisfied, callOff });
  } catch (cause) {
    if (!signal.aborted) throw cause;
    return emptyCombatEvidence(target.id, "cancelled");
  }
}

/** Mark the player at admission, before the first swing (spec D2); one `foe_mark` row when it is a new mark. */
function markFoe({ foes, events }: FightPlayerDependencies, player: string): void {
  if (foes.has(player)) return;
  foes.mark(player);
  events.foeMark(player, true, "fight_player");
}

interface FightRun {
  readonly request: FightPlayerRequest;
  readonly target: Entity;
  readonly watch: FightWatch;
  readonly startedAge: number;
}

/** The engagement's end in words, with the numbers as they stand before the handoff; records a `no_damage` end. */
function endFight({ bot, combat, registry }: FightPlayerDependencies, { request, target, watch, startedAge }: FightRun, outcome: CombatOutcome): FightEnd {
  const ticks = (bot.time?.age ?? startedAge) - startedAge;
  const end = describeFightEnd(outcome, { player: request.player, stopWhen: request.stopWhen, watch, health: bot.health, limits: combat.policy.combat, ticks });
  if (end.outcome === "no_damage") registry.recordNoDamage(target.id, { swings: outcome.attacks, ticks });
  return end;
}

/** The result of an ended fight, with its counts; records the `fight_ended` row. */
function settleFight({ bot, foes, events }: FightPlayerDependencies, { request, watch }: FightRun, swings: number, end: FightEnd, handoff: Awaited<ReturnType<typeof handOffBody>>): FightPlayerResult {
  const fight = {
    target: request.player, outcome: end.outcome, met: end.outcome === "goal_met" ? watch.met : null,
    hitsLanded: watch.hitsLanded, hitsTaken: watch.hitsTaken, swings,
    targetDistance: watch.targetDistance, targetHealth: watch.targetHealth, health: bot.health, marked: foes.has(request.player), reason: end.reason,
  };
  events.fightEnded({ target: fight.target, outcome: fight.outcome, met: fight.met, hitsLanded: fight.hitsLanded, hitsTaken: fight.hitsTaken, swings: fight.swings, marked: fight.marked });
  const status = statusOfEnd(end.outcome, fight.swings);
  if (status === "succeeded" && handoff.kind !== "unsafe") return { status, fight, handoff };
  const error = handoff.kind === "unsafe" ? `${end.reason} [FIGHT_UNSAFE_HANDOFF] ${handoff.reason}` : end.reason;
  return { status: status === "succeeded" ? "partial" : status, error, fight, handoff };
}

/** The `fight_ended` row of a request whose controller or handoff threw: outcome `failed`, with the counts the watch saw. */
function recordFailedEnd({ foes, events }: FightPlayerDependencies, { request, watch }: FightRun): void {
  events.fightEnded({ target: request.player, outcome: "failed", met: null, hitsLanded: watch.hitsLanded, hitsTaken: watch.hitsTaken, swings: 0, marked: foes.has(request.player) });
}

/** One `fight_player` request, from admission to the handoff. */
async function runFight(deps: FightPlayerDependencies, request: FightPlayerRequest, signal: AbortSignal): Promise<FightPlayerResult> {
  const admission = admitFight(deps, request.player);
  if ("refusal" in admission) return refused(admission.refusal);
  const { bot, combat, registry, perception } = deps;
  const { target } = admission;
  markFoe(deps, request.player);
  const callOff = registry.start(request.player);
  using watch = watchFight(bot, target, request.stopWhen);
  const run = { request, target, watch, startedAge: bot.time?.age ?? 0 };
  let settled = false;
  try {
    const outcome = await engageTarget(deps, target, signal, watch, callOff);
    // The end of the fight is the end of this target's attack on us: only a hit after it re-arms the defence (spec D2), and the handoff must not defend against it.
    perception.forgetAttacker(target.id);
    watch.observe();
    const end = endFight(deps, run, outcome);
    const handoff = await handOffBody(combat, signal);
    settled = true;
    return settleFight(deps, run, outcome.attacks, end, handoff);
  } finally {
    perception.forgetAttacker(target.id);
    registry.end(request.player);
    // A fight that threw has an end too: the mark was written, so the log says the fight is over.
    if (!settled) recordFailedEnd(deps, run);
  }
}

/** `fight_player`: the shared combat controller against one player, started by the brain's choice and ended by its stop conditions or a call-off. */
export function createFightPlayerAction(deps: FightPlayerDependencies) {
  return defineAction({
    checkpointSchema: executionCheckpointSchema,
    name: FIGHT_PLAYER,
    description: FIGHT_PLAYER_DESCRIPTION,
    inputSchema: fightPlayerInputSchema,
    resultSchema: fightPlayerResultSchema,
    formatResult: formatFightPlayerResult,
    execution: { kind: "task" },
    annotations: fightPlayerAnnotations,
    parse: parseFightPlayerRequest,
    execute: (request: FightPlayerRequest, context: ActionContext) => runFight(deps, request, context.signal ?? new AbortController().signal),
  });
}
