/**
 * Make every cell of a structure hold its block.
 *
 * This is Baritone's `BuilderProcess`, and it keeps that shape: every tick it
 * finds the cells that are wrong, breaks the wrong ones in reach, places the
 * placeable ones in reach without moving, and otherwise hands the pathing
 * behaviour one composite goal of the cells it can work next, revalidated as
 * the world changes rather than reissued. So the goal here is the same kind of
 * continuously evaluated object `MineProcess` uses: every time the planner
 * takes a snapshot it reclassifies the structure, and a route already running
 * walks on to whatever is workable now.
 *
 * What is left out is Baritone's schematic-aware cost context, in which a
 * route lays correct blocks as its own scaffolding. No structure asked for
 * here is tall enough to need it, and that context is what made Baritone's
 * builder hard.
 *
 * Two rules Baritone does not have. A placement never goes into the bot's own
 * cells and never seals the bot in: standing inside a structure it is asked to
 * close, the bot steps out first. And cells already correct are protected from
 * the route that reaches the next one.
 *
 * The result is every cell's final state, so a caller can say not only how
 * many cells are still wrong but why each one was left: it holds another
 * block, nothing is there to place against, its block is not carried, placing
 * it would seal the bot in, or the server or the pathfinder refused it. The
 * first ten live calls of the action above this all failed, and the model
 * retried blind, because the audit only counted.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { asVec3, monotonicNow } from "../../../utils/index.js";
import type { TurnYieldOptions } from "../../../utils/turn-yield.js";
import {
  findPlacementSupport,
  isAir,
  isReplaceableForPlacement,
  type BlockPlacement,
  type BlockPlacementResult,
  type RefusalCause,
} from "../../../world/index.js";
import {
  anyGoal,
  describeCalculationFailure,
  nearGoal,
  packKey,
  type BlockPosition,
  type BreakBlockInPlace,
  type Goal,
  type MovementPolicy,
  type Navigate,
  type NavigationResult,
} from "../../index.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { navigationFeet } from "../../world/block-geometry.js";
import type { Position3 } from "../../world/world.js";
import type { CellKeys } from "../../mineflayer/movement-policy.js";
import { endShortUnlessCellFreed } from "./build-body-cells.js";
import { described, faceFits, holdsCell, type BuildCell, type BuildCellState } from "./build-cell.js";
import { enclosesBot } from "./build-enclosure.js";
import { workInReach } from "./build-in-reach.js";

export { faceFits, holdsCell, type BuildCell, type BuildCellState } from "./build-cell.js";
export { enclosesBot } from "./build-enclosure.js";
export type { CellKeys } from "../../mineflayer/movement-policy.js";

/** A live view keeps cells the builder protects after the movement policy is made. */
export function keptWith(live: CellKeys, kept: CellKeys): CellKeys {
  return { has: (key) => live.has(key) || kept.has(key) };
}

/**
 * How far a cell may be from the feet to be worked without moving, measured
 * feet cell to cell the way `nearGoal` measures arrival, so a route that
 * reports "already there" and the in-reach test agree; the first live run
 * looped on their disagreement. Four blocks between cells keeps the eyes within
 * the server's 4.5-block use reach in every direction.
 */
export const BUILD_REACH = 4;

/**
 * Passes that change nothing before the process stops. One covers a route that
 * completed without bringing anything into reach; a second in a row means the
 * world and the loop disagree about what is workable, and continuing would
 * only repeat the disagreement.
 */
const IDLE_PASSES = 2;

/**
 * How often the classification actually looks at the world again. The planner
 * asks for a snapshot far more often than the world changes, and every cell is
 * several block reads; the mine process throttles its rescan the same way.
 */
const REFRESH_MS = 250;

