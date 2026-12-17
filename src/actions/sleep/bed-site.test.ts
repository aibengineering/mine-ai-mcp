/** The bed placement gate (spec 2026-12-07-l4b-shelter-bed D2): a carried bed goes down in a safe zone or a closed pocket only. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { FakeBotOptions, FakeCell, FakeHarness } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { bedSiteAllowed } from "./bed-site.js";
import type { SleepResult } from "./contract.js";
import { executeSleep } from "./sleep.js";
import {
  AT_HEAD,
  BED,
  DAY,
  FOOT,
  HEAD,
  RATES,
  assertTaken,
  bedCells,
  bedPocketWorld,
  carried,
  names,
  night,
  noRouteNavigation,
  oneSleep,
  region,
  walledCells,
} from "./sleep-fixtures.test.js";

/** A bot at night with one carried bed, centred in the origin cell on the fake's stone floor. */
function carrier(tps: number = 20, options: FakeBotOptions = {}): FakeHarness {
  return night(tps, { position: { x: 0.5, y: 64, z: 0.5 }, carried: { [BED]: 1 }, ...options });
}

/** The same bot in the closed pocket of spec D4: its bed cells are `FOOT` and `HEAD`. */
function pocketed(tps: number = 20): FakeHarness {
  const h = carrier(tps);
  bedPocketWorld(h, { floorY: 63, dir: "east" });
  return h;
}

const placePackets = (h: FakeHarness) => h.server.packets.filter((packet) => packet.name === "block_place").length;
const tomsRegion = (h: FakeHarness, min: Vec3, max: Vec3) =>
  setProtectedRegionsProvider(h.bot, () => [{ regionId: 5, dimension: "overworld", owner: "Tom", label: "Tom's yard", min, max, heldBy: "TestBot", peer: false }]);
const failure = (result: SleepResult) => (result.status === "failed" ? result.error : JSON.stringify(result));

/** The gate refused: that code, no packet, and the bed still carried. */
function assertNoSafeZone(h: FakeHarness, result: SleepResult, why: string): void {
  assert.equal(result.status, "failed", `${why}: ${JSON.stringify(result)}`);
  assert.match(failure(result), /^\[BED_NO_SAFE_ZONE\] /, why);
  assert.equal(placePackets(h), 0, `${why}: no place packet`);
  assert.equal(carried(h), 1, `${why}: the bed is still carried`);
}

/** The carried bed went down on two of `cells` and was slept in. */
function assertPlacedOn(result: SleepResult, cells: readonly Vec3[], why: string): void {
  assert.equal(result.status, "succeeded", `${why}: ${JSON.stringify(result)}`);
  assert.equal(result.sleep?.placedBed, true, why);
  const at = result.sleep!.bedPosition!;
  assert.ok(cells.some((cell) => cell.equals(new Vec3(at.x, at.y, at.z))), `${why}: bed at ${JSON.stringify(at)}`);
}

/** One `sleep` call whose every walk ends with no route. */
async function sleepWithNoRoute(h: FakeHarness): Promise<SleepResult> {
  using _timers = h.clock.install();
  return await h.clock.settle(executeSleep(h.bot, noRouteNavigation().navigation, {}), 60_000);
}

test("in a full safe zone, a free bed that no route reaches leaves the placement failure, naming it", async () => {
  const h = carrier(20, { cells: { ...walledCells(), ...bedCells("white_bed", new Vec3(15, 64, 0)) } });
  region(h, new Vec3(-6, 60, -6), new Vec3(16, 70, 6));
  const result = await sleepWithNoRoute(h);
  assert.match(failure(result), /^\[BED_PLACEMENT_FAILED\] No nearby supported 2-block flat ground .* could not be reached\.$/);
});

/** How the refusal ends when this call could not have slept (day, no thunderstorm). */
const DAY_REFUSAL_END =
  /It is day: this answer asks for no shelter, and your respawn point is unchanged\. To set it now, go into such a region and call sleep again; else call sleep again at night\.$/;

// The two weathers of the day: a thunderstorm lets the bot sleep, rain alone does not.
test("a day thunderstorm lets the bot sleep: the refusal still names the roofed hole", async () => {
  const h = carrier(20, { server: { timeOfDay: DAY, weather: "thunder" } });
  const result = await oneSleep(h);
  assertNoSafeZone(h, result, "thunderstorm");
  assert.match(failure(result), /roofed hole/);
});

test("day rain with no thunder is day: the refusal ends with the day sentence", async () => {
  const h = carrier(20, { server: { timeOfDay: DAY, weather: "rain" } });
  assert.ok(h.bot.isRaining, "the rain is up before the call");
  const result = await oneSleep(h);
  assertNoSafeZone(h, result, "rain");
  assert.match(failure(result), DAY_REFUSAL_END);
});

