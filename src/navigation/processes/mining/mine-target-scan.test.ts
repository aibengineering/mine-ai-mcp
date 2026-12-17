// Extra mining cells share asked-target admission and remain bounded before weighing.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import { cellKey } from "../../../utils/index.js";
import { createMovementPolicy } from "../../movements/policy.js";
import type { MineRequest } from "./mine-process.js";
import { scanMineTargets } from "./mine-target-scan.js";
import { WORKING_OFFSETS } from "./drowned-target.js";
import { createMovements } from "../../runtime.js";

const asked = new Vec3(2, 64, 0);
const extra = new Vec3(4, 64, 0);

/** Ordinary loaded cells use the shared fake's registry and packed-column scanner. */
function scanScene(cells: Record<string, string> = {}) {
  const scene = createFakeBot({ groundY: null, cells: { "2,64,0": "stone", "4,64,0": "dirt", ...cells } });
  const request: MineRequest = {
    matches: (block) => block.name === "stone" || block.name === "dirt",
    matchingStateIds: new Set([scene.bot.registry.blocksByName.stone!.defaultState!]),
    canMine: () => ({ kind: "mineable", routeMayBreak: true }),
    collects: () => true,
    isSatisfied: () => false,
    observedInventoryGain: () => 0,
    movements: createMovementPolicy(),
    castSearchRadius: 64,
    explore: false,
    maximumBreaks: 4,
    cast: null,
    route: async () => ({ status: "completed", elapsedMs: 0 }),
    breakInPlace: async () => ({ status: "broken" }),
    placeInto: async () => ({ kind: "failed", error: "No placement needed." }),
    targetCost: { beginScan() {}, cost: () => 0 },
  };
  const blacklist = {
    blockCells: new Set<string>(), blockStances: new Map<string, ReadonlySet<string>>(),
    stanceRefusals: new Map<string, string>(), dropEntities: new Set<number>(),
  };
  return { ...scene, request, blacklist };
}

test("expansion runs once for admitted asked blocks only with an enabled cost", () => {
  for (const mode of ["absent", "disabled", "empty", "enabled"] as const) {
    const scene = scanScene();
    let calls = 0;
    const scan = scanMineTargets(scene.bot, {
      ...scene.request,
      ...(mode === "absent" ? { targetCost: undefined } : {}),
      ...(mode === "disabled" ? { targetCost: { beginScan() {}, enabled: () => false, cost: () => 0 } } : {}),
      ...(mode === "empty" ? { canMine: () => ({ kind: "prohibited" as const, reason: "not available" }) } : {}),
      additionalTargets: (admitted) => {
        calls += 1;
        assert.deepEqual(admitted.map((target) => target.position), [asked]);
        return [extra];
      },
    }, scene.blacklist);
    assert.equal(calls, mode === "enabled" ? 1 : 0, mode);
    assert.deepEqual(scan.candidates.map((target) => target.position), mode === "empty" ? [] : mode === "enabled" ? [asked, extra] : [asked]);
  }
});

test("extra cells share duplicate, range, blacklist, water and working-stance admission", () => {
  const scene = scanScene({ "6,64,0": "dirt", "8,64,0": "dirt", "10,64,0": "dirt", "12,64,0": "cobblestone", "18,64,0": "dirt" });
  scene.blacklist.blockStances.set("18,64,0", new Set(WORKING_OFFSETS.map((offset) => cellKey(new Vec3(18 + offset.x, 64 + offset.y, offset.z)))));
  scene.blacklist.stanceRefusals.set("18,64,0", "no face in view");
  scene.blacklist.blockCells.add("6,64,0");
  const safetyReads: number[] = [];
  const scan = scanMineTargets(scene.bot, {
    ...scene.request,
    matches: (block) => (block.name === "stone" || block.name === "dirt") && block.position.x !== 10,
    canMine: (block) => {
      safetyReads.push(block.position.x);
      if (block.position.x === 8) return { kind: "prohibited", reason: "under water", underWater: true };
      return { kind: "mineable", routeMayBreak: block.position.x !== 18 };
    },
    additionalTargets: () => [asked, extra, extra, ...[6, 8, 10, 12, 14, 18].map((x) => new Vec3(x, 64, 0))],
  }, scene.blacklist);
  assert.deepEqual(scan.candidates.map((target) => target.position), [asked, extra]);
  assert.deepEqual(safetyReads, [2, 4, 8, 18]);
  assert.equal(scan.underWaterRejections, 1);
  assert.deepEqual([...scan.rejections], [["under water", 1], ["every working stance was refused: no face in view", 1]]);
});

