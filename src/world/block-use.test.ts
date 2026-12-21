// Using a block by hand to change its state, against the fake server's answers (contract check `door-hinge-and-use`).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeCell } from "../test-support/fake-bot/index.js";
import { protectedRegion } from "../test-support/protected-region.js";
import { useBlockForState } from "./block-use.js";
import type { WorldBlock } from "./placement.js";
import { setProtectedRegionsProvider } from "./protected-regions.js";
import { SERVER_CLOCK_STOPPED_MS } from "./world-age.js";

const AT = new Vec3(2, 64, 0);

function trapdoor(name = "oak_trapdoor", open = false): FakeCell {
  return { name, properties: { facing: "north", half: "bottom", open, powered: false, waterlogged: false } };
}

const isOpen = (block: WorldBlock) => block.getProperties().open === true;

/** A bot on the stone floor, the tested block two east of it, and the uses the server read with the sneak control at each. */
function useWorld(cell: FakeCell, options: { ticksPerSecond?: number; carried?: Record<string, number>; opensByHand?: (name: string) => boolean } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    clock,
    server: { ticksPerSecond: options.ticksPerSecond ?? 20 },
    position: new Vec3(0.5, 64, 0.5),
    cells: { "2,64,0": cell },
    carried: options.carried ?? {},
    opensByHand: options.opensByHand ?? ((name) => name !== "iron_trapdoor"),
  });
  const uses: { sneaking: boolean; gameTime: number; data: Record<string, unknown> }[] = [];
  harness.server.onPacket("block_place", (data) => {
    uses.push({ sneaking: harness.bot.getControlState("sneak"), gameTime: harness.server.gameTime, data: data as Record<string, unknown> });
  });
  const block = () => harness.bot.blockAt(AT)!;
  return { ...harness, clock, uses, block };
}

test("a use opens a closed trapdoor, ending as the server answers it, with the empty-hand click and no sneak, at 20 and 10 tps", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const world = useWorld(trapdoor(), { ticksPerSecond });
    using _timers = world.clock.install();
    world.bot.setControlState("sneak", true);
    const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
    assert.deepEqual(result, { kind: "used" }, `${ticksPerSecond} tps`);
    assert.equal(world.block().getProperties().open, true, `${ticksPerSecond} tps`);
    assert.equal(world.uses.length, 1, `${ticksPerSecond} tps`);
    const { sneaking, gameTime, data } = world.uses[0]!;
    assert.equal(sneaking, false);
    assert.deepEqual([data.hand, data.cursorX, data.cursorY, data.cursorZ, String(data.location)], [0, 0.5, 0.5, 0.5, String(AT)]);
    assert.ok(world.server.gameTime - gameTime <= 20, `${ticksPerSecond} tps: answered ${world.server.gameTime - gameTime} ticks on`);
  }
});

test("a block that does not open by hand is unchanged once the server moved 40 ticks past the click, at 20 and 10 tps", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const world = useWorld(trapdoor("iron_trapdoor"), { ticksPerSecond });
    using _timers = world.clock.install();
    const added = [listenersAddedSince(world.bot), listenersAddedSince(world.bot._client)];
    const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
    assert.deepEqual(result, { kind: "unchanged" }, `${ticksPerSecond} tps`);
    const waited = world.server.gameTime - world.uses[0]!.gameTime;
    assert.ok(waited >= 20 && waited <= 60, `${ticksPerSecond} tps: waited ${waited} ticks`);
    assert.equal(added[0]!("windowOpen"), 0);
    assert.equal(world.clock.pendingGlobalTimers(), 0);
  }
});

test("a use that opens a window closes it, waits for the block to go back, and says so", async () => {
  const barrel: FakeCell = { name: "barrel", properties: { facing: "up", open: false } };
  const world = useWorld(barrel);
  using _timers = world.clock.install();
  // A first use installs the harness's window plugins, whose own listeners stay: the second use is counted.
  await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
  const added = listenersAddedSince(world.bot);
  const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
  assert.deepEqual(result, { kind: "window" });
  assert.equal(world.bot.currentWindow, null);
  assert.equal(world.windows.openWindowId, null);
  assert.equal(world.block().getProperties().open, false, "closed again by the time the use ends");
  assert.equal(added("windowOpen"), 0);
});

