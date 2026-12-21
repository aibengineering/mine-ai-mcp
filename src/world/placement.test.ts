import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import {
  type FakeBotOptions,
  type FakeClock,
  type FakeServer,
  blockUpdateEventOf,
  createFakeBot,
  createFakeClock,
} from "../test-support/fake-bot/index.js";
import { listenersAddedSince } from "../test-support/fake-bot/listener-counts.js";
import { isBedBlock } from "../actions/sleep/bed-placement.js";
import { placementAt } from "../test-support/placement-request.js";
import { placeBlock, type InventoryItem, type WorldBlock } from "./placement.js";
import { SERVER_CLOCK_STOPPED_MS } from "./world-age.js";
import { watch } from "../test-support/pending.js";

/** Off every target cell: Mineflayer lists the bot's own entity in `bot.entities` (`entities.js:105`), which a placement checks. */
const STANDING = new Vec3(3.5, 64, 3.5);

/**
 * A creative-mode bot carrying one `itemName` over a stone floor (y 63), its clock driving the timers the placement
 * waits on; `options` add cells, entities, a game mode or the methods the test scripts.
 */
function placer(itemName: string, options: FakeBotOptions = {}) {
  const harness = createFakeBot({
    gameMode: "creative",
    position: STANDING,
    carried: { [itemName]: 1 },
    clock: createFakeClock({ mode: "mocked" }),
    ...options,
  });
  const item: InventoryItem = harness.bot.inventory.items()[0]!;
  return { ...harness, item };
}

/** The shift key as the 1.21.4 server reads it: `entity_action` 0 down, 1 up (`sneak.ts`). */
function shiftPackets(server: FakeServer): number[] {
  return server.packets.filter((packet) => packet.name === "entity_action").map((packet) => (packet.data as { actionId: number }).actionId);
}

/** A turn of a quarter circle at Mineflayer's 3 rad/s (11 ticks), with room. */
const QUARTER_TURN_MS = 1_000;
/** The server answers a click one slice of clock after it is written. */
const SERVER_ANSWER_MS = 50;
/** Two time packets, one a second (contract check `world-age-per-second`): the 40 ticks past a send. */
const TWO_TIME_PACKETS_MS = 2_000;

test("placement settles the last item before another caller can select the emptied stack", async () => {
  const target = new Vec3(0, 64, 0);
  const { bot, clock, world, inventory, item } = placer("cobblestone", {
    gameMode: "survival",
    overrides: {
      _placeBlockWithOptions: async () => {
        world.setCell(target, "cobblestone");
        clock.after(30, () => inventory.updateSlot(36, null as never));
      },
    },
  });
  using _timers = clock.install();
  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target)), 100);
  assert.equal(result.kind, "placed");
  assert.equal(bot.inventory.count(item.type, null), 0);
});

/** A survival bot with a spruce slab, a bottom slab standing in the target cell; the merge request from the floor's top face. */
function slabMerge(ticksPerSecond: number) {
  const target = new Vec3(1, 64, 0);
  const setup = placer("spruce_slab", {
    gameMode: "survival",
    server: { ticksPerSecond },
    cells: { "1,64,0": { name: "spruce_slab", properties: { type: "bottom", waterlogged: false } } },
  });
  const request = placementAt(setup.bot, setup.item, target, { merges: true, matches: (block: WorldBlock) => block.getProperties().type === "double" });
  return { ...setup, target, request };
}

test("a slab merge ends as the server answers it, without Mineflayer's 5 s wait, at 20 and 10 tps", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const { bot, clock, server, world, target, request } = slabMerge(ticksPerSecond);
    let answeredAt: number | undefined;
    bot.on(blockUpdateEventOf(target) as "blockUpdate:(x, y, z)", () => void (answeredAt ??= server.gameTime));
    using _timers = clock.install();
    const startMs = clock.now();
    const result = await clock.settle(placeBlock(bot, request), 10_000);
    assert.equal(result.kind, "placed", `${ticksPerSecond} tps: ${JSON.stringify(result)}`);
    assert.equal(world.blockAt(target)!.getProperties().type, "double");
    assert.ok(server.gameTime - answeredAt! <= 2, `${ticksPerSecond} tps: ended ${server.gameTime - answeredAt!} ticks after the answer`);
    assert.ok(clock.now() - startMs < 1_000, `${ticksPerSecond} tps: ${clock.now() - startMs} ms`);
    assert.deepEqual(shiftPackets(server), [0, 1]);
  }
});

