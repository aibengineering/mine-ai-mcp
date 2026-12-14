// Melee estimates and the inclusive fight-margin boundary used to admit a hunt.
import type { ThreatAssessment } from "../../survival/perception/combat/threat-assessment.js";
import type { Bot } from "mineflayer";
import type { HostileContext } from "../../survival/control/combat/context.js";
import { assessContacts, assessSpecies } from "../../survival/control/combat/observation.js";
import { carriesRangedWeapon } from "../../survival/weapons/equipment.js";
import { huntMobOutcomes, type HuntMobRequest } from "./contract.js";
import { shieldRefusal } from "./shield-gate.js";

export interface HuntRefusal {
  readonly reason: string;
  readonly termination: "shield_required" | "outmatched";
}

/** Live policy and the connection's existing perception, shared by both admission and later legs. */
export interface HuntAdmissionDependencies {
  readonly shieldPermitted: () => boolean;
  readonly fightMargin: () => number;
  readonly combatPolicy: () => { readonly melee: boolean; readonly bow: boolean };
  readonly combatContext: HostileContext;
}

/** A species with no melee damage needs no melee-margin estimate. */
export function speciesFight(assessment: ThreatAssessment, fightMargin: number): {
  margin: number | null; fightMargin: number; estimate: "species";
} | undefined {
  const contact = assessment.contacts[0];
  if (!contact || (contact.damageSource === "none" && !contact.unknownMelee)) return undefined;
  return { margin: assessment.margin, fightMargin, estimate: "species" };
}

/** Equality is enough; only a priced melee fight without consent or a ranged exemption is refused. */
export function marginVerdict(
  margin: number | null,
  priced: boolean,
  fightMargin: number,
  allow: boolean,
  rangedOnly: boolean,
): "admitted" | "below" | "unknown" {
  if (allow || !priced || rangedOnly) return "admitted";
  if (margin === null) return "unknown";
  return margin < fightMargin ? "below" : "admitted";
}

/** Price a fresh species or the selected live target, keeping shield refusals first. */
function admissionRefusal(bot: Bot, request: HuntMobRequest, dependencies: HuntAdmissionDependencies,
  carried: number, target: Bot["entity"] | null): HuntRefusal | null {
  const shield = shieldRefusal(bot, request, dependencies.shieldPermitted, target ? { dropsCarried: carried } : null);
  if (shield) return { reason: shield, termination: "shield_required" };
  const policy = dependencies.combatPolicy();
  if (!policy.melee && !policy.bow) return null;
  const assessment = target
    ? assessContacts(bot, [{ id: target.id, name: request.mobName,
      distance: target.position.distanceTo(bot.entity.position), inContact: true }], dependencies.combatContext)
    : assessSpecies(bot, request.mobName);
  const fightMargin = dependencies.fightMargin();
  const fight = speciesFight(assessment, fightMargin);
  const verdict = marginVerdict(assessment.margin, fight !== undefined, fightMargin, request.allowBelowMargin,
    !policy.melee && policy.bow && carriesRangedWeapon(bot));
  if (verdict === "admitted") return null;
  const reason = target || carried > 0
    ? huntMobOutcomes.outmatchedLater(request.mobName, assessment.margin, fightMargin, carried, request.count)
    : assessment.margin === null
      ? huntMobOutcomes.outmatchedUnknown(request.mobName)
      : huntMobOutcomes.outmatched(request.mobName, assessment.margin, fightMargin, assessment.weapon.item, assessment.bot.armor);
  return { reason, termination: "outmatched" };
}

/** One run checks admission, every approach and contact, reporting each refusal to its lifetime owner. */
export function huntAdmissionChecks(bot: Bot, request: HuntMobRequest, dependencies: HuntAdmissionDependencies,
  dropsCarried: () => number, record: (refusal: HuntRefusal | null) => void): {
    admit(): HuntRefusal | null; leg(target: Bot["entity"]): HuntRefusal | null;
  } {
  const check = (target: Bot["entity"] | null) => {
    const refusal = admissionRefusal(bot, request, dependencies, dropsCarried(), target);
    record(refusal);
    return refusal;
  };
  return { admit: () => check(null), leg: (target) => check(target) };
}
