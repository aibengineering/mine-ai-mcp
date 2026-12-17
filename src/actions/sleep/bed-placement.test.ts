import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { protectedRegion } from "../../test-support/protected-region.js";
import { isBedBlock, isBedItem, placeCarriedBed } from "./bed-placement.js";
import { walledCells } from "./sleep-fixtures.test.js";

test("bed items and bed blocks on 1.21.4: red and white beds are beds; bedrock, red wool and no name are not", () => {
  const { bot } = createFakeBot({ version: "1.21.4" });
  for (const name of ["red_bed", "white_bed"]) {
    assert.equal(isBedItem(bot, name), true, `item ${name}`);
    assert.equal(isBedBlock(bot, name), true, `block ${name}`);
  }
  for (const name of ["bedrock", "red_wool", undefined, null]) {
    assert.equal(isBedItem(bot, name), false, `item ${String(name)}`);
    assert.equal(isBedBlock(bot, name), false, `block ${String(name)}`);
  }
});

/** Protected regions at the carried bed (plan 2026-11-07-p4-06a-threat T5b, ADR-012): the placement core refuses a footprint of another's region. */
function bedScene(owner: string | "own") {
  const harness = createFakeBot({ position: new Vec3(0.5, 64, 0.5), carried: { white_bed: 1 } });
  const regionOwner = owner === "own" ? harness.bot.username : owner;
  setProtectedRegionsProvider(harness.bot, () => [
    protectedRegion({ regionId: 5, dimension: "overworld", owner: regionOwner, label: "Tom's yard", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 70, z: 10 } }),
  ]);
  return harness;
}

const placePackets = (harness: ReturnType<typeof bedScene>) => harness.server.packets.filter((packet) => packet.name === "block_place").length;

test("a bed is not placed in another owner's region: every footprint refused naming it, no placement packet", async () => {
  const harness = bedScene("Tom");
  const result = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(result.kind, "failed");
  if (result.kind !== "failed") return;
  assert.equal(result.reason, "placement_failed");
  assert.ok(result.error.includes("(owner Tom)"), result.error);
  assert.ok(result.error.endsWith("; move to another spot a bed may go (a protected region you may build in, or a closed pocket) and call sleep again."), result.error);
  assert.equal(placePackets(harness), 0);
});

/** A bot on open ground carrying a bed, and one placement that only takes the footprints `allowed` takes. */
async function placeAllowed(allowed: (foot: Vec3, head: Vec3) => boolean) {
  const harness = createFakeBot({ position: new Vec3(0.5, 64, 0.5), carried: { white_bed: 1 } });
  const result = await harness.clock.settle(placeCarriedBed(harness.bot, undefined, undefined, allowed), 20_000);
  return { harness, result };
}

test("a footprint `allowed` takes is placed even when more than 8 nearer ones are refused", async () => {
  // The nearest 8 candidates lie within 2 blocks of the bot: only a filter before the slice reaches this one.
  const { harness, result } = await placeAllowed((foot, head) => foot.x === 2 && foot.z === 3 && head.x === 3);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  if (result.kind === "placed") assert.deepEqual(result.foot, new Vec3(2, 64, 3));
  assert.equal(placePackets(harness), 1);
});

test("candidates and none allowed: no_safe_zone, each refused candidate counted, no placement packet", async () => {
  const { harness, result } = await placeAllowed(() => false);
  assert.equal(result.kind, "failed");
  if (result.kind !== "failed" || result.reason !== "no_safe_zone") return assert.fail(JSON.stringify(result));
  assert.equal(result.origins, 960);
  assert.deepEqual(result.misses, { unloaded: 0, body: 4, wet: 0, blocked: 320, unsupported: 320, outside_safe_zone: 316 });
  assert.match(result.error, /316 outside a safe zone/);
  assert.equal(placePackets(harness), 0);
});

test("no footprint in a walled pit: refused with the counts and the next action; moved to open ground, the next call places the bed", async () => {
  const harness = createFakeBot({ position: new Vec3(0.5, 64, 0.5), carried: { white_bed: 1 }, cells: walledCells() });
  // A gate that refuses everything changes nothing where the ground gives no footprint to ask it about.
  const first = await harness.clock.settle(placeCarriedBed(harness.bot, undefined, undefined, () => false), 20_000);
  assert.equal(first.kind, "failed");
  if (first.kind !== "failed" || first.reason !== "no_footprint") return assert.fail(JSON.stringify(first));
  assert.equal(first.origins, 960);
  assert.equal(first.misses.outside_safe_zone, 0);
  assert.match(first.error, /of 960 footprints within 4 blocks/);
  assert.ok(first.error.includes("960 blocked"), first.error);
  assert.ok(
    first.error.endsWith("go_to two dry clear cells side by side on full blocks inside a protected region you may build in, and call sleep again."),
    first.error,
  );
  assert.equal(placePackets(harness), 0);

  harness.bot.entity.position = new Vec3(20.5, 64, 20.5);
  const second = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(second.kind, "placed", JSON.stringify(second));
  assert.equal(placePackets(harness), 1);
});

test("a bed is placed in the bot's own region", async () => {
  const harness = bedScene("own");
  const result = await harness.clock.settle(placeCarriedBed(harness.bot), 20_000);
  assert.equal(result.kind, "placed", JSON.stringify(result));
  assert.equal(placePackets(harness), 1);
});
