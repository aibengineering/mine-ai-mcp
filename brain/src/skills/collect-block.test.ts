// Direct collect policy, truthful carried-material details, and evidence before an interrupted step returns.
import assert from "node:assert/strict";
import test from "node:test";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import type { CavePolicy } from "../cave-caution.ts";
import { carried } from "../gathering/stacks.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

/** Runtime receipt shape; substitution evidence comes from src/actions/collect-block/collect-block.test.ts. */
function collectReceipt(count: number, substitute: boolean, partial = false, scoped = true) {
  const receipt = { mode: "numeric", caution: 1, exposure: 1, effectiveCaution: 1, weighed: true,
    notWeighed: null, brokeCave: 0, brokeOpen: count, brokeUnknown: 0, openInReach: true, caveInReach: true,
    passedOverCave: 1, passedOverNearest: { x: 2, y: 64, z: 0, distance: 2 } };
  return collectBlockResultSchema.parse({
    ...(partial ? { status: "partial", error: "[COLLECTION_INCOMPLETE] Collection stopped before the requested inventory gain was observed." } : { status: "succeeded" }),
    collected: { requested: 3, gained: count, gainedByItem: { [substitute ? "cobblestone" : "cobbled_deepslate"]: count },
      blocksBroken: count, brokenAt: Array.from({ length: count }, (_, x) => ({ x, y: 64, z: 0, distanceFromStart: x })),
      caves: { ...receipt, sameNeed: substitute ? { asked: "cobbled_deepslate", took: ["cobblestone"], forItem: scoped ? "stone_pickaxe" : null } : null, runs: [receipt] } },
  });
}

test("direct collect sends exactly the selected cave policy, including zero and legacy absence", async () => {
  const policies: readonly (readonly [CavePolicy | undefined, Record<string, unknown>])[] = [
    [{ caveCaution: 0 }, { cave_caution: 0 }], [{ caveCaution: 1 }, { cave_caution: 1 }],
    [{ caveBoldness: "cautious" }, { cave_boldness: "cautious" }],
    [{ caveBoldness: "steady" }, { cave_boldness: "steady" }],
    [{ caveBoldness: "bold" }, { cave_boldness: "bold" }], [undefined, {}],
  ];
  for (const [cavePolicy, options] of policies) {
    const runtime = new FakeRuntime();
    const result = await runStep({ skill: "collect_block", block: "deepslate", count: 3 }, contextFor(runtime, { cavePolicy }));
    assert.equal(result.status, "done");
    assert.deepEqual(runtime.submitted.map(({ input }) => input), [{ block_name: "deepslate", count: 3, max_distance: 64, ...options }]);
  }
});

test("collect details report actual substitute and partial gains while ordinary success keeps its wording", async () => {
  const cases = [
    { substitute: false, partial: false, scoped: false },
    { substitute: false, partial: true, scoped: false },
    { substitute: true, partial: false, scoped: true },
    { substitute: true, partial: false, scoped: false },
    { substitute: true, partial: true, scoped: true },
    { substitute: true, partial: true, scoped: false },
  ];
  for (const { substitute, partial, scoped } of cases) {
    const runtime = new FakeRuntime();
    const result = collectReceipt(partial ? 1 : 3, substitute, partial, scoped);
    if (result.status === "partial") runtime.failNext.collect_block = { status: "partial", error: result.error, result };
    else runtime.succeedNext.collect_block = { result };
    const step = await runStep({ skill: "collect_block", block: "deepslate", count: 3 }, contextFor(runtime));
    assert.equal(step.status, partial ? "failed" : "done");
    if (!partial && !substitute) assert.equal(step.detail, "collected 3 deepslate");
    else {
      assert.ok(step.detail.includes(`collected ${partial ? 1 : 3} ${substitute ? "cobblestone" : "cobbled_deepslate"}`), step.detail);
      assert.ok(!step.detail.includes("collected 3 deepslate"), step.detail);
    }
    if (partial) assert.ok(step.detail.includes("[COLLECTION_INCOMPLETE]"), step.detail);
    if (substitute) {
      assert.match(step.detail, /same need as cobbled_deepslate/u);
      assert.match(step.detail, /every asked-kind candidate was in a cave/u);
      assert.equal(step.detail.includes("stone_pickaxe"), scoped);
    }
  }
});

test("direct collect evidence arrives once before an aborted return; a fresh craft uses the substitute", async () => {
  for (const partial of [false, true]) {
    const runtime = new FakeRuntime();
    runtime.simulateInventory = true;
    runtime.recipes = { stone_pickaxe: { makes: 1, needs: [{ item: "cobblestone", count: 3 }, { item: "stick", count: 2 }] } };
    runtime.addItem("stick", 2);
    runtime.addItem("crafting_table", 1);
    const controller = new AbortController();
    const count = partial ? 1 : 3;
    if (partial) runtime.addItem("cobblestone", 2);
    const result = collectReceipt(count, true, partial);
    const effect = () => { runtime.addItem("cobblestone", count); controller.abort(); };
    if (result.status === "partial") runtime.failNext.collect_block = { status: "partial", error: result.error, result, effect };
    else runtime.succeedNext.collect_block = { result, effect };
    const events: unknown[] = [];
    const context = contextFor(runtime, { signal: controller.signal, onCollectEvidence: (evidence) => events.push(evidence) });
    const stopped = await runStep({ skill: "collect_block", block: "deepslate", count: 3 }, context);
    events.push(stopped.status);
    assert.equal(events[0], result);
    assert.deepEqual(events, [result, "stopped"]);
    const crafted = await runStep({ skill: "craft_item", item: "stone_pickaxe", count: 1 }, { ...context, signal: new AbortController().signal });
    assert.equal(crafted.status, "done", JSON.stringify(crafted));
    assert.equal(carried(runtime.snapshot.inventory, "stone_pickaxe"), 1);
    assert.equal(carried(runtime.snapshot.inventory, "cobblestone"), 0);
    assert.equal(carried(runtime.snapshot.inventory, "cobbled_deepslate"), 0);
    assert.equal(events.length, 2, "craft and its navigation do not emit collect evidence");
  }
});

test("direct evidence covers failure and legacy results, but other once tools do not deliver it", async () => {
  const runtime = new FakeRuntime();
  const evidence: unknown[] = [];
  const context = contextFor(runtime, { onCollectEvidence: (result) => evidence.push(result) });
  runtime.failNext.collect_block = { error: "[NO_TARGET_IN_RANGE] None near." };
  const failed = await runStep({ skill: "collect_block", block: "deepslate", count: 3 }, context);
  assert.deepEqual(evidence, [undefined]);
  assert.equal(failed.status, "failed");
  assert.ok(failed.detail.includes("explore for it"));
  assert.equal((await runStep({ skill: "eat", food: "bread" }, context)).status, "done");
  assert.deepEqual(evidence, [undefined]);
});
