/**
 * The contract checks: each states one answer of Mineflayer and a 1.21.4 server, runs on the shared fake
 * (`bot-contract.test.ts`) and on the real server (`drivers/bot-contract.ts`), so the fake can only say what the game says.
 */
import type { FakeCell, Weather } from "../../../src/test-support/fake-bot/index.ts";
import type { ContractSubject } from "./subject.ts";
import { attackCooldownDamage } from "./checks/attack-cooldown-damage.ts";
import { attackHurtsAndKills } from "./checks/attack-hurts-and-kills.ts";
import { attackOutOfReach } from "./checks/attack-out-of-reach.ts";
import { attackMobKnockback } from "./checks/attack-mob-knockback.ts";
import { attackMobKnockbackDecay } from "./checks/attack-mob-knockback-decay.ts";
import { attackMobKnockbackSprint } from "./checks/attack-mob-knockback-sprint.ts";
import { weaponDamageAxes } from "./checks/weapon-damage-axes.ts";
import { weaponDamagePickaxes } from "./checks/weapon-damage-pickaxes.ts";
import { weaponDamageShovelsHoes } from "./checks/weapon-damage-shovels-hoes.ts";
import { weaponDamageSwords } from "./checks/weapon-damage-swords.ts";
import { projectileHitBot } from "./checks/projectile-hit-bot.ts";
import { deflectFireball } from "./checks/deflect-fireball.ts";
import { bowDrawAndRelease } from "./checks/bow-draw-and-release.ts";
import { consumeFood } from "./checks/consume-food.ts";
import { damageEventAttacker } from "./checks/damage-event-attacker.ts";
import { damageEventToBot } from "./checks/damage-event-to-bot.ts";
import { explosionKnockback } from "./checks/explosion-knockback.ts";
import { shieldRaised } from "./checks/shield-raised.ts";
import { unequipHand } from "./checks/unequip-hand.ts";
import { airSupplyUnderWater } from "./checks/air-supply-under-water.ts";
import { eyeWaterSurface } from "./checks/eye-water-surface.ts";
import { waterExtinguishesBurning } from "./checks/water-extinguishes-burning.ts";
import { fireBlockBurn } from "./checks/fire-block-burn.ts";
import { whisperEcho } from "./checks/whisper-echo.ts";
import { heldShooter } from "./checks/held-shooter.ts";
import { armourPointsWorn } from "./checks/armour-points-worn.ts";
import { attributeKeys } from "./checks/attribute-keys.ts";
import { heightmapInChunkPacket } from "./checks/heightmap-in-chunk-packet.ts";
import { lightInCells } from "./checks/light-in-cells.ts";
import { bedRefusedMonsterNear } from "./checks/bed-refused-monster-near.ts";
import { bedSleepAndWake } from "./checks/bed-sleep-and-wake.ts";
import { bedWakeAtDawn } from "./checks/bed-wake-at-dawn.ts";
import { bedDayRespawn } from "./checks/bed-day-respawn.ts";
import { bedBreak } from "./checks/bed-break.ts";
import { bedWakeOccupied } from "./checks/bed-wake-occupied.ts";
import { bedWakePosition, bedWakePositionPocket } from "./checks/bed-wake-position.ts";
import { boatDismountIgnored } from "./checks/boat-dismount-ignored.ts";
import { useEntitySneakInBoat } from "./checks/use-entity-sneak-in-boat.ts";
import { boatFollowsVehicleMove } from "./checks/boat-follows-vehicle-move.ts";
import { boatGetOffByShift } from "./checks/boat-get-off-by-shift.ts";
import { bucketPourAndFill } from "./checks/bucket-pour-and-fill.ts";
import { chestOpenTakeClose } from "./checks/chest-open-take-close.ts";
import { clickWindowHotbarSwap } from "./checks/click-window-hotbar-swap.ts";
import { clickWindowShiftMove } from "./checks/click-window-shift-move.ts";
import { furnaceOutputTake } from "./checks/furnace-output-take.ts";
import { furnaceTakeCorrected } from "./checks/furnace-take-corrected.ts";
import { clickWindowOntoVariant } from "./checks/click-window-onto-variant.ts";
import { clickWindowVariantSplit } from "./checks/click-window-variant-split.ts";
import { variantTransferClicks } from "./checks/variant-transfer-clicks.ts";
import { boatBrokenByAttack } from "./checks/boat-broken-by-attack.ts";
import { boatMountRefused } from "./checks/boat-mount-refused.ts";
import { boatPlacedByUse } from "./checks/boat-placed-by-use.ts";
import { boatShiftWithinOneTick } from "./checks/boat-shift-within-one-tick.ts";
import { columnsHoldCells } from "./checks/columns-hold-cells.ts";
import { digTimeAndUpdate } from "./checks/dig-time-and-update.ts";
import { nativeDigClock } from "./checks/native-dig-clock.ts";
import { occupiedFireDig } from "./checks/occupied-fire-dig.ts";
import { equipHandAndOffHand } from "./checks/equip-hand-and-off-hand.ts";
import { farPlayerPosition } from "./checks/far-player-position.ts";
import { findBlocksMatching } from "./checks/find-blocks-matching.ts";
import { playerHitsSeen, playerHitsSeenPvpOff } from "./checks/player-hits-seen.ts";
import { lavaBesideHead } from "./checks/lava-beside-head.ts";
import { lavaOverHole } from "./checks/lava-over-hole.ts";
import { lavaOverPassable } from "./checks/lava-over-passable.ts";
import { itemPickupAfterDelay } from "./checks/item-pickup-after-delay.ts";
import { itemTakenByMob } from "./checks/item-taken-by-mob.ts";
import { tossedItemKeptBeforeDelay } from "./checks/tossed-item-kept-before-delay.ts";
import { itemsMatchSlots } from "./checks/items-match-slots.ts";
import { itemVariantComponents } from "./checks/item-variant-components.ts";
import { placeBlockWithOptions } from "./checks/place-block-with-options.ts";
import { doorHingeAndUse } from "./checks/door-hinge-and-use.ts";
import { slabMerge } from "./checks/slab-merge.ts";
import { signEdit } from "./checks/sign-edit.ts";
import { placementBlockUpdate } from "./checks/placement-block-update.ts";
import { refusedShaftCapA3 } from "./checks/refused-shaft-cap-a3.ts";
import { rainAndThunderState } from "./checks/rain-and-thunder-state.ts";
import { respawnAfterDeath } from "./checks/respawn-after-death.ts";
import { respawnAtSetPoint } from "./checks/respawn-at-set-point.ts";
import { respawnWhileAsleep } from "./checks/respawn-while-asleep.ts";
import { stateIdAgrees } from "./checks/state-id-agrees.ts";
import { serverTags } from "./checks/server-tags.ts";
import { combatDataMobs } from "./checks/combat-data-mobs.ts";
import { COMBAT_DATA_ITEM_CHECKS } from "./checks/combat-data-items.ts";
import { COMBAT_DATA_ARMOUR_CHECK } from "./checks/combat-data-armour.ts";
import { BLOCK_CLASS_FALLING_CHECKS } from "./checks/block-classes-falling.ts";
import { stopDiggingBothWindows } from "./checks/stop-digging-both-windows.ts";
import { thinBlockShapes } from "./checks/thin-block-shapes.ts";
import { tossCountAndEntity } from "./checks/toss-count-and-entity.ts";
import { tossCorrectedInventoryAnswer } from "./checks/toss-corrected-inventory-answer.ts";
import { waitForTicksAndAge } from "./checks/wait-for-ticks-and-age.ts";
import { waterHeldCells } from "./checks/water-held-cells.ts";
import { worldAgeAtSlowTick } from "./checks/world-age-at-slow-tick.ts";
import { worldAgePerSecond } from "./checks/world-age-per-second.ts";
import { dragonZeroHealth } from "./checks/dragon-zero-health.ts";
import { blockOffset } from "./checks/block-offset.ts";
import { BLOCK_OFFSET_ASSAY_CHECKS } from "./checks/block-offset-entity.ts";

