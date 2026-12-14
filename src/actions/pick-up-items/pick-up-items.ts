import type {Bot, BotEvents} from 'mineflayer';
import type {Entity} from 'prismarine-entity';
import {Vec3} from 'vec3';

import {
  type DeathRecord,
  nothingLostReason,
  type NothingLostReason,
  PILE_SCAN_RADIUS,
  PILE_TRIP_LIMIT_BLOCKS,
  pileToRecover,
  readDeathStatus,
  recordEvent,
  type SqlBotData,
  snapshotInventory,
} from '../../bot-data/index.js';
import {createMovements, type NavigationRuntime, nearGoal} from '../../navigation/index.js';
import {prepareBotForMovement} from '../../session/prepare-body.js';
import type {ObserveRequest} from '../../session/request.js';
import {createTurnYield, type TurnYieldOptions} from '../../utils/turn-yield.js';
import type {DiscardedItems} from '../../world/discarded-items.js';
import {droppedItemName, pickupObservedItem} from '../../world/item-pickup.js';
import {CHUNK_WIDTH, chunkCoordinate} from '../../world/chunks.js';
import {SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForWorldAge} from '../../world/world-age.js';
import {type ActionContext, defineAction} from '../action.js';
import {pickupCheckpointSchema} from '../checkpoint-schemas.js';
import {inventoryCounts} from '../collect-block/collection-facts.js';

import {parsePickUpItemsRequest, PICK_UP_ITEMS, PICK_UP_ITEMS_DESCRIPTION, pickUpItemsInputSchema, type PickUpItemsRequest, type PickUpItemsResult, pickUpItemsResultSchema} from './contract.js';

type Point = {
  x: number; y: number; z: number
};
type Outcome = 'collected'|'taken_by_other'|'gone_unconfirmed'|'unreachable'|'inventory_full';
interface Target {
  id: number;
  item: string;
  observedCount: number;
  position: Point;
  outcome: Outcome|null;
  takenBy: string|null;
  collectedEvent: boolean
}
/** The death whose pile a recovery goes to, with its status fields (cause, age, visit mark). */
type Pile = NonNullable<ReturnType<typeof readDeathStatus>['lastDeath']>;
interface State {
  center: Point|null;
  radius: number;
  recovery: Pile|null;
  recoveryWorldAge: number|null;
  targets: Target[];
  next: number;
  currentTargetId: number|null;
  currentTargetDistance: number|null;
  frozen: boolean
}

function gains(bot: Bot, before: Readonly<Record<string, number>>): Record<string, number> {
  const result: Record<string, number> = {};
  for (const [name, count] of Object.entries(inventoryCounts(bot))) {
    const gain = Math.max(0, count - (before[name] ?? 0));
    if (gain > 0) result[name] = gain;
  }
  return result;
}
function itemCount(entity: Entity): number {
  try {
    return entity.getDroppedItem()?.count ?? 1;
  } catch {
    return 1;
  }
}
function scan(
    bot: Bot, ignored: ReadonlySet<number>, request: PickUpItemsRequest, center: Point, radius: number): Target[] {
  const origin = new Vec3(center.x, center.y, center.z);
  return Object.values(bot.entities)
      .map(entity => ({entity, item: droppedItemName(entity)}))
      .filter(
          (candidate):
              candidate is {
                entity: Entity;
                item: string
              } => candidate.item !== null && !ignored.has(candidate.entity.id) &&
              (!request.item || candidate.item === request.item) &&
              candidate.entity.position.distanceTo(origin) <= radius)
      .sort(
          (a, b) =>
              a.entity.position.distanceTo(bot.entity.position) - b.entity.position.distanceTo(bot.entity.position))
      .map(({entity, item}) => ({
             id: entity.id,
             item,
             observedCount: itemCount(entity),
             position: {x: entity.position.x, y: entity.position.y, z: entity.position.z},
             outcome: null,
             takenBy: null,
             collectedEvent: false
           }));
}
/** Why a death left no pile, in the words of the refusal. */
const NOTHING_LOST_WORDS: Record<NothingLostReason, string> = {
  carried_nothing: 'you carried nothing',
  came_back: 'everything you carried is with you again',
  checked: 'its site was already looked for',
};