for (const tps of RATES) {
  test(`night, carried bed, open stone floor, no region: BED_NO_SAFE_ZONE with the refused count, nothing placed, at ${tps} tps`, async () => {
    const h = carrier(tps);
    const result = await oneSleep(h);
    assertNoSafeZone(h, result, "open ground");
    assert.equal(
      failure(result),
      "[BED_NO_SAFE_ZONE] A carried bed is placed only inside a protected region you may build in or in a closed pocket underground; " +
        "none of the 960 footprints within 4 blocks is one (320 blocked, 320 without a full block under, 316 outside a safe zone, 4 in my body). " +
        "Go into such a region and call sleep again; or, outside another owner's region, stand in a roofed hole one block wide and two high " +
        "with a space two long and two high beside your feet, closed all round by full blocks that do not fall, and call sleep again.",
    );
  });

  /** Own region over the bot and a free bed 15 blocks east, so the bot stands in a safe zone too. */
  const zoneWithBed = (h: FakeHarness) => region(h, new Vec3(-6, 60, -6), new Vec3(16, 70, 6));

  test(`a bot in a full safe zone, with no footprint, walks to a free bed there and uses it, at ${tps} tps`, async () => {
    const foot = new Vec3(15, 64, 0);
    // A flower is walked through and takes no bed: every footprint around her is blocked.
    const flowers: Record<string, string> = {};
    for (let x = -6; x <= 6; x += 1) for (let z = -6; z <= 6; z += 1) if (x !== 0 || z !== 0) flowers[`${x},64,${z}`] = "poppy";
    const h = carrier(tps, { cells: { ...flowers, ...bedCells("white_bed", foot) } });
    zoneWithBed(h);
    const result = await oneSleep(h);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.placedBed, false);
    assert.ok(h.bot.entity.position.distanceTo(foot) <= 4, `walked there: ${h.bot.entity.position}`);
  });

  test(`a free safe-zone bed that no route reaches: BED_NO_SAFE_ZONE naming it, and the next call in a pocket places the bed, at ${tps} tps`, async () => {
    const foot = new Vec3(15, 64, 0);
    const h = carrier(tps, { cells: bedCells("white_bed", foot) });
    region(h, foot, foot.offset(1, 0, 0));
    const result = await sleepWithNoRoute(h);
    assertNoSafeZone(h, result, "the sheltered bed cannot be reached");
    assert.match(failure(result), / The free bed at 1[56],64,0 in a protected region could not be reached\.$/);
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    const next = await oneSleep(h);
    assert.equal(next.sleep?.placedBed, true, JSON.stringify(next));
  });

  test(`both cells in an own region: the bed is placed there, not on a nearer cell outside it, at ${tps} tps`, async () => {
    const h = carrier(tps);
    const cells = [new Vec3(2, 64, 0), new Vec3(2, 64, 1)];
    region(h, cells[0]!, cells[1]!);
    assertPlacedOn(await oneSleep(h), cells, "a region two cells wide");
  });

  test(`the closed pocket of spec D4 beside the bot: placed in it, slept, and taken back at the morning, at ${tps} tps`, async () => {
    const h = pocketed(tps);
    assert.equal(bedSiteAllowed(h.bot, FOOT, HEAD), "pocket");
    const result = await oneSleep(h);
    assert.equal(result.sleep?.placedBed, true, JSON.stringify(result));
    assert.deepEqual(result.sleep?.bedPosition, AT_HEAD);
    assertTaken(h, result, "a pocket is no safe zone");
  });

  test(`day, carried bed, no region: the refusal asks for no shelter, at ${tps} tps`, async () => {
    const h = carrier(tps, { server: { timeOfDay: DAY } });
    const result = await oneSleep(h);
    assertNoSafeZone(h, result, "open ground by day");
    assert.match(failure(result), DAY_REFUSAL_END);
    assert.doesNotMatch(failure(result), /roofed hole/);
  });

  // Plan 2026-12-10-small-fixes Task 4: the day refusal of a far bed is for a bot with no bed carried; this walk stays by day.
  test(`by day, no allowed footprint and a free bed in the bot's own region 15 blocks off: still walked to and used, at ${tps} tps`, async () => {
    const foot = new Vec3(15, 64, 0);
    const h = carrier(tps, { cells: bedCells("white_bed", foot), server: { timeOfDay: DAY } });
    region(h, foot, new Vec3(16, 64, 0));
    const result = await oneSleep(h);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.respawnSet, true);
    assert.equal(result.sleep?.placedBed, false);
    assert.ok(h.bot.entity.position.distanceTo(foot) <= 4, `walked there: ${h.bot.entity.position}`);
    assert.equal(carried(h), 1, "the carried bed stays carried");
  });

  test(`no allowed footprint and a free bed in the bot's own region 15 blocks off: walked to and used, at ${tps} tps`, async () => {
    const foot = new Vec3(15, 64, 0);
    const head = new Vec3(16, 64, 0);
    const h = carrier(tps, { cells: bedCells("white_bed", foot) });
    region(h, foot, head);
    const result = await oneSleep(h);
    assert.equal(result.status, "succeeded", JSON.stringify(result));
    assert.equal(result.sleep?.placedBed, false);
    assert.ok(h.bot.entity.position.distanceTo(foot) <= 4, `walked there: ${h.bot.entity.position}`);
    assert.equal(carried(h), 1, "the carried bed stays carried");
    assert.deepEqual(names(h, foot, head), ["white_bed", "white_bed"], "the found bed is not taken back");
  });
}

