import type { ResponseExclusion } from "../../control/contract.js";
import type { Facts } from "../../state/answered.js";
import type { CombatPolicy } from "./contract.js";
import { needsCombatRecovery } from "./health.js";
import type { EvadeReason, HostileDirective, HostileThreat } from "./response.js";
import { compareTargets, type TargetFacts } from "./target-utility.js";
import type { ThreatAssessment } from "../../perception/combat/threat-assessment.js";
import type { ShelterEstimate } from "../../responses/shelter-estimate.js";
import { bareHand } from "../../../world/combat-data.js";

/** Intent authorizes a quarry; automatic engagement permission does not erase it. */
export type CombatPurpose =
  /** `quarry` names species an admitted hunt is deliberately pursuing; contact with them is fought, not fled. */
  | { readonly kind: "automatic"; readonly quarry?: readonly string[] }
  | { readonly kind: "pursuit"; readonly targetId: number; readonly minimumHealth: number }
  | { readonly kind: "contact_defence"; readonly targetId: number }
  | { readonly kind: "recovery"; readonly targetId: number | null }
  | { readonly kind: "handoff" };

export interface CombatContact extends HostileThreat {
  readonly relationship: {
    readonly avoid: boolean;
    readonly defend: boolean;
    readonly attention: "on_sight" | "observed_attack" | "inferred_head_gaze" | "unknown";
  };
  readonly inContact: boolean;
  readonly inReach: boolean;
  readonly defendsOnContact: boolean;
  readonly ranged: boolean;
  readonly utility: TargetFacts;
}

/** A single observation is consumed by a pure decision. No controls or world reads here. */
export interface CombatDecisionFacts {
  readonly policy: Readonly<CombatPolicy>;
  readonly health: number;
  readonly burning: boolean;
  readonly hideAllowed: boolean;
  readonly recoveryAvailable: boolean;
  readonly weapon: boolean;
  readonly assessment: ThreatAssessment;
  readonly rangedWeapon: boolean;
  readonly shield: boolean;
  readonly contacts: readonly CombatContact[];
  readonly fireball: HostileThreat | null;
  /** Target -> retained failed-fight entry for the current scope, independently of reachability. */
  readonly answeredFights: ReadonlyMap<number, number>;
  /** Quarry damage exhaustion remains answered even when contact is reachable. */
  readonly quarryAnsweredFights?: ReadonlySet<number>;
  /** Targets whose retained fight failure is a refused stance, kept although their contact is in reach. */
  readonly reachHeldFights?: ReadonlySet<number>;
  /**
   * Decision order of combat a2: 1 a healing hide before the margin withdrawal;
   * 2 the no-recovery helper on the no-candidate return and an answered recovery; 3 cover with a contact in reach.
   * Absent in older captures, which keep their order.
   */
  readonly a2DecisionVersion?: 1 | 2 | 3;
  /** 1 admits unrelated ranged safety during requested combat; 2 also versions spent-flight selection. */
  readonly a3DecisionVersion?: 1 | 2;
  /**
   * P4-26 part 2: 1 selects the no-recovery ordering of `noRecoveryHide` (cover from a shooter). Absent in older
   * captures, which keep the preserved order; no default upgrades them.
   */
  readonly p426DecisionVersion?: 1;
  /**
   * Plan 2026-12-13-l6fix-fight-health: 1 hands a contact-defence fight below `critical_health` over to the automatic
   * hide or evade. Absent in older captures, which keep their answer (fight); only `observeCombatDecision` sets it.
   */
  readonly contactHealthVersion?: 1;
  /** `permitsProtectiveHide(policy)` and not in water or lava; absent means false inside version 1. */
  readonly protectiveHideAllowed?: boolean;
  /** The failure kind retained for this cell's first flight, null while unanswered; absent means null inside version 1. */
  readonly answeredEvade?: string | null;
  /**
   * P4-26 part 3: what the construction would do here (`estimateShelter`), read only when a contact exists. A hide whose
   * shell cannot close is no hide (`shellBuildable`). Absent in older captures and with no contact: the old order decides.
   */
  readonly shelter?: ShelterEstimate;
  readonly answered: ReadonlySet<string>;
}

/** Whether a hide's shell can close here: a capture without the estimate (older, or no contact) keeps the old order. */
export function shellBuildable(facts: CombatDecisionFacts): boolean {
  return facts.shelter === undefined || facts.shelter.closes;
}

