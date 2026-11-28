import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "./testing.ts";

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
