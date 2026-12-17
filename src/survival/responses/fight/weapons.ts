export const ARROW_RELEASE_GRACE_TICKS = 12;
export type GuardOutcome = "volley_finished" | "fight_ended" | "windup_limit" | "return_to_cover";
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import { monotonicNow } from "../../../utils/index.js";
import { PhysicsStoppedError, waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { tickBudgetWallMs } from "../../control/combat/progress.js";
import { serverPacedWallMs } from "../../../world/world-age.js";
import { attackAndRestart, swingReadiness } from "../../weapons/swing-readiness.js";
import { observedEyeHeight, STANDING_EYE_HEIGHT } from "../../../world/block-visibility.js";
import { exposedBodyFrom, nearestBodyPoint } from "../../../world/entity-geometry.js";
import { hasExposedBody } from "../../../world/entity-visibility.js";
import { familyIndexOf, hasItemFamily } from "../../../world/item-families.js";
import { gearDataFor } from "../../../world/gear-rank.js";
import { isRangedAttacker, positionThreat } from "../../perception/combat/observations.js";
import { arrowImpact, incomingShieldProjectiles } from "../../perception/combat/shield-projectiles.js";
import { arrowFlight } from "../../perception/combat/arrow-flight.js";
import { retreatGuardLimit } from "../../weapons/projectile-guard.js";
import { observeProjectileDefence } from "../../weapons/shield-facing.js";
import { isThreat } from "../../perception/combat/threats.js";
import { positionWorld } from "../../positioning/combat/geometry.js";
import { aimPoint } from "../../weapons/aim.js";
import { bowTrajectory, clearBowTrajectory } from "../../weapons/bow-trajectory.js";
import {
  BOW_DRAW_TICKS,
  equipCombatLoadout,
  MELEE_RANGE,
  permittedMeleeLoadout,
  permittedRangedLoadout,
  selectCombatLoadout,
  selectMeleeLoadout,
  selectRangedLoadout,
  shieldInOffHand,
  type CombatLoadout,
} from "../../weapons/equipment.js";
import { assessBowWindow } from "../../weapons/bow-window.js";
import { CombatItemUse } from "../../weapons/item-use.js";
import { drawUntilFull } from "../../weapons/draw-progress.js";
import { serverTickPace, type TickMark } from "../../../world/server-tick-pace.js";
import {
  canMeleeTarget,
  combatItemsForTarget,
  hasMeleeKnockbackRoom,
  hasSweepBystander,
  meleeDistance,
} from "../../weapons/melee.js";
import { shieldCoverage, shieldFacing } from "../../weapons/shield-facing.js";
import { hasSelfExplosion, mobCombatData } from "../../../world/combat-data.js";
import type { FightScene } from "./scene.js";
import { fightItems } from "./items.js";

type Entity = Parameters<Bot["attack"]>[0];
/** Credit a volley's server ticks while keeping a real-time exit if packets or client physics stop. */
function volleyBudget(bot: Bot, ticks: number): { readonly wallEnd: number; spent(): boolean } {
  const pace = serverTickPace(bot), mark = pace.mark();
  const wallEnd = mark.ms + serverPacedWallMs(ticks);
  return { wallEnd, spent: () => pace.creditedSince(mark) >= ticks || monotonicNow() >= wallEnd };
}

/** Weapon use belongs to this fight; connection-wide recovery survives interrupted fights. */
export class FightWeapons {
  readonly itemUse: CombatItemUse;
  readonly readiness;
  private volleyReleasedAt: TickMark | null = null;
  constructor(
    readonly scene: FightScene,
    readonly interruptions: { recoverFooting(): Promise<void>; returnToCover(): boolean },
  ) {
    this.readiness = swingReadiness(scene.bot);
    this.itemUse = new CombatItemUse(scene.bot, (ticks, wallEnd) => this.holdFacing(ticks, wallEnd),
      (event) => scene.reportDecision({ kind: "response", evidence: { boundary: "item_use", ...event } }));
    this.observeVolley();
  }
  observeVolley() {
    if (this.scene.perception.read().find((entry) => entry.id === this.scene.target.id)?.windingUp)
      this.volleyReleasedAt = serverTickPace(this.scene.bot).mark();
  }
  readonly contact = (): Entity | null => {
    const distance = canMeleeTarget(this.scene.bot, this.scene.target)
      ? Math.min(MELEE_RANGE, meleeDistance(this.scene.bot, this.scene.target)) : MELEE_RANGE;
    return (
      Object.values(this.scene.bot.entities)
        .filter(
          (entity) =>
            entity.id !== this.scene.target.id &&
            !this.scene.dead.has(entity.id) &&
            isThreat(this.scene.bot, entity, this.scene.perception) &&
            !hasSelfExplosion(entity.name, this.scene.bot.version) &&
            meleeDistance(this.scene.bot, entity) < distance,
        )
        .sort((a, b) => meleeDistance(this.scene.bot, a) - meleeDistance(this.scene.bot, b))
        .find((entity) => hasExposedBody(this.scene.bot, entity)) ?? null
    );
  };
  readonly face = async (entity = this.scene.target): Promise<void> => {
    await this.scene.bot.lookAt(aimPoint(this.scene.bot, entity), true);
    this.scene.signal.throwIfAborted();
  };
  readonly faceGuard = async (): Promise<void> => {
    await this.scene.bot.lookAt(shieldFacing(this.scene.bot, this.scene.target, this.scene.dead), true);
    this.scene.signal.throwIfAborted();
  };
  readonly projectileDefence = () => {
    const velocity = this.scene.bot.entity.velocity;
    // Reserve the distance the current horizontal motion can cover during
    // shield readiness. Actual hits always take priority over this warning.
    const allowance = Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0) * 5;
    return observeProjectileDefence(this.scene.bot, allowance);
  };
  /** An exposed warning and an already operating guard qualify the obstructed bow for a protected handoff. */
  readonly canProtectObstructedBow = (): boolean =>
    this.scene.policy.combat.shield && this.itemUse.shieldOperating && this.projectileDefence() !== null;

  /** Recheck before route admission, the actual look, and each subsequent movement write. */
  readonly obstructedBowWalkRefusal = (yaw: number): string | null => {
    const interruption = this.obstructedBowInterruption();
    if (interruption !== null) return interruption;
    if (!this.scene.policy.combat.shield || !this.itemUse.shieldReady) return "the off-hand shield is no longer ready";
    const defence = this.projectileDefence();
    if (!defence) return "the ranged warning cleared";
    return defence.imminent || !defence.aligned || !defence.coversHeading(yaw)
      ? "incoming projectile needs combat facing" : null;
  };

  /** These observations return ownership to the normal fight turn. */
  private readonly obstructedBowInterruption = (): string | null => {
    const { scene } = this;
    if (scene.signal.aborted || scene.ownerSignal.aborted || scene.settled() || scene.bot.health <= 0)
      return "the fight ended";
    if (scene.footingRecovery.needed) return "external impulse requires footing recovery";
    if (canMeleeTarget(scene.bot, scene.target) || this.contact()) return "a hostile entered melee reach";
    return this.hasClearShot() ? "the bow has a clear shot" : null;
  };

  /** Keep the guard under one volley budget after the route has released, including a refused dry-walk admission. */
  readonly holdObstructedGuard = (): Promise<"windup_limit" | null> =>
    this.scene.execution.run("guard", async () => {
      const { scene, itemUse } = this;
      const budget = volleyBudget(scene.bot, scene.policy.combat.volley_wait_ticks);
      while (this.obstructedBowInterruption() === null && this.projectileDefence()) {
        if (!scene.policy.combat.shield || !this.currentLoadout().shield) {
          if (itemUse.shieldRaised) itemUse.lowerShield();
          return null;
        }
        if (budget.spent()) return "windup_limit";
        if (!itemUse.shieldOperating) {
          if (itemUse.shieldRaised) itemUse.lowerShield();
          await this.raiseGuard({ wallEnd: budget.wallEnd, stop: budget.spent });
          if (this.obstructedBowInterruption() !== null || !this.projectileDefence()) return null;
        }
        if (budget.spent()) return "windup_limit";
        await this.faceGuard();
        if (!(await this.waitTickBefore(budget.wallEnd))) return "windup_limit";
      }
      return null;
    });
  /** Mineflayer sends movement immediately after physicsTick listeners return.
   * Forced look applies synchronously; awaiting the next tick would miss that send. */
  readonly aimGuardBeforeMovement = (): void => {
    if (!this.itemUse.shieldRaised || this.scene.signal.aborted || this.scene.footingRecovery.needed) return;
    const phase = this.scene.execution.snapshot(this.scene.attacks).phase;
    if (phase !== "guard" && phase !== "hold" && phase !== "swing" && phase !== "defend") return;
    const defence = this.projectileDefence();
    if (!defence) return;
    void this.scene.bot.lookAt(defence.facing, true).catch((error: unknown) => {
      this.scene.responseRequired.abort(error);
    });
  };
  readonly guardIncoming = async (): Promise<boolean> =>
    this.scene.execution.run("guard", async () => {
      this.scene.projectileGuards++;
      const initial = this.projectileDefence();
      if (initial) {
        await this.scene.bot.lookAt(initial.facing, true);
        this.scene.reportDecision({ kind: "response", evidence: {
          boundary: "projectile_guard", stage: "facing_applied",
          projectileIds: initial.projectiles.map(({ entity }) => entity.id),
          contacts: initial.projectiles.map(({ entity, contact, impactInTicks }) => ({ id: entity.id, contact: { x: contact.x, y: contact.y, z: contact.z }, impactInTicks })),
          heldProjectileId: initial.heldProjectileId, holdRemainingTicks: initial.holdRemainingTicks,
          windups: initial.windupForecasts.map(({ entity, releaseInTicks, impactInTicks }) => ({ id: entity.id, releaseInTicks, impactInTicks })),
          yaw: this.scene.bot.entity.yaw,
        } });
      }
      await this.raiseGuard();
      const budget = volleyBudget(this.scene.bot, this.scene.policy.combat.volley_wait_ticks);
      while (!budget.spent() && !this.scene.settled()) {
        const guarded = this.itemUse.shieldRaised;
        await this.maintainGuard();
        if (guarded && !this.itemUse.shieldRaised) return true;
        if (this.scene.footingRecovery.needed) await this.interruptions.recoverFooting();
        const defence = this.projectileDefence();
        if (!defence || (!defence.imminent && defence.aligned)) {
          this.scene.reportDecision({ kind: "response", evidence: {
            boundary: "projectile_guard", stage: "guard_exited", reason: defence ? "aligned_guard_can_advance" : "no_exposed_threat",
            projectileIds: defence?.projectiles.map(({ entity }) => entity.id) ?? [],
            windingUpIds: defence?.windingUp.map((entity) => entity.id) ?? [],
          } });
          return true;
        }
        await this.scene.bot.lookAt(defence.facing, true);
        this.scene.signal.throwIfAborted();
        if (!(await this.waitTickBefore(budget.wallEnd))) break;
      }
      return this.scene.settled();
    });
  /** Death ends attacking, but does not remove the volley already in flight. */
  readonly guardFinalVolley = async (): Promise<void> => {
    const pending = new Set(incomingShieldProjectiles(this.scene.bot, 2));
    if (!pending.size) return;
    await this.scene.execution.run("guard", async () => {
      this.scene.bot.clearControlStates();
      this.scene.reportDecision({ kind: "response", evidence: {
        boundary: "final_volley", stage: "started", projectileIds: [...pending].map((entity) => entity.id),
      } });
      // Bounded like the guard loop: a projectile that never clears cannot hold the body past the volley budget.
      const budget = volleyBudget(this.scene.bot, this.scene.policy.combat.volley_wait_ticks);
      while (pending.size && !budget.spent()) {
        await this.scene.responsiveness.checkpoint(this.scene.signal);
        this.scene.signal.throwIfAborted();
        await this.maintainGuard();
        if (!this.scene.policy.combat.shield || retreatGuardLimit(this.scene.bot, this.scene.policy.combat)) break;
        if (this.scene.footingRecovery.needed) await this.interruptions.recoverFooting();
        const defence = this.projectileDefence();
        const incoming = incomingShieldProjectiles(this.scene.bot, 2);
        for (const entity of pending)
          if (!incoming.includes(entity) && defence?.heldProjectileId !== entity.id) pending.delete(entity);
        // Do not extend this handoff for new shots or a surviving shooter's draw.
        const volley = incoming.filter((entity) => pending.has(entity));
        const held = defence && [...pending].some((entity) => entity.id === defence.heldProjectileId);
        if (!volley.length && !held) break;
        const { heading } = shieldCoverage(this.scene.bot.entity.position,
          volley.map((entity) => arrowImpact(this.scene.bot, entity, 2)?.position ?? arrowFlight(this.scene.bot, entity).position));
        await this.scene.bot.lookAt(held ? defence.facing : this.scene.bot.entity.position.offset(0, STANDING_EYE_HEIGHT, 0).plus(heading), true);
        this.scene.signal.throwIfAborted();
        await this.itemUse.raiseShield();
        // holdFacing intentionally stops at target death; this wait follows projectile lifetime instead.
        if (!(await this.waitTickBefore(budget.wallEnd))) break;
      }
      this.scene.reportDecision({ kind: "response", evidence: {
        boundary: "final_volley", stage: "ended", reason: pending.size ? "guard_unavailable" : "volley_clear",
      } });
    });
  };
  /**
   * Hold `ticks` physics ticks, but never past their wall twin (`tickBudgetWallMs`): slow or stopped ticks end the hold
   * early. Only the time spent waiting for ticks counts: a shield re-equip or a footing recovery in between is not
   * the server being slow, and must not cost the hold its ticks.
   */
  readonly holdFacing = async (ticks: number, wallEnd = Infinity): Promise<"held" | "interrupted"> => {
    const limitMs = Math.min(tickBudgetWallMs(ticks), wallEnd - monotonicNow());
    let waitedMs = 0;
    for (let held = 0; held < ticks; held += 1) {
      this.scene.signal.throwIfAborted();
      if (waitedMs >= limitMs || monotonicNow() >= wallEnd || this.scene.settled() || this.interruptions.returnToCover()) return "interrupted";
      await this.maintainGuard();
      if (this.scene.footingRecovery.needed) await this.interruptions.recoverFooting();
      if (this.scene.settled() || this.interruptions.returnToCover()) return "interrupted";
      if (this.itemUse.shieldRaised) await this.faceGuard();
      else await this.face();
      const waitStart = monotonicNow();
      const ticked = await this.waitTickBefore(Math.min(wallEnd, waitStart + limitMs - waitedMs));
      waitedMs += monotonicNow() - waitStart;
      if (!ticked) return "interrupted";
    }
    return "held";
  };
  /**
   * Wait one physics tick, at most until `wallEnd` on `monotonicNow()`. False when the wall time ran out first (the
   * ticks stopped or crawled): the caller leaves its loop. An abort still rejects with the signal's reason.
   */
  private readonly waitTickBefore = async (wallEnd: number): Promise<boolean> => {
    const wallMs = wallEnd - monotonicNow();
    if (wallMs <= 0) return false;
    try {
      await waitForPhysicsTicks(this.scene.bot, 1, this.scene.signal, { wallMs });
    } catch (cause) {
      if (cause instanceof PhysicsStoppedError) return false;
      throw cause;
    }
    return true;
  };
  readonly equip = async (loadout: CombatLoadout) => {
    const previous = this.scene.bot.heldItem?.name ?? null;
    await equipCombatLoadout(this.scene.bot, loadout);
    // A navigation dig can replace the sword with a pickaxe. Switching back
    // resets vanilla attack strength even if the previous swing was long ago.
    if (previous !== (this.scene.bot.heldItem?.name ?? null)) {
      this.itemUse.invalidateShield();
    }
  };
  readonly readyWeapon = (loadout = this.currentLoadout()) =>
    this.scene.execution.run(this.itemUse.shieldRaised ? "guard" : "hold", async () => {
      this.scene.signal.throwIfAborted();
      if (loadout.kind !== "melee") return "held" as const;
      const wallEnd = monotonicNow() + serverPacedWallMs(loadout.cooldownTicks);
      while (!this.readiness.ready(loadout.cooldownTicks)) {
        if (monotonicNow() >= wallEnd || this.scene.settled() || this.interruptions.returnToCover()) return "interrupted" as const;
        if (await this.holdFacing(this.readiness.clientTicksUntilReady(loadout.cooldownTicks), wallEnd) === "interrupted")
          return "interrupted" as const;
      }
      return "held" as const;
    });
  /** One ready hit, without owning a cooldown wait or stopping locomotion.
   * Sword attacks retain the active off-hand guard and reassert it afterward. */
  readonly strike = (target: Entity, loadout: Extract<CombatLoadout, { kind: "melee" }>): boolean => {
    this.scene.signal.throwIfAborted();
    if (!this.scene.policy.combat.melee || !this.readiness.ready(loadout.cooldownTicks) ||
      this.scene.bot.heldItem?.name !== loadout.weapon?.name ||
      this.scene.settled() || !target.isValid || this.scene.dead.has(target.id) ||
      !canMeleeTarget(this.scene.bot, target) ||
      (loadout.weapon && hasItemFamily(this.scene.bot, loadout.weapon.name, "sword") && hasSweepBystander(this.scene.bot, target))) return false;
    attackAndRestart(this.scene.bot, target);
    this.scene.attacks++;
    this.scene.stylesUsed.add(loadout.shield ? "shielded_melee" : "melee");
    this.scene.weaponsUsed.add(loadout.weapon?.name ?? "hand");
    if (loadout.shield) this.itemUse.activateShield();
    return true;
  };
  readonly bowWindow = (remainingDrawTicks: number) => assessBowWindow(
    this.projectileDefence(), remainingDrawTicks,
    // Preserve the blaze charge/release grace: an accelerating volley has no
    // dependable impact deadline. Hidden charges still permit approaching.
    this.scene.target.name === "blaze" && this.volleyActive(),
  );
  readonly guardRangedAttack = async (): Promise<GuardOutcome> =>
    this.scene.execution.run("guard", async () => {
      this.scene.projectileGuards += 1;
      await this.raiseGuard();
      const budget = volleyBudget(this.scene.bot, this.scene.policy.combat.volley_wait_ticks);
      return await this.itemUse.guardUntil<GuardOutcome>(() => {
        if (this.scene.settled()) return "fight_ended";
        if (this.interruptions.returnToCover()) return "return_to_cover";
        if (this.bowWindow(BOW_DRAW_TICKS).safe) {
          this.scene.execution.progress.volleyFinished();
          return "volley_finished";
        }
        return budget.spent() ? "windup_limit" : null;
      });
    });
  readonly clearShot = (feet = this.scene.bot.entity.position) => {
    const eye = feet.offset(0, observedEyeHeight(this.scene.bot.entity), 0);
    const trajectory = bowTrajectory(
      eye.offset(0, -0.1, 0),
      aimPoint(this.scene.bot, this.scene.target),
      this.scene.targetMotion.velocity(this.scene.target.id).scaled(serverTickPace(this.scene.bot).toServerTicks(1)),
    );
    return trajectory &&
      clearBowTrajectory(trajectory, (from, direction, distance) =>
        this.scene.bot.world.raycast(from, direction, distance),
      )
      ? trajectory
      : null;
  };
  readonly hasClearShot = (): boolean => this.clearShot() !== null;
  readonly aimBow = async (): Promise<boolean> => {
    const trajectory = this.clearShot();
    if (!trajectory) return false;
    const eye = this.scene.bot.entity.position.offset(0, observedEyeHeight(this.scene.bot.entity), 0);
    await this.scene.bot.lookAt(eye.plus(trajectory.velocity), true);
    this.scene.signal.throwIfAborted();
    return true;
  };
  readonly shoot = async (shield: Item | null): Promise<GuardOutcome | "shot" | "obstructed"> =>
    this.scene.execution.run("shoot", async () => {
      if (!this.hasClearShot()) return "obstructed";
      const guardIfUnsafe = async (remaining: number, stage: string) => {
        if (!shield) return null;
        const window = this.bowWindow(remaining);
        if (stage !== "drawing" || !window.safe) this.scene.reportDecision({ kind: "response", evidence: {
          boundary: "bow_window", stage, remainingDrawTicks: remaining, ...window,
        } });
        return window.safe ? null : await this.guardRangedAttack();
      };
      const admission = await guardIfUnsafe(BOW_DRAW_TICKS, "admission");
      if (admission) return admission;
      using draw = this.itemUse.drawBow();
      const drawn = await drawUntilFull<GuardOutcome | "obstructed">(this.scene.bot, draw, async remaining => {
        if (this.interruptions.returnToCover()) return "return_to_cover";
        if (this.scene.settled()) {
          // The target is gone mid-draw; the arrow would fly at nothing.
          return "fight_ended";
        }
        const interrupted = await guardIfUnsafe(remaining, "drawing");
        if (interrupted) return interrupted;
        if (!(await this.aimBow())) return "obstructed";
        return "continue";
      }, this.scene.signal);
      if (drawn !== "full") return drawn;
      this.scene.signal.throwIfAborted();
      if (this.scene.settled()) return "fight_ended";
      // A target can disappear behind a ledge on the final draw tick. Disposal
      // cancels by changing slots; deactivating the item here would fire it.
      if (!(await this.aimBow())) return "obstructed";
      const interrupted = await guardIfUnsafe(0, "release");
      if (interrupted) return interrupted;
      draw.release();
      this.scene.attacks += 1;
      return "shot";
    });
  readonly defendContact = async (canStrike: (defender: Entity) => boolean = () => true): Promise<boolean> => {
    // The shared tactic admitted this attack window and interrupts it if a
    // fuse becomes urgent. The quarry's species cannot veto another attacker.
    if (!this.scene.policy.combat.melee) return false;
    const defender = this.contact();
    if (!defender) return false;
    return this.scene.execution.run("defend", async () => {
      const loadout = permittedMeleeLoadout(this.scene.bot, combatItemsForTarget(this.scene.bot, defender), this.scene.policy.combat);
      await this.equip(loadout);
      if (loadout.shield) await this.raiseGuard();
      if (await this.readyWeapon(loadout) === "interrupted") return true;
      if (loadout.shield) await this.faceGuard();
      else await this.face(defender);
      if (
        this.scene.settled() ||
        !defender.isValid ||
        this.scene.dead.has(defender.id) ||
        !canMeleeTarget(this.scene.bot, defender) ||
        !canStrike(defender)
      )
        return true;
      if (!this.strike(defender, loadout)) return true;
      await this.readyWeapon(loadout);
      return true;
    });
  };
  readonly loadoutFrom = (feet: Vec3) => {
    const index = familyIndexOf(this.scene.bot);
    const available = fightItems(this.scene.bot, this.scene.target, this.scene.policy.combat);
    if (this.scene.position.plan || this.scene.movement === "hold" || this.scene.policy.combat.prefer_ranged) {
      const eye = feet.offset(0, STANDING_EYE_HEIGHT, 0);
      // A held position or an explicit ranged preference uses a firing line
      // inside the ordinary six-block cutoff, while contact still permits melee.
      if (nearestBodyPoint(eye, positionThreat(this.scene.bot, this.scene.target)).distanceTo(eye) > MELEE_RANGE) {
        const ranged = permittedRangedLoadout(this.scene.bot, available, this.scene.policy.combat);
        if (ranged) return ranged;
      }
    }
    // Body reach can include an elevated target's feet. Choose the sword
    // when it can actually connect, rather than repeatedly choosing a bow
    // whose centre-directed trajectory is blocked by the ledge.
    if (!this.scene.policy.combat.melee) {
      const ranged = selectRangedLoadout(index, available);
      if (ranged) return ranged;
    }
    // The fight was admitted as a ranged one: a second explosive beside the target makes a sword approach
    // light a fuse the bow fight cannot answer, so the bow stays in hand for it (the blast's own counter keeps melee).
    if (this.explosiveNeighbourBeside()) {
      const ranged = selectRangedLoadout(index, available);
      if (ranged) return ranged;
    }
    if (feet.equals(this.scene.bot.entity.position) && canMeleeTarget(this.scene.bot, this.scene.target))
      return selectMeleeLoadout(index, available, gearDataFor(this.scene.bot.version));
    // The six-block cutoff anticipates a walking melee attacker closing
    // during the draw. A shooter outside swing reach can be answered here
    // when its bow trajectory is already clear, including a hovering blaze.
    if (isRangedAttacker(this.scene.bot, this.scene.target) && this.clearShot(feet)) {
      const ranged = selectRangedLoadout(index, available);
      if (ranged) return ranged;
    }
    return selectCombatLoadout(index, available, this.scene.target.position.minus(feet), gearDataFor(this.scene.bot.version));
  };
  /** Another live, unresolved threat whose game data has an explosion, within twice its radius of the target. */
  readonly explosiveNeighbourBeside = (): boolean => {
    const { bot, perception } = this.scene;
    return Object.values(bot.entities).some((entity) => {
      if (entity.id === this.scene.target.id || this.scene.dead.has(entity.id)) return false;
      if (!isThreat(bot, entity, perception) || entity.name === undefined) return false;
      const explosion = mobCombatData(entity.name, bot.version)?.explosion;
      return explosion != null && entity.position.distanceTo(this.scene.target.position) <= 2 * explosion.radius;
    });
  };
  readonly currentLoadout = () => this.loadoutFrom(this.scene.bot.entity.position);
  /** A commanded guard is not proof that the off-hand item survived a hit. */
  readonly maintainGuard = async (): Promise<void> => {
    if (!this.itemUse.shieldRaised || shieldInOffHand(this.scene.bot)) return;
    this.itemUse.invalidateShield();
    this.scene.signal.throwIfAborted();
    await this.raiseGuard();
  };
  readonly raiseGuard = async (limit?: { readonly wallEnd: number; readonly stop: () => boolean }) => {
    if (!this.scene.policy.combat.shield) return;
    const shield = this.currentLoadout().shield;
    if (!shield || (this.itemUse.shieldRaised && shieldInOffHand(this.scene.bot))) return;
    return this.scene.execution.run("guard", async () => {
      if (shield && !shieldInOffHand(this.scene.bot)) {
        await this.scene.bot.equip(shield, "off-hand");
        this.itemUse.invalidateShield();
      }
      this.scene.signal.throwIfAborted();
      if (limit?.stop()) return;
      await this.itemUse.raiseShield(() => this.scene.settled() || this.interruptions.returnToCover() || !!limit?.stop(), limit?.wallEnd);
    });
  };
  readonly canAttackFrom = (feet: Vec3) => {
    if (this.loadoutFrom(feet).kind === "bow") return this.clearShot(feet) !== null;
    const eye = feet.offset(0, STANDING_EYE_HEIGHT, 0);
    const threat = positionThreat(this.scene.bot, this.scene.target);
    return (
      nearestBodyPoint(eye, threat).distanceTo(eye) <= MELEE_RANGE &&
      exposedBodyFrom(positionWorld(this.scene.navigation.world), eye, threat) &&
      hasMeleeKnockbackRoom(this.scene.navigation.world, feet, this.scene.target.position)
    );
  };
  readonly volleyActive = (): boolean => {
    // A blaze can retain its charge behind terrain. Guarding that flag
    // stopped every turn toward an approach dig, then retried the same dig.
    // A projectile already in flight still matters even if its shooter is hidden.
    if (incomingShieldProjectiles(this.scene.bot).length > 0) return true;
    const windingUp =
      this.scene.perception.read().find((entry) => entry.id === this.scene.target.id)?.windingUp ?? false;
    const grace = this.volleyReleasedAt !== null &&
      serverTickPace(this.scene.bot).creditedSince(this.volleyReleasedAt) < ARROW_RELEASE_GRACE_TICKS;
    return (windingUp || grace) && hasExposedBody(this.scene.bot, this.scene.target);
  };
}
