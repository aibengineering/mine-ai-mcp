import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { parseSleepRequest, sleepOutcomes } from "./contract.js";
import { formatSleepResult } from "./sleep-format.js";
import { executeSleep } from "./sleep.js";
import { DAY, bedCells, fakeNavigation, sleeper } from "./sleep-fixtures.test.js";
import { blockUses } from "./sleep-placing-fixtures.test.js";

test("finds the bed in the diagonal section missed during the run 12 underground return", async () => {
  const bedPos = new Vec3(80, 66, 135);
  const h = sleeper({ position: { x: 71.51, y: 38, z: 144.49 }, cells: bedCells("white_bed", bedPos) });
  using _installed = h.clock.install();
  const navigation = {
    ...fakeNavigation,
    navigate: async () => {
      h.bot.entity.position = bedPos.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as NavigationRuntime;

  const result = await h.clock.settle(executeSleep(h.bot, navigation, {}), 60_000);
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  assert.deepEqual(result.sleep?.bedPosition, { x: 80, y: 66, z: 135 });
});

test("parses sleep requests with zero arguments and rejects unknown keys", () => {
  assert.deepEqual(parseSleepRequest({}), {});
  assert.deepEqual(parseSleepRequest(undefined), {});
  assert.throws(() => parseSleepRequest({ unexpected: 123 }));
});

test("refuses to sleep in the Nether or the End to avoid explosions", async () => {
  const h = sleeper({ dimension: "the_nether" });
  using _installed = h.clock.install();
  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 1_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.dimensionUnsafe);
  }
});

test("refuses if no bed is nearby and none is in inventory, advising wool and wood", async () => {
  const h = sleeper();
  using _installed = h.clock.install();
  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.noBedFound);
  }
});

test("skips occupied beds and chooses an unoccupied one", async () => {
  // The taken bed lies west of the free one, so the nearest-first scan meets its halves, then the free bed's foot at 3,64,0.
  const h = sleeper({
    server: { timeOfDay: 15_000 },
    cells: { ...bedCells("red_bed", new Vec3(2, 64, 0), { facing: "west", occupied: true }), ...bedCells("blue_bed", new Vec3(3, 64, 0)) },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 60_000);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.sleep?.bedPosition, { x: 3, y: 64, z: 0 });
  assert.equal(result.sleep?.morning, true);
});

test("sets respawn point during daytime when night sleep is unavailable", async () => {
  const bedPos = new Vec3(2, 64, 0);
  const h = sleeper({ server: { timeOfDay: DAY }, cells: bedCells("white_bed", bedPos) });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "succeeded");
  assert.equal(blockUses(h), 1, "the bed was used: the server's block_place");
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.morning, false);
  assert.equal(result.sleep?.asleep, false);
  assert.equal(result.sleep?.timeOfDay, 6000);
  assert.equal(result.sleep?.ticksUntilNight, 6542);
  assert.equal(result.sleep?.minutesUntilNight, 6542 / 20 / 60);
  assert.equal(result.sleep?.observation, sleepOutcomes.daytimeRespawnSet(6000));
  assert.equal(result.sleep?.warning, "No bed remains in inventory; the white_bed at 2,64,0 stays where it is.");
  const markdown = formatSleepResult(result);
  assert.match(markdown, /Respawn point set at the bed/);
  assert.match(markdown, /Respawn set: true/);
  assert.match(markdown, /Ticks until night: 6542/);
  assert.match(markdown, /Time until night at 20 ticks\/second: 5\.45 minutes/);
  assert.match(markdown, /Bed: `2, 64, 0`/);
  assert.match(markdown, /Bed reminder/);
  assert.doesNotMatch(markdown, /collect_block/, "the reminder names no collect_block request: the take-back is the action's own");
});

test("does not warn when another bed remains in inventory", async () => {
  const h = sleeper({ server: { timeOfDay: DAY }, carried: { cyan_bed: 1 }, cells: bedCells("white_bed", new Vec3(1, 64, 0)) });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.warning, undefined);
  assert.doesNotMatch(formatSleepResult(result), /Bed reminder/);
});

test("does not claim a daytime respawn point when activation is rejected", async () => {
  const h = sleeper({
    server: { timeOfDay: DAY },
    cells: bedCells("white_bed", new Vec3(2, 64, 0)),
    overrides: { activateBlock: async () => { throw new Error("server refused interaction"); } },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  assert.equal(result.sleep?.respawnSet, false);
  if (result.status === "failed") {
    assert.equal(result.error, sleepOutcomes.respawnRejected("server refused interaction"));
  }
});

test("sleeps through the night and wakes up in the morning", async () => {
  const h = sleeper({
    server: { timeOfDay: 15_000 },
    // Bob is awake, so the server keeps the night: the morning comes by an operator's time set at the test's tick.
    // Camera watches in spectator mode: it sleeps nowhere, so it is in neither the answer nor the report.
    players: { Alice: { sleeping: true }, Bob: { sleeping: false }, Carol: {}, Camera: { gamemode: 3 } },
    cells: bedCells("red_bed", new Vec3(2, 64, 0)),
  });
  using _installed = h.clock.install();

  const execution = executeSleep(h.bot, fakeNavigation, {});
  await h.clock.advance(2_000);
  assert.equal(h.bot.isSleeping, true);
  h.server.setDayTime(24_000);
  const result = await h.clock.settle(execution, 30_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.morning, true);
  assert.equal(result.sleep?.timeOfDay, 0);
  assert.equal(result.sleep?.respawnSet, true);
  assert.equal(result.sleep?.observation, sleepOutcomes.sleptMorning);
  assert.deepEqual(result.sleep?.otherPlayers, [
    { username: "Alice", sleepState: "sleeping" },
    { username: "Bob", sleepState: "awake" },
    { username: "Carol", sleepState: "unknown" },
  ]);
  const markdown = formatSleepResult(result);
  assert.match(markdown, /Alice: sleeping/);
  assert.match(markdown, /Bob: awake/);
  assert.match(markdown, /Carol: sleep state unknown/);
  assert.doesNotMatch(markdown, /Camera/);
});

test("reports an observed nearby hostile instead of Mineflayer's generic sleep timeout", async () => {
  const h = sleeper({
    cells: bedCells("white_bed", new Vec3(2, 64, 0)),
    entities: { 17: { name: "zombie", position: new Vec3(4.5, 64, 1) } },
  });
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}), 10_000);

  assert.equal(result.status, "failed");
  assert.equal(blockUses(h), 0, "no sleep was tried");
  if (result.status === "failed") {
    assert.match(result.error, /^\[BED_HOSTILES_NEARBY\]/);
    assert.match(result.error, /zombie \(2\.69 blocks\)/);
    assert.equal(result.sleep?.nearbyHostiles?.[0]?.name, "zombie");
  }
  assert.match(formatSleepResult(result), /Nearby hostile mobs/);
  assert.match(formatSleepResult(result), /`4, 64, 1`/);
});