export interface BuildRequest {
  readonly cells: readonly BuildCell[];
  readonly removeWrongBlocks: boolean;
  /**
   * The default policy, given the live keys of the structure's correct cells.
   */
  readonly movements: (protectedCells: CellKeys) => MovementPolicy;
  /** Policy for each work route. In-reach digs and the outside leg use `movements`. */
  readonly routeMovements?: (protectedCells: CellKeys) => MovementPolicy;
  /** A route refusal lasts while this observation stays equal. Without it, the refusal lasts the run. */
  readonly routeObservation?: () => string;
  readonly route: Navigate;
  readonly breakInPlace: BreakBlockInPlace;
  /** Whether the target has a reachable visible face from these feet. */
  readonly canSeeDig: (target: BlockPosition, standing: Position3) => boolean;
  /** Injectable physical placement for process regressions. */
  readonly place: (placement: BlockPlacement) => Promise<BlockPlacementResult>;
  readonly signal?: AbortSignal;
  /** A policy stop observed between completed cell operations/routes. */
  readonly stopSignal?: AbortSignal;
  /** Injectable clock and turn of the in-reach loop's yield. */
  readonly turnYield?: TurnYieldOptions;
}

export interface BuildResult {
  readonly status: "complete" | "stopped";
  /** Why the run stopped short, when one event rather than the cell states explains it. */
  readonly reason: string | null;
  readonly placed: number;
  readonly dug: number;
  readonly passes: number;
  readonly cells: readonly { readonly cell: BuildCell; readonly state: BuildCellState }[];
  /** The blocks the build's own routes placed to get about (not cells of the structure), and what became of them. */
  readonly scaffold: { readonly placed: number; readonly removed: number; readonly left: readonly BlockPosition[] };
}

export interface PlacedScaffold {
  readonly position: BlockPosition;
  readonly stateId: number;
}

/**
 * What one build request keeps when a reflex cuts it into attempts (spec 2026-10-18-reflex-continuity, R2): the tally,
 * the cells given up on, and every scaffold block its routes placed, so the attempt that finishes the structure takes
 * down the scaffold of all of them. The caller makes one per request and hands it to each `build`.
 */
export class BuildProgress {
  placed = 0;
  dug = 0;
  passes = 0;
  readonly refused = new Map<number, { readonly reason: string; readonly cause: RefusalCause; readonly stamp?: string }>();
  readonly scaffold = new Map<number, PlacedScaffold>();
  /** For each cell a body refused, the blocks placed and dug when it was last looked at again (`build-body-cells.ts`). */
  readonly bodyLooks = new Map<number, number>();
}

const keyOf = (position: BlockPosition) => packKey(position.x, position.y, position.z);

/**
 * The cell the bot's feet are in, as navigation counts it: standing on a floor lower than a full block (farmland,
 * soul sand, mud), the floored position is the floor block itself (live 2026-10-03: on farmland at y 75.94, a water
 * cell beside her read as sealing her in).
 */
export function feetOf(bot: Bot): Vec3 {
  return asVec3(navigationFeet(bot.entity.position, bot.entity.onGround === true));
}

function boundsOf(cells: readonly BuildCell[]): { min: Vec3; max: Vec3 } {
  const min = new Vec3(Infinity, Infinity, Infinity);
  const max = new Vec3(-Infinity, -Infinity, -Infinity);
  for (const { position } of cells) {
    min.set(Math.min(min.x, position.x), Math.min(min.y, position.y), Math.min(min.z, position.z));
    max.set(Math.max(max.x, position.x), Math.max(max.y, position.y), Math.max(max.z, position.z));
  }
  return { min, max };
}

function carriedCounts(bot: Bot): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of bot.inventory.items()) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count);
  return counts;
}

/**
 * Everything one build remembers between looks at the world: the state of
 * every cell, the cells refused this run, and the tally. It is shared by the
 * loop and the goal because they ask the same question at different rates,
 * and one cache means they can never disagree about what is workable.
 */