/**
 * Why the estimate refused a hide the stance permits, else null: the words the model reads beside the old order's
 * answer (`; no shelter: <why>`). A stance with no hide permitted refused nothing, so it says nothing.
 */
export function shellRefusal(facts: CombatDecisionFacts): string | null {
  if (shellBuildable(facts) || !(facts.hideAllowed || facts.protectiveHideAllowed === true)) return null;
  return facts.shelter?.why ?? "the shell cannot close here";
}

/** `; no shelter: <why>` after a refused hide's wording, nothing when no hide was refused. */
export function withShellRefusal(facts: CombatDecisionFacts, text: string): string {
  const why = shellRefusal(facts);
  return why === null ? text : `${text}; no shelter: ${why}`;
}

/** Automatic defence can hold contact without authorizing a pursuit at low health. */
export function decideFightMovement(facts: {
  readonly policy: Readonly<CombatPolicy>;
  readonly health: number;
  readonly target: { readonly name: string; readonly defendsOnContact: boolean } | null;
}): "hold" | "pursue" {
  return facts.policy.engagement === "defend_only" ||
    needsCombatRecovery(facts.health, facts.policy.engage_min_health) ||
    (!facts.policy.melee && !facts.policy.bow) ||
    facts.target?.defendsOnContact ||
    facts.target?.name === "enderman"
    ? "hold"
    : "pursue";
}

/** The exact pure inputs and output, converted once at the receipt boundary. */
export function combatDecisionEvidence(
  facts: CombatDecisionFacts,
  purpose: CombatPurpose,
  decision: HostileDirective,
): Facts {
  const { shelter, ...recorded } = facts;
  return {
    purpose: { ...purpose },
    inputs: {
      ...recorded,
      assessment: {
        ...facts.assessment,
        bot: { ...facts.assessment.bot }, weapon: { ...facts.assessment.weapon }, source: { ...facts.assessment.source },
        contacts: facts.assessment.contacts.map((contact) => ({ ...contact,
          explosion: contact.explosion ? { ...contact.explosion } : null })),
      },
      policy: { ...facts.policy, terrain: { ...facts.policy.terrain } },
      contacts: facts.contacts.map((contact) => ({
        ...contact,
        position: { ...contact.position },
        relationship: { ...contact.relationship },
        utility: { ...contact.utility },
      })),
      fireball: facts.fireball ? { ...facts.fireball, position: { ...facts.fireball.position } } : null,
      answeredFights: [...facts.answeredFights],
      quarryAnsweredFights: [...(facts.quarryAnsweredFights ?? [])],
      reachHeldFights: [...(facts.reachHeldFights ?? [])],
      answered: [...facts.answered],
      ...(shelter && { shelter: { ...shelter } }),
    },
    decision:
      "threats" in decision
        ? { ...decision, threats: decision.threats.map((threat) => ({ ...threat, position: { ...threat.position } })) }
        : { ...decision },
  };
}

/** Explain a refused automatic decision using its actual permissions and retained answers. */
export function combatResponseExclusions(
  facts: CombatDecisionFacts,
  reason: string,
  entries: ReadonlyMap<string, number>,
): readonly { response: string; excluded: ResponseExclusion }[] {
  const unavailable = { kind: "infeasible_now", premise: reason } as const;
  const answered = (response: string, fallback: ResponseExclusion): ResponseExclusion => {
    const entry = entries.get(response);
    return entry === undefined ? fallback : { kind: "answered", entry };
  };
  const policy = facts.policy;
  const refusal = shellRefusal(facts);
  const hide: ResponseExclusion =
    policy.hide === "never"
      ? { kind: "prohibited", field: "hide" }
      : policy.hide === "when_recovery_possible" && policy.recover === "never"
        ? { kind: "prohibited", field: "recover" }
        : refusal !== null
          ? { kind: "missing_equipment", item: refusal }
        : !facts.hideAllowed
          ? { kind: "missing_equipment", item: "food or an observed source of regeneration" }
          : answered("hide", answered("recovery", unavailable));
  const fight: ResponseExclusion =
    !policy.melee && !policy.bow ? { kind: "prohibited", field: "melee,bow" } : answered("fight", unavailable);
  // A spent second flight vetoes withdrawal first (`withdraw`), so its entry names the physical `evade` exclusion.
  const second = facts.answered.has("evade_second") ? entries.get("evade_second") : undefined;
  const evade: ResponseExclusion = !policy.retreat
    ? { kind: "prohibited", field: "retreat" }
    : second !== undefined ? { kind: "answered", entry: second } : answered("evade", unavailable);
  return [
    { response: "fight", excluded: fight },
    { response: "hide", excluded: hide },
    { response: "evade", excluded: evade },
    ...(facts.fireball
      ? [
          {
            response: "deflect",
            excluded: !policy.melee
              ? { kind: "prohibited" as const, field: "melee" }
              : answered("deflect", unavailable),
          },
        ]
      : []),
  ];
}