test("a drained extra retains wet and blacklisted stance exclusions and target identity", () => {
  const scene = scanScene({ "5,63,0": "cobblestone" });
  scene.blacklist.blockStances.set(cellKey(extra), new Set(["4,64,1"]));
  const scan = scanMineTargets(scene.bot, {
    ...scene.request,
    canMine: (block) => block.name === "stone" ? { kind: "mineable", routeMayBreak: true }
      : { kind: "mineable", routeMayBreak: false, drained: { wetStances: [new Vec3(3, 64, 0)] } },
    additionalTargets: () => [extra],
  }, scene.blacklist);
  const target = scan.candidates.find((candidate) => cellKey(candidate.position) === cellKey(extra));
  assert.ok(target);
  assert.equal(target.drained, true);
  assert.equal(target.routeMayBreak, false);
  assert.deepEqual([...target.excludedStances], ["4,64,1", "3,64,0"]);
  assert.ok(scan.targets.includes(target));
});

test("expansion admits at most 1024 supplied extra cells without widening the asked-state search", () => {
  const positions = Array.from({ length: 1025 }, (_, x) => new Vec3(x, 80, 0));
  const cells = Object.fromEntries([...positions, new Vec3(2000, 80, 0)].map((position) => [cellKey(position), "dirt"]));
  const scene = scanScene(cells);
  let safetyReads = 0;
  const scan = scanMineTargets(scene.bot, {
    ...scene.request,
    canMine: () => { safetyReads += 1; return { kind: "mineable", routeMayBreak: true }; },
    targetCost: { beginScan() {}, cost: () => null },
    additionalTargets: () => positions,
  }, scene.blacklist);
  assert.equal(scan.candidates.length, 1025, "one asked cell plus 1024 extras");
  assert.equal(safetyReads, 1025);
  assert.deepEqual(scan.candidates.at(-1)?.position, positions[1023]);
  assert.equal(scan.targets.length, 64);
});

test("an admitted readable extra survives weighing when the asked cost is unread or more expensive", () => {
  for (const askedCost of [null, 64]) {
    const scene = scanScene();
    const scan = scanMineTargets(scene.bot, {
      ...scene.request,
      targetCost: { beginScan() {}, cost: (position) => position.x === asked.x ? askedCost : 0 },
      additionalTargets: () => [extra],
    }, scene.blacklist);
    assert.deepEqual(scan.targets.map((target) => target.position), [extra]);
    assert.deepEqual(scan.candidates.map((target) => target.position), [asked, extra]);
    assert.deepEqual(scan.passedOver.map((target) => target.position), askedCost === null ? [] : [asked]);
  }
});

test("refused extras and asked blocks are listed, not targeted; a drop still is", () => {
  const scene = scanScene();
  scene.entities.spawn({ id: 100, name: "item", position: new Vec3(7, 64, 0), item: { name: "stone", count: 1 }, pickupDelayTicks: 1_000_000 });
  const scan = scanMineTargets(scene.bot, {
    ...scene.request,
    targetCost: { beginScan() {}, cost: () => 0, admits: () => false },
    additionalTargets: () => [extra],
  }, scene.blacklist);
  assert.deepEqual(scan.candidates.map((target) => target.position), [asked, extra]);
  assert.deepEqual(scan.refused.map((target) => target.position), [asked, extra]);
  assert.deepEqual(scan.targets.map((target) => target.kind), ["drop"]);
});

/** One gravel target enclosed on all six faces, with no tool to open stone. */
/** One wall block for every face, or one per face in the order +x, -x, +y, -y, +z, -z. */
function sealedScanScene(wall: string | readonly string[] = "stone") {
  const center = new Vec3(2, 64, 0);
  const cells: Record<string, string> = { "2,64,0": "gravel" };
  for (const [index, [x, y, z]] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].entries()) {
    cells[cellKey(center.offset(x!, y!, z!))] = typeof wall === "string" ? wall : wall[index]!;
  }
  const scene = scanScene(cells);
  const request: MineRequest = {
    ...scene.request, matches: (block) => block.name === "gravel",
    matchingStateIds: new Set([scene.bot.registry.blocksByName.gravel!.defaultState!]),
    movements: createMovements(scene.bot, { requireHarvestTool: true }),
  };
  return { ...scene, request, center };
}