export class BuildTargeting {
  readonly #states = new Map<number, BuildCellState>();
  /** The correct cells as packed keys, handed to the movement policy and kept current. */
  readonly protectedCells = new Set<number>();
  /** The last stamped failure in this attempt, even if its cell becomes workable again. */
  lastRouteRefusal: string | undefined;
  readonly #bounds: { readonly min: Vec3; readonly max: Vec3 };
  #refreshedAtMs = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly bot: Bot,
    private readonly request: BuildRequest,
    /** Taking scaffold down: the highest cell first, as a pillar is taken down from its top. */
    private readonly highestFirst = false,
    /** What the request has done and given up on so far, across the attempts a reflex cut it into. */
    readonly progress: BuildProgress = new BuildProgress(),
  ) {
    this.#bounds = boundsOf(request.cells);
  }

  /** Work done or given up on: an in-reach iteration that leaves it as it was ends its loop. */
  get workDone(): number {
    return this.progress.placed + this.progress.dug + this.progress.refused.size;
  }

  /** Stamped refusals a later failure made final: no new entry in `refused`, yet one cell less to try. */
  #madeFinal = 0;

  /** What a pass must move not to count as idle (run 54 review: refused cells admitted again hid fresh ones). */
  get passProgress(): number {
    return this.workDone + this.#madeFinal;
  }

  refuse(cell: BuildCell, reason: string, cause: RefusalCause): void {
    const stamp = cause === "route" ? this.request.routeObservation?.() : undefined;
    if (stamp !== undefined) {
      reason = `${reason}; tried again when the clouds near the build, its cells or the bot's feet change`;
      this.lastRouteRefusal = reason;
    }
    if (stamp === undefined && this.progress.refused.get(keyOf(cell.position))?.stamp !== undefined) this.#madeFinal += 1;
    this.progress.refused.set(keyOf(cell.position), { reason, cause, ...(stamp !== undefined && { stamp }) });
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
  }

  /** Baritone's `blacklistClosestOnFailure`: the target nearest the failure is given up on, not the build. */
  refuseClosest(position: BlockPosition, reason: string, cause: RefusalCause): boolean {
    const origin = asVec3(position);
    let closest: BuildCell | null = null;
    for (const target of this.targets()) {
      if (
        closest === null ||
        asVec3(target.position).distanceSquared(origin) < asVec3(closest.position).distanceSquared(origin)
      )
        closest = target;
    }
    if (closest === null) return false;
    this.refuse(closest, reason, cause);
    return true;
  }

  refresh(): void {
    this.#refreshedAtMs = Number.NEGATIVE_INFINITY;
    this.states();
  }

  /** Every cell's state, reclassifying the world at most every `REFRESH_MS`. */
  states(now = monotonicNow()): ReadonlyMap<number, BuildCellState> {
    if (now - this.#refreshedAtMs < REFRESH_MS) return this.#states;
    const bot = this.bot;
    const feet = feetOf(bot);
    const head = feet.offset(0, 1, 0);
    const carried = carriedCounts(bot);
    let stamp: string | undefined;
    const routeStamp = () => (stamp ??= this.request.routeObservation?.());

    this.#states.clear();
    this.protectedCells.clear();
    for (const cell of this.request.cells) {
      if (cell.blockName === "air") continue;
      const block = bot.blockAt(asVec3(cell.position));
      if (block !== null && holdsCell(block, cell)) this.protectedCells.add(keyOf(cell.position));
    }
    for (const cell of this.request.cells) {
      this.#states.set(keyOf(cell.position), this.classify(cell, feet, head, carried, routeStamp));
    }
    this.#refreshedAtMs = now;
    return this.#states;
  }

  private classify(
    cell: BuildCell,
    feet: Vec3,
    head: Vec3,
    carried: ReadonlyMap<string, number>,
    routeStamp: () => string | undefined,
  ): BuildCellState {
    const position = asVec3(cell.position);
    const block = this.bot.blockAt(position);
    if (block === null) return { kind: "unloaded" };
    if (holdsCell(block, cell) || (cell.blockName === "air" && isAir(block))) return { kind: "correct" };
    const refused = this.progress.refused.get(keyOf(cell.position));
    if (refused !== undefined && (refused.stamp === undefined || refused.stamp === routeStamp())) {
      return { kind: "refused", cause: refused.cause, reason: refused.reason };
    }
    // A cell asked to be air can only be dug clear, so asking is allowing.
    if (cell.blockName === "air") return { kind: "diggable", holds: block.name };
    if (!isReplaceableForPlacement(block, this.bot.version)) {
      return this.request.removeWrongBlocks
        ? { kind: "diggable", holds: described(block, cell) }
        : { kind: "blocked", holds: described(block, cell) };
    }
    if (position.equals(feet) || position.equals(head)) return { kind: "occupied" };
    const placement = findPlacementSupport(this.bot, position, undefined, (face) => faceFits(face, cell));
    if (!placement) return { kind: "unsupported" };
    if ((carried.get(cell.blockName) ?? 0) === 0) return { kind: "not_carried" };
    const after = new Set(this.protectedCells);
    after.add(keyOf(cell.position));
    if (enclosesBot(this.bot, feet, after, this.#bounds)) return { kind: "would_enclose" };
    return { kind: "placeable", support: placement.support, face: placement.face };
  }

  stateOf(cell: BuildCell): BuildCellState {
    return this.states().get(keyOf(cell.position)) ?? { kind: "unloaded" };
  }

  canWorkFrom(cell: BuildCell, standing: Position3): boolean {
    return this.stateOf(cell).kind !== "diggable" || this.request.canSeeDig(cell.position, standing);
  }

  wrong(): readonly BuildCell[] {
    return this.request.cells.filter((cell) => this.stateOf(cell).kind !== "correct");
  }

  /**
   * The cells worth going to, lowest first and nearest on a tie, so a wall
   * rises from its supports: those placeable or diggable now, and those not
   * loaded yet, which become one or the other once the bot is near them.
   */
  targets(): readonly BuildCell[] {
    const from = this.bot.entity.position;
    return this.request.cells
      .filter((cell) => {
        const kind = this.stateOf(cell).kind;
        return kind === "placeable" || kind === "diggable" || kind === "unloaded";
      })
      .sort(
        (left, right) =>
          (this.highestFirst ? right.position.y - left.position.y : left.position.y - right.position.y) ||
          asVec3(left.position).distanceTo(from) - asVec3(right.position).distanceTo(from),
      );
  }

  /** The bot is standing where the structure needs a block. */
  standingInStructure(): boolean {
    return this.request.cells.some((cell) => this.stateOf(cell).kind === "occupied");
  }

  /** Every remaining placement would seal the bot in, so it has to leave before any of them. */
  onlyEnclosing(): boolean {
    return (
      this.targets().length === 0 && this.request.cells.some((cell) => this.stateOf(cell).kind === "would_enclose")
    );
  }

  /** Any cell beside the structure but outside its bounds is a way out. */
  outsideGoal(): Goal {
    const feet = feetOf(this.bot);
    return nearGoal({ x: this.#bounds.max.x + 2, y: feet.y, z: this.#bounds.max.z + 2 }, 2);
  }

  private workGoal(target: BuildCell): Goal {
    const approach = nearGoal(target.position, BUILD_REACH);
    return {
      resolve: (observation) => {
        const spatial = approach.resolve(observation);
        if (spatial.kind === "invalid" || this.stateOf(target).kind !== "diggable") return spatial;
        // The bot's own cell is judged from where it really stands, as the
        // in-reach work will aim from there; the centre of that cell is not
        // where an off-centre bot is. The live house of 30 September idled out
        // on that disagreement: the route arrived at once, nothing was seen.
        const here = observation.position;
        return {
          ...spatial,
          revision: `visible-dig:${spatial.revision}`,
          isSatisfied: (node, world) =>
            spatial.isSatisfied(node, world) &&
            this.canWorkFrom(
              target,
              node.feet.x === Math.floor(here.x) && node.feet.y === Math.floor(here.y) && node.feet.z === Math.floor(here.z)
                ? here
                : { x: node.feet.x + 0.5, y: node.feet.y, z: node.feet.z + 0.5 },
            ),
        };
      },
    };
  }

  /**
   * The goal Baritone revalidates rather than reissues: within reach of any
   * workable cell. Every snapshot is a fresh look at the structure, so a route
   * already running walks on to whatever is workable now.
   */
  goal(): Goal {
    return {
      resolve: (observation) => {
        const targets = this.targets();
        if (targets.length === 0) return { kind: "invalid", observation: "No workable cell remains." } as const;
        return anyGoal(targets.map((target) => this.workGoal(target))).resolve(observation);
      },
    };
  }

  identity(): string {
    return this.targets()
      .map((target) => keyOf(target.position))
      .join("|");
  }

  result(status: BuildResult["status"], reason: string | null): BuildResult {
    this.refresh();
    return {
      status,
      reason,
      placed: this.progress.placed,
      dug: this.progress.dug,
      passes: this.progress.passes,
      cells: this.request.cells.map((cell) => ({ cell, state: this.stateOf(cell) })),
      scaffold: { placed: 0, removed: 0, left: [] },
    };
  }
}

export async function build(
  bot: Bot,
  request: BuildRequest,
  takingScaffoldDown = false,
  progress: BuildProgress = new BuildProgress(),
): Promise<BuildResult> {
  const targeting = new BuildTargeting(bot, request, takingScaffoldDown, progress);
  const movements = request.movements(targeting.protectedCells);
  // Every block the routes of this request placed (live 2026-10-11, Theo: a ring of dirt at head height round his new
  // house shut him in): taken down once the structure is complete, those of earlier attempts included.
  const scaffold = progress.scaffold;
  const onPlacement = takingScaffoldDown ? undefined : (placed: PlacedScaffold) => void scaffold.set(keyOf(placed.position), placed);
  let idlePasses = 0;

  for (;;) {
    // Each pass gives the event loop a turn: a pass whose route and work resolve at once (nothing to walk, nothing in
    // reach) otherwise runs on promises alone and starves every timer, the runtime's heartbeat included.
    await nextTurn();
    request.signal?.throwIfAborted();
    if (request.stopSignal?.aborted) return targeting.result("stopped", String(request.stopSignal.reason));
    targeting.progress.passes += 1;
    targeting.refresh();
    if (targeting.wrong().length === 0) return takingScaffoldDown ? targeting.result("complete", null) : takeScaffoldDown(bot, request, targeting.result("complete", null), scaffold);

    // Standing in a cell the structure needs means every placement around it
    // would either be refused or wall the bot into a pit, so step out first;
    // likewise when every remaining placement would seal the bot in.
    if (targeting.standingInStructure() || targeting.onlyEnclosing()) {
      const before = feetOf(bot);
      const exit = await request.route({ movements, goal: targeting.outsideGoal(), signal: request.signal, stopSignal: request.stopSignal, ...(onPlacement && { onPlacement }) });
      if (exit.status === "stopped") {
        return targeting.result("stopped", `could not step out of the structure: ${exit.reason}`);
      }
      // An exit that left the bot where it was changes nothing the next pass would see.
      idlePasses = feetOf(bot).equals(before) ? idlePasses + 1 : 0;
      if (idlePasses >= IDLE_PASSES) {
        return targeting.result("stopped", "could not step out of the structure: the way out leaves it where it stands");
      }
      continue;
    }

    const pass = await workOrWalk(bot, request, targeting, movements, idlePasses, onPlacement);
    if ("idlePasses" in pass) {
      idlePasses = pass.idlePasses;
      continue;
    }
    // A body may have left a cell it refused: with no other work in hand, this is the last place to look.
    const ended = await endShortUnlessCellFreed(bot, request, targeting, pass.shortReason);
    if (ended !== null) return ended;
    idlePasses = 0;
  }
}

/** What a pass leaves: the idle count the next pass starts from, or the reason the build would end short here. */
type WorkPass = { readonly idlePasses: number } | { readonly shortReason: string | null };

/** Work what is in reach, else walk one leg toward the workable cells, counting passes that change nothing. */
async function workOrWalk(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  idlePasses: number,
  onPlacement?: (placed: PlacedScaffold) => void,
): Promise<WorkPass> {
  const progressBefore = targeting.passProgress;
  if (await workInReach(bot, request, targeting, movements, request.signal)) return { idlePasses: 0 };
  if (targeting.targets().length === 0) return { shortReason: null };

  const routed = targeting.identity();
  const route = await runRoute(bot, request, targeting, movements, onPlacement);
  if (route.status === "stopped") {
    targeting.refresh();
    if (request.stopSignal?.aborted) return { shortReason: String(request.stopSignal.reason) };
    // A goal the search could not reach is not a reason to abandon the build,
    // only that cell — unless the targets already changed underneath it.
    if (targeting.identity() === routed && !targeting.refuseClosest(feetOf(bot), route.reason, "route")) {
      return { shortReason: route.reason };
    }
  }

  const idle = targeting.passProgress === progressBefore ? idlePasses + 1 : 0;
  if (idle < IDLE_PASSES) return { idlePasses: idle };
  const lastRoute = targeting.lastRouteRefusal === undefined
    ? `last route ${route.status}`
    : `last work route refusal: ${targeting.lastRouteRefusal}`;
  return { shortReason: `${IDLE_PASSES} passes changed nothing; ${lastRoute}` };
}

/** One leg: walk under a goal that keeps re-evaluating, working every arrival, until nothing workable remains. */
async function runRoute(
  bot: Bot,
  request: BuildRequest,
  targeting: BuildTargeting,
  movements: MovementPolicy,
  onPlacement?: (placed: PlacedScaffold) => void,
): Promise<NavigationResult> {
  const goal = targeting.goal();
  const stampsRefusals = request.routeObservation !== undefined;
  let revision: string | null | undefined;
  const trackedGoal: Goal = {
    resolve(observation) {
      const resolved = goal.resolve(observation);
      revision = resolved.kind === "active" && (revision === undefined || revision === resolved.revision)
        ? resolved.revision
        : null;
      return resolved;
    },
  };
  return request.route({
    movements: request.routeMovements?.(targeting.protectedCells) ?? movements,
    ...(onPlacement && { onPlacement }),
    goal: stampsRefusals ? trackedGoal : goal,
    onArrival: async ({ signal }) => {
      // An arrival that works nothing ends the route: continuing would ask the
      // navigator the same question from the same place, and the loop above
      // counts idle passes where a route cannot.
      if (!(await workInReach(bot, request, targeting, movements, signal))) return { kind: "completed" };
      targeting.refresh();
      const more = targeting.targets().length > 0 && !targeting.standingInStructure();
      revision = undefined;
      return more ? { kind: "continue" } : { kind: "completed" };
    },
    onCalculationFailure: async ({ failure, observation }) => {
      if (stampsRefusals) {
        // The navigator may finish a search after a refused cell has rejoined its live goal.
        targeting.refresh();
        trackedGoal.resolve(observation);
        if (revision === null) return { kind: "completed" };
      }
      const workBefore = targeting.workDone;
      targeting.refuseClosest(observation.position, describeCalculationFailure(failure), "route");
      // A repeat can leave a moving set of targets inside this route. Let the outer pass count the idle work.
      if (stampsRefusals && targeting.workDone === workBefore) return { kind: "completed" };
      targeting.refresh();
      revision = undefined;
      return targeting.targets().length > 0 ? { kind: "continue" } : { kind: "completed" };
    },
    signal: request.signal,
    stopSignal: request.stopSignal,
  });
}

/** Whether the scaffold block placed at a cell still stands there. */
const standsStill = (bot: Bot, placed: PlacedScaffold): boolean => bot.blockAt(asVec3(placed.position))?.stateId === placed.stateId;

/**
 * Takes the scaffold down after a complete build: every block the routes placed (in any attempt) that is no cell of
 * the structure and still stands, highest first, through the build's own loop with those cells as air (the
 * structure's cells stay as they are, so they stay protected). One pass: scaffold this pass places itself, or cannot
 * reach, stays and is reported; scaffold already gone (taken down by an earlier attempt, a reflex or another bot) is
 * skipped and counts as removed. A failure here never fails the build, except an abort, which a resume runs again.
 */
async function takeScaffoldDown(
  bot: Bot,
  request: BuildRequest,
  built: BuildResult,
  scaffold: ReadonlyMap<number, PlacedScaffold>,
): Promise<BuildResult> {
  if (scaffold.size === 0) return built;
  const structure = new Set(request.cells.map((cell) => keyOf(cell.position)));
  const temporary = [...scaffold.entries()].filter(([key]) => !structure.has(key)).map(([, placed]) => placed);
  const standing = temporary.filter((placed) => standsStill(bot, placed)).sort((a, b) => b.position.y - a.position.y);
  if (standing.length > 0) {
    try {
      await build(bot, { ...request, removeWrongBlocks: true, cells: [...request.cells, ...standing.map(({ position }) => ({ position, blockName: "air" }))] }, true);
    } catch (error) {
      request.signal?.throwIfAborted();
      void error;
    }
  }
  const left = standing.filter((placed) => standsStill(bot, placed)).map(({ position }) => position);
  return { ...built, scaffold: { placed: scaffold.size, removed: temporary.length - left.length, left } };
}
