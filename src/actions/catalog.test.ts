import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { createFightEvents } from "../bot-data/index.js";
import { ProtectedRegionStore } from "../bot-data/protected-regions.js";
import { FoeMarks } from "../survival/state/foe-marks.js";
import { createActions, type ActionCatalogOptions } from "./index.js";
import { describeActionTools } from "./describe.js";

/**
 * The published contract of every action, as the MCP client sees it: its name,
 * how it runs, and whether a caller may treat it as read-only or destructive.
 * One table, so a new action is listed here deliberately and an annotation
 * cannot drift on one action without the whole catalogue saying so.
 */
const PUBLISHED: ReadonlyArray<
  readonly [name: string, execution: string, readOnly: boolean, destructive: boolean | null]
> = [
  ["set_survival_policy", "control", false, null],
  ["fight_player", "task", false, true],
  ["call_off_fight", "control", false, false],
  ["destroy_end_crystal", "resumable_task", false, true],
  ["attack_dragon_perch", "resumable_task", false, true],
  ["shoot_dragon", "resumable_task", false, true],
  ["build_structure", "resumable_task", false, true],
  ["tend_crops", "resumable_task", false, true],
  ["cancel_foreground_action", "control", false, true],
  ["collect_block", "resumable_task", false, true],
  ["craft_item", "resumable_task", false, true],
  ["drop_item", "resumable_task", false, true],
  ["barter", "resumable_task", false, true],
  ["eat_food", "resumable_task", false, true],
  ["equip", "resumable_task", false, false],
  ["explore_frontier", "resumable_task", false, false],
  ["collect_mob_drop", "resumable_task", false, true],
  ["activate_portal", "resumable_task", false, true],
  ["locate_stronghold", "resumable_task", false, true],
  ["enter_nether_portal", "resumable_task", false, true],
  ["enter_end_portal", "resumable_task", false, true],
  ["navigate", "resumable_task", false, true],
  ["note_save", "task", false, false],
  ["note_read", "information", true, false],
  ["note_delete", "task", false, true],
  ["memory_save", "concurrent", false, false],
  ["memory_forget", "concurrent", false, true],
  ["protect_region", "concurrent", false, false],
  ["unprotect_region", "concurrent", false, false],
  ["place_block", "resumable_task", false, true],
  ["place_sign", "resumable_task", false, true],
  ["prepare_dragon_perch", "resumable_task", false, true],
  ["pick_up_items", "resumable_task", false, false],
  ["raw_action", "task", false, true],
  ["query_bot_data", "information", true, null],
  ["read_recent_events", "information", true, false],
  ["read_signs", "information", true, false],
  ["view_protected_regions", "information", true, false],
  ["send_message", "concurrent", false, false],
  ["sleep", "resumable_task", false, null],
  ["smelt_item", "resumable_task", false, true],
  ["use_bucket", "resumable_task", false, true],
  ["use_container", "resumable_task", false, true],
  ["view_blocks", "information", true, null],
  ["view_crafting_requirements", "information", true, false],
  ["view_item_family", "information", true, false],
  ["view_smelting_recipes", "information", true, false],
  ["view_block_drops", "information", true, false],
  ["view_frontier", "information", true, null],
  ["view_status", "information", true, null],
];

const DEBUG_ONLY = [
  ["debug_set_pathfinder_telemetry", "control", false, false],
  ["debug_execute_javascript", "task", false, true],
] as const;

function catalog(t: { after(fn: () => void): void }, options: ActionCatalogOptions = {}) {
  // Every factory only stores what it is given; nothing here is exercised.
  const botData = temporaryBotData({ closeAfter: t });
  return createActions(
    {
      bot: createFakeBot().bot,
      botData,
      protectedRegions: new ProtectedRegionStore(botData, "TestBot"),
      budgets: {} as never,
      frontier: {} as never,
      navigation: {} as never,
      strongholdEyeFlights: {} as never,
      combat: { policy: { declareQuarry() {}, reserveArrows() {} } } as never,
      foes: new FoeMarks(),
      perception: { forgetAttacker() {} },
      fightEvents: createFightEvents(botData, "TestBot"),
      cancelForegroundAction: () => ({}) as never,
      observeStatusActivity: () => ({}) as never,
    },
    options,
  );
}

function published(t: { after(fn: () => void): void }, options: ActionCatalogOptions = {}) {
  return catalog(t, options).map((action) => {
    if (action.execution.kind === "task" || action.execution.kind === "resumable_task") {
      assert.ok(action.checkpointSchema, `${action.name} must declare its typed progress checkpoint`);
    }
    return [
    action.name,
    action.execution.kind,
    action.annotations?.readOnlyHint ?? false,
    action.annotations?.destructiveHint ?? null,
    ];
  });
}