/** The refusal for a last death that left no pile; names the newest earlier pile when it is beyond the trip limit. */
function nothingLostRefusal(last: DeathRecord, reason: NothingLostReason, beyond: DeathRecord|null, from: Vec3): string {
  const at = (p: DeathRecord['position']) => `${Math.floor(p.x)} ${Math.floor(p.y)} ${Math.floor(p.z)}`;
  const earlier = beyond ?
      ` Your things from an earlier death lie at ${at(beyond.position)}, ${Math.round(from.distanceTo(new Vec3(beyond.position.x, beyond.position.y, beyond.position.z)))} blocks away (over the ${PILE_TRIP_LIMIT_BLOCKS}-block trip limit).` :
      '';
  return `[NOTHING_LOST] You lost nothing at your death at ${at(last.position)} (${NOTHING_LOST_WORDS[reason]}); there is nothing to recover.${earlier}`;
}

/** Picks the pile a recovery goes to (the last death, else the newest earlier one in reach) and refuses when none. */
function initialise(bot: Bot, data: SqlBotData, request: PickUpItemsRequest, state: State): string|null {
  if (state.center) return null;
  const status = request.recoverDeathItems ? readDeathStatus(data, bot.username, bot.time?.age) : null;
  const last = status?.lastDeath ?? null;
  const inventory = snapshotInventory(bot);
  const trip = last && status ? pileToRecover(last, status.recentDeaths, inventory, bot.entity.position, bot.game.dimension) : null;
  state.recovery = trip?.pile ?? null;
  const age = state.recovery?.worldTicksAgo;
  state.recoveryWorldAge = age == null ? null : bot.time.age - age;
  const anchor = state.recovery ?? (request.recoverDeathItems ? last : null);
  state.center = anchor?.position ?? request.center ??
      {x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z};
  state.radius = last && request.recoverDeathItems ? PILE_SCAN_RADIUS : request.radius;
  if (request.recoverDeathItems && !last) return '[NO_RECORDED_DEATH] No retained death is available.';
  // The dimension refusal is for the last death only: an earlier pile in this dimension is a reachable target.
  const earlierPileChosen = trip?.pile != null && trip.pile.observedAt !== last?.observedAt;
  if (last && !earlierPileChosen && last.dimension !== bot.game.dimension)
    return `[DEATH_DIMENSION_MISMATCH] Last death was in ${last.dimension}; bot is in ${bot.game.dimension}.`;
  if (!last || !trip || trip.pile) return null;
  // A pile is missing only when the last death left none, so its reason is known.
  const reason = nothingLostReason(last, inventory);
  return reason ? nothingLostRefusal(last, reason, trip.beyond, bot.entity.position) : null;
}

/** A recovery that reached its pile marks it once: `empty` when no item was seen there, `collected` when all came back. */
function recordPileVisit(data: SqlBotData, botId: string, deathObservedAt: string, result: PickUpItemsResult): void {
  const outcome = result.status === 'succeeded' ? 'collected' :
      'error' in result && result.error.startsWith('[DEATH_ITEMS_NOT_SEEN]') ? 'empty' : null;
  if (outcome === null) return;
  recordEvent(data, botId, {
    type: 'death_pile_checked',
    observedAt: new Date().toISOString(),
    summary: `Looked for the items of the death at ${deathObservedAt}: ${outcome}.`,
    payload: {deathObservedAt, outcome},
  });
}

/** Every column intersecting the recovery circle must have arrived before an empty scan is evidence. */
function recoveryColumnsLoaded(bot: Bot, center: Point, radius: number): boolean {
  for (let x = chunkCoordinate(center.x - radius); x <= chunkCoordinate(center.x + radius); x++) {
    for (let z = chunkCoordinate(center.z - radius); z <= chunkCoordinate(center.z + radius); z++) {
      const dx = Math.max(x * CHUNK_WIDTH - center.x, 0, center.x - (x + 1) * CHUNK_WIDTH);
      const dz = Math.max(z * CHUNK_WIDTH - center.z, 0, center.z - (z + 1) * CHUNK_WIDTH);
      if (dx * dx + dz * dz <= radius * radius && !bot.world.getColumn(x, z)) return false;
    }
  }
  return true;
}

