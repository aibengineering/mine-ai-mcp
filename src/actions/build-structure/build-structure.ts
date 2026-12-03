import { buildCheckpointSchema } from "../checkpoint-schemas.js";
import { DIG_CLEAR_BLOCK } from "../../world/dig-clear.js";
/**
 * `build_structure`: ask the build process for a structure, and report
 * the audit of every cell afterwards.
 *
 * Everything physical belongs to the pathfinder. Classifying cells, placing and
 * digging in reach, and routing to the next workable cell are one process
 * there — Baritone's `BuilderProcess` — so this file owns only the MCP
 * contract: what structure was asked for, which blocks a route may not spend
 * as scaffold, and what the run is worth reporting afterwards.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { recordPlacedContainer, type SqlBotData } from "../../bot-data/index.js";
import { createMovements, packKey, type NavigationRuntime } from "../../navigation/index.js";
import { observeMineflayerBlock } from "../../navigation/mineflayer/world.js";
import { navigationFeet } from "../../navigation/world/block-geometry.js";
import { DIG_REACH, withinDigReach } from "../../navigation/movements/excavation.js";
import { preferredScaffoldItem, scaffoldBlockNames } from "../../navigation/mineflayer/movement-policy.js";
import {
  build,
  BuildProgress,
  keptWith,
  type BuildCell,
  type CellKeys,
  type BuildCellState,
  type BuildRequest,
  type BuildResult,
} from "../../navigation/processes/building/build-process.js";
import { digsClear, holdsCell, singleOfDouble, takesTwoSlabs } from "../../navigation/processes/building/build-cell.js";
import { blockRangeOf, eyeOver, withinBlockReach } from "../../navigation/processes/building/build-reach.js";
import { prepareBotForMovement } from "../../session/prepare-body.js";
import { asVec3 } from "../../utils/index.js";
import { STANDING_EYE_HEIGHT, visibleBlockAim } from "../../world/block-visibility.js";
import { familyIndexOf } from "../../world/item-families.js";
import { isAir, placeBlock } from "../../world/index.js";
import type { ObserveRequest } from "../../session/request.js";
import { defineAction, type ActionContext, type RequestExecution } from "../action.js";
import { observeToolTierLoss } from "../../world/tool-loss.js";
import { describeProtectedRegion, protectedRegionAt, readProtectedRegions, type ProtectedRegion } from "../../world/protected-regions.js";
import { ownKeepRegion, regionKeep } from "./keep-region.js";
import {
  buildStructureAnnotations,
  buildStructureOutcomes,
  NAMED_CELLS_PER_REASON,
  parseBuildStructureRequest,
  BUILD_STRUCTURE,
  BUILD_STRUCTURE_DESCRIPTION,
  buildStructureInputSchema,
  buildStructureResultSchema,
  type LeftReason,
  type NoScaffoldCarried,
  type BuildStructureRequest,
  type BuildStructureResult,
  type StructureAudit,
  type StructureCell,
} from "./contract.js";

/** The physical side of a build, injectable so the contract can be exercised without a server. */
export type BuildStructurePhysics = Pick<BuildRequest, "movements" | "route" | "breakInPlace" | "canSeeDig" | "place">;

/**
 * The cells of the site are asked for by the build itself: a wrong block standing in one (a crafting table set down
 * where the house goes, live 2026-10-14: Oskar's house stopped at part 1/9 four times) is cleared when the build
 * removes wrong blocks, though a route elsewhere keeps every workstation.
 */
export function siteBreakRequest(request: Pick<BuildStructureRequest, "cells" | "removeWrongBlocks">): (block: unknown, position: { x: number; y: number; z: number }) => boolean {
  if (!request.removeWrongBlocks) return () => false;
  const site = new Set(request.cells.map((cell) => packKey(cell.x, cell.y, cell.z)));
  return (_block, position) => site.has(packKey(position.x, position.y, position.z));
}

/** What the structure is made of: the blocks no route may spend as scaffold (air is no block to keep). */
function structureBlockNames(request: Pick<BuildStructureRequest, "cells">): ReadonlySet<string> {
  return new Set(request.cells.map((cell) => cell.blockName).filter((name) => name !== DIG_CLEAR_BLOCK));
}