type Cell = readonly [number, number, number];

/**
 * The world a check starts in, in arena-local coordinates (a check reaches the world position through `subject.world`), the same on both sides: a stone floor at y -61 (the fake's ground, `setupCommands` on
 * the server), open air above it, these cells, the carried stacks, the bot's feet and the entities summoned.
 */
export interface ContractFixture {
  /** `"x,y,z"` to the block there, inside the arena (`setup-commands.ts` `ARENA`). */
  readonly cells: Readonly<Record<string, FakeCell>>;
  /** Item name to the number given, in this order (hotbar first, as `give` fills it). */
  readonly carried: Readonly<Record<string, number>>;
  /** The stacks in the container block at a cell of `cells`, from slot 0 in this order (`item replace block ... container.<i>`); a name of `ITEM_VARIANTS` stands for that variant (its command text on the server). */
  readonly containers?: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** The bot's feet, on the floor. */
  readonly position: Cell;
  /** The day time set before the check (`time set`); the template's world stands at noon. */
  readonly timeOfDay?: number;
  /** The difficulty set before the check; a fixture with a hostile mob is on easy, the template's world is not set. */
  readonly difficulty?: "peaceful" | "easy" | "normal" | "hard";
  /** Whether the day cycle runs: the template stops it, and a night is skipped only by a world whose time runs. */
  readonly daylightCycle?: boolean;
  /**
   * The `playersSleepingPercentage` gamerule set before the check (`gamerule`); the game's own 100 when omitted. Above 100 no share of sleepers skips the
   * night (the fake server reads it too: `FakeServerOptions.playersSleepingPercentage`).
   */
  readonly playersSleepingPercentage?: number;
  /** The weather set before the check; the template's world is clear. */
  readonly weather?: Weather;
  /** The server's ticks a second set before the check (`tick rate`); the fake server runs at it too, as a server behind its schedule (`FakeServerOptions.ticksPerSecond`: no catch-up after a stop, which a game at a set rate may do, unmeasured). 20 when omitted. */
  readonly tickRate?: number;
  /** Whether players regenerate health (`gamerule naturalRegeneration`) set before the check; the server's default is true. A check that reads a player's health sets it false. */
  readonly naturalRegeneration?: boolean;
  /**
   * `nbt` is the raw SNBT the server summons the entity with (Mine Labs `entities[].nbt`); the fake does not read it.
   * `passengers` are entities (by name) that ride it from the start, on both sides: the server gets them as `Passengers` nbt.
   */
  readonly entities?: readonly { readonly name: string; readonly position: Cell; readonly nbt?: string; readonly passengers?: readonly string[] }[];
  /** Whether a block with an `open` state is opened by a click in hand, by name (the fake's `opensByHand`; all open when omitted). A check names only the blocks its measurement shows shut. */
  readonly opensByHand?: (name: string) => boolean;
}

