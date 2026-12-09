import assert from "node:assert/strict";
import test from "node:test";
import { listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeHarnessFor } from "../fake-harness.ts";
import { fakeContractSubject } from "../subject.ts";
import { playerHitsSeen } from "./player-hits-seen.ts";

/** The check on a fresh fake, with a count of the listeners it has left on the two events it times a swing's answers by. */
function checkOnFake() {
  const harness = fakeHarnessFor(playerHitsSeen.fixture, arenaFrame(ZERO_ARENA));
  const addedToBot = listenersAddedSince(harness.bot);
  const addedToClient = listenersAddedSince(harness.bot._client);
  return {
    harness,
    run: () => playerHitsSeen.run(fakeContractSubject(harness, arenaFrame(ZERO_ARENA))),
    left: () => ({ entityUpdate: addedToBot("entityUpdate"), damage_event: addedToClient("damage_event") }),
  };
}

test("player-hits-seen leaves none of its listeners on the bot once it holds", async () => {
  const check = checkOnFake();
  using _installed = check.harness.clock.install();
  await check.run();
  assert.deepEqual(check.left(), { entityUpdate: 0, damage_event: 0 });
});

test("player-hits-seen names the swing whose damage_event never came when the server answers the swing with nothing, and leaves no listener", async () => {
  const check = checkOnFake();
  using _installed = check.harness.clock.install();
  check.harness.bot.attack = () => undefined;
  await assert.rejects(check.run(), /no damage_event for the other after the swing/);
  assert.deepEqual(check.left(), { entityUpdate: 0, damage_event: 0 });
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