/** Immediate defence remains available even when withdrawal is prohibited or spent. */
function defendContact(facts: CombatDecisionFacts, threats: readonly HostileThreat[]): HostileDirective {
  const { policy, contacts, answered } = facts;
  const target = contacts.find(
    (threat) =>
      !fightAnswered(facts, threat.id) &&
      threat.relationship.defend &&
      (threat.inReach || (policy.shield && facts.shield && threat.ranged && threat.inContact)),
  );
  return target && !answered.has("fight") && (policy.melee || (policy.shield && facts.shield))
    ? { kind: "fight", targetId: target.id, threats }
    : blocked(
        `No permitted response can progress. Retreat ${policy.retreat ? "answered" : "prohibited"}; no authorized immediate defence.`,
      );
}

/**
 * Defend-only contact defence of a target in reach. While withdrawal is open the target out of reach would be
 * `evade("withdraw")`, so a fight on a contact that is in reach ends when that contact leaves reach (`endsOnContactLoss`).
 * Defence the policy leaves no withdrawal for (retreat prohibited or the evade answered) and shield defence of a contact
 * out of reach end as they always did.
 */
function defendReachedContact(facts: CombatDecisionFacts, threats: readonly HostileThreat[]): HostileDirective {
  const defence = defendContact(facts, threats);
  if (defence.kind !== "fight" || !facts.policy.retreat || facts.answered.has("evade")) return defence;
  const defended = facts.contacts.find((contact) => contact.id === defence.targetId);
  return defended?.inReach ? { ...defence, endsOnContactLoss: true } : defence;
}

/** A retained fight failure excludes only its target, unless the whole response is answered. */
function fightAnswered(facts: CombatDecisionFacts, targetId: number): boolean {
  const inReach = facts.health >= facts.policy.engage_min_health &&
    facts.contacts.some(contact => contact.id === targetId && contact.inReach);
  return facts.answered.has("fight") || facts.quarryAnsweredFights?.has(targetId) === true ||
    facts.reachHeldFights?.has(targetId) === true ||
    (!inReach && facts.answeredFights.has(targetId));
}

/** Keep refusal wording shared by purpose and withdrawal branches. */
function blocked(why: string): HostileDirective {
  return { kind: "constrained", reason: `[COMBAT_CONSTRAINED] ${why}` };
}

/**
 * P4-26 D5: a first flight that ran out of clock or route (not one stopped, failed or ended on the wall) earns one more
 * flight before contact defence, once per cell: with no shooter in sight and a melee margin that is unknown or under
 * `fight_margin`. Only the automatic purpose of version 1 reads it.
 */
function secondFlightDue(facts: CombatDecisionFacts): boolean {
  const margin = facts.assessment.margin;
  return facts.answered.has("evade") && facts.answeredEvade === "flight_ran_out" &&
    !facts.contacts.some((contact) => contact.ranged) && (margin === null || margin < facts.policy.fight_margin);
}

/**
 * Combat a3 v2: a first flight that ran out of clock or route while a shooter we may defend against is among the
 * contacts. Cover first (a hurt bot, no quarry, the helper's own eligibility), then immediate defence when it can fight,
 * then the one second flight. Null leaves the preserved spent-withdrawal order to decide, so a contact defence, a
 * permitted shield or an explosive escape keep theirs.
 */
function spentRangedFlight(facts: CombatDecisionFacts, quarry: ReadonlySet<string>, threats: readonly HostileThreat[]): HostileDirective | null {
  const { policy, contacts } = facts;
  if ((facts.a3DecisionVersion ?? 0) < 2 || !facts.answered.has("evade") || facts.answeredEvade !== "flight_ran_out") return null;
  if (!contacts.some((contact) => contact.ranged && contact.relationship.defend) || explosiveEscape(facts)) return null;
  const cover = facts.health < policy.engage_min_health && !contacts.some((contact) => quarry.has(contact.name))
    ? noRecoveryHide(facts, threats) : null;
  if (cover) return cover;
  if (defendContact(facts, threats).kind === "fight") return null;
  return policy.retreat ? { kind: "evade", threats, safeRange: policy.evade_safe_range, reason: "second_flight" } : null;
}

