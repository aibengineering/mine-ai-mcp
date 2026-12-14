/** The bed a sleep request placed itself, across its attempts. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createFakeClock } from "../../test-support/fake-bot/index.js";
import { sleepOutcomes } from "./contract.js";
import { executeSleep } from "./sleep.js";
import { ownBedAt } from "./own-beds.js";
import { HEAD_OFFSETS, bedCells, fakeNavigation, noTakeBack, setBed, sleeper } from "./sleep-fixtures.test.js";
import { abortAfterPlacement, bedPlacingBot, sleepAttempts, walkToPlacedBed } from "./sleep-placing-fixtures.test.js";

test("places a carried bed and sleeps in it when no bed is around", async () => {
  const { h } = bedPlacingBot(undefined, false);
  using _installed = h.clock.install();

  const result = await h.clock.settle(executeSleep(h.bot, fakeNavigation, {}, undefined, undefined, noTakeBack), 60_000);

  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.placedBed, true);
  assert.equal(result.sleep?.morning, true);
  assert.notEqual(ownBedAt(h.bot, result.sleep!.bedPosition!, "cyan_bed"), null, "the placed bed is remembered by its cell");
  assert.match(result.sleep?.warning ?? "", /^No bed remains in inventory; the cyan_bed at -?\d+,\d+,-?\d+ stays where it is\.$/);
});

test("a sleep cut off on the way to the bed it placed sleeps in that bed next time, without placing another", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state, owner));

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(state.placements, 1);
  assert.equal(result.sleep?.placedBed, true);
  assert.equal(result.sleep?.morning, true);
});

test("a bed placed just before the abort is found again by the next attempt, not replaced from an empty inventory", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  const placed = abortAfterPlacement(h, owner, "fall reflex");
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state));

  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(placed.placeCalls, 1);
  assert.equal(result.status, "succeeded");
  assert.equal(result.sleep?.placedBed, true);
  assert.notEqual(ownBedAt(h.bot, state.placedAt!, "cyan_bed"), null, "the bed placed before the abort is remembered");
});

test("a bed that was taken between attempts is reported missing, and no second bed is placed", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install(); // the placement was sent a moment ago: "gone" is the answer once the world age moved 40 ticks
  const owner = new AbortController();
  const navigation = walkToPlacedBed(h, state, owner);
  const attempt = sleepAttempts(h, navigation);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  for (const cell of [state.placedAt!, state.placedAt!.plus(HEAD_OFFSETS[state.facing])]) h.world.setCell(cell, "air");
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "failed");
  assert.equal(state.placements, 1);
  if (result.status === "failed") assert.equal(result.error, sleepOutcomes.noBedFound);
});

test("a second call after a sleep that finished returns its success without sleeping again", async () => {
  const h = sleeper({ server: { timeOfDay: 15_000 }, cells: bedCells("red_bed", new Vec3(2, 64, 0)) });
  using _installed = h.clock.install();
  let sleeps = 0;
  const sleep = h.bot.sleep;
  h.bot.sleep = async (...args: Parameters<typeof sleep>) => { sleeps += 1; await sleep(...args); };
  const attempt = sleepAttempts(h, fakeNavigation);

  const first = await attempt();
  const second = await attempt();

  assert.equal(first.status, "succeeded");
  assert.deepEqual(second, first);
  assert.equal(sleeps, 1);
});

test("a bed another player now occupies is not ours: the free bed found instead is not reported as placed", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  let walksTo: Vec3 | null = null; // where a route ends; the first route is the one the reflex aborts
  let routes = 0;
  const navigation = {
    navigate: async () => {
      routes += 1;
      if (routes === 1) { owner.abort(new Error("hunger reflex")); throw owner.signal.reason; }
      h.bot.entity.position = walksTo!.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const attempt = sleepAttempts(h, navigation);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  // Our bed is taken by someone else; another free bed stands nearby.
  setBed(h, "cyan_bed", state.placedAt!, { facing: state.facing, occupied: true });
  const otherBed = state.placedAt!.offset(4, 0, 0);
  // Its head lies away from the bot (which stands east of both beds), so the scan meets the foot first: the position asserted below.
  setBed(h, "cyan_bed", otherBed, { facing: "west" });
  walksTo = otherBed;
  const result = await attempt(new AbortController().signal);

  assert.equal(state.placements, 1);
  assert.deepEqual(result.sleep?.bedPosition, { x: otherBed.x, y: otherBed.y, z: otherBed.z });
  assert.equal(result.sleep?.placedBed, false, "the bed slept in is not the one this request put down");
});

test("a bed a reflex set down in the footprint before the send is not ours", async () => {
  // Where the request's bed would go: learned from a complete run on an identical world.
  const dry = bedPlacingBot();
  {
    using _dryInstalled = dry.h.clock.install();
    await dry.h.clock.settle(executeSleep(dry.h.bot, walkToPlacedBed(dry.h, dry.state), {}, undefined, undefined, noTakeBack), 60_000);
  }
  const footprint = dry.state.placedAt!;
  const footprintFacing = dry.state.facing;

  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  h.bot.look = async () => {
    owner.abort(new Error("hunger reflex")); // during the look: nothing was sent
    owner.signal.throwIfAborted();
  };
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state));
  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  assert.equal(state.placements, 0);

  // The reflex sets a bed down in that very footprint (the world now shows one), and the resume goes to sleep.
  state.placedAt = footprint;
  setBed(h, "cyan_bed", footprint, { facing: footprintFacing });
  h.bot.look = async () => undefined;
  const result = await attempt(new AbortController().signal);

  assert.equal(state.placements, 0, "the free bed found is used; this request placed none");
  assert.equal(result.sleep?.placedBed, false, "the reflex's bed is not reported as the one this request put down");
  assert.equal(ownBedAt(h.bot, footprint, "cyan_bed"), null, "the reflex's bed is not remembered as ours");
});

test("the bed this request placed, in a chunk that is no longer loaded, fails naming the cell and places no second bed", async () => {
  const { h, state } = bedPlacingBot();
  using _installed = h.clock.install();
  const owner = new AbortController();
  const attempt = sleepAttempts(h, walkToPlacedBed(h, state, owner));
  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const placedAt = state.placedAt!;
  for (const cell of [placedAt, placedAt.plus(HEAD_OFFSETS[state.facing])]) h.world.setCell(cell, "void");

  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "failed");
  if (result.status === "failed") assert.match(result.error, /BED_NOT_LOADED.*go back near it/su);
  assert.equal(state.placements, 1);
});

test("two sleep requests on two bots keep their own beds", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const requests = [bedPlacingBot(clock), bedPlacingBot(clock)];
  const owners = requests.map(() => new AbortController());
  const attempts = requests.map(({ h, state }, index) => sleepAttempts(h, walkToPlacedBed(h, state, owners[index])));
  await Promise.all(attempts.map((attempt, index) => assert.rejects(attempt(owners[index]!.signal), /hunger reflex/)));

  const results = await Promise.all(attempts.map((attempt) => attempt(new AbortController().signal)));

  assert.deepEqual(results.map((result) => result.status), ["succeeded", "succeeded"]);
  assert.deepEqual(requests.map(({ state }) => state.placements), [1, 1]);
  assert.deepEqual(results.map((result) => result.sleep?.placedBed), [true, true]);
});