test("a slab merge on a stopped server fails at the stall bound and leaves no listener or timer", async () => {
  const { bot, clock, server, world, target, request } = slabMerge(20);
  server.stop();
  const added = listenersAddedSince(bot);
  using _timers = clock.install();
  const startMs = clock.now();
  const result = await clock.settle(placeBlock(bot, request), 30_000);
  assert.ok(result.kind === "failed" && /clock stood still/.test(result.error) && !result.error.includes("within timeout"), JSON.stringify(result));
  assert.ok(clock.now() - startMs >= SERVER_CLOCK_STOPPED_MS);
  assert.equal(world.blockAt(target)!.getProperties().type, "bottom");
  assert.deepEqual([added(blockUpdateEventOf(target)), clock.pendingGlobalTimers()], [0, 0]);
});

test("a placement that is no merge goes through Mineflayer's own placement, also into a cell already holding the block", async () => {
  const target = new Vec3(1, 64, 0);
  const { bot, clock, item } = placer("cobblestone", { gameMode: "survival", cells: { "1,64,0": "cobblestone" } });
  const placing = bot as unknown as { _placeBlockWithOptions: (...args: unknown[]) => Promise<void> };
  const original = placing._placeBlockWithOptions;
  let calls = 0;
  placing._placeBlockWithOptions = (...args) => {
    calls += 1;
    return original(...args);
  };
  using _timers = clock.install();
  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target)), 10_000);
  assert.deepEqual([calls, result.kind], [1, "failed"]);
});

test("places an oriented block while sneaking and always releases sneak", async () => {
  const target = new Vec3(1, 64, 0);
  const { bot, clock, server, item } = placer("red_bed");
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target, { matches: (block: WorldBlock) => isBedBlock(bot, block.name), lookDirection: new Vec3(1, 0, 0) })), QUARTER_TURN_MS);

  assert.equal(result.kind, "placed");
  // `forceLook: "ignore"` leaves the look where `look` turned it, and `swingArm: "right"` is the arm_animation of hand 0.
  assert.equal(bot.entity.yaw, -Math.PI / 2);
  assert.equal(bot.entity.pitch, 0);
  assert.deepEqual(server.packets.filter((packet) => packet.name === "arm_animation").map((packet) => packet.data), [{ hand: 0 }]);
  assert.deepEqual(shiftPackets(server), [0, 1]);
});

test("ordinary placement requests immediate native face aiming", async () => {
  const target = new Vec3(1, 64, 0);
  const face = new Vec3(0, 1, 0);
  let looks = 0;
  const { bot, clock, server, item } = placer("cobblestone", {
    overrides: {
      lookAt: async (point: Vec3, force?: boolean) => {
        looks += 1;
        assert.deepEqual(point, new Vec3(1.5, 64, 0.5));
        assert.equal(force, true);
      },
      placeBlock: async () => {
        throw new Error("Default native placement waits for a smooth turn");
      },
    },
  });
  using _timers = clock.install();
  const support = bot.blockAt(target.offset(0, -1, 0))!;
  const result = await clock.settle(placeBlock(bot, { ...placementAt(bot, item, target), support, face }), SERVER_ANSWER_MS);
  assert.equal(result.kind, "placed");
  assert.equal(bot.inventory.count(item.type, null), 1, "creative placement does not wait for consumption");
  // The click names the support and the face; `forceLook: "ignore"` keeps Mineflayer from aiming again (the one look is placement's).
  const click = server.packets.find((packet) => packet.name === "block_place")!.data as { location: Vec3; direction: number };
  assert.deepEqual([click.location, click.direction], [support.position, 1]);
  assert.equal(looks, 1);
  assert.deepEqual(shiftPackets(server), [0, 1]);
});

for (const entersDuringAim of [false, true]) {
  test(`full-cube placement refuses an observed body ${entersDuringAim ? "entering during aim" : "already in the cell"}`, async () => {
    const target = new Vec3(0, 64, 0);
    let equips = 0;
    const { bot, clock, server, item } = placer("cobblestone", {
      entities: { 9: { name: "wither_skeleton", position: new Vec3(0.5, 64, entersDuringAim ? 3 : 0.5) } },
      overrides: {
        equip: async () => {
          equips++;
        },
        lookAt: async () => {
          bot.entities[9]!.position.z = 0.5;
        },
      },
    });
    using _timers = clock.install();
    const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target, { matches: () => true })), 0);
    assert.equal(result.kind, "failed");
    if (result.kind === "failed") assert.match(result.error, /\(0, 64, 0\).*wither_skeleton #9/);
    assert.equal(server.packets.filter((packet) => packet.name === "block_place").length, 0);
    assert.equal(equips, entersDuringAim ? 1 : 0);
  });
}