/** A spent automatic withdrawal falls back to contact defence rather than repeating the evade. */
function withdraw(facts: CombatDecisionFacts, purpose: CombatPurpose, threats: readonly HostileThreat[], reason: EvadeReason): HostileDirective {
  if (purpose.kind === "automatic" && facts.p426DecisionVersion === 1) {
    // The spent second flight is checked first: its cell may have no first-flight answer at all.
    if (facts.answered.has("evade_second")) return defendContact(facts, threats);
    if (facts.policy.retreat && secondFlightDue(facts))
      return { kind: "evade", threats, safeRange: facts.policy.evade_safe_range, reason: "second_flight" };
    const spent = spentRangedFlight(facts, new Set(purpose.quarry ?? []), threats);
    if (spent) return spent;
  }
  return facts.policy.retreat && !facts.answered.has("evade")
    ? { kind: "evade", threats, safeRange: facts.policy.evade_safe_range, reason }
    : purpose.kind === "automatic"
      ? defendContact(facts, threats)
      : blocked(purpose.kind === "recovery" || purpose.kind === "handoff"
        ? withShellRefusal(facts, "Withdrawal is prohibited or answered for this scope.")
        : "Withdrawal is prohibited or answered for this scope.");
}

/**
 * A contact-defence fight that ends because health fell under `critical_health` and the reflex's hide or evade takes over
 * (`contactHealthVersion` 1). `evade("unreachable")` is the answered-target answer, which keeps its recovery run.
 */
export function isHealthHandover(purpose: CombatPurpose, directive: HostileDirective): boolean {
  return purpose.kind === "contact_defence" &&
    (directive.kind === "hide" || (directive.kind === "evade" && directive.reason !== "unreachable"));
}

export function decideCombatResponse(facts: CombatDecisionFacts, purpose: CombatPurpose): HostileDirective {
  const { policy, contacts, health, answered } = facts;
  const threats = contacts.map(({ id, name, position, distance }) => ({ id, name, position, distance }));
  const evade = (reason: EvadeReason) => withdraw(facts, purpose, threats, reason);
  const hideAvailable = facts.hideAllowed && !answered.has("hide") && shellBuildable(facts);

  if (facts.fireball && policy.melee && !answered.has("deflect"))
    return { kind: "deflect", targetId: facts.fireball.id, reason: "incoming_fireball", threats: [facts.fireball] };
  if (purpose.kind === "contact_defence" && fightAnswered(facts, purpose.targetId)) return evade("unreachable");
  if (purpose.kind === "contact_defence" && facts.contactHealthVersion === 1 && health < policy.critical_health) {
    // Hurt badly: the reflex's own answer when it is a hide or evade; any other answer keeps the fight (never stand still).
    const own = decideAutomaticCombat(facts, { kind: "automatic" }, threats);
    if (own.kind === "hide" || own.kind === "evade") return own;
  }
  if (purpose.kind === "contact_defence")
    return policy.melee || policy.bow || (policy.shield && facts.shield)
      ? { kind: "fight", targetId: purpose.targetId, threats }
      : blocked("No permitted attack or shield capability remains for contact defence.");
  if (purpose.kind === "recovery") {
    if (answered.has("recovery")) return blocked("Protected recovery is exhausted under unchanged recovery premises.");
    if (policy.recover === "never" || !facts.recoveryAvailable)
      return blocked(
        "Recovery is prohibited or no carried food, sufficient hunger or regeneration effect can restore health.",
      );
    return hideAvailable ? { kind: "hide", threats, reason: "hurt" } : evade("withdraw");
  }
  if (purpose.kind === "handoff") {
    if (health < policy.engage_min_health && hideAvailable) return { kind: "hide", threats, reason: "hurt" };
    if (policy.retreat && !answered.has("evade")) return evade("withdraw");
    return hideAvailable
      ? { kind: "hide", threats, reason: "cornered" }
      : blocked(withShellRefusal(facts, "No permitted, unanswered handoff response remains."));
  }
  if (purpose.kind === "pursuit") {
    if (fightAnswered(facts, purpose.targetId)) return evade("unreachable");
    if (needsCombatRecovery(health, purpose.minimumHealth))
      return decideCombatResponse(facts, { kind: "recovery", targetId: purpose.targetId });
    return policy.melee || policy.bow
      ? { kind: "fight", targetId: purpose.targetId, threats }
      : blocked("The requested target remains authorized, but both attack capabilities are prohibited.");
  }

  return decideAutomaticCombat(facts, purpose, threats);
}

