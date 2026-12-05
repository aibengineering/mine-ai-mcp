import assert from "node:assert/strict";
import test from "node:test";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { playerHitsSeen } from "./player-hits-seen.ts";

test("player-hits-seen names the swing whose damage_event never came when the server answers the swing with nothing", async () => {
  const harness = fakeHarnessFor(playerHitsSeen.fixture, arenaFrame(ZERO_ARENA));
  using _installed = harness.clock.install();
  harness.bot.attack = () => undefined;
  await assert.rejects(playerHitsSeen.run(fakeContractSubject(harness, arenaFrame(ZERO_ARENA))), /no damage_event for the other after the swing/);
});

test("player-hits-seen leaves no damage listener on the bot's client when the other fails to join", async () => {
  const harness = fakeHarnessFor(playerHitsSeen.fixture, arenaFrame(ZERO_ARENA));
  using _installed = harness.clock.install();
  const subject = fakeContractSubject(harness, arenaFrame(ZERO_ARENA));
  const client = harness.bot._client as unknown as { listenerCount(event: string): number };
  const failingJoin = { ...subject, joinPlayer: async () => Promise.reject(new Error("join refused")) };
  await assert.rejects(playerHitsSeen.run(failingJoin), /join refused/);
  assert.equal(client.listenerCount("damage_event"), 0);
});
