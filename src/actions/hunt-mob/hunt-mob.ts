import { huntCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import { type NavigationResult, type NavigationRuntime } from "../../navigation/index.js";
import {
  hunt,
  type EngagementOutcome,
  type HuntRequest,
  type HuntResult,
} from "../../navigation/processes/hunting/hunt-process.js";
import { WaterPursuitAllowance } from "../../navigation/processes/hunting/water-pursuit.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import type { ObserveRequest } from "../../session/request.js";
import {
  HOSTILE_CONTACT_RANGE,
  type CombatController,
  type CombatStyle,
  type CombatPursuitControl,
} from "../../survival/index.js";
import { Budgets } from "../../survival/state/budgets.js";
import { DEFAULT_COMBAT_POLICY } from "../../survival/policy/combat/contract.js";
import { monotonicNow, waitForSignal, type Position3 } from "../../utils/index.js";
import { createTurnYield, type TurnYieldOptions } from "../../utils/turn-yield.js";
import { createDiscardedItems, type DiscardedItems } from "../../world/discarded-items.js";
import { hasInventorySpaceFor } from "../../world/inventory-capacity.js";
import { hasItemFamily } from "../../world/item-families.js";
import { mobNotItemAnswer, mobSourcesOf } from "../../world/mob-drops.js";
import { similarNames } from "../../world/similar-names.js";
import {
  DROPPED_ITEM_OBSERVATION_EVENTS,
  findNewItemEntity,
  pickupObservedItem,
  snapshotEntityIds,
  type ObservedItemEntity,
} from "../../world/item-pickup.js";
import { defineAction, type ActionContext } from "../action.js";
import { huntAdmissionChecks, type HuntAdmissionDependencies, type HuntRefusal } from "./margin-gate.js";
import { fightStop, pursuitStop } from "./hunt-stops.js";
import { withHuntTerrain } from "./hunt-terrain.js";
import { engageTarget, positionOf, type TargetEngagement } from "./engage-target.js";
export { engageTarget, type TargetEngagement };
import type { HostileContext } from "../../survival/control/combat/context.js";
import { NO_FOES } from "../../survival/state/foe-marks.js";
import {
  huntMobAnnotations,
  huntMobOutcomes,
  parseHuntMobRequest,
  COLLECT_MOB_DROP,
  COLLECT_MOB_DROP_DESCRIPTION,
  huntMobInputSchema,
  huntMobResultSchema,
  type HuntEvidence,
  type HuntTargetSighting,
  type HuntTermination,
  type HuntMobRequest,
  type HuntMobResult,
} from "./contract.js";
import { observeHuntDrops } from "./drop-accounting.js";
import { collectionTargetSafetyTier, compareCollectionTargets } from "./target-selection.js";
import { closestLoadedSpawner, observationTicksOf, observationWindow, SpawnerCamp, spawnerCampGoal, waitInObservationWindow, type ObservationWindow } from "./spawner-camp.js";

type Entity = Parameters<Bot["attack"]>[0];

/** A normal entity drop appears immediately; this allows ordinary server delay and late metadata. */
const HUNT_DROP_OBSERVATION_MS = 1_000;
/** Kills without the wanted drop after which a hunt stops when the drop's chance is unknown: it is conditional (cooked meat only when the mob burns), not unlucky. */
export const HUNT_FRUITLESS_KILLS = 8;
/** Getting nothing in the capped number of kills must be at most this likely when the drop's chance is known. */
const HUNT_FRUITLESS_LUCK = 0.01;

/**
 * Kills after which getting nothing has under `HUNT_FRUITLESS_LUCK` chance for a drop given with `chance` per kill
 * (game data: `mobSourcesOf`): `ceil(ln 0.01 / ln(1 - p))`, 7 at 0.5. A sure drop (p >= 1) has no luck to wait out (a kill without it is a pickup failure) and, like no known chance, keeps `HUNT_FRUITLESS_KILLS`.
 */
export function fruitlessKillLimit(chance: number | null): number {
  if (chance === null || !(chance > 0) || chance >= 1) return HUNT_FRUITLESS_KILLS;
  return Math.ceil(Math.log(HUNT_FRUITLESS_LUCK) / Math.log(1 - chance));
}

/** How far from the death the sweep looks for the kill's other drops; knockback leaves them within a few blocks. */
const HUNT_SWEEP_RADIUS = 4;
/** How many items besides the requested drop one kill is worth walking for. */
const HUNT_SWEEP_LIMIT = 4;

export interface HuntDrop {
  readonly name: string;
  readonly id: number;
}

/** What the hunt decides about a pursuit; the walk and the movement policy belong to navigation. */
export type HuntPursuit = Omit<HuntRequest, "route" | "movements">;

export interface HuntMobDependencies extends HuntAdmissionDependencies {
  readonly combatPolicy: () => ReturnType<HuntAdmissionDependencies["combatPolicy"]> & { readonly quarry_wait_ticks?: number };
  readonly declareQuarry: (signal: AbortSignal, species: string) => void;
  readonly createCamp: (waitMs: number) => SpawnerCamp;
  readonly finish: (signal: AbortSignal) => ReturnType<CombatController["finish"]>;
  /** Navigation owns the approach; the collection owns quarry eligibility and contact work. */
  readonly pursue: (pursuit: HuntPursuit) => Promise<HuntResult>;
  /** `satisfied`: the hunt's own quantity, read by the engagement at each of its decisions. */
  readonly engageTarget: (
    target: Entity,
    context: ActionContext,
    satisfied?: () => boolean,
    pursuit?: CombatPursuitControl,
  ) => Promise<TargetEngagement>;
  readonly collectDropAfterDeath: (
    observation: HuntDropObservation,
    context: ActionContext,
  ) => Promise<HuntDropCollection>;
  readonly sweepDropsAfterDeath: (observation: HuntSweepObservation, context: ActionContext) => Promise<number>;
  readonly gatherLoadedDrops: (drop: HuntDrop, context: ActionContext) => Promise<number>;
  /** Whether the combat policy permits raising a shield at all, which carrying one does not settle. */
  readonly shieldPermitted: () => boolean;
  /** The clock and turn of the collection's event-loop yield; tests drive them. */
  readonly turnYield?: TurnYieldOptions;
}

export function huntMobDependencies(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  discarded: DiscardedItems = createDiscardedItems(),
  combatContext: HostileContext = { resolvedIds: new Set(), attackerIds: new Set(), foes: NO_FOES },
): HuntMobDependencies {
  return {
    createCamp: (waitMs) =>
      new SpawnerCamp(bot, closestLoadedSpawner(bot), waitMs, (position, signal) =>
        withHuntTerrain(bot, navigation, combat, ({ movements, navigate }) =>
          navigate({ goal: spawnerCampGoal(position), movements, signal }))),
    finish: (signal) => combat.finish(signal),
    shieldPermitted: () => combat.policy.combat.shield,
    fightMargin: () => combat.policy.combat.fight_margin,
    combatPolicy: () => combat.policy.combat,
    combatContext,
    declareQuarry: (signal, species) => combat.policy.declareQuarry(signal, species),
    pursue: async (pursuit) => {
      const admitted = combat.policy.combat;
      if (!admitted.melee && !admitted.bow)
        return {
          status: "capability_blocked",
          reason: "[COMBAT_CONSTRAINED] No attack method is permitted for the requested quarry.",
        };
      const stop = new AbortController();
      let pending: Promise<HuntResult> | null = null;
      const remove = combat.policy.onChange(async ({ effective: { combat: effective } }) => {
        if (
          effective.terrain.dig === admitted.terrain.dig &&
          effective.terrain.place === admitted.terrain.place &&
          (effective.melee || effective.bow)
        )
          return;
        stop.abort("Combat approach permissions changed.");
        await pending?.catch(() => {});
      });
      try {
        pending = withHuntTerrain(bot, navigation, combat, ({ movements, navigate }) => hunt(bot, {
          ...pursuit,
          signal: AbortSignal.any([stop.signal, ...(pursuit.signal ? [pursuit.signal] : [])]),
          movements,
          route: navigate,
          preflight: (target) => pursuit.preflight?.(target) ?? combat.resourceRefusal(target, admitted),
        }));
        return await pending;
      } finally {
        remove();
      }
    },
    engageTarget: (target, context, satisfied, pursuit) => engageTarget(bot, combat, target, context, satisfied, pursuit),
    collectDropAfterDeath: (observation, context) =>
      collectDropAfterDeath(bot, navigation, combat, observation, context, discarded),
    sweepDropsAfterDeath: (observation, context) =>
      sweepDropsAfterDeath(bot, navigation, combat, observation, context, discarded),
    gatherLoadedDrops: (drop, context) => gatherLoadedDrops(bot, navigation, combat, drop, context, discarded),
  };
}

export type HuntDropCollection =
  | { readonly kind: "collected" }
  | { readonly kind: "inventory_full"; readonly reason: string }
  | { readonly kind: "not_observed" }
  | { readonly kind: "item_gone" }
  | { readonly kind: "not_collected"; readonly route: NavigationResult };

export interface HuntSweepObservation {
  readonly entityBaseline: ReadonlySet<number>;
  readonly deathPosition: Position3;
}

export interface HuntDropObservation extends HuntSweepObservation {
  readonly dropName: string;
  readonly dropId: number;
  readonly inventoryBefore: number;
}

/** Attribute one requested item to this death, then delegate live pursuit and pickup. */
export async function collectDropAfterDeath(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  observation: HuntDropObservation,
  context: ActionContext,
  discarded: DiscardedItems,
): Promise<HuntDropCollection> {
  const hasArrived = () => bot.inventory.count(observation.dropId, null) > observation.inventoryBefore;
  const sighting = await waitForSignal(
    () => {
      if (hasArrived()) return { kind: "collected" as const };
      // Any new item of the requested name is this kill's drop, wherever it
      // landed: an enderman teleports on the killing blow and dies tens of
      // blocks away, and a four-block bound left four pearls on the ground.
      // The window stays short, so a kill that drops nothing costs a second.
      const entity = findNewItemEntity(bot, {
        baseline: observation.entityBaseline,
        itemName: observation.dropName,
        source: observation.deathPosition,
        maxDistance: Number.POSITIVE_INFINITY,
        ignoreIds: discarded.ignored(),
      });
      return entity ? { kind: "entity" as const, entity } : null;
    },
    [bot, bot.inventory],
    [...DROPPED_ITEM_OBSERVATION_EVENTS, "updateSlot"],
    { timeoutMs: HUNT_DROP_OBSERVATION_MS, context },
  );
  if (!sighting) return { kind: "not_observed" };
  if (sighting.kind === "collected") return sighting;

  return withHuntTerrain(bot, navigation, combat, ({ movements, navigate }) => pickupObservedItem(bot, {
    entityId: sighting.entity.id,
    movements,
    navigate,
    hasArrived,
    signal: context.signal,
  }));
}

function carriedItemCount(bot: Bot): number {
  return bot.inventory.items().reduce((total, item) => total + item.count, 0);
}

/**
 * Pick up whatever else the kill dropped near where it died.
 *
 * A kill is worth its whole drop, not only the item the hunt was asked for: a
 * skeleton's bones and arrows, a zombie's iron. Each item is one pickup walk
 * with the inventory's total count as the arrival proof, and the sweep stops
 * at the first route that fails rather than turning a hunt into a search.
 */
export async function sweepDropsAfterDeath(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  observation: HuntSweepObservation,
  context: ActionContext,
  discarded: DiscardedItems,
): Promise<number> {
  const attempted = new Set(observation.entityBaseline);
  const nextItem = (): ObservedItemEntity | null =>
    findNewItemEntity(bot, {
      baseline: attempted,
      source: observation.deathPosition,
      maxDistance: HUNT_SWEEP_RADIUS,
      ignoreIds: discarded.ignored(),
    });
  let collected = 0;
  // The first item may still be arriving from the server; the rest are already there or not at all.
  let item = await waitForSignal(nextItem, [bot], [...DROPPED_ITEM_OBSERVATION_EVENTS], {
    timeoutMs: HUNT_DROP_OBSERVATION_MS,
    context,
  });
  while (item && collected < HUNT_SWEEP_LIMIT) {
    context.signal?.throwIfAborted();
    attempted.add(item.id);
    const entityId = item.id;
    const before = carriedItemCount(bot);
    const pickup = await withHuntTerrain(bot, navigation, combat, ({ movements, navigate }) => pickupObservedItem(bot, {
      entityId,
      movements,
      navigate,
      hasArrived: () => carriedItemCount(bot) > before,
      signal: context.signal,
    }));
    if (pickup.kind === "collected") collected += 1;
    if (pickup.kind === "not_collected" || pickup.kind === "inventory_full") break;
    item = nextItem();
  }
  return collected;
}

/**
 * Pick up requested drops already lying near the bot before any fight.
 *
 * A hunt resumed after the reflex killed the same species finds that kill's
 * drops on the ground with no death of its own to attribute them to, and a
 * hunt asked for again after being stopped finds its own. Each is one pickup
 * walk with the requested item's count as the arrival proof.
 */
export async function gatherLoadedDrops(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  drop: HuntDrop,
  context: ActionContext,
  discarded: DiscardedItems,
): Promise<number> {
  const attempted = new Set<number>();
  let collected = 0;
  while (collected < HUNT_SWEEP_LIMIT) {
    context.signal?.throwIfAborted();
    const item = findNewItemEntity(bot, {
      baseline: attempted,
      itemName: drop.name,
      source: bot.entity.position,
      // The hunt pursues loaded mobs without a radius; their requested drops
      // deserve the same reach, including a reflex kill on another ledge.
      maxDistance: Number.POSITIVE_INFINITY,
      ignoreIds: discarded.ignored(),
    });
    if (!item) return collected;
    attempted.add(item.id);
    const before = bot.inventory.count(drop.id, null);
    const pickup = await withHuntTerrain(bot, navigation, combat, ({ movements, navigate }) => pickupObservedItem(bot, {
      entityId: item.id,
      movements,
      navigate,
      hasArrived: () => bot.inventory.count(drop.id, null) > before,
      signal: context.signal,
    }));
    if (pickup.kind === "collected") collected += 1;
    if (pickup.kind === "not_collected" || pickup.kind === "inventory_full") return collected;
  }
  return collected;
}

interface HuntObservation {
  stopReason: HuntTermination;
  readonly drops: ReturnType<typeof observeHuntDrops>;
  readonly mob: string;
  readonly drop: string;
  readonly arrowHunt: boolean;
  readonly requested: number;
  readonly inventoryBefore: number;
  inventoryAfter: number;
  targetsEngaged: number;
  selectedTargetId: number | null;
  readonly targetChanges: HuntEvidence["targetChanges"];
  targetDeathsObserved: number;
  attacks: number;
  readonly combatStyles: Set<CombatStyle>;
  projectileGuards: number;
  otherDropsCollected: number;
  /** The matching mobs the client holds right now, nearest first. */
  readonly loadedTargets: () => HuntTargetSighting[];
}

function huntEvidence(observation: HuntObservation): HuntEvidence {
  return {
    mob: observation.mob,
    drop: observation.drop,
    ...(observation.arrowHunt && { arrowHunt: true }),
    requested: observation.requested,
    inventoryBefore: observation.inventoryBefore,
    inventoryAfter: observation.inventoryAfter,
    gained: Math.max(0, observation.inventoryAfter - observation.inventoryBefore),
    targetsEngaged: observation.targetsEngaged,
    retargets: observation.targetChanges.length,
    targetChanges: [...observation.targetChanges],
    targetDeathsObserved: observation.targetDeathsObserved,
    attacks: observation.attacks,
    combatStyles: [...observation.combatStyles],
    projectileGuards: observation.projectileGuards,
    otherDropsCollected: observation.otherDropsCollected,
    targets: observation.loadedTargets(),
    // Only what is still lying there is something the caller can go and pick up.
    drops: observation.drops().filter((drop) => drop.state === "loaded"),
  };
}

/** The quarry census as it stands when evidence is taken, not as the pursuit once scanned it. */
function loadedTargets(bot: Bot, species: string, entityType: number | undefined): HuntTargetSighting[] {
  const origin = bot.entity?.position;
  if (!origin || entityType === undefined) return [];
  return Object.values(bot.entities ?? {})
    .filter((entity) => entity.id !== bot.entity.id && entity.isValid && entity.entityType === entityType)
    .map((entity) => ({
      species,
      id: entity.id,
      x: Math.floor(entity.position.x),
      y: Math.floor(entity.position.y),
      z: Math.floor(entity.position.z),
      distance: Number(entity.position.distanceTo(origin).toFixed(1)),
    }))
    .sort((left, right) => left.distance - right.distance);
}

type HuntAttemptResult =
  | { readonly status: "succeeded"; readonly hunt: HuntEvidence; readonly termination: HuntTermination }
  | {
      readonly status: "partial" | "failed";
      readonly error: string;
      readonly hunt: HuntEvidence;
      readonly termination: HuntTermination;
    };

function stoppedResult(
  error: string,
  observation: HuntObservation,
  termination: HuntTermination = observation.stopReason,
): HuntAttemptResult {
  const hunt = huntEvidence(observation);
  const madePhysicalProgress = hunt.gained > 0 || hunt.targetDeathsObserved > 0 || hunt.attacks > 0;
  return { status: madePhysicalProgress ? "partial" : "failed", error, hunt, termination };
}

/** Whether the requested drop's carried count meets the request: a read only, the observation is not written. */
function quantityCarried(bot: Bot, drop: HuntDrop, observation: HuntObservation): boolean {
  return bot.inventory.count(drop.id, null) - observation.inventoryBefore >= observation.requested;
}

/** Read the requested drop's count into the observation, and say whether the request is met. */
function settleInventory(bot: Bot, drop: HuntDrop, observation: HuntObservation): boolean {
  observation.inventoryAfter = bot.inventory.count(drop.id, null);
  return quantityCarried(bot, drop, observation);
}

/** Refuse collection when neither a free slot nor a matching carried stack can take the requested drop. */
function huntInventoryRefusal(bot: Bot, drop: HuntDrop): string | null {
  return hasInventorySpaceFor(bot.inventory, new Set([drop.name]))
    ? null : `[INVENTORY_FULL] No free slot or matching stack space for ${drop.name}.`;
}

/** Publish the current collection evidence without tying the observer to the run's admission code. */
function observeHuntProgress(bot: Bot, request: HuntMobRequest, observation: HuntObservation, observe: ObserveRequest,
  state: () => { phase: string; window: ObservationWindow | null; camp: SpawnerCamp | null; handedOff: boolean }): void {
  observe(() => {
    const { phase, window, camp, handedOff } = state();
    const drop = bot.registry.itemsByName[request.dropName];
    const current = drop ? bot.inventory.count(drop.id, null) : 0;
    const gained = current - observation.inventoryBefore;
    return {
      baseline: { item: request.dropName, count: observation.inventoryBefore },
      goalMet: gained >= request.count,
      checkpoint: {
        phase, selectedTargetId: observation.selectedTargetId,
        attacks: observation.attacks, targetDeathsObserved: observation.targetDeathsObserved,
        inventory: current, gained, requested: request.count,
        observationStartedAt: window?.start.at ?? null,
        observationUntil: window === null ? null : window.start.at + request.observeForMs,
        observationTicks: observationTicksOf(window), camp: camp?.snapshot ?? null,
      },
      completion: {
        kind: "current", observed: gained >= request.count && handedOff,
        owes: `Net gain of ${request.count} ${request.dropName} still carried, followed by an observed safe handoff.`,
      },
    };
  });
}

/** What one engagement in a hunt needs, held for the whole run. */
interface HuntEngagement {
  readonly bot: Bot;
  readonly request: HuntMobRequest;
  readonly drop: HuntDrop;
  readonly observation: HuntObservation;
  readonly dependencies: HuntMobDependencies;
  readonly context: ActionContext;
  readonly waterPursuit: WaterPursuitAllowance;
}

/** Charge only the joined physical fight; all following drop work remains paused. */
async function fightQuarry(fight: HuntEngagement, target: Entity): Promise<TargetEngagement & { readonly waterExpired: boolean }> {
  using pursuit = fight.waterPursuit.start(target.id, "fight");
  return { ...(await fight.dependencies.engageTarget(target, fight.context,
    () => quantityCarried(fight.bot, fight.drop, fight.observation), pursuit)), waterExpired: pursuit.expired };
}

/** Fight in contact range, attribute the drop and sweep; preserve combat's own stop wording. */
async function fightAndCollect(fight: HuntEngagement, targetId: number): Promise<EngagementOutcome> {
  const { bot, request, drop, observation, dependencies, context } = fight;
  const target = bot.entities[targetId];
  if (!target?.isValid) return { kind: "target_lost" };
  observation.targetsEngaged += 1;
  const dropEntityBaseline = snapshotEntityIds(bot);
  const dropInventoryBefore = observation.inventoryAfter;
  // The engagement reads the hunt's own quantity at its decisions: a count met by another kill ends it at the next one.
  const { outcome, deathPosition, waterExpired } = await fightQuarry(fight, target);
  observation.attacks += outcome.attacks;
  observation.projectileGuards += outcome.projectileGuards;
  for (const style of outcome.stylesUsed) observation.combatStyles.add(style);

  // Incidental pack kills can leave the requested item whether the target survives or disappears: gather it first.
  if (outcome.kind === "target_lost" || outcome.kind === "goal_met" || outcome.kind === "unreachable") {
    // A count already carried walks to no other loaded drop, under fire or not.
    if (settleInventory(bot, drop, observation)) return { kind: "defeated" };
    await dependencies.gatherLoadedDrops(drop, context);
    if (settleInventory(bot, drop, observation)) return { kind: "defeated" };
  }

  // A target that vanished without dying - despawned, or killed by the reflex a
  // moment before the hunt reached it - is not a verdict on the hunt. The next
  // loaded one is. A met goal the carried count no longer shows reads the same.
  if (outcome.kind === "target_lost" || outcome.kind === "goal_met") return { kind: "target_lost" };
  // The pursuit's own stop rule applies: the raw observation is kept so the
  // process can phrase the final verdict once, as it does for a refused route.
  if (outcome.kind === "unreachable") return { kind: "unreachable", reason: outcome.observation, ...(waterExpired && { waterStop: true as const }) };
  if (outcome.kind !== "died") {
    observation.stopReason = outcome.kind === "capability_blocked" ? "capability_blocked" : "execution_failed";
    return { kind: "stopped", reason: fightStop(request.mobName, outcome, context.signal) };
  }
  observation.targetDeathsObserved += 1;
  const died = deathPosition ?? positionOf(target);

  if (!settleInventory(bot, drop, observation)) {
    const pickup = await dependencies.collectDropAfterDeath(
      {
        dropName: drop.name,
        dropId: drop.id,
        inventoryBefore: dropInventoryBefore,
        entityBaseline: dropEntityBaseline,
        deathPosition: died,
      },
      context,
    );
    settleInventory(bot, drop, observation);
    // A lost drop settles this kill, not the requested quantity. Keep its
    // observed position/state in drop accounting and pursue the next quarry.
    if (pickup.kind === "inventory_full") {
      observation.stopReason = "inventory_full";
      return { kind: "stopped", reason: pickup.reason };
    }
    // An inaccessible drop settles this kill, not the collection objective.
    // Its observation remains in drop accounting; later loaded-drop sweeps can
    // revisit it after movement or another engagement changes the situation.
    if (pickup.kind === "not_collected") return { kind: "defeated" };
  }
  observation.otherDropsCollected += await dependencies.sweepDropsAfterDeath(
    { entityBaseline: dropEntityBaseline, deathPosition: died },
    context,
  );
  return { kind: "defeated" };
}

/** Collect the requested species' drops under one logical request lifetime. */
export async function huntMob(
  bot: Bot,
  request: HuntMobRequest,
  context: ActionContext,
  dependencies: HuntMobDependencies,
): Promise<HuntMobResult> {
  const lifetime = new AbortController();
  try {
    return await beginHuntMob(bot, request, dependencies, lifetime.signal)(context);
  } finally {
    lifetime.abort();
  }
}

/** The hunt's evidence before its first step: nothing engaged, the drop count at the start. */
function startHuntObservation(
  bot: Bot,
  request: HuntMobRequest,
  lifetime: AbortSignal,
  inventoryBefore: number,
  mobEntityType: number | undefined,
): HuntObservation {
  return {
    stopReason: "execution_failed",
    drops: observeHuntDrops(bot, request.dropName, lifetime),
    mob: request.mobName,
    drop: request.dropName,
    arrowHunt: hasItemFamily(bot, request.dropName, "arrow"),
    requested: request.count,
    inventoryBefore,
    inventoryAfter: inventoryBefore,
    targetsEngaged: 0,
    selectedTargetId: null,
    targetChanges: [],
    targetDeathsObserved: 0,
    attacks: 0,
    combatStyles: new Set(),
    projectileGuards: 0,
    otherDropsCollected: 0,
    loadedTargets: () => loadedTargets(bot, request.mobName, mobEntityType),
  };
}

type HuntPhase = { kind: "collecting" | "observing" } | { kind: "finishing"; result: HuntAttemptResult };

/** Retain collection evidence, water work and finishing across physical run interruptions. */
class HuntCollection {
  private readonly mob;
  private readonly drop;
  private readonly inventoryBefore;
  private readonly waterPursuit;
  private readonly camp;
  private readonly observation;
  private phase: HuntPhase = { kind: "collecting" };
  private quarryWindow: ObservationWindow | null = null;
  private handedOff = false;
  private readonly quarryController = new AbortController();
  private readonly quarryLifetime;
  private quarryDeclared = false;

  constructor(
    private readonly bot: Bot,
    private readonly request: HuntMobRequest,
    private readonly dependencies: HuntMobDependencies,
    private readonly lifetime: AbortSignal,
    observe: ObserveRequest,
    private readonly budgets: Budgets,
  ) {
    this.mob = bot.registry.entitiesByName[request.mobName];
    this.drop = bot.registry.itemsByName[request.dropName];
    this.inventoryBefore = this.drop ? bot.inventory.count(this.drop.id, null) : 0;
    this.waterPursuit = new WaterPursuitAllowance(bot, {
      limit: () => dependencies.combatPolicy().quarry_wait_ticks ?? DEFAULT_COMBAT_POLICY.quarry_wait_ticks,
      requestedGain: () => this.drop ? bot.inventory.count(this.drop.id, null) - this.inventoryBefore : 0,
      signal: lifetime,
    });
    this.camp = request.campSpawner ? dependencies.createCamp(request.observeForMs) : null;
    this.observation = startHuntObservation(bot, request, lifetime, this.inventoryBefore, this.mob?.id);
    this.quarryLifetime = AbortSignal.any([lifetime, this.quarryController.signal]);
    observeHuntProgress(bot, request, this.observation, observe, () => ({
      phase: this.phase.kind, window: this.quarryWindow, camp: this.camp, handedOff: this.handedOff,
    }));
  }

  /** Resume collecting or the retained terminal handoff, never a finished pursuit. */
  async run(context: ActionContext): Promise<HuntMobResult> {
    const turn = createTurnYield("hunt-mob collection", this.dependencies.turnYield);
    try {
      while (this.phase.kind !== "finishing") {
        await turn();
        // Before the phase and the camp move on: a cancel can land during the turn.
        context.signal?.throwIfAborted();
        this.phase = { kind: "collecting" };
        if (this.available()) this.camp?.hunting();
        const result = await this.collect(context);
        context.signal?.throwIfAborted();
        const settled = await this.observeQuarry(result, context);
        if (settled) this.phase = { kind: "finishing", result: settled };
      }
      return await this.finish(this.phase.result, context);
    } catch (cause) {
      if (!context.signal?.aborted) throw cause;
      return this.interrupted(context.signal);
    } finally {
      this.waterPursuit.pause();
    }
  }

  private available = () =>
    Object.values(this.bot.entities).some(entity => entity.isValid && entity.entityType === this.mob?.id) ||
    (this.drop !== undefined && settleInventory(this.bot, { name: this.request.dropName, id: this.drop.id }, this.observation));

  /** One physical collection run shares the request's original inventory and water allowance. */
  private async collect(context: ActionContext): Promise<HuntAttemptResult> {
    const { bot, request, dependencies, mob, drop, observation, waterPursuit } = this;
    context.signal?.throwIfAborted();
    if (!mob) return stoppedResult(huntMobOutcomes.unknownMob(request.mobName), observation, "invalid_request");
    if (!drop) return stoppedResult(huntMobOutcomes.unknownDrop(request.dropName, similarItemNames(bot, request.dropName), mobNotItemAnswer(request.dropName, bot.registry.entitiesByName, bot.version)), observation, "invalid_request");
    const quarry: HuntDrop = { name: request.dropName, id: drop.id };
    const settled = () => settleInventory(bot, quarry, observation);
    if (settled()) return { status: "succeeded", hunt: huntEvidence(observation), termination: "quantity_collected" };
    const refusalRecord: { current: HuntRefusal | null } = { current: null };
    const checks = huntAdmissionChecks(bot, request, dependencies, () => huntEvidence(observation).gained, refusal => {
      refusalRecord.current = refusal;
      if (refusal) this.quarryController.abort();
    });
    const admission = checks.admit();
    if (admission) return stoppedResult(admission.reason, observation, admission.termination);
    if (!this.quarryDeclared) { dependencies.declareQuarry(this.quarryLifetime, request.mobName); this.quarryDeclared = true; }
    const missingSpawner = this.camp?.unavailable();
    if (missingSpawner) return stoppedResult(missingSpawner.reason, observation, missingSpawner.termination);
    const fight: HuntEngagement = { bot, request, drop: quarry, observation, dependencies, context, waterPursuit };
    if (!settled()) await dependencies.gatherLoadedDrops(quarry, context);
    const full = huntInventoryRefusal(bot, quarry);
    if (!settled() && full) return stoppedResult(full, observation, "inventory_full");
    const pursuit = await dependencies.pursue({
      waterPursuit,
      preflight: target => checks.leg(target)?.reason ?? null,
      matches: entity => entity.entityType === mob.id && entity.isValid,
      compareTargets: (left, right) => compareCollectionTargets(bot, left, right),
      isSatisfied: settled,
      contactRange: HOSTILE_CONTACT_RANGE,
      ...(request.mobName === "enderman" && {
        reconsiderApproach: true,
        targetTier: (target: Bot["entities"][number]) => collectionTargetSafetyTier(bot, target),
      }),
      ...(context.signal && { signal: context.signal }),
      onTargetChanged: change => this.recordTargetChange(change),
      engage: targetId => this.engage(fight, checks, targetId),
    });
    if (pursuit.status === "no_targets" && !settled()) await dependencies.gatherLoadedDrops(quarry, context);
    const met = settled();
    const evidence = huntEvidence(observation);
    if (met) return { status: "succeeded", hunt: evidence, termination: "quantity_collected" };
    if (refusalRecord.current) return stoppedResult(pursuit.reason ?? refusalRecord.current.reason, observation, refusalRecord.current.termination);
    if (pursuit.status === "no_targets") observation.stopReason = "no_loaded_targets";
    if (pursuit.status === "unreachable") observation.stopReason = "targets_unreachable";
    if (pursuit.status === "capability_blocked") observation.stopReason = "capability_blocked";
    return stoppedResult(pursuitStop(request, pursuit, evidence.gained), observation);
  }

  private recordTargetChange({ previous, selected, reason }: Parameters<NonNullable<HuntRequest["onTargetChanged"]>>[0]): void {
    const observation = this.observation;
    const from = observation.selectedTargetId;
    if (from !== null && from !== selected.id) observation.targetChanges.push({
      fromTargetId: from, toTargetId: selected.id, position: selected.position,
      distance: Number(selected.distance.toFixed(1)),
      reason: previous ? reason : "The hunt resumed after interruption and selected from current observations.",
    });
    observation.selectedTargetId = selected.id;
  }

  /** Admission and quantity checks precede any physical fight or pickup. */
  private async engage(fight: HuntEngagement, checks: ReturnType<typeof huntAdmissionChecks>, targetId: number): Promise<EngagementOutcome> {
    const { bot, request, dependencies, observation, drop, context } = fight;
    const settled = () => settleInventory(bot, drop, observation);
    if (!settled()) await dependencies.gatherLoadedDrops(drop, context);
    if (settled()) return { kind: "defeated" };
    const refusal = bot.entities[targetId] ? checks.leg(bot.entities[targetId]!) : null;
    if (refusal) return { kind: "stopped", reason: refusal.reason };
    const chance = mobSourcesOf(request.dropName, bot.version).find(source => source.mob === request.mobName)?.chance ?? null;
    if (observation.targetDeathsObserved >= fruitlessKillLimit(chance) && observation.inventoryAfter <= this.inventoryBefore) {
      observation.stopReason = "drop_not_given";
      return { kind: "stopped", reason: huntMobOutcomes.dropNotGiven(request.mobName, request.dropName, observation.targetDeathsObserved, chance) };
    }
    const full = huntInventoryRefusal(bot, drop);
    if (full) observation.stopReason = "inventory_full";
    return full ? { kind: "stopped", reason: full } : fightAndCollect(fight, targetId);
  }

  /** Observation keeps its original deadline across interruptions, with water charging paused. */
  private async observeQuarry(result: HuntAttemptResult, context: ActionContext): Promise<HuntAttemptResult | null> {
    const { bot, request, observation, camp, budgets } = this;
    if (result.termination !== "no_loaded_targets") return result;
    this.phase = { kind: "observing" };
    if (camp) {
      const failure = await camp.waitForQuarry(this.available, context.signal ?? this.lifetime);
      return failure ? stoppedResult(failure.reason, observation, failure.termination) : null;
    }
    if (request.observeForMs <= 0) return result;
    const window = (this.quarryWindow ??= observationWindow(bot, request.observeForMs));
    using _budget = budgets.attempt({
      name: "quarry_observation",
      scope: `request:${request.mobName}:${window.start.at}`,
      unit: "ticks",
      limit: window.ticks,
      measure: () => window.elapsedTicks(monotonicNow()) ?? 0,
      startedAt: 0,
      wall: { limitMs: window.wallMs, measure: monotonicNow, startedAt: window.start.began },
      exhaustion: "Return partial inventory and observation_exhausted after a final observation and safe handoff.",
    });
    await waitInObservationWindow(bot, window, this.available, context.signal);
    return this.available() ? null : stoppedResult(
      "[HUNT_OBSERVATION_EXHAUSTED] No loaded quarry or requested inventory gain was observed before the requested observation window ended.",
      observation, "observation_exhausted",
    );
  }

  private async finish(result: HuntAttemptResult, context: ActionContext): Promise<HuntMobResult> {
    const { bot, drop, observation, request } = this;
    this.handedOff = false;
    this.waterPursuit.pause();
    const handoff = await this.dependencies.finish(context.signal ?? this.lifetime);
    const quantityStillCarried = drop && settleInventory(bot, { name: request.dropName, id: drop.id }, observation);
    this.handedOff = handoff.kind === "safe" && Boolean(quantityStillCarried);
    const settled: HuntAttemptResult = result.status === "succeeded" && !quantityStillCarried
      ? stoppedResult("[HUNT_INVENTORY_CHANGED] The requested net inventory gain is no longer carried after protection.", observation, "inventory_changed")
      : { ...result, hunt: huntEvidence(observation) };
    if (handoff.kind === "unsafe") return {
      ...settled, handoff,
      status: settled.hunt.gained > 0 ? "partial" : "failed",
      error: `${settled.status === "succeeded" ? "Requested items collected." : settled.error} [HUNT_UNSAFE_HANDOFF] ${handoff.reason}`,
    };
    return { ...settled, handoff };
  }

  private interrupted(signal: AbortSignal): HuntMobResult {
    if (this.drop) settleInventory(this.bot, { name: this.request.dropName, id: this.drop.id }, this.observation);
    const reason: unknown = signal.reason;
    const interruption = reason instanceof Error ? reason.message : String(reason);
    const phase = this.phase;
    const message = phase.kind === "finishing" && phase.result.status !== "succeeded"
      ? `${phase.result.error} [HUNT_HANDOFF_INTERRUPTED] ${interruption}` : interruption;
    return {
      ...stoppedResult(message, this.observation, phase.kind === "finishing" ? phase.result.termination : "interrupted"),
      handoff: { kind: "interrupted", reason: message },
    };
  }
}

function beginHuntMob(bot: Bot, request: HuntMobRequest, dependencies: HuntMobDependencies, lifetime: AbortSignal,
  observe: ObserveRequest = () => {}, budgets = new Budgets()) {
  const collection = new HuntCollection(bot, request, dependencies, lifetime, observe, budgets);
  return (context: ActionContext) => collection.run(context);
}

/** Loaded quarry beyond this many are counted, not listed; the nearest are the ones worth walking to. */
const MAX_LISTED_TARGETS = 16;

function coordinate(position: { x: number; y: number; z: number }): string {
  const axis = (value: number) => String(Math.round(value * 10) / 10);
  return `${axis(position.x)},${axis(position.y)},${axis(position.z)}`;
}

export function formatHuntMobResult(result: HuntMobResult): string {
  const { hunt } = result;
  const styles = hunt.combatStyles.length > 0 ? hunt.combatStyles.join(", ") : "none";
  const evidence = [
    `- Collection outcome: ${result.termination}.`,
    `- Handoff: ${result.handoff.kind === "safe" ? `observed ${result.handoff.basis} at ${JSON.stringify(result.handoff.position)}` : `${result.handoff.kind}: ${result.handoff.reason}`}.`,
    `Observed **${hunt.drop} ${hunt.gained}/${hunt.requested}** while intentionally hunting loaded \`${hunt.mob}\`.`,
    ...(hunt.arrowHunt
      ? ["- Bow policy: bow use was temporarily disabled for this arrow hunt, including defensive interruptions. The hunt restriction is released when the request ends; the survival policy's combat permissions apply again, including any existing bow prohibition."]
      : []),
    `- Inventory: ${hunt.inventoryBefore} → ${hunt.inventoryAfter}`,
    `- Engagement attempts: ${hunt.targetsEngaged}; retargets: ${hunt.retargets}`,
    ...hunt.targetChanges.map((change) => `- Target #${change.fromTargetId} → #${change.toTargetId}: ${change.reason}`),
    `- Target deaths observed: ${hunt.targetDeathsObserved}`,
    `- Attacks: ${hunt.attacks}; combat styles: ${styles}; ranged windups met with the shield: ${hunt.projectileGuards}`,
    `- Other drops picked up: ${hunt.otherDropsCollected}`,
    `- Items still lying loaded at return (not kill attribution): ${
      hunt.drops.length === 0
        ? "none"
        : hunt.drops
            .map(
              (drop) =>
                `#${drop.id} ${drop.item} ×${drop.observedCount} at ${coordinate(drop.position)}` +
                ` (in ${drop.blocks.atPosition ?? "unknown"}, above ${drop.blocks.belowPosition ?? "unknown"}` +
                `${drop.collectedByOther ? "; other collector observed" : ""}; last seen ${drop.observedAt})`,
            )
            .join("; ")
    }`,
    // Where the mobs are is the one thing a count cannot say, and it is what
    // a model needs to walk closer and ask again.
    `- Loaded ${hunt.mob} at return: ${
      hunt.targets.length === 0
        ? "none"
        : hunt.targets
            .slice(0, MAX_LISTED_TARGETS)
            .map((target) => `#${target.id} at ${target.x},${target.y},${target.z} (${target.distance} blocks)`)
            .join("; ") +
          (hunt.targets.length > MAX_LISTED_TARGETS ? `; +${hunt.targets.length - MAX_LISTED_TARGETS} more farther away` : "")
    }`,
  ].join("\n");
  return result.status === "succeeded" ? evidence : `${evidence}\n\n**Observed stop:** ${result.error}`;
}

export function createCollectMobDropAction(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  discarded: DiscardedItems,
  dependencies: HuntMobDependencies | undefined = undefined,
  budgets = new Budgets(),
  combatContext?: HostileContext,
) {
  dependencies ??= huntMobDependencies(bot, navigation, combat, discarded, combatContext);
  return defineAction({
    checkpointSchema: huntCheckpointSchema,
    name: COLLECT_MOB_DROP,
    description: COLLECT_MOB_DROP_DESCRIPTION,
    inputSchema: huntMobInputSchema,
    resultSchema: huntMobResultSchema,
    formatResult: formatHuntMobResult,
    movement: "work",
    execution: { kind: "resumable_task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: huntMobAnnotations,
    parse: parseHuntMobRequest,
    begin: (request, lifetime, observe) => {
      if (hasItemFamily(bot, request.dropName, "arrow")) combat.policy.reserveArrows(lifetime);
      return beginHuntMob(bot, request, dependencies, lifetime, observe, budgets);
    },
  });
}

/** Item ids ending in `_name` (colours, woods: "wool" gives white_wool first), else the closest item ids; at most five. */
export function similarItemNames(bot: Bot, name: string): string[] {
  const family = Object.keys(bot.registry.itemsByName)
    .filter((item) => item.endsWith(`_${name}`))
    .sort((a, b) => Number(b.startsWith("white_")) - Number(a.startsWith("white_")) || a.localeCompare(b))
    .slice(0, 5);
  return family.length > 0 ? family : similarNames(name, Object.keys(bot.registry.itemsByName));
}