test("a player standing in the cell is named by username, with a request to step out, not an entity id", async () => {
  const target = new Vec3(0, 64, 0);
  const { bot, clock, item } = placer("cobblestone", {
    entities: { 305: { name: "player", username: "Tester", position: new Vec3(0.5, 64, 0.5) } },
    players: { Tester: { gamemode: 0 } },
  });
  using _timers = clock.install();
  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target, { matches: () => true })), 0);
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") {
    assert.match(result.error, /overlaps player Tester/u);
    assert.match(result.error, /ask Tester to step out/u);
    assert.doesNotMatch(result.error, /#305/u);
  }
});

test("does not accept half of a multi-block placement", async () => {
  const foot = new Vec3(1, 64, 0);
  const head = new Vec3(2, 64, 0);
  // A server that puts the foot and never the head (the fake puts a bed whole, `fake-bot-placement.ts`): scripted.
  const harness = placer("red_bed", { overrides: { _placeBlockWithOptions: async () => harness.world.setCell(foot, "red_bed") } });
  const { bot, clock, item } = harness;
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, {
      ...placementAt(bot, item, foot),
      expectedCells: [foot, head],
      matches: (block: WorldBlock) => isBedBlock(bot, block.name),
      lookDirection: new Vec3(1, 0, 0),
    }), QUARTER_TURN_MS + TWO_TIME_PACKETS_MS);

  assert.equal(result.kind, "failed");
});

test("waits for every cell of a multi-block placement", async () => {
  const foot = new Vec3(1, 64, 0);
  const head = new Vec3(2, 64, 0);
  // The server puts the foot; its head half is a moment behind (the fake puts a bed whole, at once): scripted.
  const harness = placer("red_bed", {
    overrides: {
      _placeBlockWithOptions: async () => {
        harness.world.setCell(foot, "red_bed");
        harness.clock.after(40, () => harness.world.setCell(head, "red_bed"));
      },
    },
  });
  const { bot, clock, item } = harness;
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, {
      ...placementAt(bot, item, foot),
      expectedCells: [foot, head],
      matches: (block: WorldBlock) => isBedBlock(bot, block.name),
      lookDirection: new Vec3(1, 0, 0),
    }), QUARTER_TURN_MS);

  assert.equal(result.kind, "placed");
});

test("a placement whose reach no longer holds once the turn is done sends nothing and never presses the shift key", async () => {
  // A bot hanging on a ladder without sneaking slides while the turn takes its ticks (prismarine-physics `ladderMaxSpeed`):
  // the caller judged the reach before the awaits, so it is asked again at the instant of the send (live 2026-11-16, saltbox roof).
  let clicks = 0;
  const { bot, clock, server, item } = placer("red_bed", {
    overrides: {
      _placeBlockWithOptions: async () => {
        clicks += 1;
      },
    },
  });
  using _timers = clock.install();
  const yawsWhenAsked: number[] = [];
  const direction = new Vec3(1, 0, 0);

  const result = await clock.settle(
    placeBlock(bot, {
      ...placementAt(bot, item, new Vec3(0, 64, 0)),
      lookDirection: direction,
      stillInReach: () => {
        yawsWhenAsked.push(bot.entity.yaw);
        return false;
      },
    }),
    QUARTER_TURN_MS,
  );

  assert.equal(result.kind, "failed");
  assert.equal(result.kind === "failed" ? result.cause : null, "moved");
  assert.equal(clicks, 0, "no packet is sent");
  assert.ok(!shiftPackets(server).includes(0), "the shift key is not pressed for a placement that is not made");
  assert.deepEqual(yawsWhenAsked, [Math.atan2(-direction.x, -direction.z)], "asked once, after the turn");
});

test("a placement whose reach still holds at the send is made as before", async () => {
  const { bot, clock, item } = placer("red_bed", { overrides: { _placeBlockWithOptions: async () => undefined } });
  using _timers = clock.install();
  let asked = 0;

  const outcome = placeBlock(bot, {
    ...placementAt(bot, item, new Vec3(0, 64, 0)),
    matches: () => true,
    stillInReach: () => {
      asked += 1;
      return true;
    },
  });
  const result = await clock.settle(outcome, SERVER_ANSWER_MS);

  assert.equal(result.kind, "placed");
  assert.equal(asked, 1);
});

