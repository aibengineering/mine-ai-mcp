/** The choice between the carried bed and a free bed in reach. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import type { FakeBotOptions } from "../../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { recordPlacementSent, startOwnPlacement } from "../../world/index.js";
import { executeSleep, type SentBed } from "./sleep.js";
import { HEAD_OFFSETS, bedCells, noRouteNavigation, noTakeBack, setBed, sleeper, type Facing } from "./sleep-fixtures.test.js";
import { abortAfterPlacement, bedPlacingBot, sleepAttempts, walkToPlacedBed } from "./sleep-placing-fixtures.test.js";

/** The foot of a bed whose head lies at `head` facing `facing`: the head is one block toward the facing from the foot. */
function bedFoot(head: Vec3, facing: Facing): Vec3 {
  return head.minus(HEAD_OFFSETS[facing]);
}

/** One night sleep of a bot carrying a bed, with the given free beds (by foot, facing east unless said). */
async function sleepWithCarriedBed(beds: readonly { foot: Vec3; facing?: Facing }[], server: FakeBotOptions["server"] = {}) {
  const { h, state } = bedPlacingBot(undefined, false, { server });
  using _installed = h.clock.install();
  for (const bed of beds) setBed(h, "white_bed", bed.foot, { facing: bed.facing ?? "east" });
  const nav = noRouteNavigation();
  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);
  return { h, state, result, routes: nav.routes.count };
}

type CarriedBedRun = Awaited<ReturnType<typeof sleepWithCarriedBed>>;

/** The carried bed was put down where the bot stands and slept in: one placement, and no route walked. */
function assertPlacedAndSlept(run: { result: Awaited<ReturnType<typeof executeSleep>>; state: { placements: number }; routes: number }, why: string): void {
  assert.equal(run.result.status, "succeeded", `${why}: ${JSON.stringify(run.result)}`);
  assert.equal(run.result.sleep?.placedBed, true, why);
  assert.equal(run.state.placements, 1, why);
  assert.equal(run.routes, 0, `${why}: no route walked`);
}

/** The free bed was slept in, at one of `cells`: nothing placed, and no route walked. */
function assertUsedBed(run: CarriedBedRun, cells: Vec3[], why: string): void {
  assert.equal(run.result.status, "succeeded", `${why}: ${JSON.stringify(run.result)}`);
  assert.equal(run.result.sleep?.placedBed, false, why);
  assert.equal(run.state.placements, 0, why);
  assert.equal(run.routes, 0, `${why}: no route walked`);
  const bed = run.result.sleep?.bedPosition;
  assert.ok(cells.some((cell) => bed && cell.x === bed.x && cell.y === bed.y && cell.z === bed.z), `${why}: bed ${JSON.stringify(bed)}`);
}

test("a carried bed is placed where the bot stands, not after a walk to a free bed 20 blocks off, at 20 and 10 tps", async () => {
  for (const ticksPerSecond of [20, 10]) {
    assertPlacedAndSlept(await sleepWithCarriedBed([{ foot: new Vec3(20, 20, 0) }], { ticksPerSecond }), `free bed at 20,20,0, ${ticksPerSecond} tps`);
  }
});

test("a carried bed refused for want of flat ground fails with its prefix and a call-again hint, no route, and the next call places it", async () => {
  const cells: Record<string, string> = {};
  for (let x = -5; x <= 5; x += 1) for (let z = -5; z <= 5; z += 1) for (const y of [64, 65, 66]) cells[`${x},${y},${z}`] = "stone";
  delete cells["0,64,0"];
  delete cells["0,65,0"];
  const { h, state } = bedPlacingBot(undefined, false, { cells });
  using _installed = h.clock.install();
  setBed(h, "white_bed", new Vec3(20, 20, 0));
  const nav = noRouteNavigation();

  const refused = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}), 60_000);

  assert.equal(refused.status, "failed");
  if (refused.status === "failed") {
    assert.ok(refused.error.startsWith("[BED_PLACEMENT_FAILED] No nearby supported 2-block flat ground"), refused.error);
    assert.ok(refused.error.includes("call sleep again"), refused.error);
  }
  assert.equal(nav.routes.count, 0, "no route walked to the far bed");
  assert.equal(state.placements, 0);
  for (const [key] of Object.entries(cells)) h.world.setCell(new Vec3(...(key.split(",").map(Number) as [number, number, number])), "air");

  const placed = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);
  assertPlacedAndSlept({ result: placed, state, routes: nav.routes.count }, "the next call, after the ground is clear");
});