/** The physics a build runs with outside tests; exported for the test that the request's reserve reaches the movements. */
export function productionPhysics(
  bot: Bot,
  navigation: NavigationRuntime,
  request: BuildStructureRequest,
): BuildStructurePhysics {
  // Where the structure will hold its own block: scaffold there would stand in a cell that is not its own to fill (the
  // roof call of 2026-11-12 laid its dirt in the doorway and on the floor line). Air cells stay open: an inside pillar.
  const ownBlockCells = new Set(request.cells.filter((cell) => cell.blockName !== DIG_CLEAR_BLOCK).map((cell) => packKey(cell.x, cell.y, cell.z)));
  return {
    // What the structure is made of must not be spent building scaffold to reach it.
    movements: (protectedCells) =>
      createMovements(bot, {
        protectedCells,
        scaffoldRefusedCells: ownBlockCells,
        isRequestedBreak: siteBreakRequest(request),
        // The build is the deliberate edit of its own house: pillaring up to a roof needs scaffold inside it.
        ignoreRegionsOwnedBy: bot.username,
        protectedScaffoldNames: [...structureBlockNames(request)],
        // Blocks the caller keeps for a later stage, by count: a spare above it may still bridge.
        ...(request.reserveItems && { reservedScaffoldCounts: request.reserveItems }),
      }),
    route: navigation.navigate,
    breakInPlace: navigation.breakBlockInPlace,
    canSeeDig: (target, standing) => {
      const block = bot.blockAt(asVec3(target));
      // The break the build asks for next is Mineflayer's own `canDigBlock` (centre within reach), not only a face in view.
      if (block === null || !withinDigReach(target, standing)) return false;
      const eye = { x: standing.x, y: standing.y + STANDING_EYE_HEIGHT, z: standing.z };
      return visibleBlockAim(bot.world, eye, target, DIG_REACH, observeMineflayerBlock(block).collisionShapes) !== null;
    },
    place: (placement) => placeBlock(bot, placement),
  };
}

/** The physics with every placement it confirms also remembered when the block is a container the bot just put down. */
function recordingPlacements(bot: Bot, botData: SqlBotData, physics: BuildStructurePhysics): BuildStructurePhysics {
  return {
    ...physics,
    place: async (placement) => {
      const result = await physics.place(placement);
      if (result.kind === "placed") recordPlacedContainer(botData, bot, result.block, familyIndexOf(bot));
      return result;
    },
  };
}

function toBuildCell(cell: StructureCell): BuildCell {
  return {
    position: { x: cell.x, y: cell.y, z: cell.z },
    blockName: cell.blockName,
    ...(cell.facing !== undefined && { facing: cell.facing }),
    ...(cell.half !== undefined && { half: cell.half }),
    ...(cell.axis !== undefined && { axis: cell.axis }),
    ...(cell.hinge !== undefined && { hinge: cell.hinge }),
    ...(cell.open !== undefined && { open: cell.open }),
  };
}

/** Whether the world holds what the cell asks, as the audit judges it: its block in the asked states, or air to be dug clear. */
function standsAsAsked(bot: Bot, cell: StructureCell): boolean {
  const block = bot.blockAt(new Vec3(cell.x, cell.y, cell.z));
  if (block === null) return false;
  const asked = toBuildCell(cell);
  return holdsCell(block, asked) || (digsClear(asked) && isAir(block));
}

// ── Result settlement ─────────────────────────────────────────────────────────────────────

function leftReason(state: BuildCellState): LeftReason | null {
  switch (state.kind) {
    case "correct":
      return null;
    case "blocked":
    case "diggable":
      return "holds_another_block";
    case "unsupported":
      return "nothing_to_place_against";
    case "not_carried":
      return "block_not_carried";
    case "would_enclose":
      return "would_seal_bot_in";
    case "occupied":
      return "bot_stands_in_it";
    case "unloaded":
      return "not_loaded";
    case "refused":
      return "refused";
    case "placeable":
    case "usable":
      // Still workable when the run ended, which the stop reason explains.
      return "not_reached";
  }
}

