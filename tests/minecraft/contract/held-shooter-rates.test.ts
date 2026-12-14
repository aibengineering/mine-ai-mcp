// The registry test covers 20 tps; this exercises the slower server too.
import test from "node:test";
import assert from "node:assert/strict";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame, ZERO_ARENA } from "../arena/frame.ts";
import { heldShooter, heldWitnessCases } from "./checks/held-shooter.ts";
import { fakeHarnessFor } from "./fake-harness.ts";
import { fakeContractSubject } from "./subject.ts";
import { createMeasureReader, waitForCommandReply } from "./checks/combat-data-measure.ts";
import { waitForWorldAge } from "../../../src/world/world-age.ts";

for (const ticksPerSecond of [20, 10]) {
  test(`private directed witnesses distinguish true and false at ${ticksPerSecond} tps`, async () => {
    const frame = arenaFrame({ x: 1024, z: 1536 });
    const h = fakeHarnessFor(heldShooter.fixture, frame, { ticksPerSecond });
    using _installed = h.clock.install();
    const subject = fakeContractSubject(h, frame);
    const added = listenersAddedSince(h.bot);
    const timers = h.clock.pendingGlobalTimers();
    const tag = `held_${h.bot.username}`;
    assert.deepEqual(heldWitnessCases(subject).find(item => item.label === "unbreakable_support"), {
      label: "unbreakable_support",
      yes: "if block 1025 -61 1536 bedrock",
      no: "if block 1025 -61 1536 air",
    });
    h.bot.chat(`/tag @e[type=minecraft:wither_skeleton,limit=1,sort=nearest] add ${tag}`);
    const untouched = heldWitnessCases(subject).find(item => item.label === "native_no_ai")!;
    const replies: string[] = [];
    const receive = (text: string) => { replies.push(text); };
    h.bot.on("messagestr", receive);
    try {
      h.bot.chat(`/execute ${untouched.yes} run tellraw @s {"text":"untouched"}`);
      await h.clock.settle(waitForCommandReply(h.bot, () => replies.length > 0, { observedTicks: 40, stallMs: 30_000 }), 1_000 / ticksPerSecond);
      assert.deepEqual(replies, ["untouched"]);
    } finally { h.bot.off("messagestr", receive); }
    h.bot.chat("/data merge entity @e[type=minecraft:wither_skeleton,limit=1,sort=nearest] {NoAI:0b}");
    for (const { label, yes, no } of heldWitnessCases(subject)) {
      const answers: string[] = [];
      const token = `directed_${h.bot.username}_${label}`;
      const listener = (text: string) => { if (text === token) answers.push(text); };
      h.bot.on("messagestr", listener);
      try {
        const tick = h.server.gameTime;
        const started = h.clock.now();
        h.bot.chat(`/execute ${yes} run tellraw @s ${JSON.stringify({ text: token })}`);
        await h.clock.settle(waitForCommandReply(h.bot, () => answers.length > 0, { observedTicks: 40, stallMs: 30_000 }), 1_000 / ticksPerSecond);
        assert.deepEqual(answers, [token]);
        assert.equal(h.server.gameTime - tick, 1);
        assert.equal(h.clock.now() - started, 1_000 / ticksPerSecond);
        answers.length = 0;
        const age = h.bot.time.age;
        h.bot.chat(`/execute ${no} run tellraw @s ${JSON.stringify({ text: token })}`);
        assert.equal(await h.clock.settle(waitForWorldAge(h.bot, 40, { wallMs: Infinity, stallMs: 30_000,
          until: () => answers.length > 0 }), 4_000), "moved");
        assert.deepEqual(answers, []);
        assert.equal(h.bot.time.age - age, 40);
      } finally { h.bot.off("messagestr", listener); }
      assert.equal(added("messagestr"), 0);
    }
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
    assert.equal(h.clock.pendingGlobalTimers(), timers);
  });
}

test("held shooter readback follows the server at 10 tps", async () => {
  const frame = arenaFrame(ZERO_ARENA);
  const harness = fakeHarnessFor(heldShooter.fixture, frame, { ticksPerSecond: 10 });
  using _installed = harness.clock.install();
  await heldShooter.run(fakeContractSubject(harness, frame));
});

test("held contract and default reader release listeners when the server stops", async () => {
  const frame = arenaFrame(ZERO_ARENA);
  const h = fakeHarnessFor(heldShooter.fixture, frame, { ticksPerSecond: 20 });
  using _installed = h.clock.install();
  const subject = { ...fakeContractSubject(h, frame), wait: (ms: number) => h.clock.sleep(ms) };
  const added = listenersAddedSince(h.bot);
  h.server.stop();
  const age = h.bot.time.age;
  await assert.rejects(h.clock.settle(heldShooter.run(subject), 31_000), /stalled/);
  assert.equal(h.bot.time.age, age);
  assert.equal(added("messagestr"), 0);
  await h.clock.advance(31_000);
  assert.equal(added("messagestr"), 0);
  await assert.rejects(h.clock.settle(createMeasureReader(subject).read(["run test"]), 31_000), /stalled/);
  assert.equal(h.bot.time.age, age);
  assert.equal(added("messagestr"), 0);
  await h.clock.advance(31_000);
  assert.equal(added("messagestr"), 0);
});

for (const ticksPerSecond of [20, 10]) {
  test(`silent held contract and default reader expire on server time at ${ticksPerSecond} tps`, async () => {
    const frame = arenaFrame(ZERO_ARENA);
    const h = fakeHarnessFor(heldShooter.fixture, frame, { ticksPerSecond });
    using _installed = h.clock.install();
    const subject = { ...fakeContractSubject(h, frame), wait: (ms: number) => h.clock.sleep(ms) };
    const added = listenersAddedSince(h.bot);
    h.bot.chat = () => {};
    const startAge = h.bot.time.age;
    await assert.rejects(h.clock.settle(heldShooter.run(subject), 4_500), /reply missing/);
    assert.ok(h.bot.time.age - startAge >= 40);
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
    const age = h.bot.time.age;
    await assert.rejects(h.clock.settle(createMeasureReader(subject).read(["run test"]), 4_500), /reply missing/);
    assert.ok(h.bot.time.age - age >= 40);
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(31_000);
    assert.equal(added("messagestr"), 0);
  });
}