// STOPGAP (code-changes.md, fake answers only measured answers): the fake accepts a bed use at x/z offset 2 and the diagonal
// row (2 up, foot 4.12 away), which no contract check measured. It waits for a bed-use reach contract check; these rows prove
// the runtime's ranking, not server acceptance.
test("a free bed whose head lies within 2 blocks of the bot in x and z is used, not replaced by the carried bed", async () => {
  const used: [Vec3, Facing][] = [
    [new Vec3(2, 64, 0), "east"],
    [new Vec3(0, 64, 2), "south"],
    [new Vec3(-2, 64, 1), "west"],
    [new Vec3(1, 64, -2), "north"],
    // The two tight edges of Mineflayer's click box: the head is reached first in the scan.
    [new Vec3(-2, 64, 0), "south"],
    [new Vec3(0, 64, -2), "east"],
    // A diagonal head 2 off in x and z and 2 up (foot 4.12 from the bot): used with no route walked.
    [new Vec3(-2, 66, -2), "east"],
  ];
  for (const [head, facing] of used) {
    const foot = bedFoot(head, facing);
    assertUsedBed(await sleepWithCarriedBed([{ foot, facing }]), [foot, head], `head ${head.toArray()} facing ${facing}`);
  }
});

test("a free bed whose head lies 3 blocks from the bot in x or z is not used: the carried bed is placed", async () => {
  const own: [Vec3, Facing][] = [
    [new Vec3(3, 64, 0), "east"],
    [new Vec3(-3, 64, 0), "west"],
    [new Vec3(0, 64, 3), "south"],
    [new Vec3(0, 64, -3), "north"],
  ];
  for (const [head, facing] of own) {
    assertPlacedAndSlept(await sleepWithCarriedBed([{ foot: bedFoot(head, facing), facing }]), `head ${head.toArray()} facing ${facing}`);
  }
});

// STOPGAP (code-changes.md): the y 62 and y 66 rows (bot 2 below or above the head, measured only 2.0 above, 3/3) and the
// bot-below rows reach the fake's bed use unmeasured, and the fake's buried-bed geometry is not the measured scene. It waits
// for a bed-use reach contract check; these rows prove the runtime's ranking, not server acceptance.
test("a free bed whose head lies 2 blocks above or below the bot is used in each facing, and 3 is not", async () => {
  const facings: Facing[] = ["east", "west", "north", "south"];
  for (const facing of facings) {
    for (const y of [66, 62]) {
      const head = new Vec3(0, y, 0);
      const foot = bedFoot(head, facing);
      assertUsedBed(await sleepWithCarriedBed([{ foot, facing }]), [foot, head], `head ${y} facing ${facing}`);
    }
    for (const y of [67, 61]) {
      const head = new Vec3(0, y, 0);
      assertPlacedAndSlept(await sleepWithCarriedBed([{ foot: bedFoot(head, facing), facing }]), `head ${y} facing ${facing}`);
    }
  }
});

test("the bot's height is read unfloored: at y 66.5, 2.5 above a free bed's head, the bed is not usable, so the carried bed is placed", async () => {
  // Stone at y 65 gives the own bed footing beside the test bed; the cells straight over the bed stay air.
  const cells: Record<string, string> = {};
  for (let x = -4; x <= 4; x += 1) for (let z = -4; z <= 4; z += 1) if (!(z === 0 && (x === -1 || x === 0))) cells[`${x},65,${z}`] = "stone";
  const { h, state } = bedPlacingBot(undefined, false, { cells });
  using _installed = h.clock.install();
  h.bot.entity.position = new Vec3(0, 66.5, 0);
  setBed(h, "white_bed", new Vec3(-1, 64, 0), { facing: "east" });
  const nav = noRouteNavigation();

  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);

  assertPlacedAndSlept({ result, state, routes: nav.routes.count }, "bot at y 66.5, free bed head at 0,64,0");
});

test("a resumed sleep walks to its own bed when the head is in reach but the foot cannot be clicked (bot 5.26 from the foot)", async () => {
  // The own placement recorded [foot, head]; a resumed sleep takes the foot first, and bed.js asks canDigBlock of it.
  const foot = new Vec3(-3, 62, -2);
  const h = sleeper({ position: { x: 0.9, y: 64, z: 0.9 }, cells: bedCells("white_bed", foot) });
  using _installed = h.clock.install();
  const own: SentBed = Object.assign(startOwnPlacement(), { item: "white_bed", carriedAtSend: 1 });
  recordPlacementSent(own, [foot, foot.offset(1, 0, 0)], h.bot.time.age);
  let routes = 0;
  const navigation = {
    navigate: async () => {
      routes += 1;
      h.bot.entity.position = new Vec3(-3.5, 62, -1.5);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;

  const result = await h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, own, noTakeBack), 60_000);

  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.equal(result.sleep?.placedBed, true);
  assert.equal(routes, 1, "one route to the own foot");
});