/**
 * How many of its block a wrong cell still takes (spec D3): one into the single slab of a double; none when its block
 * stands there only to be used, or the cell was refused with its block standing there (a door the server hung the other
 * way); two for an empty double; else one.
 */
function itemsStillTaken(bot: Bot, cell: BuildCell, state: BuildCellState): number {
  const block = bot.blockAt(asVec3(cell.position));
  if (block !== null && singleOfDouble(block, cell)) return 1;
  if (state.kind === "usable" || (state.kind === "refused" && block?.name === cell.blockName)) return 0;
  return takesTwoSlabs(bot.registry, cell) ? 2 : 1;
}

function shortfall(bot: Bot, result: BuildResult): StructureAudit["missing"] {
  const needed = new Map<string, number>();
  for (const { cell, state } of result.cells) {
    if (state.kind === "correct" || cell.blockName === DIG_CLEAR_BLOCK) continue;
    needed.set(cell.blockName, (needed.get(cell.blockName) ?? 0) + itemsStillTaken(bot, cell, state));
  }
  const carried = new Map<string, number>();
  for (const item of bot.inventory.items()) carried.set(item.name, (carried.get(item.name) ?? 0) + item.count);
  return [...needed]
    .map(([block, count]) => ({ block, count: count - (carried.get(block) ?? 0) }))
    .filter((entry) => entry.count > 0)
    .sort((left, right) => left.block.localeCompare(right.block));
}

function audit(bot: Bot, result: BuildResult): StructureAudit {
  const left = new Map<LeftReason, StructureAudit["left"][number]>();
  for (const { cell, state } of result.cells) {
    const reason = leftReason(state);
    if (reason === null) continue;
    const group = left.get(reason) ?? { reason, count: 0, named: [] };
    group.count += 1;
    if (group.named.length < NAMED_CELLS_PER_REASON) {
      group.named.push({
        ...cell.position,
        ...("holds" in state && { holds: state.holds }),
        ...(state.kind === "refused" && { detail: state.reason, cause: state.cause }),
      });
    }
    left.set(reason, group);
  }
  const wrong = result.cells.length - result.cells.filter(({ state }) => state.kind === "correct").length;
  return {
    dimension: bot.game.dimension,
    cells: result.cells.length,
    correct: result.cells.length - wrong,
    placed: result.placed,
    dug: result.dug,
    wrong,
    left: [...left.values()].sort((a, b) => b.count - a.count),
    missing: shortfall(bot, result),
    passes: result.passes,
    complete: wrong === 0,
    ...(result.scaffold.placed > 0 && {
      scaffold: {
        placed: result.scaffold.placed,
        removed: result.scaffold.removed,
        left: result.scaffold.left.slice(0, NAMED_CELLS_PER_REASON).map(({ x, y, z }) => ({ x, y, z })),
        leftCount: result.scaffold.left.length,
      },
    }),
  };
}

/**
 * Set when a cell the route could not reach lies out of the eye's reach from the ground under it and no block the policy admits
 * is carried to stand on: the refusal is then the missing scaffold, not distance (live 2026-11-10: the model walked
 * nearer). A route refused at ground level (a pond, a lagged timeout) is no scaffold matter. Every cell of the result
 * is looked at, not the audit's named sample. After a route stop (`result.routeStop`: the idle-passes stop leaves its
 * high cells to do, not refused) a cell still to do (placeable, usable, diggable) counts too; one wrong for another reason
 * does not.
 */