test("a held stack is moved out of the hand before the click, at 20 and 10 tps", async () => {
  const cobblestoneOf = (world: ReturnType<typeof useWorld>) => world.bot.inventory.count(world.bot.registry.itemsByName.cobblestone!.id, null);
  for (const ticksPerSecond of [20, 10]) {
    const world = useWorld(trapdoor(), { ticksPerSecond, carried: { cobblestone: 5 } });
    using _timers = world.clock.install();
    assert.equal(world.bot.heldItem?.name, "cobblestone");
    const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
    assert.deepEqual(result, { kind: "used" }, `${ticksPerSecond} tps`);
    assert.deepEqual([world.bot.heldItem, cobblestoneOf(world)], [null, 5], `${ticksPerSecond} tps`);
  }
});

test("a server whose clock stopped ends the use at the stall bound, with no listener or timer left", async () => {
  const world = useWorld(trapdoor());
  using _timers = world.clock.install();
  world.server.stop();
  const added = [listenersAddedSince(world.bot), listenersAddedSince(world.bot._client)];
  const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), SERVER_CLOCK_STOPPED_MS + 5_000);
  assert.ok(result.kind === "failed" && /the server's clock stopped/.test(result.error), JSON.stringify(result));
  // The watch for a window still on its way ends at its own stall bound.
  await world.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
  assert.equal(world.clock.pendingGlobalTimers(), 0);
  for (const emitter of added) for (const event of ["windowOpen", "time", "end"]) assert.equal(emitter(event), 0, event);
});

test("a cancel before the click sends nothing; a cancel during the wait ends it at once; neither leaves a timer or listener", async () => {
  for (const moment of ["during the look", "during the wait"] as const) {
    const world = useWorld(trapdoor());
    using _timers = world.clock.install();
    const controller = new AbortController();
    if (moment === "during the look") {
      const look = world.bot.lookAt.bind(world.bot);
      world.bot.lookAt = (point, force) => new Promise<void>((resolve) => void world.clock.after(200, () => resolve(look(point, force))));
      world.clock.after(100, () => controller.abort(new Error("cancelled")));
    } else {
      world.server.stop();
      world.server.onPacket("block_place", () => void world.clock.after(500, () => controller.abort(new Error("cancelled"))));
    }
    const added = [listenersAddedSince(world.bot), listenersAddedSince(world.bot._client)];
    const use = useBlockForState(world.bot, { block: world.block(), matches: isOpen, signal: controller.signal });
    await assert.rejects(world.clock.settle(use, 5_000), /cancelled/, moment);
    await world.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
    assert.equal(world.uses.length, moment === "during the look" ? 0 : 1, moment);
    assert.equal(world.clock.pendingGlobalTimers(), 0, moment);
    for (const emitter of added) for (const event of ["windowOpen", "time", "end"]) assert.equal(emitter(event), 0, `${moment}: ${event}`);
  }
});

const BARREL: FakeCell = { name: "barrel", properties: { facing: "up", open: false } };

test("a window still on its way after a cancel or a stopped clock is closed as it opens, and nothing is left", async () => {
  for (const moment of ["cancelled", "the clock stopped"] as const) {
    const world = useWorld(BARREL);
    using _timers = world.clock.install();
    await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
    const added = listenersAddedSince(world.bot);
    const controller = new AbortController();
    if (moment === "cancelled") world.server.onPacket("block_place", () => controller.abort(new Error("cancelled")));
    else world.server.stop();
    const use = useBlockForState(world.bot, { block: world.block(), matches: isOpen, signal: controller.signal });
    const outcome = await world.clock.settle(use.then((result) => result.kind, (error: Error) => error.message), SERVER_CLOCK_STOPPED_MS + 5_000);
    assert.equal(outcome, moment === "cancelled" ? "cancelled" : "failed");
    world.server.resume();
    await world.clock.advance(3_000);
    assert.deepEqual([world.bot.currentWindow, world.windows.openWindowId, added("windowOpen")], [null, null, 0], moment);
    assert.equal(world.clock.pendingGlobalTimers(), 0, moment);
  }
});

