// Listing the protected regions the guards read, near a point.
import test from "node:test";
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider, type ProtectedRegion } from "../../world/protected-regions.js";
import { parseViewProtectedRegionsRequest, viewProtectedRegions, VIEW_PROTECTED_REGIONS_LIMIT } from "./index.js";

/** A 3x3x3 box whose west face lies `distance` blocks east of x = 0, at z 0..2. */
function regionAt(distance: number, overrides: Partial<ProtectedRegion> = {}): ProtectedRegion {
  return { regionId: 1, dimension: "overworld", min: { x: distance, y: 64, z: 0 }, max: { x: distance + 2, y: 66, z: 2 }, owner: "Ayla", label: "house", heldBy: "Ayla", peer: false, ...overrides };
}

function botWith(regions: readonly ProtectedRegion[], position = new Vec3(0.5, 64, 0.5)) {
  const { bot } = createFakeBot({ position });
  setProtectedRegionsProvider(bot, () => regions);
  return bot;
}

const view = (bot: ReturnType<typeof botWith>, input: unknown) => viewProtectedRegions(bot, parseViewProtectedRegionsRequest(input));

test("own and peer regions near the point, nearest first, a peer with regionId null and its holder", () => {
  const bot = botWith([
    regionAt(10, { regionId: 7, label: "own" }),
    regionAt(5, { regionId: 3, label: "near peer", owner: "Tom", heldBy: "Bruno", peer: true }),
    regionAt(200, { regionId: 9, label: "far peer", heldBy: "Bruno", peer: true }),
  ]);
  const result = view(bot, { x: 0, y: 64, z: 0, radius: 128 });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.regions.map((region) => [region.label, region.regionId, region.heldBy, region.peer]), [
    ["near peer", null, "Bruno", true],
    ["own", 7, "Ayla", false],
  ]);
  assert.equal(result.truncated, false);
});

test("an own region comes before a peer's at the same distance", () => {
  const bot = botWith([regionAt(5, { label: "peer", peer: true, heldBy: "Bruno" }), regionAt(5, { label: "own" })]);
  assert.deepEqual(view(bot, { x: 0, y: 64, z: 0 }).regions.map((region) => region.label), ["own", "peer"]);
});

test("peers_only leaves the own one out", () => {
  const bot = botWith([regionAt(10, { label: "own" }), regionAt(5, { label: "peer", peer: true, heldBy: "Bruno" })]);
  assert.deepEqual(view(bot, { x: 0, y: 64, z: 0, peers_only: true }).regions.map((region) => region.label), ["peer"]);
});

test("another dimension's region is left out", () => {
  const bot = botWith([regionAt(5, { label: "nether", dimension: "the_nether" }), regionAt(6, { label: "here" })]);
  assert.deepEqual(view(bot, { x: 0, y: 64, z: 0 }).regions.map((region) => region.label), ["here"]);
});

test("no x/y/z: the bot's block position", () => {
  // Center 0 64 -4: a box at x 4..6, z -4 is 4 away; from 0.5/-3.7 unfloored it would be 3.5.
  const bot = botWith([regionAt(4, { min: { x: 4, y: 64, z: -4 }, max: { x: 6, y: 66, z: -4 } })], new Vec3(0.5, 64, -3.7));
  assert.equal(view(bot, { radius: 4 }).regions.length, 1);
  assert.equal(view(bot, { radius: 3 }).regions.length, 0);
});

test("a region at box distance exactly radius is kept, one at radius + 1 left out", () => {
  const bot = botWith([regionAt(20, { label: "at" }), regionAt(21, { label: "past" })]);
  assert.deepEqual(view(bot, { x: 0, y: 64, z: 0, radius: 20 }).regions.map((region) => region.label), ["at"]);
  // Diagonal: dx 3, dz 4 -> 5.
  const diagonal = botWith([regionAt(3, { min: { x: 3, y: 0, z: 4 }, max: { x: 5, y: 0, z: 6 } })]);
  assert.equal(view(diagonal, { x: 0, y: 64, z: 0, radius: 5 }).regions.length, 1);
  assert.equal(view(diagonal, { x: 0, y: 64, z: 0, radius: 4 }).regions.length, 0);
});

test("a center inside a box is at distance 0", () => {
  const bot = botWith([regionAt(-2, { label: "around" })]);
  assert.deepEqual(view(bot, { x: 0, y: 64, z: 1, radius: 1 }).regions.map((region) => region.label), ["around"]);
});

test("exactly 200 regions: 200 rows, truncated false; 201: 200 rows, truncated true", () => {
  assert.equal(VIEW_PROTECTED_REGIONS_LIMIT, 200);
  const many = (count: number) => Array.from({ length: count }, (_, index) => regionAt(index % 100, { regionId: index }));
  const exact = view(botWith(many(200)), { x: 0, y: 64, z: 0 });
  assert.deepEqual([exact.regions.length, exact.truncated], [200, false]);
  // The far region comes first in the provider's order: a cut taken before the sort would keep it.
  const over = view(botWith([regionAt(50, { label: "far" }), ...many(200).map((region) => ({ ...region, min: { x: 10, y: 64, z: 0 }, max: { x: 12, y: 66, z: 2 }, label: "near" }))]), { x: 0, y: 64, z: 0 });
  assert.deepEqual([over.regions.length, over.truncated], [200, true]);
  assert.deepEqual(new Set(over.regions.map((region) => region.label)), new Set(["near"]));
});

test("input accepts radius 1 and 1024, refuses 0 and 1025, refuses x: 0.5 and two coordinates of three", () => {
  assert.equal(parseViewProtectedRegionsRequest({}).radius, 128);
  assert.equal(parseViewProtectedRegionsRequest({}).peers_only, false);
  assert.doesNotThrow(() => parseViewProtectedRegionsRequest({ radius: 1 }));
  assert.doesNotThrow(() => parseViewProtectedRegionsRequest({ radius: 1024 }));
  for (const input of [{ radius: 0 }, { radius: 1025 }, { x: 0.5, y: 64, z: 0 }, { x: 0, y: 64 }, { other: 1 }]) assert.throws(() => parseViewProtectedRegionsRequest(input));
});