/** Observe both columns and post-arrival server time, with an abortable, disposed wall backstop. */
async function waitForRecoverySite(bot: Bot, state: State, signal?: AbortSignal): Promise<boolean> {
  const waiter = new AbortController();
  let arrivedAtAge = bot.time?.age ?? undefined;
  try {
    const result = await waitForWorldAge(bot, Infinity, {
      wallMs: SERVER_CLOCK_STOPPED_MS,
      signal: signal ? AbortSignal.any([signal, waiter.signal]) : waiter.signal,
      until: () => {
        arrivedAtAge ??= bot.time?.age ?? undefined;
        return arrivedAtAge !== undefined && bot.time.age - arrivedAtAge >= SERVER_ANSWER_TICKS &&
            recoveryColumnsLoaded(bot, state.center!, state.radius);
      }
    });
    return result === 'until';
  } finally { waiter.abort(); }
}

/** Absence from the loaded site does not prove that the death's items have despawned. */
function deathItemsNotSeen(state: State, worldTicksAgo: number|null): string {
  const {x, y, z} = state.center!;
  const elapsed = worldTicksAgo === null ? '' : `, and ${Math.round(worldTicksAgo / 120) / 10} game minutes have passed`;
  return `[DEATH_ITEMS_NOT_SEEN] No dropped item is seen within 16 blocks of your death at ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)} after arriving; dropped items vanish 5 game minutes after a death while their place is loaded${elapsed}.`;
}

function addObservedTargets(state: State, observed: readonly Target[]): void {
  if (state.frozen) return;
  for (const target of observed) {
    if (!state.targets.some(existing => existing.id === target.id)) state.targets.push(target);
  }
}