test("a window whose block never goes back still ends the use once the server's clock stopped", async () => {
  const world = useWorld(BARREL);
  using _timers = world.clock.install();
  world.server.onPacket("close_window", () => world.server.stop());
  const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), SERVER_CLOCK_STOPPED_MS + 5_000);
  assert.deepEqual([result, world.bot.currentWindow, world.clock.pendingGlobalTimers()], [{ kind: "window" }, null, 0]);
});

test("the server has the look at the block before it reads the click", async () => {
  const world = useWorld(trapdoor());
  using _timers = world.clock.install();
  await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
  const sent = world.server.packets.map((packet) => ({ name: packet.name, yaw: (packet.data as { yaw?: number }).yaw }));
  const look = sent.slice(0, sent.findIndex((packet) => packet.name === "block_place")).findLast((packet) => packet.name === "look");
  // Notchian degrees: the block is straight east of the bot, which is 270.
  assert.ok(look !== undefined && Math.abs((((look.yaw! % 360) + 360) % 360) - 270) < 1, JSON.stringify(sent));
});

test("the click names the face turned most toward the bot's eye", async () => {
  // The eye is at (0.5, 65.62, 0.5). Packet directions: 0 down, 1 up, 2 north, 3 south, 4 west, 5 east.
  const faces = [[[0, 68, 0], 0], [[0, 62, 0], 1], [[0, 65, 2], 2], [[0, 65, -2], 3], [[2, 65, 0], 4], [[-2, 65, 0], 5]] as const;
  for (const [[x, y, z], direction] of faces) {
    const world = useWorld(trapdoor());
    using _timers = world.clock.install();
    const at = new Vec3(x, y, z);
    world.world.setCell(at, trapdoor());
    await world.clock.settle(useBlockForState(world.bot, { block: world.bot.blockAt(at)!, matches: isOpen }), 10_000);
    assert.equal(world.uses[0]?.data.direction, direction, `${at}`);
  }
});

test("with every hotbar slot full, the held stack is moved to a free main slot and the use lands", async () => {
  const world = useWorld(trapdoor(), { carried: { cobblestone: 64 * 9 } });
  using _timers = world.clock.install();
  const hotbar = () => world.bot.inventory.slots.slice(36, 45).filter((item) => item !== null).length;
  assert.deepEqual([hotbar(), world.bot.heldItem?.name], [9, "cobblestone"]);
  const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 10_000);
  assert.deepEqual([result, world.bot.heldItem, hotbar(), world.bot.inventory.count(world.bot.registry.itemsByName.cobblestone!.id, null)], [{ kind: "used" }, null, 8, 64 * 9]);
});

test("a block in another owner's region is not used", async () => {
  const world = useWorld(trapdoor());
  using _timers = world.clock.install();
  setProtectedRegionsProvider(world.bot, () => [protectedRegion({ regionId: 7, dimension: "overworld", min: { x: 1, y: 63, z: -1 }, max: { x: 3, y: 66, z: 1 }, owner: "Tom", label: "Tom's place" })]);
  const result = await world.clock.settle(useBlockForState(world.bot, { block: world.block(), matches: isOpen }), 5_000);
  assert.deepEqual([result.kind === "failed" && result.cause, world.uses.length], ["policy", 0]);
});

test("nothing is clicked on a block that already holds the state, was replaced, or left the reach while the hand turned", async () => {
  const opened = useWorld(trapdoor("oak_trapdoor", true));
  const replaced = useWorld(trapdoor());
  const moved = useWorld(trapdoor());
  const before = replaced.block();
  replaced.world.setCell(AT, "stone");
  const outcomes: unknown[][] = [];
  for (const [world, use] of [
    [opened, { block: opened.block(), matches: isOpen }],
    [replaced, { block: before, matches: isOpen }],
    [moved, { block: moved.block(), matches: isOpen, stillInReach: () => false }],
  ] as const) {
    using _timers = world.clock.install();
    const result = await world.clock.settle(useBlockForState(world.bot, use), 5_000);
    outcomes.push([result.kind, result.kind === "failed" ? result.cause : undefined, world.uses.length]);
  }
  assert.deepEqual(outcomes, [["stale", undefined, 0], ["stale", undefined, 0], ["failed", "moved", 0]]);
});