function noScaffoldCarried(bot: Bot, request: BuildStructureRequest, result: BuildResult): NoScaffoldCarried | undefined {
  // The feet cell as the build process counts it (a floor lower than a full block lifts it by one), so a cell the build
  // judged within reach is never reported as out of it.
  const feetY = navigationFeet(bot.entity.position, bot.entity.onGround === true).y;
  const lacksRoute = (state: BuildCellState): boolean =>
    state.kind === "refused" ? state.cause === "route" : result.routeStop === true && ["placeable", "usable", "diggable"].includes(state.kind);
  // Out of reach even from the cell's own column: its distance from the eye straight under it, as the build measures reach.
  const range = blockRangeOf(bot);
  const outOfReach = result.cells.some(
    ({ cell, state }) => lacksRoute(state) && !withinBlockReach(eyeOver({ ...cell.position, y: feetY }), cell.position, range),
  );
  const building = structureBlockNames(request);
  if (!outOfReach || preferredScaffoldItem(bot, building) !== null) return undefined;
  return { admitted: scaffoldBlockNames(bot).filter((name) => !building.has(name)) };
}

const REASON_WORDS: Record<LeftReason, string> = {
  holds_another_block: "hold another block",
  nothing_to_place_against: "have nothing solid to place against",
  block_not_carried: "need a block the bot does not carry",
  would_seal_bot_in: "would seal the bot in from where it stands",
  bot_stands_in_it: "are where the bot stands",
  not_loaded: "are not loaded",
  refused: "were refused",
  not_reached: "were still to do when the build stopped",
};

function describeLeft(group: StructureAudit["left"][number]): string {
  const named = group.named
    .map((cell) => {
      const at = `${cell.x},${cell.y},${cell.z}`;
      if (cell.holds) return `${cell.holds} at ${at}`;
      if (cell.detail) return `${at}: ${cell.detail}`;
      return at;
    })
    .join("; ");
  const more = group.count > group.named.length ? `, and ${group.count - group.named.length} more` : "";
  return `${group.count} ${REASON_WORDS[group.reason]} (${named}${more})`;
}

// ── Action execution ──────────────────────────────────────────────────────────────────────

/** What one build request keeps across the attempts a reflex cuts it into. */
interface BuildRun {
  readonly bot: Bot;
  readonly request: BuildStructureRequest;
  readonly physics: BuildStructurePhysics;
  readonly dimension: string;
  readonly progress: BuildProgress;
  readonly kept: ReadonlySet<number>;
  /** The box of the own region the request names (`keep_region`), read once at its start; null without one or when it is not found. */
  readonly keepBox: Pick<ProtectedRegion, "min" | "max"> | null;
  /** Every cell the request asks for: the box keeps none of them. */
  readonly requestKeys: ReadonlySet<number>;
  readonly toolLoss: ReturnType<typeof observeToolTierLoss> | null;
}

/**
 * What the routes of an attempt may not dig: the build's live protected cells, the `keep` cells, and, with a region
 * named, what stands in its box but the request's own cells and the scaffold any attempt of it placed (the live map, so
 * the takedown can still dig it).
 */
function keptCells(run: BuildRun, protectedCells: CellKeys): CellKeys {
  const { kept, keepBox, requestKeys, progress } = run;
  const withKeep = kept.size === 0 ? protectedCells : keptWith(protectedCells, kept);
  return keepBox === null ? withKeep : keptWith(withKeep, regionKeep(keepBox, requestKeys, progress.scaffold));
}

/**
 * The first state a cell asks that its block's registry entry cannot have, else null: an enum value outside the
 * property's `values`, or a boolean the block cannot take (none: a bool takes either). A property the block lacks is
 * free, as the audit reads it (`holdsCell`). A slab's `type` is its half, as in the audit.
 */
function unknownStateOf(registry: Bot["registry"], cell: StructureCell): { property: string; value: string } | null {
  const states = registry.blocksByName[cell.blockName]?.states ?? [];
  const asked: readonly { readonly property: string; readonly name: string; readonly value: string | boolean | undefined }[] = [
    { property: "facing", name: "facing", value: cell.facing },
    { property: "half", name: "half", value: cell.half },
    { property: "axis", name: "axis", value: cell.axis },
    { property: "hinge", name: "hinge", value: cell.hinge },
    { property: "open", name: "open", value: cell.open },
  ];
  for (const { property, name, value } of asked) {
    if (value === undefined) continue;
    const state = states.find((candidate) => candidate.name === name) ?? (name === "half" ? states.find((candidate) => candidate.name === "type") : undefined);
    if (state === undefined || state.type === "bool" || state.values?.includes(String(value))) continue;
    return { property, value: String(value) };
  }
  return null;
}

