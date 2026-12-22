/**
 * The navigation library's public surface.
 *
 * Everything outside `src/navigation/` — actions, survival, the session, and
 * the goal-directed processes that sit above navigation — imports from here and
 * nowhere else. The engine below it (search, movement generation, route
 * execution, world adapters, telemetry sinks) is not caller vocabulary and is
 * deliberately absent.
 *
 * Runtime composition constructs one navigation runtime per bot. Route callers
 * hold that runtime; survival can also borrow the local steering primitives below
 * while its response has body authority from the foreground session.
 *
 * Reading order, if you are new here: this file, then `runtime.ts` and
 * `navigate.ts` for what a caller holds and what one call does; then
 * `orchestration/navigator.ts` and `orchestration/navigation-run.ts` for the
 * loop; then the pure planning layer beneath it — `goals/`, `movements/`,
 * `search/` — and the physical layer beside it, `execution/`; then
 * `mineflayer/`, where Minecraft finally appears; and last `processes/`, the
 * goal-directed callers — mining and building — that revise their goal while
 * a run is live.
 *
 * Interfaces here are ports: the engine states what it needs (`WorldView`,
 * `NavigationBot`, `Goal`) and lives against that statement, so "go to
 * definition" lands on the port. The production implementation is in
 * `mineflayer/` under a matching name (`MineflayerWorldView`,
 * `MineflayerBot`) and the test double in `test-support/navigation.ts`;
 * "go to implementations" lists both.
 */

// The per-bot runtime, and the physical ownership it arbitrates.
export type {
  BreakBlockInPlace,
  BreakBlockInPlaceOptions,
  BreakBlockInPlaceResult,
} from "./execution/in-place-break.js";
export { SupportedPositionController } from "./execution/supported-position-controller.js";
export { setSneaking, writeShiftKey } from "./mineflayer/sneak.js";
export { observeNavigationDigs, reportNavigationDig, type NavigationDig } from "./mineflayer/dig-observer.js";
export { enterPortal, portalApproachGoal, type PortalBlock } from "./processes/portal-entry.js";
export { floodRoom, obstructs, type RoomFill } from "./processes/building/build-enclosure.js";
export { createNavigationRuntime, createMovements } from "./runtime.js";
export { RouteOutcomes } from "./route-outcomes.js";
export type { NavigationRuntime } from "./runtime.js";
export type { CoverExit } from "./cover-watch.js";
export { centerOnCell, horizontalControlsToward, steeringPortFor } from "./steering/local-steering.js";
export { bucketAvailable, placeWaterInto, waterLandingSupply, waterableLanding } from "./mineflayer/water-landing.js";
export { SupportedPositionHold } from "./steering/supported-position.js";
export { dropColumn, hasSupportedCorridor, heldByBlockAt, knockbackCorridorHazard, MAXIMUM_BUCKET_DROP, type KnockbackHazard } from "./world/block-geometry.js";
export { isDry, isDryAir, isLiquid, isPassable, isHeadPassable, isSafeSupport, isWater, navigationFeet, standsOnDryGround, standsOnDryGroundThroughDoors } from "./world/block-geometry.js";
export { bodyDependsOnBlock } from "./world/body-support.js";

// The navigation transaction.
export { DEFAULT_CONTINUATION_SEARCH_LIMITS, DEFAULT_SEARCH_LIMITS } from "./navigate.js";
export type { Navigate, NavigateOptions, NavigationResult } from "./navigate.js";
export {
  describeCalculationFailure,
  type NavigationCalculationFailure,
  type NavigationSearchSettled,
} from "./orchestration/process-events.js";
export type { PolicyCause } from "./movements/policy.js";
export { RELAXED_DIG_STRAIGHT_DOWN, RELAXED_FLOWING_WATER, RELAXED_FALL_DAMAGE } from "./orchestration/escape-policy.js";
export { MAXIMUM_WATER_LANDING_FALL } from "./movements/catalogue.js";
export type { FallRule } from "../world/fall-damage.js";

// Goals: what a route is asked to satisfy.
export type { Goal } from "./goals/goal.js";
export type { EntityStance } from "./goals/index.js";
export {
  ASCENT_TICKS_PER_BLOCK,
  DESCENT_TICKS_PER_BLOCK,
  HORIZONTAL_TICKS_PER_BLOCK,
  advanceGoal,
  anyGoal,
  cellsWithin,
  customGoal,
  exactBlockGoal,
  itemPickupGoal,
  nearEntityGoal,
  nearGoal,
  nearXzGoal,
  occupyGoal,
  safeFromEntitiesGoal,
  inEntityStance,
  stanceBesideEntityGoal,
} from "./goals/index.js";
// Not through goals/index.ts: its protected-regions import would make goals/index a stop on the way to movement-policy,
// whose dark-step-price reads HORIZONTAL_TICKS_PER_BLOCK while goals/index is still loading.
export { outsideRegionsGoal } from "./goals/outside-regions.js";
export { packKey, unpackKey, type BlockPosition, type LoadedBlock, type WorldView } from "./world/world.js";

// Movement policy: what a route may do, and what it costs.
export { STANDARD_SCAFFOLD_ITEMS, TERRAIN_BREAK_PENALTY } from "./mineflayer/movement-policy.js";
export { selectHarvestTool } from "./mineflayer/movement-policy.js";
export { longestBreakDurationMs } from "./mineflayer/break-duration.js";
export { SWIM_UP_TICKS } from "./world/swimming.js";
export { blockClass, liveBlockReader, observeMineflayerBlock, stateObservation } from "./mineflayer/world.js";
export { cellHoldsWater, waterAtOf } from "./world/deep-water.js";
export type { MineflayerBlock } from "./mineflayer/world.js";
export { BREAK_OPENS_INTO_LIQUID } from "./movements/policy.js";
export type { MovementPolicy, HurtingDropSnapshot } from "./movements/policy.js";
export type { RefusedDrop } from "./movements/catalogue.js";
export type { StepField, StepFieldProvider } from "./step-field.js";
export type { RouteAdmission, RouteAdmissionProvider } from "./route-admission.js";
// What a caller's route admission needs to judge a planned route: the steps and a world that holds their edits.
export type { MovementKind, PlannedOperation, PlannedStep, PredictedWorldEffect } from "./movements/movement.js";
export { OverlayInterner, PlanningOverlay } from "./search/planning-overlay.js";
export { NO_OBSTACLE, obstaclesOf, worldViewRaycaster } from "./world/line-of-sight.js";

export type { NavigationEvent } from "./telemetry/index.js";

export { canOccupyWater } from "./mineflayer/water.js";

export { canAccessLiquid, liquidAccessGoal } from "./goals/liquid-access.js";
export { dryLandGoal } from "./goals/dry-land.js";
export { DIG_REACH } from "./movements/excavation.js";
export { watchServerChange } from "./mineflayer/server-block-changes.js";
export { installNativeDigClock, nativeDigTicks } from "./mineflayer/native-dig-clock.js";
