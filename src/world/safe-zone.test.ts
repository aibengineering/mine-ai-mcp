import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { describeProtectedRegion, setProtectedRegionsProvider, type ProtectedRegion } from "./protected-regions.js";
import { describeSafeZone, safeZoneAt, usableSafeZoneAt } from "./safe-zone.js";

const box = { min: { x: 0, y: 63, z: 0 }, max: { x: 6, y: 70, z: 4 } };
const own: ProtectedRegion = { regionId: 1, dimension: "overworld", ...box, owner: "Bot", label: "bot's camp", heldBy: "Bot", peer: false };
const players: ProtectedRegion = { regionId: 2, dimension: "overworld", ...box, owner: "Tom", label: "Tom's place", heldBy: "Bot", peer: false };
const inside = { x: 3, y: 65, z: 2 };

function botWith(regions: readonly ProtectedRegion[], options: { dimension?: string } = {}) {
  const { bot } = createFakeBot({ username: "Bot", dimension: options.dimension ?? "overworld" });
  setProtectedRegionsProvider(bot, () => regions);
  return bot;
}

test("a cell inside an own region and one inside a player's region are safe zones; one cell outside the box on each side is not; another dimension's region is no safe zone; describeSafeZone is the region's description", () => {
  const ownBot = botWith([own]);
  assert.deepEqual(safeZoneAt(ownBot, inside), { kind: "region", region: own });
  assert.deepEqual(safeZoneAt(botWith([players]), inside), { kind: "region", region: players });
  const outside = [
    { x: -1, y: 65, z: 2 }, { x: 7, y: 65, z: 2 }, { x: 3, y: 62, z: 2 },
    { x: 3, y: 71, z: 2 }, { x: 3, y: 65, z: -1 }, { x: 3, y: 65, z: 5 },
  ];
  for (const cell of outside) {
    assert.equal(safeZoneAt(ownBot, cell), null, `region edge ${JSON.stringify(cell)}`);
  }
  assert.equal(safeZoneAt(botWith([own], { dimension: "the_nether" }), inside), null);
  const zone = safeZoneAt(botWith([players]), inside);
  assert.ok(zone !== null);
  assert.equal(describeSafeZone(zone), describeProtectedRegion(players));
});

test("usableSafeZoneAt is null in a player's region, the own region's zone otherwise, and null behind another owner's region even when an own one is listed first", () => {
  assert.equal(usableSafeZoneAt(botWith([players]), inside), null);
  assert.deepEqual(usableSafeZoneAt(botWith([own]), inside), { kind: "region", region: own });
  assert.equal(usableSafeZoneAt(botWith([own]), { x: 30, y: 65, z: 2 }), null);
  assert.equal(usableSafeZoneAt(botWith([own, players]), inside), null);
});
