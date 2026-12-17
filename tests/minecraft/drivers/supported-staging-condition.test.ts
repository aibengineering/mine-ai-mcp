// Predicate and verifier controls for supported staging.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.ts";
import * as staging from "./supported-staging.ts";
import * as condition from "./supported-staging-condition.ts";
import { stagingCells } from "./supported-staging-fixture.ts";

test("staging captures the intact grounded starting cell and refuses a different starting height", () => {
  const { bot } = createFakeBot({
    dimension: "the_end", groundY: null, position: { x: 12.5, y: 64, z: 0.5 },
    cells: { "12,61,0": "end_stone", "12,62,0": "end_stone", "12,63,0": "end_stone" },
  });
  assert.deepEqual(staging.captureStaging(bot, [12, 61, 0]), new Vec3(12, 64, 0));
  bot.entity.position.y = 63;
  assert.throws(() => staging.captureStaging(bot, [12, 61, 0]), /staging footing/u);
});

test("the declared crystal staircase exactly matches the loaded planner cells and carried stock", () => {
  const cells = stagingCells(4, false);
  const expected = [
    { position: [1, 60, 18], blockName: "end_stone" }, { position: [2, 61, 18], blockName: "end_stone" },
    { position: [2, 60, 18], blockName: "end_stone" }, { position: [1, 61, 18], blockName: "air" },
    { position: [1, 62, 18], blockName: "air" }, { position: [1, 63, 18], blockName: "air" },
    { position: [2, 62, 18], blockName: "air" }, { position: [2, 63, 18], blockName: "air" },
    { position: [0, 63, 20], blockName: "bedrock" },
  ] as const;
  const h = createFakeBot({ dimension: "the_end", groundY: null, cells, carried: { end_stone: 11 } });
  try {
    assert.doesNotThrow(() => staging.validateCrystalPlan(h.bot, [0.5, 64, 20.5], expected));
    assert.throws(() => staging.validateCrystalPlan(h.bot, [0.5, 64, 20.5], expected.slice(1)), /staircase plan/u);
    h.world.setCell(new Vec3(1, 62, 18), "stone");
    assert.throws(() => staging.validateCrystalPlan(h.bot, [0.5, 64, 20.5], expected), /staircase clearance/u);
    h.world.setCell(new Vec3(1, 62, 18), "air");
    const empty = createFakeBot({ dimension: "the_end", groundY: null, cells });
    try { assert.throws(() => staging.validateCrystalPlan(empty.bot, [0.5, 64, 20.5], expected), /SHORTFALL/u); }
    finally { empty.server.stop(); }
  } finally { h.server.stop(); }
});

for (const rate of [20, 10]) test(`footing predicate and driver require clear supported ground at ${rate} tps`, () => {
  for (const [support, removed, head, expected] of [
    ["end_stone", 0, "air", true], ["end_stone", 1, "air", true], ["end_stone", 2, "air", true],
    ["stone_slab", 2, "air", false], ["magma_block", 2, "air", false], ["void", 2, "air", false],
    ["air", 2, "air", false], ["end_stone", 2, "stone", false],
  ] as const) {
    const h = createFakeBot({
      dimension: "the_end", groundY: null, server: { ticksPerSecond: rate },
      position: { x: 12.5, y: 64 - removed, z: 0.5 },
      cells: { "12,61,0": support, "12,62,0": removed < 2 ? "end_stone" : "air",
        "12,63,0": removed < 1 ? "end_stone" : "air", [`12,${65 - removed},0`]: head },
    });
    try {
      assert.equal(condition.matchesStagingFooting(staging.stagingFootingInput(h.bot, [12, 61, 0], removed)), expected, support);
      assert.equal(staging.hasStagingFooting(h.bot, [12, 61, 0], removed), expected, support);
      if (expected) assert.doesNotThrow(() => staging.assertStagingFooting(h.bot, [12, 61, 0], removed));
      else assert.throws(() => staging.assertStagingFooting(h.bot, [12, 61, 0], removed), /staging footing/u);
      h.bot.entity.onGround = false;
      assert.equal(condition.matchesStagingFooting(staging.stagingFootingInput(h.bot, [12, 61, 0], removed)), false);
      assert.throws(() => staging.assertStagingFooting(h.bot, [12, 61, 0], removed), /staging footing/u);
    } finally { h.server.stop(); }
  }
});