test("every action publishes its name, execution, and read-only and destructive hints", (t) => {
  assert.deepEqual(published(t), PUBLISHED);
  assert.deepEqual(published(t, { debugExecuteJavaScript: true }), [...PUBLISHED, ...DEBUG_ONLY]);
});

test("collect_block publishes the optional item drop contract", (t) => {
  const action = catalog(t).find((entry) => entry.name === "collect_block")!;
  assert.equal(action.inputSchema.safeParse({ block_name: "gravel", drop: "flint", count: 2 }).success, true);
  for (const drop of ["", "Flint", "minecraft:flint"]) {
    assert.equal(action.inputSchema.safeParse({ block_name: "gravel", drop }).success, false);
  }
  assert.equal(action.inputSchema.safeParse({ block_name: "gravel" }).success, true);
});

test("collect_block preserves optional routing refusal evidence and rejects invalid search counts", (t) => {
  const action = catalog(t).find((entry) => entry.name === "collect_block")!;
  const collected = { requested: 4, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [] };
  const receipt = { status: "failed", error: "[NO_REACHABLE_MATCHING_TARGETS]", collected };
  for (const routingRefusal of [null, { unproductiveSearches: 0, limit: 1 }, { unproductiveSearches: 4, limit: 4 }]) {
    const result = action.resultSchema.parse({ ...receipt, collected: { ...collected, routingRefusal } });
    assert.ok("collected" in result);
    assert.deepEqual((result.collected as Record<string, unknown>).routingRefusal, routingRefusal);
  }
  const legacy = action.resultSchema.parse(receipt);
  assert.ok("collected" in legacy);
  assert.equal("routingRefusal" in (legacy.collected as object), false);
  for (const routingRefusal of [
    { unproductiveSearches: -1, limit: 4 }, { unproductiveSearches: 0.5, limit: 4 },
    { unproductiveSearches: 4, limit: 0 }, { unproductiveSearches: 4, limit: 1.5 },
  ]) assert.equal(action.resultSchema.safeParse({ ...receipt, collected: { ...collected, routingRefusal } }).success, false);
});

test("catalog collection randomness reaches each invocation without becoming an MCP input", async (t) => {
  let draws = 0;
  const action = catalog(t, { collectionRandom: () => [0, 0.99][draws++]! }).find((action) => action.name === "collect_block")!;
  assert.equal("collectionRandom" in action.inputSchema.shape, false);
  const lifetime = new AbortController();
  try {
    assert.ok(action.begin);
    const run = action.begin(action.parse({ block_name: "stone", cave_boldness: "steady" }), lifetime.signal, () => {});
    for (const draw of [0, 0.99]) {
      const result = await run({ signal: AbortSignal.abort("handoff") });
      assert.ok("collected" in result);
      if (!("collected" in result)) return;
      const caves = (result.collected as import("./collect-block/contract.js").CollectBlockResult["collected"]).caves!;
      assert.equal(caves.runs.at(-1)?.risk?.draw, draw);
      assert.equal(caves.runs.length, draws);
    }
    assert.equal(draws, 2);
  } finally { lifetime.abort(); }
});

test("discovery agrees with execution ownership and publishes the async inputs", () => {
  const descriptions = describeActionTools();
  const expected = [...PUBLISHED, ...DEBUG_ONLY];
  assert.deepEqual(descriptions.map((tool) => tool.name).sort(), [...expected.map(([name]) => name), "wait_for_action"].sort());
  for (const [name, execution] of expected) {
    const tool = descriptions.find((item) => item.name === name)!;
    const foreground = execution === "task" || execution === "resumable_task";
    assert.equal(tool.foreground, foreground, name);
    assert.equal("submission_id" in tool.inputSchema.shape, foreground, name);
    assert.equal("wait_timeout_ms" in tool.inputSchema.shape, foreground, name);
    assert.equal("acknowledge_result" in tool.inputSchema.shape, false, name);
  }
  for (const name of ["wait_for_action", "cancel_foreground_action"]) {
    assert.ok("action_id" in descriptions.find((tool) => tool.name === name)!.inputSchema.shape);
  }
  const tool = descriptions.find((entry) => entry.name === "set_survival_policy")!;
  const input = {
    operation: "set", expected_revision: "current", changes: { combat: { critical_health: 12 } }, reason: "stance",
  };
  for (const lifetime of [
    { kind: "standing" }, { kind: "session" }, { kind: "encounter", encounter_id: "active" },
    { kind: "until", condition: { kind: "health_at_least", value: 20 } }, { kind: "for", duration_ms: 1_000 },
  ]) assert.equal(tool.inputSchema.safeParse({ ...input, lifetime }).success, true, lifetime.kind);
  for (const lifetime of [{ kind: "unknown" }, { kind: "standing", duration_ms: 1_000 }])
    assert.equal(tool.inputSchema.safeParse({ ...input, lifetime }).success, false);
});