test("a foot inside the region and a head outside it is no safe zone", async () => {
  const h = carrier();
  const only = new Vec3(2, 64, 0);
  region(h, only, only);
  assert.equal(bedSiteAllowed(h.bot, only, only.offset(0, 0, 1)), null, "foot in, head out");
  assert.equal(bedSiteAllowed(h.bot, only.offset(0, 0, 1), only), null, "head in, foot out");
  assertNoSafeZone(h, await oneSleep(h), "a one-cell region");
});

const AROUND = [new Vec3(-10, 60, -10), new Vec3(10, 70, 10)] as const;

/** Another owner's region over a site the bot would otherwise use: the gate's refusal, never a placement failure. */
const IN_TOMS_REGION: Record<string, { world: () => FakeHarness; box: readonly [Vec3, Vec3] }> = {
  "open ground": { world: () => carrier(), box: AROUND },
  "a walled bot with no footprint": { world: () => carrier(20, { cells: walledCells() }), box: AROUND },
  "a closed pocket": { world: () => pocketed(), box: AROUND },
  "a pocket's foot cell alone": { world: () => pocketed(), box: [FOOT, FOOT] },
  "a pocket's head cell alone": { world: () => pocketed(), box: [HEAD, HEAD] },
};

for (const [site, { world, box }] of Object.entries(IN_TOMS_REGION)) {
  test(`another owner's region over ${site}: BED_NO_SAFE_ZONE`, async () => {
    const h = world();
    tomsRegion(h, ...box);
    assert.equal(bedSiteAllowed(h.bot, FOOT, HEAD), null);
    assertNoSafeZone(h, await oneSleep(h), site);
  });
}

const set = (h: FakeHarness, x: number, y: number, z: number, cell: FakeCell) => h.world.setCell(new Vec3(x, y, z), cell);

test("a bot beside a bed cell but one block higher is not in the pocket: refused", () => {
  const h = pocketed();
  // She stands on a block filling her old feet cell, her head in the old roof cell, which is walled and roofed again.
  set(h, 0, 64, 0, "stone");
  set(h, 0, 66, 0, "air");
  set(h, 0, 67, 0, "stone");
  h.bot.entity.position = new Vec3(0.5, 65, 0.5);
  assert.equal(bedSiteAllowed(h.bot, FOOT, HEAD), null);
});

test("an allowed footprint whose placement is refused answers BED_PLACEMENT_FAILED, with no walk to a free bed", async () => {
  const cells = [new Vec3(2, 64, 0), new Vec3(2, 64, 1)];
  // The gate allows the region's two cells and the placement call is rejected.
  const h = carrier(20, {
    cells: bedCells("white_bed", new Vec3(15, 64, 0)),
    overrides: { _placeBlockWithOptions: async () => { throw new Error("server refused placement"); } },
  });
  setProtectedRegionsProvider(h.bot, () => [
    { regionId: 7, dimension: "overworld", owner: h.bot.username, label: "camp", min: cells[0]!, max: cells[1]!, heldBy: "TestBot", peer: false },
    { regionId: 8, dimension: "overworld", owner: h.bot.username, label: "far", min: new Vec3(15, 64, 0), max: new Vec3(16, 64, 0), heldBy: "TestBot", peer: false },
  ]);
  const result = await oneSleep(h);
  assert.match(failure(result), /^\[BED_PLACEMENT_FAILED\] .*server refused placement/);
  assert.deepEqual(h.bot.entity.position, new Vec3(0.5, 64, 0.5), "no walk");
});

