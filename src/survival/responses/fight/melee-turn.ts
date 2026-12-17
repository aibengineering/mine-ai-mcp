import { PHYSICS_TICK_WALL_MS, waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import type { CombatOutcome } from "../../control/combat/contract.js";
import { isRangedAttacker } from "../../perception/combat/observations.js";
import { isHostile } from "../../perception/combat/threats.js";
import { hasSelfExplosion } from "../../../world/combat-data.js";
import { facing } from "../../weapons/aim.js";
import { MELEE_RANGE, type CombatLoadout } from "../../weapons/equipment.js";
import {
  canMeleeTarget,
  hasSweepBystander,
  meleeDistance,
  meleeKnockbackHazard,
  meleeStanceSafe,
  sweepsOnSwing,
  waitingForDescendingBody,
  waitingForDescendingCube,
} from "../../weapons/melee.js";
import type { EndermanFight } from "./enderman.js";
import { meleeAttackers, meleeStanceKey } from "./melee-stance.js";

import type { FightMovement } from "./movement.js";
import type { FightScene } from "./scene.js";
import type { FightWeapons } from "./weapons.js";

/** Any hostile in reach whose next action is a hit, not only the selected quarry. */
const meleeThreatInReach = (scene: FightScene): boolean =>
  scene.perception.read().some((threat) => threat.meleeImminent);

/** Read current directions again after guard readiness; holding commitments and refused routes retain the guard. */
export function needsMeleeStance(scene: FightScene, roof: EndermanFight, immediateGuard: boolean, defender = scene.target): boolean {
  if (!scene.bot.entity.onGround || !isHostile(defender) || scene.movement === "hold" || roof.state.kind === "committed")
    return false;
  const key = meleeStanceKey(scene, defender);
  if (scene.refusedStance !== key) scene.refusedStance = null;
  if (scene.refusedStance === key) return false;
  const attackers = meleeAttackers(scene, defender);
  const { world } = scene.navigation;
  if (immediateGuard) return meleeKnockbackHazard(world, scene.bot.entity.position, attackers, scene.bot.health) !== null;
  return !meleeStanceSafe(world, scene.bot.entity.position, attackers, scene.bot.health);
}

/** Selected-target and closer-contact attacks share routing, refused-route memory and guard fallback. */
export async function prepareMeleeStance(
  scene: FightScene, locomotion: FightMovement, roof: EndermanFight,
  guarded: boolean, immediateGuard: boolean, defender = scene.target,
): Promise<"ready" | CombatOutcome | null> {
  if (!needsMeleeStance(scene, roof, immediateGuard, defender)) return "ready";
  const attemptedStance = meleeStanceKey(scene, defender);
  const stopped = await locomotion.approach(guarded, null);
  if (scene.settled()) return null;
  // Contact stops can return no refusal while leaving a secondary attacker's corridor unsafe (P1 review, 2026-11-09).
  const unchangedHazard = attemptedStance === meleeStanceKey(scene, defender) && needsMeleeStance(scene, roof, immediateGuard, defender);
  if (stopped || unchangedHazard) scene.refusedStance = meleeStanceKey(scene, defender);
  if (stopped && !immediateGuard)
    return { ...scene.result("unreachable"), premise: "no_melee_stance", observation: `No supported melee stance: ${stopped}.` };
  if (!stopped) {
    await waitForPhysicsTicks(scene.bot, 1, scene.signal, { wallMs: PHYSICS_TICK_WALL_MS });
    return null;
  }
  return "ready";
}

/** One supported melee approach or ready swing; defensive contact keeps its guard. */
export async function runMeleeTurn(
  scene: FightScene,
  weapons: FightWeapons,
  locomotion: FightMovement,
  roof: EndermanFight,
  loadout: Extract<CombatLoadout, { kind: "melee" }>,
): Promise<CombatOutcome | null> {
  const guarded = loadout.shield !== null;

  if (meleeDistance(scene.bot, scene.target) > MELEE_RANGE && scene.holdsGround) {
    // A diving attacker crosses its old holding range between hits; confirmed quarry damage,
    // not distance, renews the engagement's existing no-progress bound (P4-29 a11 T3d).
    if (guarded) await weapons.raiseGuard();
    await scene.execution.run("hold", () => weapons.holdFacing(1));
    return null;
  }
  if (!canMeleeTarget(scene.bot, scene.target)) return approachMeleeTarget(scene, weapons, locomotion, guarded);
  // Once an attacker is in reach of our shielded bot, combat must retain facing.
  // Routing to a safer stance on the Nether slope turned the shield away
  // and admitted repeated enderman hits. Only a lethal push corridor overrides
  // this defence; an unreachable stance falls back to it until the scene changes.
  // A caller holding a position likewise owns where to stand.
  // Explicit pursuit can observe anger after admission, before attribution
  // records a hit. That contact still needs the current shielded stance.
  const immediateGuard =
    guarded &&
    (scene.perception.attackerIds.has(scene.target.id) ||
      meleeThreatInReach(scene) ||
      weapons.volleyActive() ||
      isRangedAttacker(scene.bot, scene.target) ||
      (scene.heightLimitedTarget && (scene.defendingAtStart || scene.roofTargetHostile())));
  const stance = await prepareMeleeStance(scene, locomotion, roof, guarded, immediateGuard);
  if (stance !== "ready") return stance;
  return swingFromMeleeStance(scene, weapons, roof, loadout, immediateGuard);
}

/** Closing the distance keeps the shield toward contacts and separates route failure from target death. */
async function approachMeleeTarget(
  scene: FightScene, weapons: FightWeapons, locomotion: FightMovement, guarded: boolean,
): Promise<CombatOutcome | null> {
  // A cube hops and a body over open cells above reach (a blaze's height) comes down by itself: neither is climbed to.
  if (
    scene.movement === "hold" || scene.position.plan ||
    waitingForDescendingCube(scene.bot, scene.target) ||
    waitingForDescendingBody(scene.bot, scene.navigation.world, scene.target)
  ) {
    if (guarded) await weapons.raiseGuard();
    await scene.execution.run("hold", () => weapons.holdFacing(1));
    return null;
  }
  // Turn toward an off-axis volley with the shield raised before
  // resuming approach. Beyond melee reach this does not wait out the
  // volley; standing through every draw let retreating skeletons escape.
  if (guarded && weapons.volleyActive() && !facing(scene.bot, scene.target)) {
    await weapons.raiseGuard();
    await weapons.faceGuard();
    return null;
  }
  // Closing is exactly when the guard is needed, and approach lowers a
  // shield it is not told to keep. A mob already in reach of the bot - the
  // quarry or the one beside it - is answered before the step, not after
  // its first swing.
  const stopped = await locomotion.approach(
    guarded && (weapons.projectileDefence() !== null || weapons.volleyActive() || meleeThreatInReach(scene)),
    guarded && isRangedAttacker(scene.bot, scene.target) ? locomotion.volleyStop : null,
  );
  // A route also stops when its target dies mid-way, which is not a
  // reachability verdict: the next iteration reports what settled it.
  if (stopped && !scene.settled()) {
    if (scene.settled()) return null;
    return { ...scene.result("unreachable"), observation: `Combat approach stopped: ${stopped}.` };
  }
  return null;
}

/** Guard readiness and aiming cannot authorize a swing from footing the attacker has made lethal meanwhile. */
async function swingFromMeleeStance(
  scene: FightScene, weapons: FightWeapons, roof: EndermanFight,
  loadout: Extract<CombatLoadout, { kind: "melee" }>, immediateGuard: boolean,
): Promise<CombatOutcome | null> {
  const guarded = loadout.shield !== null;
  if (guarded) {
    // A melee swing keeps the shield raised. Waiting out a volley here
    // let retreating skeletons leave reach before every attack, and a
    // charged blaze could wait indefinitely. Only a bow needs to lower
    // its guard for an attack window.
    await weapons.raiseGuard();
    if (scene.settled()) return null;
    if (weapons.volleyActive()) scene.projectileGuards++;
  }
  if (await weapons.readyWeapon(loadout) === "interrupted") return null;
  if (guarded) await weapons.faceGuard();
  else await weapons.face();
  if (scene.settled()) return null;
  if (!canMeleeTarget(scene.bot, scene.target)) return null;
  // The attacker can circle during shield readiness or the weapon
  // cooldown. Its old direction does not establish this swing's footing.
  if (needsMeleeStance(scene, roof, immediateGuard)) return null;
  // A bystander can enter during shield readiness or aiming. Select the
  // non-sweeping loadout on the next iteration before any attack lands.
  if (sweepsOnSwing(scene.bot, loadout.weapon) && hasSweepBystander(scene.bot, scene.target)) return null;
  if (!scene.policy.combat.melee)
    return {
      ...scene.result("capability_blocked"),
      reason: "policy",
      observation: "[COMBAT_CONSTRAINED] Melee is prohibited and no permitted shot is available.",
    };
  await scene.execution.run("swing", () => strikeMeleeTarget(scene, weapons, loadout));
  return null;
}

/** A clearance swing owns sprint and releases it even when the strike throws. */
async function strikeMeleeTarget(
  scene: FightScene, weapons: FightWeapons, loadout: Extract<CombatLoadout, { kind: "melee" }>,
): Promise<void> {
  // Knockback is a property of this hit, not a separate fight mode. Report
  // the clearance obligation and let shared policy choose the next effect.
  const knockback = hasSelfExplosion(scene.target.name, scene.bot.version);
  if (knockback) {
    weapons.itemUse.lowerShield();
    scene.bot.setControlState("sprint", true);
  }
  try { if (!weapons.strike(scene.target, loadout)) return; }
  finally { if (knockback) scene.bot.setControlState("sprint", false); }
  if (knockback) scene.perception.creeperClearance.require(
    scene.perception.creeperClearance.observe(scene.perception.tick, scene.perception.resolvedIds)
      .filter(threat => threat.id === scene.target.id),
  );
  await weapons.readyWeapon(loadout);
}