export interface ContractCheck {
  readonly name: string;
  readonly fixture: ContractFixture;
  /**
   * Throws (`node:assert`) with the disagreement; resolves when the subject answered as the game does. A check may resolve with a note of what it
   * measured (`late-reading-window.ts` `latenessRecorded`): the driver adds it to the trial's completion detail.
   */
  run(subject: ContractSubject): Promise<string | void>;
  /** Run on the bare bot, with no runtime of ours to act on it (`client-host.ts --without-runtime`). */
  readonly withoutRuntime?: boolean;
  /** Override the fixture's normal fake rate when the same answer must hold at several rates. */
  readonly fakeTickRates?: readonly number[];
  /** Opt into Mineflayer physics for a check whose fixture requires body movement. */
  readonly fakePhysics?: boolean;
  /**
   * Set when the subject changes something the whole server has (a game rule, the weather) while the check runs: the YAML is tagged
   * `exclusive` so the scenario gets a server of its own and never a lane of a shared one, where every other lane would see the change. The value is the reason.
   */
  readonly exclusive?: string;
  /**
   * Set while the shared fake cannot yet answer what the check measures (it grows only from measurements): `bot-contract.test.ts`
   * skips the check on the fake with this reason, and the real server runs it. Removed once the fake answers.
   */
  readonly waitsForFake?: string;
}