/** One change to the closed pocket (feet 0,64,0; bed 1..2,64,0), each of which opens it. */
const OPENED: Record<string, (h: FakeHarness) => void> = {
  "the far end wall air": (h) => set(h, 3, 64, 0, "air"),
  "a side wall air": (h) => set(h, 2, 64, 1, "air"),
  "a side wall of the headroom air": (h) => set(h, 1, 65, -1, "air"),
  "a side wall of the shaft air": (h) => set(h, -1, 65, 0, "air"),
  "the shaft's end wall at feet height air": (h) => set(h, -1, 64, 0, "air"),
  "a shaft side wall at feet height air": (h) => set(h, 0, 64, 1, "air"),
  "a side wall an open trapdoor": (h) => set(h, 2, 64, 1, { name: "oak_trapdoor", properties: { facing: "north", open: "true" } }),
  "the shaft open above (no roof)": (h) => set(h, 0, 66, 0, "air"),
  "the ceiling open over the head half": (h) => set(h, 2, 66, 0, "air"),
  "a headroom cell stone": (h) => set(h, 1, 65, 0, "stone"),
  "a headroom cell water": (h) => set(h, 2, 65, 0, "water"),
  "the ceiling sand": (h) => set(h, 1, 66, 0, "sand"),
};

for (const [change, open] of Object.entries(OPENED)) {
  test(`a pocket with ${change} is refused`, () => {
    const h = pocketed();
    open(h);
    assert.equal(bedSiteAllowed(h.bot, FOOT, HEAD), null, change);
  });
}

test("a bot one cell away behind a wall is not beside the pocket: refused", async () => {
  const h = pocketed();
  // A closed shaft of its own at x -1, a wall at x 0 between it and the pocket's bed cells.
  for (let x = -2; x <= 0; x += 1) for (const y of [64, 65, 66]) for (const z of [-1, 0, 1]) set(h, x, y, z, "stone");
  for (const y of [64, 65]) set(h, -1, y, 0, "air");
  h.bot.entity.position = new Vec3(-0.5, 64, 0.5);
  assert.equal(bedSiteAllowed(h.bot, FOOT, HEAD), null);
  assertNoSafeZone(h, await oneSleep(h), "behind a wall");
});

test("an unloaded neighbour makes the pocket not closed", async () => {
  const h = pocketed();
  set(h, 2, 64, 1, "void");
  assert.equal(h.bot.blockAt(new Vec3(2, 64, 1)), null, "the cell reads unloaded");
  assert.equal(bedSiteAllowed(h.bot, FOOT, HEAD), null);
});

test("the pocket is found whichever way it lies from the shaft", () => {
  for (const dir of ["east", "west", "north", "south"] as const) {
    const h = carrier();
    const { foot, head } = bedPocketWorld(h, { floorY: 63, dir });
    assert.equal(bedSiteAllowed(h.bot, foot, head), "pocket", dir);
    assert.equal(bedSiteAllowed(h.bot, head, foot), "pocket", `${dir}, head and foot swapped`);
  }
});

for (const tps of RATES) {
  test(`after BED_NO_SAFE_ZONE, the next call in the pocket the message asks for places the bed, at ${tps} tps`, async () => {
    const h = carrier(tps);
    assertNoSafeZone(h, await oneSleep(h), "on open ground");
    bedPocketWorld(h, { floorY: 63, dir: "east" });
    const result = await oneSleep(h);
    assert.equal(result.sleep?.placedBed, true, JSON.stringify(result));
  });
}

test("a bot in its own region with no footprint keeps BED_PLACEMENT_FAILED's no-footprint text", async () => {
  const h = carrier(20, { cells: walledCells() });
  region(h, new Vec3(0, 64, 0), new Vec3(0, 64, 0));
  const result = await oneSleep(h);
  assert.match(failure(result), /^\[BED_PLACEMENT_FAILED\] No nearby supported 2-block flat ground .*call sleep again\.$/);
});

test("a region one cell off the bot's own cell does not keep the placement failure: BED_NO_SAFE_ZONE", async () => {
  const h = carrier(20, { cells: walledCells() });
  region(h, new Vec3(1, 64, 0), new Vec3(1, 64, 0));
  assertNoSafeZone(h, await oneSleep(h), "walled, the region beside her");
});

/** A free bed 15 blocks off that the gate's walk must not take: the answer is the refusal, with no walk. */
const NOT_SHELTERED: Record<string, (h: FakeHarness, foot: Vec3, head: Vec3) => void> = {
  "outside every region": () => undefined,
  "with only its foot in the own region": (h, foot) => region(h, foot, foot),
  "with only its head in the own region": (h, _foot, head) => region(h, head, head),
  "in another owner's region": (h, foot, head) => tomsRegion(h, foot, head),
};

for (const [where, protect] of Object.entries(NOT_SHELTERED)) {
  test(`a free bed ${where} is not walked to when the carried bed cannot go down`, async () => {
    const foot = new Vec3(15, 64, 0);
    const head = new Vec3(16, 64, 0);
    const h = carrier(20, { cells: bedCells("white_bed", foot) });
    protect(h, foot, head);
    assertNoSafeZone(h, await oneSleep(h), where);
    assert.deepEqual(h.bot.entity.position, new Vec3(0.5, 64, 0.5), "no walk");
  });
}
