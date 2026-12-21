import assert from "node:assert/strict";
import test from "node:test";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import { FakeRuntime } from "./testing.ts";

test("a scripted partial keeps its evidence and runs its effect exactly once", async () => {
  const runtime = new FakeRuntime();
  const error = "[TOOL_TIER_LOST] pickaxe lost";
  const result = { status: "partial", error, collected: { requested: 2, gained: 1, gainedByItem: { cobblestone: 1 }, blocksBroken: 1, brokenAt: [{ x: 0, y: 64, z: 1, distanceFromStart: 1.7 }] } };
  collectBlockResultSchema.parse(result);
  let effects = 0;
  runtime.failNext.collect_block = { status: "partial", error, result, effect: () => { effects += 1; } };
  const first = await runtime.submit("collect_block", { block_name: "stone", count: 2 });
  assert.equal(first.state, "settled");
  if (first.state !== "settled") throw new Error("expected settled partial");
  assert.equal(first.status, "partial");
  assert.equal(first.result, result);
  assert.equal(first.error, "[TOOL_TIER_LOST] pickaxe lost");
  const second = await runtime.submit("collect_block", { block_name: "stone", count: 1 });
  assert.equal(second.state === "settled" && second.status, "succeeded");
  assert.equal(effects, 1);
});

test("a policy setter keeps the other policy fields (cross-plan level-2 gap 10)", async () => {
  const fake = new FakeRuntime();
  fake.snapshot = { ...fake.snapshot, policy: { revision: "r1", digStraightDown: false, scaffoldBlocks: ["cobblestone"] } };
  assert.equal(await fake.setReportOpenSky(true, "r1"), true);
  assert.deepEqual((await fake.status()).policy, { revision: "r1+", digStraightDown: false, scaffoldBlocks: ["cobblestone"], reportOpenSky: true });
  assert.equal(await fake.setDigStraightDown(true, "r1+"), true);
  assert.deepEqual((await fake.status()).policy, { revision: "r1++", digStraightDown: true, scaffoldBlocks: ["cobblestone"], reportOpenSky: true });
});

test("setReportOpenSky refuses a stale revision and changes nothing", async () => {
  const fake = new FakeRuntime();
  fake.snapshot = { ...fake.snapshot, policy: { revision: "r1", digStraightDown: true } };
  assert.equal(await fake.setReportOpenSky(true, "r0"), false);
  assert.equal((await fake.status()).policy?.reportOpenSky, undefined);
});

test("planCoverExit reports the exit only while report_open_sky is on, as the runtime does", async () => {
  const fake = new FakeRuntime();
  const at = { x: 6, y: -60, z: 512 };
  fake.snapshot = { ...fake.snapshot, policy: { revision: "r1", digStraightDown: true } };
  fake.planCoverExit(at);
  assert.equal((await fake.status()).coverExit ?? null, null);
  assert.equal(await fake.setReportOpenSky(true, "r1"), true);
  fake.planCoverExit(at);
  assert.deepEqual((await fake.status()).coverExit, { at, plannedAt: "2026-11-09T00:00:00.000Z", reached: true });
});

test("the fake peer read refuses a radius the tool refuses", async () => {
  const fake = new FakeRuntime();
  const center = { x: 0.5, y: 64, z: 0.5 };
  for (const radius of [96.5, 0, 1025]) await assert.rejects(fake.peerRegions(center, radius));
  assert.deepEqual(
    fake.peerReads.map((read) => read.radius),
    [96.5, 0, 1025],
    "a refused read is still recorded",
  );
});

test("the fake peer read answers a radius the tool accepts with the set peers", async () => {
  const fake = new FakeRuntime();
  const peer = { regionId: -1, holder: "Bruno", owner: "Bruno", label: "house", min: { x: 40, y: 60, z: 40 }, max: { x: 44, y: 70, z: 44 } };
  fake.peers = [peer];
  assert.deepEqual(await fake.peerRegions({ x: 0.5, y: 64, z: 0.5 }, 96), [peer]);
});

test("combat edits preserve navigation, project health and reject stale revisions", async () => {
  const fake = new FakeRuntime();
  fake.snapshot = { ...fake.snapshot, policy: { revision: "r1", digStraightDown: false, reportOpenSky: true, scaffoldBlocks: ["stone"], criticalHealth: 8, combatDefaults: { critical_health: 8, terrain: { dig: true, place: true } }, combatSet: {} } };
  assert.deepEqual(await fake.setCombatPolicy({ critical_health: 12, terrain: { dig: false } }, "r1", "stance"), { ok: true, revision: "r1+", error: null });
  assert.deepEqual(fake.snapshot.policy, { revision: "r1+", digStraightDown: false, reportOpenSky: true, scaffoldBlocks: ["stone"], criticalHealth: 12, combatDefaults: { critical_health: 8, terrain: { dig: true, place: true } }, combatSet: { critical_health: 12, "terrain.dig": false } });
  assert.equal(fake.snapshot.policy?.criticalHealth, 12);
  assert.deepEqual(fake.snapshot.policy?.combatSet, { critical_health: 12, "terrain.dig": false });
  assert.equal(await fake.setScaffoldBlocks(["dirt"], "r1+"), true);
  assert.equal(fake.snapshot.policy?.reportOpenSky, true);
  assert.equal(fake.snapshot.policy?.criticalHealth, 12);
  assert.deepEqual(fake.snapshot.policy?.combatSet, { critical_health: 12, "terrain.dig": false });
  assert.deepEqual(fake.snapshot.policy?.combatDefaults, { critical_health: 8, terrain: { dig: true, place: true } });
  assert.equal((await fake.setCombatPolicy({ bow: false }, "r1++", "partial")).ok, true);
  assert.equal(fake.snapshot.policy?.criticalHealth, 12);
  assert.deepEqual(fake.snapshot.policy?.combatSet, { critical_health: 12, "terrain.dig": false, bow: false });
  assert.equal(await fake.setDigStraightDown(true, "r1+++"), true);
  assert.equal(await fake.setReportOpenSky(false, "r1++++"), true);
  assert.deepEqual(fake.snapshot.policy, { revision: "r1+++++", digStraightDown: true, reportOpenSky: false, scaffoldBlocks: ["dirt"], criticalHealth: 12, combatDefaults: { critical_health: 8, terrain: { dig: true, place: true } }, combatSet: { critical_health: 12, "terrain.dig": false, bow: false } });
  const before = fake.snapshot;
  assert.equal((await fake.setCombatPolicy({ critical_health: 3 }, "r1", "stale")).ok, false);
  assert.deepEqual(fake.snapshot, before);
  assert.match((await fake.setCombatPolicy({}, "r1+++++", "empty")).error!, /\[POLICY_EMPTY_CHANGE\]/u);
  assert.deepEqual(fake.snapshot, before);
});