/** Why the request cannot start at all (a block the game lacks, a state it lacks, a region someone else owns, a `keep_region` not its own here), else null. */
function requestRefusal(run: BuildRun): BuildStructureResult | null {
  const { bot, request, dimension } = run;
  for (const cell of request.cells) {
    if (!bot.registry.blocksByName[cell.blockName]) {
      return { status: "failed", error: buildStructureOutcomes.unknownBlock(cell.blockName), structure: null };
    }
  }
  for (const cell of request.cells) {
    const unknown = unknownStateOf(bot.registry, cell);
    if (unknown !== null) {
      return {
        status: "failed",
        error: buildStructureOutcomes.unknownState(cell.blockName, unknown.property, unknown.value),
        structure: null,
      };
    }
  }
  // Someone else's protected build is not this bot's to change, whoever asked (ADR-012).
  const regions = readProtectedRegions(bot);
  const foreign = request.cells.flatMap((cell) => {
    const region = protectedRegionAt(regions, dimension, cell.x, cell.y, cell.z, bot.username);
    return region === null ? [] : [region];
  });
  if (foreign[0] !== undefined) {
    return {
      status: "failed",
      error: buildStructureOutcomes.protectedRegion(foreign.length, describeProtectedRegion(foreign[0])),
      structure: null,
    };
  }
  // A named region that is not this bot's own here would keep nothing: the earlier parts would be open to the routes.
  if (request.keepRegion !== undefined && run.keepBox === null) {
    return { status: "failed", error: buildStructureOutcomes.keepRegionMissing(request.keepRegion), structure: null };
  }
  return null;
}

/** One attempt: build what is still wrong with the request's shared progress, then settle the whole request's audit. */
async function buildAttempt(run: BuildRun, context: ActionContext): Promise<BuildStructureResult> {
  const { bot, request, physics, progress, toolLoss } = run;
  const result = await build(bot, {
    ...physics,
    // Its own correct cells, and what earlier calls of the same structure built (`keep`, `keep_region`): a route to the
    // roof must not dig through the walls (live 2026-10-01: 11 cells of a finished house dug out).
    movements: (protectedCells) => physics.movements(keptCells(run, protectedCells)),
    route: (options) => physics.route({ ...options, ...(toolLoss && { onToolSelected: toolLoss.select }) }),
    breakInPlace: (options) => physics.breakInPlace({ ...options, ...(toolLoss && { onToolSelected: toolLoss.select }) }),
    cells: request.cells.map(toBuildCell),
    removeWrongBlocks: request.removeWrongBlocks,
    signal: context.signal,
    ...(toolLoss && request.onToolLoss !== "continue" && { stopSignal: toolLoss.signal }),
  }, false, progress);
  const structure = audit(bot, result);
  const lost = toolLoss?.loss();
  if (lost && request.onToolLoss !== "continue") return { status: "partial", error: lost.reason, structure };
  if (structure.complete) return { status: "succeeded", structure };
  const error = result.reason
    ? buildStructureOutcomes.stopped(result.reason, result.routeStop ? noScaffoldCarried(bot, request, result) : undefined)
    : buildStructureOutcomes.incomplete(
        structure.wrong,
        structure.left.map(describeLeft).join("; "),
        structure.missing.map((entry) => `${entry.count} ${entry.block}`).join(", "),
        noScaffoldCarried(bot, request, result),
      );
  return { status: "failed", error, structure };
}

/**
 * Take the request: the baselines, the progress and the tool-loss watch are made once here, and the executor it returns
 * runs one attempt each time the runner calls it (again after a reflex), doing only what the world still needs. The
 * watch closes when `lifetime` ends.
 */