test("releases sneak when Mineflayer rejects placement", async () => {
  const { bot, clock, server, item } = placer("red_bed", {
    overrides: {
      _placeBlockWithOptions: async () => {
        throw new Error("rejected");
      },
    },
  });
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, { ...placementAt(bot, item, new Vec3(0, 64, 0)), lookDirection: new Vec3(1, 0, 0) }), QUARTER_TURN_MS);

  assert.deepEqual(result, { kind: "failed", error: "rejected" });
  assert.deepEqual(shiftPackets(server), [0, 1]);
});

test("uses the 1.21.4 sneaking action before placement against an interactive support", async () => {
  const target = new Vec3(0, 64, 0);
  // Mineflayer's own placement on the fake: the look at the face, `block_place`, the server's block update.
  const { bot, clock, server, item } = placer("furnace", { version: "1.21.4", cells: { "0,63,0": "crafting_table" } });
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target)), QUARTER_TURN_MS);

  assert.equal(result.kind, "placed");
  const protocol = server.packets
    .filter((packet) => packet.name === "entity_action" || packet.name === "block_place")
    .map((packet) => (packet.name === "entity_action" ? `entity_action:${(packet.data as { actionId: number }).actionId}` : "place"));
  assert.deepEqual(protocol, ["entity_action:0", "place", "entity_action:1"]);
});

test("accepts a physically observed placement after Mineflayer's block-update timeout", async () => {
  const target = new Vec3(0, 64, 0);
  const { bot, clock, world, item } = placer("furnace", {
    overrides: {
      _placeBlockWithOptions: async () => {
        world.setCell(target, "furnace");
        throw new Error("Event blockUpdate:(0, 64, 0) did not fire within timeout of 5000ms");
      },
    },
  });
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target)), 0);

  assert.equal(result.kind, "placed");
});

test("preserves a block-update timeout with post-timeout world evidence", async () => {
  const target = new Vec3(0, 64, 0);
  const { bot, clock, item } = placer("furnace", {
    overrides: {
      _placeBlockWithOptions: async () => {
        throw new Error("Event blockUpdate:(0, 64, 0) did not fire within timeout of 5000ms");
      },
    },
  });
  using _timers = clock.install();
  const sentAt = bot.time.age;

  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target)), TWO_TIME_PACKETS_MS);

  assert.deepEqual(result, {
    kind: "failed",
    error:
      "Event blockUpdate:(0, 64, 0) did not fire within timeout of 5000ms; " +
      "the server moved 40 ticks past it and (0, 64, 0)=air.",
  });
  assert.equal(bot.time.age, sentAt + 40, "the wait ended on the server answer: two time packets");
});

/** What the test's server does with a survival placement: show the block, send the slot update, on its clock. */
interface PlacementAnswer {
  readonly appear: () => void;
  readonly consume: () => void;
  readonly clock: FakeClock;
}

/** A survival bot placing its one cobblestone at `target`, the placement answered by `answer`. */
function survivalPlacer(target: Vec3, answer: (scene: PlacementAnswer) => Promise<void>) {
  const harness = placer("cobblestone", {
    gameMode: "survival",
    overrides: {
      _placeBlockWithOptions: () =>
        answer({
          appear: () => harness.world.setCell(target, "cobblestone"),
          consume: () => harness.inventory.updateSlot(36, null as never),
          clock: harness.clock,
        }),
    },
  });
  return { ...harness, placement: placementAt(harness.bot, harness.item, target) };
}

for (const { delayMs, maxMs } of [{ delayMs: 30, maxMs: 100 }, { delayMs: 600, maxMs: 700 }]) {
  test(`placement settles its last item after a ${delayMs} ms slot delay before returning`, async () => {
    const target = new Vec3(0, 64, 0);
    const { bot, clock, placement, item } = survivalPlacer(target, async (scene) => {
      scene.appear();
      scene.clock.after(delayMs, scene.consume);
    });
    using _timers = clock.install();

    const result = await clock.settle(placeBlock(bot, placement), maxMs);

    assert.equal(result.kind, "placed");
    assert.equal(bot.inventory.count(item.type, null), 0);
  });
}