function reconcileCollected(bot: Bot, before: Record<string, number>, state: State): void {
  const available = gains(bot, before);
  const credited: Record<string, number> = {};
  for (const target of state.targets) {
    if (!target.collectedEvent) continue;
    const used = credited[target.item] ?? 0;
    if (used + target.observedCount <= (available[target.item] ?? 0)) {
      target.outcome = 'collected';
      credited[target.item] = used + target.observedCount;
    }
  }
}
async function approach(
    bot: Bot, navigation: NavigationRuntime, state: State, signal?: AbortSignal): Promise<string|null> {
  const center = state.center!;
  const range = Math.min(8, state.radius);
  if (bot.entity.position.distanceTo(new Vec3(center.x, center.y, center.z)) <= range) return null;
  const route = await navigation.navigate({movements: createMovements(bot), goal: nearGoal(center, range), signal});
  return route.status === 'completed' ? null : `[RECOVERY_SITE_UNREACHABLE] ${route.reason}`;
}
async function pursue(
    bot: Bot, navigation: NavigationRuntime, target: Target, state: State, signal?: AbortSignal): Promise<Outcome> {
  const before = inventoryCounts(bot)[target.item] ?? 0;
  let targetCollected = false;
  const collected: BotEvents['playerCollect'] = (collector, item) => {
    if (collector.id === bot.entity.id && item.id === target.id) targetCollected = true;
  };
  const distance = () => {
    const current = bot.entities[target.id];
    state.currentTargetDistance = current ? current.position.distanceTo(bot.entity.position) : null;
  };
  bot.on('playerCollect', collected);
  bot.on('physicsTick', distance);
  try {
    const result = await pickupObservedItem(bot, {
      entityId: target.id,
      navigate: navigation.navigate,
      movements: createMovements(bot),
      signal,
      hasArrived: () => targetCollected && (inventoryCounts(bot)[target.item] ?? 0) > before
    });
    if (result.kind === 'collected') return 'collected';
    if (result.kind === 'inventory_full') return 'inventory_full';
    if (result.kind !== 'item_gone') return 'unreachable';
    if (!result.takenBy) return 'gone_unconfirmed';
    target.takenBy = result.takenBy.name;
    return 'taken_by_other';
  } finally {
    bot.off('physicsTick', distance);
    bot.off('playerCollect', collected);
  }
}
function evidence(bot: Bot, request: PickUpItemsRequest, before: Record<string, number>, state: State) {
  return {
    item: request.item ?? null,
    center: state.center!,
    radius: state.radius,
    observed: state.targets.length,
    collected: state.targets.filter(target => target.outcome === 'collected').length,
    gainedByItem: gains(bot, before),
    emptySlots: bot.inventory.emptySlotCount(),
    sightings: state.targets.map(({collectedEvent: _collectedEvent, ...target}) =>
      ({...target, outcome: target.outcome ?? 'unreachable' as const})),
    recovery: state.recovery ? {
      dimension: state.recovery.dimension,
      position: state.recovery.position,
      observedAt: state.recovery.observedAt,
      cause: state.recovery.cause,
      worldTicksAgo: state.recoveryWorldAge !== null && Number.isSafeInteger(bot.time?.age) && bot.time.age >= state.recoveryWorldAge ?
          bot.time.age - state.recoveryWorldAge : null,
      wallAgeMs: Math.max(0, Date.now() - Date.parse(state.recovery.observedAt))
    } :
                               null
  };
}
/** Summarize only inventory-confirmed gains, distinguishing an observed empty site from an unfinished wait. */
function finishPickup(
    bot: Bot, request: PickUpItemsRequest, before: Record<string, number>, state: State,
    recoveryReady: boolean): PickUpItemsResult {
  const pickup = evidence(bot, request, before, state);
  const net = Object.values(pickup.gainedByItem).reduce((sum, count) => sum + count, 0);
  const complete = pickup.observed > 0 && pickup.sightings.every(s => s.outcome === 'collected');
  if (complete && net > 0) return {status: 'succeeded', pickup};
  const error = pickup.observed === 0 ?
      recoveryReady && !request.item && scan(bot, new Set(), request, state.center!, state.radius).length === 0 ?
          deathItemsNotSeen(state, pickup.recovery!.worldTicksAgo) :
                                      '[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.' :
      net === 0 ? '[NO_CONFIRMED_PICKUP] No inventory gain confirmed a pickup.' :
                  '[PICKUP_INCOMPLETE] Some observed items were not confirmed in inventory.';
  return net > 0 ? {status: 'partial', error, pickup} : {status: 'failed', error, pickup};
}
/** Finish a pickup and mark the pile visited when a recovery reached it (a filtered recovery marks none, spec D2). */
function finishRecovery(
    data: SqlBotData, bot: Bot, request: PickUpItemsRequest, before: Record<string, number>, state: State,
    recoveryReady: boolean): PickUpItemsResult {
  const result = finishPickup(bot, request, before, state, recoveryReady);
  if (state.recovery && !request.item) recordPileVisit(data, bot.username, state.recovery.observedAt, result);
  return result;
}
/** Walk to each observed drop in turn and settle its outcome; a full inventory settles all that are left. */
async function pursueTargets(
    bot: Bot, navigation: NavigationRuntime, state: State, before: Record<string, number>, turnYield?: TurnYieldOptions,
    signal?: AbortSignal): Promise<void> {
  // A drop already gone is settled without a wait: the loop takes its own turns.
  const turn = createTurnYield('pick-up-items targets', turnYield);
  while (state.next < state.targets.length) {
    await turn();
    signal?.throwIfAborted();
    const target = state.targets[state.next]!;
    if (target.outcome === 'collected') { state.next++; continue; }
    state.currentTargetId = target.id;
    state.currentTargetDistance = bot.entities[target.id]?.position.distanceTo(bot.entity.position) ?? null;
    target.outcome =
        bot.entities[target.id] ? await pursue(bot, navigation, target, state, signal) : 'gone_unconfirmed';
    reconcileCollected(bot, before, state);
    state.next++;
    if (target.outcome === 'inventory_full') {
      for (const rest of state.targets.slice(state.next)) rest.outcome = 'inventory_full';
      state.next = state.targets.length;
    }
  }
  state.currentTargetId = null;
  state.currentTargetDistance = null;
  reconcileCollected(bot, before, state);
}
interface Dependencies {
  readonly bot: Bot;
  readonly navigation: NavigationRuntime;
  readonly data: SqlBotData;
  readonly discarded: DiscardedItems;
  /** The clock and turn of the pursuit's event-loop yield; tests drive them. */
  readonly turnYield?: TurnYieldOptions;
}
function begin(
    {bot, navigation, data, discarded, turnYield}: Dependencies, request: PickUpItemsRequest, lifetime: AbortSignal,
    observe: ObserveRequest = () => {}) {
  const before = inventoryCounts(bot);
  const state: State = {
    center: null,
    radius: request.radius,
    recovery: null,
    recoveryWorldAge: null,
    targets: [],
    next: 0,
    currentTargetId: null,
    currentTargetDistance: null,
    frozen: false
  };
  const refusal = initialise(bot, data, request, state);
  const observeLoaded = () => addObservedTargets(state, scan(bot, discarded.ignored(), request, state.center!, state.radius));
  const collected: BotEvents['playerCollect'] = (collector, item) => {
    if (collector.id !== bot.entity.id) return;
    const target = state.targets.find(candidate => candidate.id === item.id);
    if (target) target.collectedEvent = true;
  };
  if (!refusal) {
    observeLoaded();
    bot.on('entitySpawn', observeLoaded);
    bot.on('entityUpdate', observeLoaded);
    bot.on('itemDrop', observeLoaded);
    bot.on('playerCollect', collected);
    lifetime.addEventListener('abort', () => {
      bot.off('entitySpawn', observeLoaded);
      bot.off('entityUpdate', observeLoaded);
      bot.off('itemDrop', observeLoaded);
      bot.off('playerCollect', collected);
    }, {once: true});
  }
  observe(() => ({
            baseline: {...before},
            checkpoint: {
              observed: state.targets.length,
              collected: state.targets.filter(t => t.outcome === 'collected').length,
              currentTargetId: state.currentTargetId,
              currentTargetDistance: state.currentTargetDistance
            },
            completion: {
              kind: 'current',
              observed: state.frozen && state.next >= state.targets.length,
              owes: 'Every item in the stable loaded-area snapshot has an honest terminal outcome.'
            }
          }));
  return async (context: ActionContext): Promise<PickUpItemsResult> => {
    if (refusal) return {status: 'failed', error: refusal, pickup: evidence(bot, request, before, state)};
    const routeFailure = await approach(bot, navigation, state, context.signal);
    if (routeFailure) return {status: 'failed', error: routeFailure, pickup: evidence(bot, request, before, state)};
    const recoveryReady = state.recovery ? await waitForRecoverySite(bot, state, context.signal) : false;
    observeLoaded();
    state.frozen = true;
    reconcileCollected(bot, before, state);
    await pursueTargets(bot, navigation, state, before, turnYield, context.signal);
    return finishRecovery(data, bot, request, before, state, recoveryReady);
  };
}
export function formatPickUpItemsResult(result: PickUpItemsResult): string {
  const p = result.pickup;
  return [
    `- Matching entities observed: ${p.observed}`, `- Confirmed pickups: ${p.collected}`,
    `- Inventory gains: ${Object.entries(p.gainedByItem).map(([n, c]) => `${n} +${c}`).join(', ') || 'none'}`,
    `- Empty inventory slots: ${p.emptySlots}`,
    ...(result.status === 'succeeded' ? [] : [`\n**Observed stop:** ${result.error}`])
  ].join('\n');
}
export function createPickUpItemsAction(
    bot: Bot, navigation: NavigationRuntime, data: SqlBotData, discarded: DiscardedItems, turnYield?: TurnYieldOptions) {
  return defineAction({
    checkpointSchema: pickupCheckpointSchema,
    name: PICK_UP_ITEMS,
    description: PICK_UP_ITEMS_DESCRIPTION,
    inputSchema: pickUpItemsInputSchema,
    resultSchema: pickUpItemsResultSchema,
    formatResult: formatPickUpItemsResult,
    execution: {kind: 'resumable_task', prepare: (signal) => prepareBotForMovement(bot, navigation, signal)},
    annotations: {title: PICK_UP_ITEMS, destructiveHint: false, openWorldHint: true},
    parse: parsePickUpItemsRequest,
    begin: (request, lifetime, observe) =>
        begin({bot, navigation, data, discarded, turnYield}, request, lifetime, observe)
  });
}