test("the frozen stream judge requires ordered native removals and the settled staging call", () => {
  const rows: { kind: string; data: unknown }[] = [];
  const snapshot = { kind: "start", data: { snapshot: { dimension: "the_end", health: 20, onGround: true,
    position: { x: 12.5, y: 64, z: 0.5 }, cells: [61, 62, 63, 64, 65].map(y => ({
      position: { x: 12, y, z: 0 }, name: y < 64 ? "end_stone" : "air", stateId: y < 64 ? 1 : 0 })),
    entities: [{ id: 42, name: "end_crystal", position: { x: 0.5, y: 64, z: 20.5 } }] } } };
  const judge = (stream: typeof rows) => condition.judge([snapshot, ...stream]);
  const add = (kind: string, data: unknown) => rows.push({ kind, data });
  const footing = (removed: 0 | 1 | 2) => {
    const y = 64 - removed;
    const blocks = [0, 1, 2].map(i => `block 12 ${61 + i} 0 minecraft:${i < 3 - removed ? "end_stone" : "air"}`);
    const query = ["entity @s[nbt={OnGround:1b}]", ...blocks,
      `block 12 ${y} 0 minecraft:air`, `block 12 ${y + 1} 0 minecraft:air`].join(" if ");
    add("query", { id: `footing${removed}`, condition: query });
    add("answer", { id: `footing${removed}`, answer: { matched: true, position: { x: 12.5, y, z: 0.5 }, tick: 20 } });
  };
  const remove = (y: number, id: number) => {
    add("call", { id, action: "collect_block", input: { block_name: "end_stone", x: 12, y, z: 0 } });
    add("packet", { name: "block_change", value: { location: { x: 12, y, z: 0 }, type: 0 } });
    add("response", { id, result: { requestId: id, result: { status: "succeeded" } } });
    add("query", { id: `staging${y}`, condition: `block 12 ${y} 0 minecraft:air` });
    add("answer", { id: `staging${y}`, answer: { matched: true, tick: 20 } });
  };
  footing(0); remove(63, 1); footing(1); remove(62, 2); footing(2);
  add("call", { id: 3, action: "navigate", input: { x: 12, y: 64, z: 0, range: 1, build: true } });
  assert.deepEqual(condition.judge(rows), { condition: false, exercised: false, success: false },
    "server answers cannot substitute for the recorder's initial client snapshot");
  assert.deepEqual(judge(rows), { condition: true, exercised: true, success: false });
  const damage = (index: number, kind: string, data: unknown) => {
    const copy = structuredClone(rows); copy[index] = { kind, data }; return judge(copy);
  };
  assert.equal(damage(3, "prediction", rows[3]!.data).condition, false, "prediction cannot stand in for a server packet");
  assert.equal(damage(10, "packet", { name: "block_change", value: { location: { x: 12, y: 63, z: 0 }, type: 0 } }).condition, false);
  assert.equal(damage(15, "answer", { id: "footing2", answer: { matched: true, position: { x: 12.5, y: 63, z: 0.5 } } }).condition, false);
  assert.equal(damage(16, "call", { id: 3, action: "read_recent_events", input: {} }).exercised, false);
  assert.equal(damage(4, "response", { id: 1, result: { requestId: 31,
    result: { status: "partial", collected: { brokenAt: [{ x: 12, y: 63, z: 0 }] } } } }).condition, true,
  "a confirmed exact break remains usable if its item is lost");
  assert.equal(damage(4, "response", { id: 1, result: { requestId: 31,
    result: { status: "partial", collected: { brokenAt: [{ x: 13, y: 63, z: 0 }] } } } }).condition, false);
  rows[16] = { kind: "call", data: { id: 3, action: "navigate", input: { x: 12, y: 62, z: 0, range: 1, build: true } } };
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 33 }, owner: { current: null, reserved: null } } });
  add("response", { id: 3, result: { requestId: 33, result: { status: "succeeded" } } });
  add("call", { id: 4, action: "destroy_end_crystal", input: { entity_id: 42, weapon: "melee", approach: "staircase" } });
  add("packet", { name: "entity_destroy", value: { entityIds: [42] } });
  add("receipt", { source: "body", kind: "claim", status: { request: { requestId: 44 }, owner: { current: null, reserved: null } } });
  add("response", { id: 4, result: { requestId: 44, result: { status: "succeeded", combat: { outcome: "crystal_destroyed" } } } });
  add("query", { id: "crystal-ground", condition: "entity @s[nbt={OnGround:1b}]" });
  add("answer", { id: "crystal-ground", answer: { matched: true, position: { x: 2.5, y: 61, z: 18.5 }, tick: 40 } });
  assert.equal(judge(rows).success, false, "handback requires observed request-owned acquisition");
  const claim = (requestId: number, current: string) => ({ kind: "receipt", data: { source: "body", kind: "claim",
    status: { request: { requestId }, owner: { current, reserved: null } } } });
  rows.splice(17, 0, claim(33, "navigate"));
  rows.splice(21, 0, claim(44, "destroy_end_crystal"));
  assert.deepEqual(judge(rows), { condition: true, exercised: true, success: true });
  const wrongCrystal = structuredClone(snapshot);
  wrongCrystal.data.snapshot.entities[0]!.id = 99;
  assert.equal(condition.judge([wrongCrystal, ...rows]).success, false, "the native loaded entity ID must match");
  const misplacedCrystal = structuredClone(snapshot);
  misplacedCrystal.data.snapshot.entities[0]!.position.x = 1.5;
  assert.equal(condition.judge([misplacedCrystal, ...rows]).success, false, "the declared crystal position must match");
  const missingSupport = structuredClone(snapshot);
  missingSupport.data.snapshot.cells[0]!.name = "unknown";
  assert.equal(condition.judge([missingSupport, ...rows]).condition, false, "an unloaded support is not eligible");
  for (const index of [17, 21]) {
    const missing = structuredClone(rows); missing.splice(index, 1);
    assert.equal(judge(missing).success, false, "each action must acquire its own body");
  }
  assert.equal(damage(22, "prediction", rows[22]!.data).success, false, "a predicted removal is not a crystal packet");
  assert.equal(damage(23, "receipt", { source: "body", kind: "claim", status: { owner: { current: "recover", reserved: null } } }).success, false);
  assert.equal(damage(23, "receipt", { source: "body", kind: "claim", status: { request: { requestId: 33 },
    owner: { current: null, reserved: null } } }).success, false, "the previous request cannot release the crystal");
  for (const input of [
    { entity_id: 42, weapon: "bow", approach: "staircase" },
    { entity_id: 42, weapon: "melee", approach: "pillar" },
  ]) assert.equal(damage(20, "call", { id: 4, action: "destroy_end_crystal", input }).success, false,
    `the witnessed next action must use the declared melee staircase: ${JSON.stringify(input)}`);
  const duplicateRelease = structuredClone(rows);
  duplicateRelease.splice(24, 0, duplicateRelease[23]!);
  assert.equal(judge(duplicateRelease).success, false, "duplicate crystal handback is not exactly once");
  const held = structuredClone(rows);
  held.splice(19, 0, claim(33, "hunger_reflex"));
  assert.equal(judge(held).success, false, "another owner after handback leaves the body held");
  const reserved = structuredClone(rows);
  reserved.splice(24, 0, { kind: "receipt", data: { source: "body", kind: "claim",
    status: { request: { requestId: 44 }, owner: { current: null, reserved: "hunger_reflex" } } } });
  assert.equal(judge(reserved).success, false, "a reservation after handback is not a released body");
  const interrupted = structuredClone(rows);
  interrupted.splice(18, 0, claim(33, "hunger_reflex"), interrupted[18]!, claim(33, "navigate"));
  assert.equal(judge(interrupted).success, true, "an intermediate reflex handback precedes resumed navigation");
  assert.equal(judge([...rows, { kind: "death", data: {} }]).success, false);
});
