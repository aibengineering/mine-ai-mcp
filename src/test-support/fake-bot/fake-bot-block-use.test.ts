/**
 * The fake bot's block use: a right click on a door, trapdoor, fence gate or barrel answers as the 1.21.4 server did
 * (contract check `door-hinge-and-use`, Mine Labs 2026-12-01, plan 2026-11-29-build-block-states T1: V1 door toggle, V3 iron
 * trapdoor by hand, V5 trapdoor toggle, V6 gate turn, V7 held block above an iron trapdoor, the barrel window). Each use is
 * one block_place with its sequence and the arm's swing, as Mineflayer's activateBlock sends it.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { Vec3 } from "vec3";
import { logAnswer } from "./fake-answer-log.js";
import { type FakeHarness, createFakeBot } from "./fake-bot.js";
import type { FakeCell } from "./fake-world.js";

const { nextInteractionSequence } = createRequire(import.meta.url)("mineflayer/lib/interaction_sequence.js") as {
  nextInteractionSequence(bot: unknown): number;
};

const DOWN = new Vec3(0, -1, 0);
const UP = new Vec3(0, 1, 0);
const NORTH = new Vec3(0, 0, -1);
const SOUTH = new Vec3(0, 0, 1);
const WEST = new Vec3(-1, 0, 0);
const EAST = new Vec3(1, 0, 0);
/** The `direction` of a block_place: the face's index in this order (down, up, north, south, west, east). */
const FACES = [DOWN, UP, NORTH, SOUTH, WEST, EAST];
/** Mineflayer's yaws, as the placement tests read them: 0 is north, a half turn is south. */
const YAW_OF = { north: 0, south: Math.PI } as const;
/** The block the clicks land on; the cell beside it toward the clicker is `ORIGIN` plus the face. */
const ORIGIN = new Vec3(0, -60, -3);

function world(options: Parameters<typeof createFakeBot>[0] = {}): FakeHarness {
  return createFakeBot({ position: new Vec3(0.5, -60, 0.5), carried: {}, ...options });
}

/** A right click on `cell`'s `face` at `cursor`, as Mineflayer's activateBlock sends it: the click, then the arm's swing. */
function clickBlock({ bot }: FakeHarness, cell: Vec3, face: Vec3, cursor: Vec3): void {
  bot._client.write("block_place", {
    location: cell,
    direction: FACES.findIndex((candidate) => candidate.equals(face)),
    hand: 0,
    cursorX: cursor.x,
    cursorY: cursor.y,
    cursorZ: cursor.z,
    insideBlock: false,
    sequence: nextInteractionSequence(bot),
    worldBorderHit: false,
  });
  bot.swingArm("right");
}

const DOOR_HALF = (half: "lower" | "upper", open: boolean): FakeCell => ({ name: "oak_door", properties: { half, facing: "south", hinge: "left", open, powered: false } });

test("a door toggles from either side with both halves in one multi_block_change; its hinge and facing are kept (door-hinge-and-use V1)", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const harness = world({ server: { ticksPerSecond }, cells: { "0,-61,-3": "stone", "0,-60,-3": DOOR_HALF("lower", false), "0,-59,-3": DOOR_HALF("upper", false) } });
    const { bot, clock } = harness;
    const heard = logAnswer(harness, ORIGIN);
    for (const open of [true, false]) {
      heard.length = 0;
      clickBlock(harness, ORIGIN, NORTH, new Vec3(0.5, 0.5, 0));
      await clock.advance(1_000);
      assert.deepEqual(heard, ["block_change(0,0,0 oak_door)", "block_change(0,0,-1 air)", "multi_block_change", "ack"], `${ticksPerSecond} tps, open ${String(open)}: the answer`);
      for (const cell of [ORIGIN, ORIGIN.offset(0, 1, 0)]) {
        const { open: isOpen, facing, hinge } = bot.blockAt(cell)!.getProperties();
        assert.deepEqual([isOpen, facing, hinge], [open, "south", "left"], `${ticksPerSecond} tps: the door's state at ${cell}`);
      }
    }
  }
});

test("a trapdoor toggles with a click on its top face: the answer resends the cell and its beyond, its half and facing kept (door-hinge-and-use V5)", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const harness = world({ server: { ticksPerSecond }, cells: { "0,-60,-3": { name: "oak_trapdoor", properties: { facing: "north", half: "bottom", open: false, powered: false, waterlogged: false } } } });
    const { bot, clock } = harness;
    const heard = logAnswer(harness, ORIGIN);
    for (const open of [true, false]) {
      heard.length = 0;
      clickBlock(harness, ORIGIN, UP, new Vec3(0.5, 0.1875, 0.5));
      await clock.advance(1_000);
      assert.deepEqual(heard, ["block_change(0,0,0 oak_trapdoor)", "block_change(0,1,0 air)", "block_change(0,0,0 oak_trapdoor)", "ack"], `${ticksPerSecond} tps, open ${String(open)}: the answer`);
      assert.deepEqual(bot.blockAt(ORIGIN)!.getProperties(), { facing: "north", half: "bottom", open, powered: false, waterlogged: false }, `${ticksPerSecond} tps: the trapdoor's state`);
    }
  }
});