test("combat refusal and throw leave policy untouched and are consumed once", async () => {
  const fake = new FakeRuntime();
  fake.snapshot = { ...fake.snapshot, policy: { revision: "r1", digStraightDown: false, criticalHealth: 8, combatDefaults: { critical_health: 8 } } };
  const before = fake.snapshot;
  fake.combatAnswer = { error: "refused" };
  assert.deepEqual(await fake.setCombatPolicy({ critical_health: 12 }, "r1", "try"), { ok: false, revision: null, error: "refused" });
  assert.deepEqual(fake.snapshot, before);
  fake.combatAnswer = { throws: "offline" };
  await assert.rejects(fake.setCombatPolicy({}, "r1", "try"), /offline/u);
  assert.deepEqual(fake.snapshot, before);
  assert.equal((await fake.setCombatPolicy({ critical_health: 12 }, "r1", "retry")).revision, "r1+");
  assert.equal(fake.snapshot.policy?.criticalHealth, 12);
  assert.deepEqual(fake.combatEdits.map((edit) => edit.reason), ["try", "try", "retry"]);
});

test("a held combat answer waits for release before applying", async () => {
  const fake = new FakeRuntime();
  fake.snapshot = { ...fake.snapshot, policy: { revision: "r1", digStraightDown: false, combatDefaults: { critical_health: 8 } } };
  const held = fake.holdNextCombat();
  const pending = fake.setCombatPolicy({ critical_health: 12 }, "r1", "stance");
  await held.started;
  assert.equal(fake.snapshot.policy?.revision, "r1");
  held.release();
  assert.equal((await pending).revision, "r1+");
  assert.equal(fake.snapshot.policy?.criticalHealth, 12);
});

test("the fake's box read gives each kind its game tags and `known`, and an unloaded cell the unknown kind, as the runtime's box read does", async () => {
  // The runtime's box read (`src/actions/view-blocks/view-blocks.ts:159`): `{ ...kind, tags, known: true }`; the unknown kind (`:136`) has no tags and `known: false`.
  const fake = new FakeRuntime();
  fake.world.set("1,64,0", "short_grass");
  fake.world.set("2,64,0", "torch");
  fake.world.set("3,64,0", "unloaded");
  const read = await fake.blocksIn({ x: 0, y: 64, z: 0 }, { x: 3, y: 64, z: 0 });
  assert.deepEqual([...read.blocks.values()], ["air", "short_grass", "torch", "unloaded"]);
  // `air` is in the game's tags `air` and `replaceable` (src/world/data/block-tags/1.21.4.json).
  assert.deepEqual(read.kinds.air!.tags, ["air", "replaceable"]);
  assert.deepEqual(read.kinds.short_grass!.tags, ["replaceable"]);
  assert.deepEqual([read.kinds.torch!.known, read.kinds.torch!.emitLight, read.kinds.torch!.tags], [true, 14, []]);
  assert.deepEqual([read.kinds.unloaded!.known, read.kinds.unloaded!.tags, read.kinds.unloaded!.solid], [false, [], false]);
  assert.deepEqual((await fake.blockKinds(["air"])).air!.tags, ["air", "replaceable"], "the lookup and the box read agree");
});

test("the fake's block kinds carry the light a block emits and the tags spots use, as game data does", async () => {
  const kinds = await new FakeRuntime().blockKinds(["torch", "wall_torch", "glowstone", "brown_mushroom", "water", "stone", "short_grass", "oak_leaves"]);
  assert.deepEqual([kinds.torch!.solid, kinds.torch!.fullCube, kinds.torch!.emitLight], [false, false, 14]);
  assert.deepEqual([kinds.wall_torch!.solid, kinds.wall_torch!.emitLight], [false, 14]);
  assert.deepEqual([kinds.glowstone!.solid, kinds.glowstone!.fullCube, kinds.glowstone!.emitLight], [true, true, 15]);
  assert.deepEqual([kinds.brown_mushroom!.solid, kinds.brown_mushroom!.emitLight], [false, 1]);
  assert.deepEqual([kinds.stone!.emitLight, kinds.stone!.fluid], [0, undefined]);
  assert.equal(kinds.water!.fluid, true);
  assert.deepEqual(kinds.short_grass!.tags, ["replaceable"]);
  assert.deepEqual(kinds.oak_leaves!.tags, ["leaves"]);
});
