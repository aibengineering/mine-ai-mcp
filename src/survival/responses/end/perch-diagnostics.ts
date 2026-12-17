// The perch request's decision records: each branch change, plus a heartbeat while an awaited route or dig is pending.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { monotonicNow } from "../../../utils/index.js";
import {
  dragonExposure,
  incomingDragonFireballs,
  perchedDragonContact,
  readDragonBreathHazards,
} from "../../../world/dragon-hazards.js";
import { dragonPhase, entityHealth, perchedDragonHead } from "../../../world/end-fight.js";
import type { PerchObservation } from "../../perception/combat/perch.js";
import type { SurvivalPolicy } from "../../policy/contract.js";
import type { Facts } from "../../state/answered.js";
import { meleeDistance } from "../../weapons/melee.js";

/** A position as a plain object: a record's `Facts` schema refuses a class instance. */
export const point = ({ x, y, z }: Vec3) => ({ x, y, z });

export interface PerchDiagnosticsSource {
  readonly bot: Bot;
  readonly dragon: Bot["entity"];
  readonly targetId: number;
  readonly observation: PerchObservation;
  readonly policy: () => Readonly<SurvivalPolicy>;
  readonly record: (evidence: Facts) => void;
  /** What the perch window holds now: the part it aims at and why it left the head. */
  readonly choice: () => { readonly part: Bot["entity"] | null; readonly fallbackReason: string | null };
}

/**
 * `report` names the branch just taken; `emit` records it again after 2 s while it stays the same (wire it to the
 * physics tick). These records never take part in movement decisions.
 */
export function createPerchDiagnostics(source: PerchDiagnosticsSource) {
  const { bot, dragon, targetId, observation } = source;
  let diagnostic = { reason: "starting", decidedAtMs: Date.now(), details: {} as Facts };
  let reportedReason: string | null = null, reportedAt = 0;
  const emit = () => {
    const now = monotonicNow();
    if (reportedReason === diagnostic.reason && now - reportedAt < 2000) return;
    [reportedReason, reportedAt] = [diagnostic.reason, now];
    const head = perchedDragonHead(bot, dragon);
    const { part, fallbackReason } = source.choice();
    source.record({ boundary: "dragon_perch", targetId, atMs: Date.now(),
      ...diagnostic, stage: observation.stage, lastBlockerText: observation.blockedBy,
      feet: point(bot.entity.position), grounded: bot.entity.onGround, health: bot.health,
      nativePhase: dragonPhase(bot, dragon), dragonHealth: entityHealth(bot, dragon), dragonPosition: point(dragon.position),
      estimatedHead: head ? point(head.position) : null,
      selectedPart: part ? { id: part.id, name: part.name ?? null, position: point(part.position),
        eyeDistance: meleeDistance(bot, part) } : null,
      fallbackReason,
      eyeToHeadDistance: head ? meleeDistance(bot, head) : null,
      maximumStrikeY: head ? head.position.y - 2.8 : null,
      cooldownReady: observation.ready, heldItem: bot.heldItem?.name ?? null,
      digPermitted: source.policy().combat.terrain.dig,
      clouds: readDragonBreathHazards(bot).map(c => ({ ...c })),
      currentCloudExposure: dragonExposure(bot, bot.entity.position),
      currentContact: perchedDragonContact(bot, bot.entity.position),
      incomingFireballIds: incomingDragonFireballs(bot).map(e => e.id),
    });
  };
  const report = (reason: string, details: Facts = {}) => {
    diagnostic = { reason, decidedAtMs: Date.now(), details };
    emit();
  };
  return { emit, report };
}