test("a block that appears after mineflayer's timeout but before the world age moved 40 ticks is placed", async () => {
  const target = new Vec3(0, 64, 0);
  const { bot, clock, server, world, item } = placer("cobblestone", {
    overrides: {
      _placeBlockWithOptions: async () => {
        throw new Error("Event blockUpdate:(0, 64, 0) did not fire within timeout of 5000ms");
      },
    },
  });
  using _timers = clock.install();
  // The block lands with the first time packet after the send: 20 ticks, half the answer wait.
  server.onTimePacket(() => world.setCell(target, "cobblestone"));

  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target)), 1_050);

  assert.equal(result.kind, "placed");
});

for (const [rate, delayMs] of [[5, 7_000], [10, 3_500]] as const) test(`placement answered at ${delayMs} ms at ${rate} tps is placed`, async () => {
  const target = new Vec3(0, 64, 0);
  const { bot, clock, world, item } = placer("cobblestone", {
    server: { ticksPerSecond: rate },
    overrides: { _placeBlockWithOptions: async () => {} },
  });
  using _timers = clock.install();
  const age = bot.time.age;
  clock.after(delayMs, () => world.setCell(target, "cobblestone"));

  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target)), delayMs);

  assert.equal(result.kind, "placed");
  assert.equal(bot.time.age - age, 20);
});

for (const stopped of [false, true]) {
  test(`placement with stopped physics waits for ${stopped ? "20 s of still age" : "40 ticks of world age"}`, async () => {
    const target = new Vec3(0, 64, 0);
    const { bot, clock, server, item } = placer("cobblestone", { overrides: { _placeBlockWithOptions: async () => {} } });
    using _timers = clock.install();
    bot.physicsEnabled = false;
    if (stopped) server.stop();
    const placing = placeBlock(bot, placementAt(bot, item, target));
    const pending = watch(placing);

    await clock.advance((stopped ? 20_000 : TWO_TIME_PACKETS_MS) - 50);
    assert.equal(pending.over, false, "the answer bound has not elapsed");
    const outcome = await clock.settle(placing, 50);

    assert.equal(outcome.kind, "failed");
    if (outcome.kind === "failed") {
      if (stopped) assert.match(outcome.error, /clock stood still for 20000 ms/u);
      else assert.equal(outcome.error, "The expected block did not appear after placement: the server moved 40 ticks past it and (0, 64, 0)=air.");
    }
  });
}

test("a block that appeared but whose consumption never shows fails once the server answered", async () => {
  const target = new Vec3(0, 64, 0);
  const { bot, clock, placement } = survivalPlacer(target, async (scene) => scene.appear());
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, placement), TWO_TIME_PACKETS_MS);

  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.match(result.error, /consumption of cobblestone was not observed \(inventory 1 → 1\)/u);
});

test("onSent fires once, after the equip and look, right before the placement packet", async () => {
  const target = new Vec3(0, 64, 0);
  const calls: string[] = [];
  const { bot, clock, server, item } = placer("cobblestone", {
    overrides: {
      equip: async () => void calls.push("equip"),
      lookAt: async () => void calls.push("look"),
    },
  });
  using _timers = clock.install();
  server.onPacket("block_place", () => void calls.push("packet"));

  await clock.settle(placeBlock(bot, placementAt(bot, item, target, { onSent: () => calls.push("sent") })), SERVER_ANSWER_MS);

  assert.deepEqual(calls, ["equip", "look", "sent", "packet"]);
});

test("onSent does not fire when the look throws", async () => {
  const target = new Vec3(0, 64, 0);
  let sent = 0;
  const { bot, clock, item } = placer("cobblestone", {
    overrides: {
      lookAt: async () => {
        throw new Error("no look");
      },
    },
  });
  using _timers = clock.install();

  const result = await clock.settle(placeBlock(bot, placementAt(bot, item, target, { onSent: () => void (sent += 1) })), 0);

  assert.equal(result.kind, "failed");
  assert.equal(sent, 0);
});

test("onSent does not fire when the signal aborts before the send", async () => {
  const target = new Vec3(0, 64, 0);
  const controller = new AbortController();
  let sent = 0;
  const { bot, clock, item } = placer("cobblestone", { overrides: { lookAt: async () => controller.abort(new Error("cut")) } });
  using _timers = clock.install();

  await assert.rejects(
    clock.settle(placeBlock(bot, placementAt(bot, item, target, { signal: controller.signal, onSent: () => void (sent += 1) })), 0),
    /cut/u,
  );
  assert.equal(sent, 0);
});