/** Rank attackable contacts with assessed explosives last, keeping quarry and utility preferences. */
function chooseAutomaticTarget(facts: CombatDecisionFacts, candidates: readonly CombatContact[], quarry: ReadonlySet<string>): CombatContact | undefined {
  const explosiveIds = new Set(facts.assessment.contacts.filter((contact) => contact.explosion !== null).map((contact) => contact.id));
  return candidates.filter((contact) => !fightAnswered(facts, contact.id)).sort((a, b) =>
    Number(explosiveIds.has(a.id)) - Number(explosiveIds.has(b.id)) ||
    Number(quarry.has(b.name)) - Number(quarry.has(a.name)) ||
    compareTargets(a.utility, b.utility) || a.id - b.id)[0];
}

/** Explosive contact the bot cannot answer: a bare hand, or several explosives with no permitted ranged weapon. */
function explosiveEscape(facts: CombatDecisionFacts): boolean {
  const { assessment, policy } = facts;
  const explosives = assessment.contacts.filter((threat) => threat.explosion !== null);
  return explosives.some((threat) => threat.inContact) &&
    (assessment.weapon.damage <= bareHand(assessment.source.version).attackDamage ||
      (explosives.length > 1 && (!policy.bow || !facts.rangedWeapon)));
}

/**
 * The contacts cover is worth taking against: a shooter among them and no contact in reach (P4-26 D3). From combat a2 v3
 * (spike arms R and M of run 52, both went): also every contact in reach a shooter, or a melee contact in reach beside a
 * shooter in contact. A melee contact in reach with no shooter in contact stays the rejected D4 class.
 */
function shooterCoverClass(facts: CombatDecisionFacts): boolean {
  const { contacts } = facts;
  if (!contacts.some((contact) => contact.ranged)) return false;
  const reached = contacts.filter((contact) => contact.inReach);
  if (reached.length === 0) return true;
  return (facts.a2DecisionVersion ?? 0) >= 3 &&
    (reached.every((contact) => contact.ranged) || contacts.some((contact) => contact.ranged && contact.inContact));
}

/** A bot out of cover is hit by every contact being a shooter: `reachMatters` keeps the old reading, a contact in reach ends it. */
function exposedToShooters(facts: CombatDecisionFacts, reachMatters: boolean): boolean {
  return (facts.burning || !facts.policy.shield || !facts.shield) &&
    facts.contacts.every((threat) => threat.ranged && !(reachMatters && threat.inReach));
}

/**
 * P4-26 D3, a bot with no recovery source (spike 2026-12-06: D3 passed, D4 did not): with a shooter and no contact in
 * reach it closes in on cover, whatever healing guards say (an answered recovery is no protective guard). Null for
 * everything else, so the preserved order decides exactly as before P4-26: cover not permitted or already answered
 * withdraws as that order does, and a melee contact (a contact in reach, no shooter) is the rejected D4 class.
 * From combat a2 v2 a recovery source whose recovery is answered is no source either: the bot cannot heal in that cell
 * as one with no food, and an answered recovery is no protective guard.
 */
function noRecoveryHide(facts: CombatDecisionFacts, threats: readonly HostileThreat[]): HostileDirective | null {
  const cannotHeal = !facts.recoveryAvailable || ((facts.a2DecisionVersion ?? 0) >= 2 && facts.answered.has("recovery"));
  if (facts.p426DecisionVersion !== 1 || !cannotHeal || !shellBuildable(facts)) return null;
  return shooterCoverClass(facts) && facts.protectiveHideAllowed === true && !facts.answered.has("hide")
    ? { kind: "hide", threats, reason: "cover" }
    : null;
}