export const CONTRACT_CHECKS: readonly ContractCheck[] = [
  blockOffset,
  ...BLOCK_OFFSET_ASSAY_CHECKS,
  dragonZeroHealth,
  heightmapInChunkPacket,
  playerHitsSeen,
  playerHitsSeenPvpOff,
  serverTags,
  combatDataMobs,
  ...COMBAT_DATA_ITEM_CHECKS,
  COMBAT_DATA_ARMOUR_CHECK,
  ...BLOCK_CLASS_FALLING_CHECKS,
  worldAgePerSecond,
  worldAgeAtSlowTick,
  waitForTicksAndAge,
  thinBlockShapes,
  waterHeldCells,
  stateIdAgrees,
  itemsMatchSlots,
  equipHandAndOffHand,
  tossCountAndEntity,
  tossCorrectedInventoryAnswer,
  placementBlockUpdate,
  refusedShaftCapA3,
  digTimeAndUpdate,
  nativeDigClock,
  occupiedFireDig,
  stopDiggingBothWindows,
  boatGetOffByShift,
  boatDismountIgnored,
  useEntitySneakInBoat,
  boatPlacedByUse,
  boatFollowsVehicleMove,
  boatBrokenByAttack,
  boatShiftWithinOneTick,
  boatMountRefused,
  columnsHoldCells,
  findBlocksMatching,
  airSupplyUnderWater,
  eyeWaterSurface,
  waterExtinguishesBurning,
  fireBlockBurn,
  bedSleepAndWake,
  bedWakeAtDawn,
  bedDayRespawn,
  bedBreak,
  bedWakeOccupied,
  bedWakePosition,
  bedWakePositionPocket,
  bedRefusedMonsterNear,
  rainAndThunderState,
  clickWindowHotbarSwap,
  clickWindowShiftMove,
  furnaceOutputTake,
  furnaceTakeCorrected,
  clickWindowOntoVariant,
  clickWindowVariantSplit,
  variantTransferClicks,
  chestOpenTakeClose,
  itemVariantComponents,
  itemPickupAfterDelay,
  itemTakenByMob,
  tossedItemKeptBeforeDelay,
  attackCooldownDamage,
  attackHurtsAndKills,
  attackOutOfReach,
  bowDrawAndRelease,
  consumeFood,
  damageEventAttacker,
  damageEventToBot,
  explosionKnockback,
  shieldRaised,
  unequipHand,
  deflectFireball,
  projectileHitBot,
  weaponDamageSwords,
  weaponDamageAxes,
  weaponDamagePickaxes,
  weaponDamageShovelsHoes,
  attackMobKnockback,
  attackMobKnockbackDecay,
  attackMobKnockbackSprint,
  bucketPourAndFill,
  placeBlockWithOptions,
  doorHingeAndUse,
  slabMerge,
  signEdit,
  lavaBesideHead,
  lavaOverHole,
  lavaOverPassable,
  farPlayerPosition,
  whisperEcho,
  heldShooter,
  respawnAfterDeath,
  respawnAtSetPoint,
  respawnWhileAsleep,
  lightInCells,
  armourPointsWorn,
  attributeKeys,
];

/** The check of that name; throws listing the known names. */
export function contractCheckNamed(name: string): ContractCheck {
  const check = CONTRACT_CHECKS.find((candidate) => candidate.name === name);
  if (check === undefined) throw new Error(`no contract check '${name}': ${CONTRACT_CHECKS.map(({ name }) => name).join(", ")}`);
  return check;
}