test("a fence gate turns toward the side the player stands on: from the north it opens facing south, from the south facing north (door-hinge-and-use V6)", async () => {
  // The clicker's look, the face clicked, the cell beyond it, and the facing after the first use (the gate faces the side it is used from).
  const sides = [
    { side: "north", look: YAW_OF.south, face: NORTH, cursor: new Vec3(0.5, 0.5, 0), beyond: "0,0,-1", facing: "south" },
    { side: "south", look: YAW_OF.north, face: SOUTH, cursor: new Vec3(0.5, 0.5, 1), beyond: "0,0,1", facing: "north" },
  ];
  for (const ticksPerSecond of [20, 10]) {
    for (const use of sides) {
      const gate: FakeCell = { name: "oak_fence_gate", properties: { facing: "south", in_wall: false, open: false, powered: false } };
      const harness = world({ server: { ticksPerSecond }, cells: { "0,-60,-3": gate } });
      const state = () => [harness.bot.blockAt(ORIGIN)!.getProperties().open, harness.bot.blockAt(ORIGIN)!.getProperties().facing];
      await harness.bot.look(use.look, 0, true);
      const heard = logAnswer(harness, ORIGIN);
      clickBlock(harness, ORIGIN, use.face, use.cursor);
      await harness.clock.advance(1_000);
      assert.deepEqual(heard, ["block_change(0,0,0 oak_fence_gate)", `block_change(${use.beyond} air)`, "block_change(0,0,0 oak_fence_gate)", "ack"], `${ticksPerSecond} tps, from ${use.side}: the answer`);
      assert.deepEqual(state(), [true, use.facing], `${ticksPerSecond} tps, from ${use.side}: opened, turned to the side used from`);
      clickBlock(harness, ORIGIN, use.face, use.cursor);
      await harness.clock.advance(1_000);
      assert.deepEqual(state(), [false, use.facing], `${ticksPerSecond} tps, from ${use.side}: shut, facing kept`);
    }
  }
});

test("an iron trapdoor stays shut under a click by hand, and a held block is placed above it when the hand holds one (door-hinge-and-use V3, V7)", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const iron = (): FakeCell => ({ name: "iron_trapdoor", properties: { facing: "north", half: "bottom", open: false, powered: false, waterlogged: false } });
    // V3 measured the iron trapdoor only (iron doors are unmeasured), so the test names that block as shut by hand.
    const shutByHand = (name: string) => name !== "iron_trapdoor";
    const byHand = world({ server: { ticksPerSecond }, cells: { "0,-60,-3": iron() }, opensByHand: shutByHand });
    const heardHand = logAnswer(byHand, ORIGIN);
    clickBlock(byHand, ORIGIN, UP, new Vec3(0.5, 0.1875, 0.5));
    await byHand.clock.advance(4_000);
    assert.deepEqual(heardHand, ["block_change(0,0,0 iron_trapdoor)", "block_change(0,1,0 air)", "ack"], `${ticksPerSecond} tps, by hand: the answer`);
    assert.equal(byHand.bot.blockAt(ORIGIN)!.getProperties().open, false, `${ticksPerSecond} tps, by hand: still shut`);

    const held = world({ server: { ticksPerSecond }, cells: { "0,-60,-3": iron() }, slots: { 37: { name: "cobblestone", count: 1 } }, opensByHand: shutByHand });
    held.bot.setQuickBarSlot(1);
    const heardHeld = logAnswer(held, ORIGIN);
    clickBlock(held, ORIGIN, UP, new Vec3(0.5, 0.1875, 0.5));
    await held.clock.advance(1_000);
    assert.deepEqual(heardHeld, ["block_change(0,0,0 iron_trapdoor)", "block_change(0,1,0 cobblestone)", "block_change(0,1,0 cobblestone)", "set_slot 37", "ack"], `${ticksPerSecond} tps, held: the answer`);
    assert.equal(held.bot.blockAt(ORIGIN.offset(0, 1, 0))!.name, "cobblestone", `${ticksPerSecond} tps, held: the block above`);
    assert.equal(held.bot.heldItem, null, `${ticksPerSecond} tps, held: the hand emptied`);
  }
});

test("a barrel out of the bot's reach is only acknowledged: no sound, no window, and it stays shut (the server's reach check; the answer itself is unmeasured)", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const harness = world({ server: { ticksPerSecond }, position: new Vec3(0.5, -60, 12.5), cells: { "0,-60,-3": "barrel" } });
    const heard = logAnswer(harness, ORIGIN);
    clickBlock(harness, ORIGIN, UP, new Vec3(0.5, 1, 0.5));
    await harness.clock.advance(1_000);
    assert.deepEqual(heard, ["ack"], `${ticksPerSecond} tps: the answer`);
    assert.equal(harness.bot.blockAt(ORIGIN)!.getProperties().open, false, `${ticksPerSecond} tps: still shut`);
  }
});

test("a barrel opens its window after its sound and stays open until the window is closed (door-hinge-and-use barrel)", async () => {
  for (const ticksPerSecond of [20, 10]) {
    const harness = world({ server: { ticksPerSecond }, cells: { "0,-60,-3": "barrel" } });
    const { bot, clock } = harness;
    const heard = logAnswer(harness, ORIGIN);
    clickBlock(harness, ORIGIN, UP, new Vec3(0.5, 1, 0.5));
    await clock.advance(1_000);
    assert.deepEqual(heard, ["sound_effect", "open_window", "window_items", "block_change(0,0,0 barrel)", "block_change(0,1,0 air)", "block_change(0,0,0 barrel)", "ack"], `${ticksPerSecond} tps: the answer`);
    assert.equal(bot.currentWindow?.type, "minecraft:generic_9x3", `${ticksPerSecond} tps: the window`);
    assert.equal(bot.blockAt(ORIGIN)!.getProperties().open, true, `${ticksPerSecond} tps: open while the window is open`);
    bot.closeWindow(bot.currentWindow!);
    await clock.advance(1_000);
    assert.equal(bot.blockAt(ORIGIN)!.getProperties().open, false, `${ticksPerSecond} tps: shut after the window closes`);
  }
});