test("a sealed group is rejected with tool words only when its seal needs a tool", () => {
  for (const { wall, reason, toolClass } of [
    { wall: "stone", reason: "walled in by stone, which no carried tool can harvest (needs a pickaxe)", toolClass: "pickaxe" },
    { wall: "bedrock", reason: "walled in by bedrock (movement policy prohibits breaking this block)", toolClass: null },
  ]) {
    const scene = sealedScanScene(wall);
    const scan = scanMineTargets(scene.bot, scene.request, scene.blacklist);
    assert.equal(scan.targets.length, 0);
    assert.deepEqual([...scan.rejections], [[reason, 1]]);
    assert.equal(scan.sealed.length, 1);
    assert.equal(scan.sealed[0]?.toolClass, toolClass);
  }
});

test("a mixed seal names each boundary by its cause, and the tool clause follows the block that needs the tool", () => {
  const scene = sealedScanScene(["stone", "bedrock", "stone", "bedrock", "stone", "bedrock"]);
  const scan = scanMineTargets(scene.bot, scene.request, scene.blacklist);
  assert.deepEqual([...scan.rejections], [["walled in by bedrock (movement policy prohibits breaking this block), stone, which no carried tool can harvest (needs a pickaxe)", 1]]);
  assert.equal(scan.sealed[0]?.toolClass, "pickaxe");
});

test("two unharvestable boundary names are both listed before the one tool clause", () => {
  const scene = sealedScanScene(["bedrock", "obsidian", "stone", "bedrock", "stone", "bedrock"]);
  const scan = scanMineTargets(scene.bot, scene.request, scene.blacklist);
  assert.deepEqual([...scan.rejections], [["walled in by bedrock (movement policy prohibits breaking this block), obsidian, stone, which no carried tool can harvest (needs a pickaxe)", 1]]);
});

test("identical rejection words retain their seal or other provenance", () => {
  const scene = sealedScanScene();
  const other = new Vec3(8, 64, 0);
  scene.world.setCell(other, "gravel");
  const reason = "walled in by stone, which no carried tool can harvest (needs a pickaxe)";
  const scan = scanMineTargets(scene.bot, { ...scene.request, canMine: (block) =>
    block.position.equals(other) ? { kind: "prohibited", reason } : { kind: "mineable", routeMayBreak: true },
  }, scene.blacklist);
  assert.equal(scan.rejections.get(reason), 2);
  assert.equal(scan.rejectionEvidence.filter((entry) => entry.kind === "seal").length, 1);
  assert.equal(scan.rejectionEvidence.filter((entry) => entry.kind === "other").length, 1);
  assert.equal(scan.rejectionEvidence.find((entry) => entry.kind === "seal")?.seal, scan.sealed[0]);
});

test("the scan preserves each boundary's face count for aggregate advice", () => {
  const scene = sealedScanScene();
  const scan = scanMineTargets(scene.bot, scene.request, scene.blacklist);
  assert.equal(scan.sealed[0]?.blocks[0]?.faceCount, 6);
});

test("an exact target is never sealed", () => {
  const scene = sealedScanScene();
  const scan = scanMineTargets(scene.bot, { ...scene.request, exactTarget: scene.center }, scene.blacklist);
  assert.deepEqual(scan.targets.map((target) => target.position), [scene.center]);
  assert.deepEqual(scan.sealed, []);
});

test("a scan lists a connected seal once and refreshes it after a world change", () => {
  const scene = sealedScanScene();
  scene.world.setCell(scene.center.offset(1, 0, 0), "gravel");
  for (const [x, y, z] of [[1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
    scene.world.setCell(scene.center.offset(1 + x!, y!, z!), "stone");
  }
  const scan = scanMineTargets(scene.bot, scene.request, scene.blacklist);
  assert.equal(scan.sealed.length, 1);
  assert.equal([...scan.rejections.values()].reduce((sum, count) => sum + count, 0), 2);
  scene.world.setCell(scene.center.offset(-1, 0, 0), "air");
  const opened = scanMineTargets(scene.bot, scene.request, scene.blacklist);
  assert.equal(opened.targets.length, 2);
  assert.deepEqual(opened.sealed, []);
});