/** Automatic engagement weighs melee advantage; explicit pursuit and contact defence bypass it. */
function decideAutomaticCombat(facts: CombatDecisionFacts, purpose: Extract<CombatPurpose, { kind: "automatic" }>, threats: readonly HostileThreat[]): HostileDirective {
  const { policy, contacts, health, answered, assessment } = facts;
  const evade = (reason: EvadeReason) => withdraw(facts, purpose, threats, reason);
  const hideAvailable = facts.hideAllowed && !answered.has("hide") && shellBuildable(facts);
  const hurtBadly = health < policy.critical_health;
  if (!(hurtBadly ? threats.length > 0 : contacts.some((threat) => threat.inContact))) return { kind: "none" };
  if (hurtBadly) {
    // Before the healing hide and outside its guards; an explosive escape never takes cover (the old order decides).
    const cover = explosiveEscape(facts) ? null : noRecoveryHide(facts, threats);
    if (cover) return cover;
    return hideAvailable && !answered.has("recovery") ? { kind: "hide", threats, reason: "hurt" } : evade("hurt");
  }
  if (!policy.melee && !policy.bow) return evade("withdraw");
  // A hunted species is the request's objective. Health rules above still
  // withdraw from it; nothing below does, because the hunt owns giving up on
  // a quarry it cannot fight, and it does so by its own stop counts.
  const quarry = new Set(purpose.quarry ?? []);
  const hunted = (threat: CombatContact) => quarry.has(threat.name);
  const candidates = contacts.filter(
    (threat) =>
      threat.inContact &&
      (health < policy.engage_min_health || !threat.defendsOnContact || threat.inReach || hunted(threat)),
  );
  const target = chooseAutomaticTarget(facts, candidates, quarry);
  if (!target) {
    if (!candidates.some((threat) => !hunted(threat))) return { kind: "none" };
    // Every candidate's fight is answered (combat a2 v2): the helper has the eligibility of its call below (hurt, every
    // candidate authorized and not hunted, no explosive escape); a null or an unpermitted cover keeps the evade.
    const cover = (facts.a2DecisionVersion ?? 0) >= 2 && health < policy.engage_min_health &&
      candidates.every((threat) => threat.relationship.defend && !hunted(threat)) && !explosiveEscape(facts)
      ? noRecoveryHide(facts, threats) : null;
    return cover ?? evade("unreachable");
  }
  // Cover for a bot with no recovery source: hurt, or the old cornered-hide candidate. Quarry, attack authorization
  // and the explosive escape keep their decisions; with no cover the preserved order below decides.
  const cover = !hunted(target) && target.relationship.defend && !explosiveEscape(facts) &&
    (health < policy.engage_min_health || (answered.has("evade") && hideAvailable))
    ? noRecoveryHide(facts, threats) : null;
  if (cover) return cover;
  if (answered.has("evade") && hideAvailable && !answered.has("recovery") && !hunted(target))
    return { kind: "hide", threats, reason: "cornered" };
  if (!target.relationship.defend && !hunted(target)) return evade("observed_aggression");
  if (explosiveEscape(facts)) return evade("explosive");
  const needsRangedRecovery = exposedToShooters(facts, true);
  const endermanInContact = contacts.some((threat) => threat.name === "enderman" && threat.inContact);
  if (
    (facts.a2DecisionVersion ?? 0) >= 1 && facts.recoveryAvailable && health < policy.engage_min_health && hideAvailable &&
    !answered.has("recovery") &&
    (exposedToShooters(facts, (facts.a2DecisionVersion ?? 0) < 3) || endermanInContact)
  )
    return { kind: "hide", threats, reason: "hurt" };
  if (
    !hunted(target) && (assessment.contacts.some((contact) => contact.inContact && contact.unknownMelee) ||
      (assessment.margin !== null && assessment.margin < policy.fight_margin &&
        !(policy.bow && facts.rangedWeapon && !contacts.some((contact) => contact.inReach))))
  )
    return evade("outmatched");
  if (health < policy.engage_min_health && hideAvailable && !answered.has("recovery") && needsRangedRecovery)
    return { kind: "hide", threats, reason: "hurt" };
  if (health < policy.engage_min_health) {
    if (
      hideAvailable &&
      !answered.has("recovery") &&
      endermanInContact
    )
      return { kind: "hide", threats, reason: "hurt" };
    return evade("hurt");
  }
  if (answered.has("fight")) return hunted(target) ? { kind: "none" } : evade("unreachable");
  return policy.engagement === "defend_only" && !hunted(target)
    ? target.inReach
      ? defendReachedContact(facts, threats)
      : evade("withdraw")
    : { kind: "fight", targetId: target.id, threats };
}