export function beginBuildStructure(
  bot: Bot,
  request: BuildStructureRequest,
  physics: BuildStructurePhysics,
  observe: ObserveRequest = () => {},
  lifetime?: AbortSignal,
): RequestExecution<BuildStructureResult> {
  const dimension = bot.game.dimension;
  const correct = () => request.cells.filter((cell) => bot.game.dimension === dimension && standsAsAsked(bot, cell)).length;
  const initial = correct();
  const toolLoss = request.removeWrongBlocks ? observeToolTierLoss(bot) : null;
  lifetime?.addEventListener("abort", () => toolLoss?.close(), { once: true });
  const run: BuildRun = {
    bot, request, physics, dimension, toolLoss,
    progress: new BuildProgress(),
    kept: new Set((request.keep ?? []).map((cell) => packKey(cell.x, cell.y, cell.z))),
    // Read once: a region released mid-request changes nothing until the next call.
    keepBox: request.keepRegion === undefined ? null : ownKeepRegion(readProtectedRegions(bot), request.keepRegion, dimension, bot.username),
    requestKeys: new Set(request.cells.map((cell) => packKey(cell.x, cell.y, cell.z))),
  };
  observe(() => ({ baseline: { correct: initial },
    checkpoint: { phase: "building", correct: correct(), requested: request.cells.length, remaining: request.cells.length - correct(), placed: run.progress.placed },
    completion: { kind: "current", observed: correct() === request.cells.length, owes: "All requested cells currently contain their specified blocks." },
  }));
  return async (context) => requestRefusal(run) ?? buildAttempt(run, context);
}

export async function buildStructure(
  bot: Bot,
  request: BuildStructureRequest,
  context: ActionContext,
  physics: BuildStructurePhysics,
): Promise<BuildStructureResult> {
  const lifetime = new AbortController();
  try { return await beginBuildStructure(bot, request, physics, context.observeProgress, lifetime.signal)(context); }
  finally { lifetime.abort("Build request settled."); }
}

// ── Action definition ─────────────────────────────────────────────────────────────────────

export function formatBuildStructureResult(result: BuildStructureResult): string {
  const { structure } = result;
  if (structure === null)
    return `**Request rejected:** ${"error" in result ? result.error : "No build was performed."}`;
  const lines = [
    structure.complete
      ? `Every cell of the structure holds its block (${structure.cells} cells).`
      : `The structure is not complete: ${structure.wrong} of ${structure.cells} cells still wrong.`,
    `- Placed ${structure.placed}, dug ${structure.dug}, correct now ${structure.correct}, in \`${structure.dimension}\``,
    ...structure.left.map((group) => `- Left wrong: ${describeLeft(group)}`),
    `- Missing: ${structure.missing.map((entry) => `${entry.count} ${entry.block}`).join(", ") || "nothing"}`,
    `- Passes: ${structure.passes}`,
  ];
  if (structure.scaffold !== undefined) {
    const { placed, removed, left, leftCount } = structure.scaffold;
    lines.push(
      `- Scaffold: ${placed} placed by the routes, ${removed} taken down` +
        (leftCount > 0 ? `, ${leftCount} still standing (${left.map(({ x, y, z }) => `${x} ${y} ${z}`).join("; ")}${leftCount > left.length ? "; ..." : ""})` : ""),
    );
  }
  if (result.status !== "succeeded") lines.push("", `**Observed stop:** ${result.error}`);
  return lines.join("\n");
}

export function createBuildStructureAction(
  bot: Bot,
  navigation: NavigationRuntime,
  botData: SqlBotData,
  physics?: BuildStructurePhysics,
) {
  return defineAction({
    checkpointSchema: buildCheckpointSchema,
    name: BUILD_STRUCTURE,
    description: BUILD_STRUCTURE_DESCRIPTION,
    inputSchema: buildStructureInputSchema,
    resultSchema: buildStructureResultSchema,
    formatResult: formatBuildStructureResult,
    execution: { kind: "resumable_task", prepare: (signal) => prepareBotForMovement(bot, navigation, signal) },
    annotations: buildStructureAnnotations,
    parse: parseBuildStructureRequest,
    begin: (request, lifetime, observe) =>
      beginBuildStructure(bot, request, recordingPlacements(bot, botData, physics ?? productionPhysics(bot, navigation, request)), observe, lifetime),
  });
}
