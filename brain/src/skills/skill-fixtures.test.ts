// Helpers shared by the skill tests of this folder: the skill context, recipes and call descriptions.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { collectBlockResultSchema, parseCollectBlockRequest } from "#src/actions/collect-block/contract.ts";
import { settle } from "#src/actions/collect-block/collect-block.ts";
import type { MineResult } from "#src/navigation/processes/mining/mine-process.ts";
import { createFakeBot } from "#src/test-support/fake-bot/index.ts";
import { harvestToolsOf } from "#src/world/block-kind.ts";
import { Body } from "../body.ts";
import { type SkillContext } from "../skills.ts";
import { neededItems } from "../inventory-room.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";

export function contextFor(runtime: FakeRuntime, extra: Partial<SkillContext> = {}): SkillContext {
  runtime.blockTags = { air: ["air"], ...runtime.blockTags };
  return { runtime, body: new Body(runtime, () => undefined), signal: new AbortController().signal, ...extra };
}

/** A fetch whose first collect can miss, then travel to a known dry place with changed equipment. */
export function caveFetchRuntime(farther: boolean): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  runtime.snapshot = { ...runtime.snapshot, combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 1 } };
  if (farther) {
    runtime.seen = { oak_log: { dimension: "overworld", x: 300, z: 8 } };
    runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] No oak_log within 64 blocks.", effect: () => {
      runtime.snapshot = { ...runtime.snapshot, armour: { worn: [{ slot: "torso", item: "iron_chestplate" }], carried: [] },
        combat: { melee: null, bow: null, arrows: 0, shield: null, exposure: 0.96 } };
    } };
  }
  return runtime;
}

export function builds(runtime: FakeRuntime) {
  return runtime.submitted.filter((call) => call.tool === "build_structure").map((call) => call.input as { blocks: { x: number; y: number; z: number; block_name: string; facing?: string }[]; remove_wrong_blocks: boolean });
}

/** Enough of Minecraft's recipes for a small medieval house. */
export const HOUSE_RECIPES = {
  oak_planks: { makes: 4, needs: [{ item: "oak_log", count: 1 }] },
  spruce_planks: { makes: 4, needs: [{ item: "spruce_log", count: 1 }] },
  spruce_stairs: { makes: 4, needs: [{ item: "spruce_planks", count: 6 }] },
  spruce_slab: { makes: 6, needs: [{ item: "spruce_planks", count: 3 }] },
  stick: { makes: 4, needs: [{ item: "oak_planks", count: 2 }] },
  crafting_table: { makes: 1, needs: [{ item: "oak_planks", count: 4 }] },
  wooden_pickaxe: { makes: 1, needs: [{ item: "oak_planks", count: 3 }, { item: "stick", count: 2 }] },
  oak_fence: { makes: 3, needs: [{ item: "oak_planks", count: 4 }, { item: "stick", count: 2 }] },
  oak_door: { makes: 3, needs: [{ item: "oak_planks", count: 6 }] },
};

export function describeCall(call: { readonly tool: string; readonly input: Readonly<Record<string, unknown>> }): string {
  if (call.tool === "collect_block") return `collect ${String(call.input.block_name)}`;
  if (call.tool === "craft_item") {
    const items = (call.input.items as { item_name: string }[]).map((item) => item.item_name).join("+");
    return `craft ${items}${call.input.temporary_workstation === true ? " at table" : ""}`;
  }
  return call.tool;
}

/** House recipes plus what glass windows take: a furnace, and panes from glass. */
export const GLASS_RECIPES = {
  ...HOUSE_RECIPES,
  furnace: { makes: 1, needs: [{ item: "cobblestone", count: 8 }] },
  glass_pane: { makes: 16, needs: [{ item: "glass", count: 6 }] },
};

/** A failed `build_structure` whose audit names these cells as refused (the runtime's structured `left` groups). */
export function refusedBuild(cells: readonly { x: number; y: number; z: number; detail: string; cause?: string }[]): { readonly error: string; readonly result: Record<string, unknown> } {
  return {
    error: `[BUILD_INCOMPLETE] ${cells.length} cell still wrong: ${cells.length} were refused.`,
    result: {
      status: "failed",
      error: "refused",
      structure: { placed: 0, dug: 0, wrong: cells.length, left: [{ reason: "refused", count: cells.length, named: cells.map((cell) => ({ cause: "policy", ...cell })) }], missing: [] },
    },
  };
}

export const needsOnlyTools = (snapshot: BotSnapshot) => neededItems(snapshot, {});

/**
 * A failed `collect_block` as the runtime's own `settle` states it: the failure text and the receipt, never hand-typed
 * (R5a review N1). `tool` says whether the refusal names a boundary no carried tool can harvest, the one fact the
 * receipt's `sealed.toolRefused` carries for the brain (plan 2026-12-06-p4-level4-review-fixes-a2 R5b).
 */
export const COLLECT_REFUSAL_SHAPES = {
  /** D2: routing searches made no progress. */
  "routing refusal": { tool: true },
  /** D1: every loaded target is walled in by a block a carried tool could harvest. */
  "all sealed, tool": { tool: true },
  /** D1 with no tool class (protected or unbreakable only): the text carries no tool clause. */
  "all sealed, no tool": { tool: false },
  /** The mixed rejection summary, one boundary a tool could harvest. */
  "mixed rejection, tool": { tool: true },
  /** The mixed rejection summary with no tool boundary. */
  "mixed rejection, no tool": { tool: false },
} as const;
export type CollectRefusalShape = keyof typeof COLLECT_REFUSAL_SHAPES;

export function collectRefusal(shape: CollectRefusalShape, block = "gravel"): { readonly error: string; readonly result: Record<string, unknown> } {
  const { bot } = createFakeBot();
  const tools = harvestToolsOf(bot, "stone");
  const stone = { blocks: [{ name: "stone", cause: "unharvestable", toolClass: "pickaxe" as const, tools, faceCount: 6 }], toolClass: "pickaxe" as const, tools };
  const bedrock = { blocks: [{ name: "bedrock", cause: "protected", toolClass: null, tools: [], faceCount: 6 }], toolClass: null, tools: [] };
  const sealed = COLLECT_REFUSAL_SHAPES[shape].tool ? stone : bedrock;
  const mined: MineResult = shape === "routing refusal" ? { status: "unreachable", broken: [], reason: null, sealed: [stone], routingRefusal: { unproductiveSearches: 4, limit: 4, walked: 0 } }
    : shape.startsWith("all sealed") ? { status: "unreachable", broken: [], reason: null, allSealed: true, attempted: false, sealed: [sealed] }
      : { status: "unreachable", broken: [], attempted: true, sealed: [sealed], reason: `1 loaded matching block(s) cannot be mined: walled in by ${sealed.blocks[0]!.name}` };
  const result = collectBlockResultSchema.parse(settle(bot, parseCollectBlockRequest({ block_name: block }), {}, new Set([block]), new Vec3(0, 64, 0), mined));
  assert.equal(result.status, "failed", shape);
  return { error: result.error ?? "", result };
}