test("a carried bed refused inside another owner's region fails as no safe zone, and no route walks to a farther free bed", async () => {
  const { h, state } = bedPlacingBot(undefined, false);
  using _installed = h.clock.install();
  setProtectedRegionsProvider(h.bot, () => [
    { regionId: 5, dimension: "overworld", owner: "Tom", label: "Tom's yard", min: { x: -10, y: 60, z: -10 }, max: { x: 10, y: 70, z: 10 }, heldBy: "TestBot", peer: false },
  ]);
  setBed(h, "white_bed", new Vec3(20, 20, 0));
  const nav = noRouteNavigation();

  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}), 60_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.match(result.error, /^\[BED_NO_SAFE_ZONE\] /, result.error);
  assert.equal(nav.routes.count, 0, "no route walked to the far bed");
  assert.equal(state.placements, 0);
});

/** One night sleep of a bot carrying a bed, standing at `position`, with one free bed at `foot`. */
async function sleepFromAt(position: Vec3, foot: Vec3, facing: Facing): Promise<CarriedBedRun> {
  const { h, state } = bedPlacingBot(undefined, false);
  using _installed = h.clock.install();
  h.bot.entity.position = position;
  setBed(h, "white_bed", foot, { facing });
  const nav = noRouteNavigation();
  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}, undefined, undefined, noTakeBack), 60_000);
  return { h, state, result, routes: nav.routes.count };
}

test("the bot's x and z are read floored: at (0.9, 64, 0.9) a head 2 blocks off in x or z is used, and the own bed is kept for 3", async () => {
  // Unfloored, head x -2 is 2.9 away: only the floored cell reads it as 2, so these used rows are what kills a float read.
  // The own rows (head 3 off) are the far boundary; a float read also places there.
  const used: [Vec3, Facing][] = [
    [new Vec3(-2, 64, 0), "east"],
    [new Vec3(0, 64, -2), "north"],
  ];
  for (const [head, facing] of used) {
    const foot = bedFoot(head, facing);
    assertUsedBed(await sleepFromAt(new Vec3(0.9, 64, 0.9), foot, facing), [foot, head], `head ${head.toArray()} facing ${facing}, bot at 0.9`);
  }
  const own: [Vec3, Facing][] = [
    [new Vec3(3, 64, 0), "east"],
    [new Vec3(0, 64, 3), "south"],
  ];
  for (const [head, facing] of own) {
    assertPlacedAndSlept(await sleepFromAt(new Vec3(0.9, 64, 0.9), bedFoot(head, facing), facing), `head ${head.toArray()} facing ${facing}, bot at 0.9`);
  }
});

test("with no bed carried, the nearest free bed out of reach is walked to once, and the error names its cell", async () => {
  const nav = noRouteNavigation();
  const h = sleeper({ cells: { ...bedCells("white_bed", new Vec3(12, 64, 0)), ...bedCells("white_bed", new Vec3(20, 64, 0)) } });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, nav.navigation, {}), 60_000);

  assert.equal(result.status, "failed");
  assert.equal(nav.routes.count, 1);
  if (result.status === "failed") {
    assert.match(result.error, /\[BED_UNREACHABLE\] Could not navigate to bed at 12,64,0/);
    assert.match(result.error, /; the bed is 12\.0 blocks away at y 64/);
    assert.match(result.error, /call sleep again/);
  }
});

test("the bed this request placed is slept in before a free bed next to it that is in reach", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  abortAfterPlacement(h, owner, "fall reflex");
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state));
  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const placedAt = state.placedAt!;
  // A free bed in reach of the bot (which stands eight blocks east of its own bed) is loaded beside it.
  setBed(h, "white_bed", placedAt.offset(7, 0, 0), { facing: "west" });

  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(state.placements, 1);
  assert.equal(result.sleep?.placedBed, true, "the bed slept in is the one this request placed");
  assert.deepEqual(result.sleep?.bedPosition, { x: placedAt.x, y: placedAt.y, z: placedAt.z });
});
