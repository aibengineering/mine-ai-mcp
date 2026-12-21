/**
 * The fake bot's placement with options: `_placeBlockWithOptions` as `place_block.js` and `generic_place.js` run it (the
 * look, the swing, the click with its cursor inside the face, the wait for the block update), and the server's answer as the
 * 1.21.4 server gave it (contract check `place-block-with-options`, Mine Labs 2026-10-23): a slab or stair on a side face
 * takes the half the click was in, the off hand's block is placed from the off hand, the server sends the clicked block, the
 * placed block twice, the slot, then the acknowledgement; a taken destination is only acknowledged.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { watchServerTags } from "../../world/server-tags.js";
import { type FakeBotOptions, type FakeHarness, createFakeBot } from "./fake-bot.js";
import { logAnswer } from "./fake-answer-log.js";
import { type FakeCell, blockUpdateEventOf } from "./fake-world.js";

const WEST = new Vec3(-1, 0, 0);
const UP = new Vec3(0, 1, 0);
/** The stone the clicks land on, east of the cell that receives the block. */
const REFERENCE = new Vec3(2, -60, 0);
const DESTINATION = new Vec3(1, -60, 0);
const OFF_HAND_SLOT = 45;

function placer(options: FakeBotOptions = {}): FakeHarness {
  return createFakeBot({ position: new Vec3(0.5, -60, 0.5), cells: { "2,-60,0": "stone" }, carried: { oak_slab: 4, oak_stairs: 1, cobblestone: 1 }, ...options });
}

type PlacementOptions = { half?: "top" | "bottom"; delta?: Vec3; forceLook?: boolean | "ignore"; offhand?: boolean; swingArm?: "right" | "left" };

/** Place against the west face of the stone with `options` and let the server answer; the promise's outcome and what the client heard. */
async function place({ bot, clock }: FakeHarness, options: PlacementOptions, face = WEST, reference = REFERENCE) {
  const heard: string[] = [];
  const at = (cell: { x: number; y: number; z: number }) => (cell.x === reference.x && cell.y === reference.y && cell.z === reference.z ? "ref" : "dest");
  bot._client.on("block_change", (packet: { location: { x: number; y: number; z: number } }) => void heard.push(`block_change ${at(packet.location)}`));
  bot._client.on("acknowledge_player_digging", () => void heard.push("ack"));
  bot.inventory.on("updateSlot", (slot: number) => void heard.push(`set_slot ${slot}`));
  const placing = bot._placeBlockWithOptions(bot.blockAt(reference)!, face, options).then(
    () => ({ error: null as Error | null }),
    (error: Error) => ({ error }),
  );
  await clock.advance(1_000);
  return { heard, outcome: placing };
}

const typeOf = ({ bot }: FakeHarness, cell = DESTINATION) => bot.blockAt(cell)!.getProperties();

/** Wait for the placement answer or the existing five-second placement timeout. */
function settledPlacement({ bot, clock }: FakeHarness, options: PlacementOptions, face: Vec3, reference = REFERENCE) {
  const placing = bot._placeBlockWithOptions(bot.blockAt(reference)!, face, options).then(() => null, (error: Error) => error);
  return clock.settle(placing, 6_000);
}

test("sign placements use the standing rotation or outward wall facing", async () => {
  const cases = [
    { wood: "oak", yaw: 0, face: UP, name: "oak_sign", property: "rotation", value: "0" },
    { wood: "oak", yaw: -Math.PI / 2, face: UP, name: "oak_sign", property: "rotation", value: "4" },
    { wood: "oak", yaw: 0, face: WEST, name: "oak_wall_sign", property: "facing", value: "west" },
    { wood: "spruce", yaw: 0, face: WEST, name: "spruce_wall_sign", property: "facing", value: "west" },
  ];
  for (const ticksPerSecond of [20, 10]) {
    for (const { wood, yaw, face, name, property, value } of cases) {
      const harness = placer({ carried: { [`${wood}_sign`]: 1 }, server: { ticksPerSecond } });
      await harness.bot.look(yaw, 0, true);
      assert.equal(await settledPlacement(harness, { forceLook: "ignore" }, face), null);
      const sign = harness.bot.blockAt(REFERENCE.plus(face))!;
      assert.equal(sign.name, name);
      assert.equal(sign.getProperties()[property], value);
    }
  }
});

test("unmapped sign is refused and the next placement works (waiting for server measurement)", async () => {
  const harness = placer({ carried: { oak_sign: 1, cobblestone: 1 } });
  const { bot } = harness;
  watchServerTags(bot);
  harness.emitTags([
    { tagType: "minecraft:item", tags: [{ tagName: "minecraft:signs", entries: [bot.registry.itemsByName.oak_sign!.id] }] },
    { tagType: "minecraft:block", tags: [{ tagName: "minecraft:signs", entries: [] }] },
  ]);
  // Ack-only, retained item and timeout await a real server measurement (T2a).
  assert.ok(await settledPlacement(harness, { forceLook: "ignore" }, UP));
  assert.equal(bot.heldItem!.count, 1);
  assert.equal(bot.blockAt(REFERENCE.plus(UP))!.name, "air");
  bot.setQuickBarSlot(1);
  assert.equal(await settledPlacement(harness, { forceLook: "ignore" }, UP), null);
  assert.equal(bot.blockAt(REFERENCE.plus(UP))!.name, "cobblestone");
});

test("a slab's half follows the clicked face and cursor", async () => {
  const below = new Vec3(0, -1, 0);
  const highReference = new Vec3(2, -59, 0);
  for (const { options, face, reference, expected } of [
    { options: { half: "top" } as PlacementOptions, face: WEST, reference: REFERENCE, expected: "top" },
    { options: { half: "bottom" } as PlacementOptions, face: WEST, reference: REFERENCE, expected: "bottom" },
    { options: { delta: new Vec3(0, 0.9, 0.5), forceLook: "ignore" } as PlacementOptions, face: WEST, reference: REFERENCE, expected: "top" },
    { options: {}, face: UP, reference: REFERENCE, expected: "bottom" },
    { options: {}, face: below, reference: highReference, expected: "top" },
  ]) {
    const harness = placer({ cells: { [reference.toArray().join(",")]: "stone" } });
    assert.equal(await settledPlacement(harness, { ...options, swingArm: "right" }, face, reference), null);
    const block = harness.bot.blockAt(reference.plus(face))!;
    assert.deepEqual([block.name, block.getProperties().type, block.getProperties().waterlogged], ["oak_slab", expected, false]);
  }
});

test("stairs put with half 'top' on a side face are the top half", async () => {
  const harness = placer();
  harness.bot.setQuickBarSlot(1);
  await place(harness, { half: "top", swingArm: "right" });
  assert.deepEqual([harness.bot.blockAt(DESTINATION)!.name, typeOf(harness).half], ["oak_stairs", "top"]);
});

test("the click sent carries the cursor inside the face, the hand and a sequence the server acknowledges", async () => {
  const harness = placer();
  await place(harness, { half: "top", swingArm: "right" });
  const click = harness.server.packets.find(({ name }) => name === "block_place")!.data as Record<string, unknown>;
  assert.deepEqual(
    { ...click, location: undefined, sequence: typeof click.sequence },
    { location: undefined, direction: 4, hand: 0, cursorX: 0, cursorY: 0.75, cursorZ: 0.5, insideBlock: false, sequence: "number", worldBorderHit: false },
  );
  assert.deepEqual((click.location as Vec3).toArray(), [2, -60, 0]);
});

test("the swing is written as an arm_animation for the hand named: right is 0, left is 1; placeBlock swings the right arm", async () => {
  const swings = async (swingArm: "right" | "left") => {
    const harness = placer();
    await place(harness, { swingArm });
    return harness.server.packets.filter(({ name }) => name === "arm_animation").map(({ data }) => data);
  };
  assert.deepEqual(await swings("right"), [{ hand: 0 }]);
  assert.deepEqual(await swings("left"), [{ hand: 1 }]);
  const { bot, clock, server } = placer();
  const placing = bot.placeBlock(bot.blockAt(REFERENCE)!, WEST);
  await clock.advance(1_000);
  await placing;
  assert.deepEqual(server.packets.filter(({ name }) => name === "arm_animation").map(({ data }) => data), [{ hand: 0 }]);
  assert.equal(bot.blockAt(DESTINATION)!.name, "oak_slab");
});

test("with offhand the off hand's block is placed and taken from the off hand, the main hand's stack untouched", async () => {
  const harness = placer({ slots: { [OFF_HAND_SLOT]: { name: "cobblestone", count: 2 } } });
  await place(harness, { offhand: true, swingArm: "left" });
  assert.equal(harness.bot.blockAt(DESTINATION)!.name, "cobblestone");
  assert.equal(harness.bot.inventory.slots[OFF_HAND_SLOT]!.count, 1);
  assert.equal(harness.bot.heldItem!.count, 4, "the slabs in the main hand are untouched");
  assert.equal((harness.server.packets.find(({ name }) => name === "block_place")!.data as { hand: number }).hand, 1);
});

test("an empty hand throws Mineflayer's own error, in the main hand and in the off hand, before any packet", async () => {
  const main = placer({ carried: {} });
  await assert.rejects(main.bot._placeBlockWithOptions(main.bot.blockAt(REFERENCE)!, WEST, {}), /must be holding an item to place/u);
  const off = placer();
  await assert.rejects(off.bot._placeBlockWithOptions(off.bot.blockAt(REFERENCE)!, WEST, { offhand: true }), /must be holding an item in the off-hand to place/u);
  assert.deepEqual([main, off].flatMap(({ server }) => server.packets.filter(({ name }) => name === "block_place")), []);
});

test("forceLook 'ignore' leaves the look where it was; the default turns the head toward the face", async () => {
  const ignored = placer();
  await ignored.bot.look(2, 0.3, true);
  await place(ignored, { forceLook: "ignore" });
  assert.deepEqual([ignored.bot.entity.yaw, ignored.bot.entity.pitch], [2, 0.3]);
  const looked = placer();
  await looked.bot.look(2, 0.3, true);
  await place(looked, {});
  assert.notEqual(looked.bot.entity.yaw, 2);
});

test("the server sends the clicked block, the placed block twice, the slot, then the acknowledgement; a placed block is announced", async () => {
  const harness = placer();
  const placed: string[] = [];
  harness.bot.on("blockPlaced" as never, ((before: { name: string }, after: { name: string }) => void placed.push(`${before.name} -> ${after.name}`)) as never);
  const { heard, outcome } = await place(harness, { half: "top", swingArm: "right" });
  assert.deepEqual(heard, ["block_change ref", "block_change dest", "block_change dest", "set_slot 36", "ack"]);
  assert.deepEqual(await outcome, { error: null });
  assert.deepEqual(placed, ["air -> oak_slab"]);
  assert.equal(harness.bot.heldItem!.count, 3);
});

test("every block_change the placer hears is a blockUpdate, as blocks.js emits one per packet (contract check placement-block-update: two to the cell, both to the placed block)", async () => {
  const harness = placer({ carried: { cobblestone: 2 } });
  harness.bot.setQuickBarSlot(0);
  const heard: string[] = [];
  harness.bot.on("blockUpdate", (before, after) => void heard.push(`${before?.position} ${before?.name} -> ${after?.name}`));
  await place(harness, { swingArm: "right" });
  assert.deepEqual(heard, ["(2, -60, 0) stone -> stone", "(1, -60, 0) air -> cobblestone", "(1, -60, 0) cobblestone -> cobblestone"]);
});

test("a creative bot keeps its stack", async () => {
  const harness = placer({ gameMode: "creative" });
  await place(harness, { half: "top", swingArm: "right" });
  assert.equal(harness.bot.blockAt(DESTINATION)!.name, "oak_slab");
  assert.equal(harness.bot.heldItem!.count, 4);
});

test("component-bearing items do not use the measured plain-block Adventure refusal", async () => {
  const harness = placer({ gameMode: "adventure", carried: { renamed_first_cobblestone: 2 } });
  const { heard } = await place(harness, {});
  assert.notDeepEqual(heard, ["block_change ref", "block_change dest", "ack"]);
});

test("a taken destination is only acknowledged, and Mineflayer's own 5000 ms wait runs out", async () => {
  const harness = placer({ cells: { "2,-60,0": "stone", "1,-60,0": "stone" } });
  const { bot, clock } = harness;
  const { heard, outcome } = await place(harness, { half: "bottom", swingArm: "right" });
  assert.deepEqual(heard, ["ack"]);
  assert.equal(bot.heldItem!.count, 4, "nothing taken from the stack");
  await clock.advance(5_500);
  assert.match(String((await outcome).error), /Event blockUpdate:\(1, -60, 0\) did not fire within timeout of 5000ms/u);
});

test("a server that stops answering rejects at 5000 ms from the packet, and answers a lag later when it lags", async () => {
  const stopped = placer();
  stopped.server.stop();
  const { outcome } = await place(stopped, {});
  assert.equal(stopped.bot.blockAt(DESTINATION)!.name, "air");
  await stopped.clock.advance(5_500);
  assert.match(String((await outcome).error), /did not fire within timeout of 5000ms/u);
  const lagging = placer({ lagMs: 400 });
  const placing = lagging.bot.placeBlock(lagging.bot.blockAt(REFERENCE)!, WEST);
  await lagging.clock.advance(300);
  assert.equal(lagging.bot.blockAt(DESTINATION)!.name, "air");
  await lagging.clock.advance(1_000);
  await placing;
  assert.equal(lagging.bot.blockAt(DESTINATION)!.name, "oak_slab");
});

test("the server's correction of an unchanged cell then its acknowledgement make Mineflayer say the server processed the placement", async () => {
  const harness = placer({ cells: { "2,-60,0": "stone", "1,-60,0": "stone" } });
  const { bot, clock, server } = harness;
  const placing = bot.placeBlock(bot.blockAt(REFERENCE)!, WEST).then(() => null, (error: Error) => error);
  await clock.advance(1_000);
  const { sequence } = server.packets.find(({ name }) => name === "block_place")!.data as { sequence: number };
  bot._client.emit("block_change", { location: { x: 1, y: -60, z: 0 }, type: bot.blockAt(DESTINATION)!.stateId });
  bot._client.emit("acknowledge_player_digging", { sequenceId: sequence });
  assert.match(String(await placing), /Server processed placement, but block at \(1, -60, 0\) is still stone/u);
});

test("the connection ending during a placement rejects it", async () => {
  const harness = placer({ lagMs: 5_000 });
  const placing = harness.bot.placeBlock(harness.bot.blockAt(REFERENCE)!, WEST).then(() => null, (error: Error) => error);
  await harness.clock.advance(500);
  harness.bot.quit("closed");
  assert.match(String(await placing), /Connection ended while placing block/u);
});

const BED_FLOOR = new Vec3(4, -61, 2);
const BED_FOOT = new Vec3(4, -60, 2);
/** Mineflayer's yaw for each side she can face: 0 is north, a quarter turn to the left is west. */
const YAW_OF = { north: 0, west: Math.PI / 2, south: Math.PI, east: -Math.PI / 2 } as const;
const HEAD_OF = { north: new Vec3(0, 0, -1), west: new Vec3(-1, 0, 0), south: new Vec3(0, 0, 1), east: new Vec3(1, 0, 0) } as const;

const bedsCarried = ({ bot }: FakeHarness) => bot.inventory.count(bot.registry.itemsByName.red_bed!.id, null);

function bedder(options: FakeBotOptions = {}): FakeHarness {
  return createFakeBot({ position: new Vec3(0.5, -60, 0.5), carried: { red_bed: 2 }, ...options });
}

test("a bed put on the floor is whole: its foot where the click lands, its head one block on the way she looks (contract check place-block-with-options)", async () => {
  for (const facing of ["north", "south", "west", "east"] as const) {
    const harness = bedder();
    await harness.bot.look(YAW_OF[facing], 0, true);
    const { heard } = await place(harness, { forceLook: "ignore", swingArm: "right" }, UP, BED_FLOOR);
    const head = BED_FOOT.plus(HEAD_OF[facing]);
    assert.deepEqual([harness.bot.blockAt(BED_FOOT)!.name, harness.bot.blockAt(BED_FOOT)!.getProperties().part, harness.bot.blockAt(BED_FOOT)!.getProperties().facing, harness.bot.blockAt(BED_FOOT)!.getProperties().occupied], ["red_bed", "foot", facing, false]);
    assert.deepEqual([harness.bot.blockAt(head)!.name, harness.bot.blockAt(head)!.getProperties().part, harness.bot.blockAt(head)!.getProperties().facing], ["red_bed", "head", facing]);
    // The destination is resent once: the chunk's change carries both halves.
    assert.deepEqual(heard, ["block_change ref", "block_change dest", "set_slot 36", "ack"], facing);
    assert.equal(bedsCarried(harness), 1, "one bed taken (a bed stacks to 1: its slot is empty)");
  }
});

test("a bed's foot hears two blockUpdates and its head one: the halves come in one multi_block_change, then the destination's block_change repeats the foot", async () => {
  const harness = bedder();
  await harness.bot.look(YAW_OF.east, 0, true);
  const heard: Record<"foot" | "head", string[]> = { foot: [], head: [] };
  harness.bot.on(blockUpdateEventOf(BED_FOOT), (_before, after) => void heard.foot.push(`${after?.name}`));
  harness.bot.on(blockUpdateEventOf(BED_FOOT.plus(HEAD_OF.east)), (_before, after) => void heard.head.push(`${after?.name}`));
  await place(harness, { forceLook: "ignore", swingArm: "right" }, UP, BED_FLOOR);
  assert.deepEqual(heard, { foot: ["red_bed", "red_bed"], head: ["red_bed"] });
});

test("a bed whose head cell is taken is only acknowledged and nothing is taken (vanilla's rule, not measured)", async () => {
  const harness = bedder({ cells: { "5,-60,2": "stone" } });
  await harness.bot.look(YAW_OF.east, 0, true);
  const { heard } = await place(harness, { forceLook: "ignore", swingArm: "right" }, UP, BED_FLOOR);
  assert.deepEqual(heard, ["ack"]);
  assert.equal(harness.bot.blockAt(BED_FOOT)!.name, "air");
  assert.equal(bedsCarried(harness), 2);
});

// Contract checks `door-hinge-and-use` (V1, V5) and `slab-merge` (V2) on the fake: the same answers, each click in its own world.

const NORTH = new Vec3(0, 0, -1);
const EAST = new Vec3(1, 0, 0);
/** Mineflayer's yaws: the look a south-facing door and a trapdoor's east look read. */
const YAW_SOUTH = Math.PI;
const YAW_EAST = -Math.PI / 2;
const DOOR_PLACED = ["block_change(0,-1,0 stone)", "block_change(0,0,0 oak_door)", "multi_block_change", "set_slot 36", "ack"];
const LOG: FakeCell = { name: "oak_log", properties: { axis: "y" } };

/** A door's two halves: name, hinge, open and facing, lower then upper. */
function doorHalves({ bot }: FakeHarness, lower: Vec3): string[] {
  return [lower, lower.offset(0, 1, 0)].map((cell) => {
    const block = bot.blockAt(cell)!;
    const { half, hinge, open, facing } = block.getProperties();
    return `${block.name} ${half} ${hinge} open=${String(open)} ${facing}`;
  });
}

/** One door put on the floor (0,-61,-3) looking south, clicked at `clickX` of the floor's top face; `left` is east of the door, `right` west. */
interface DoorCase {
  readonly label: string;
  readonly clickX: number;
  readonly hinge: "left" | "right";
  readonly left?: FakeCell;
  readonly right?: FakeCell;
  readonly doorOn?: "left" | "right";
}

const DOOR_CASES: readonly DoorCase[] = [
  { label: "no neighbour, click west", clickX: 0.25, hinge: "right" },
  { label: "no neighbour, click east", clickX: 0.75, hinge: "left" },
  { label: "doorway, click west", clickX: 0.25, left: "stone", right: "stone", hinge: "right" },
  { label: "doorway, click east", clickX: 0.75, left: "stone", right: "stone", hinge: "left" },
  { label: "stone on the left, click west", clickX: 0.25, left: "stone", hinge: "left" },
  { label: "stone on the right, click east", clickX: 0.75, right: "stone", hinge: "right" },
  { label: "log on the left, fence on the right, click west", clickX: 0.25, left: LOG, right: "oak_fence", hinge: "left" },
  { label: "fence on the left, log on the right, click east", clickX: 0.75, left: "oak_fence", right: LOG, hinge: "right" },
  { label: "door on the left, click east", clickX: 0.75, doorOn: "left", hinge: "right" },
  { label: "door on the right, click west", clickX: 0.25, doorOn: "right", hinge: "left" },
];

/** A door's half, south-facing, `hinge` left, as the game states it. */
const doorHalf = (half: "lower" | "upper", open = false): FakeCell => ({ name: "oak_door", properties: { half, facing: "south", hinge: "left", open, powered: false } });

/** The neighbours of a door case, both heights each: a block on its left or right, or a door standing there. */
function doorCells(door: DoorCase): Record<string, FakeCell> {
  const cells: Record<string, FakeCell> = {};
  const sides: [number, FakeCell | undefined][] = [[1, door.left], [-1, door.right]];
  for (const [dx, block] of sides) {
    if (block === undefined) continue;
    cells[`${dx},-60,-3`] = block;
    cells[`${dx},-59,-3`] = block;
  }
  if (door.doorOn !== undefined) {
    const dx = door.doorOn === "left" ? 1 : -1;
    cells[`${dx},-60,-3`] = doorHalf("lower");
    cells[`${dx},-59,-3`] = doorHalf("upper");
  }
  return cells;
}

test("a door's hinge comes from full blocks or a door beside it, and only a tie follows the click (door-hinge-and-use V1)", async () => {
  const lower = new Vec3(0, -60, -3);
  for (const ticksPerSecond of [20, 10]) {
    for (const door of DOOR_CASES) {
      const harness = placer({ server: { ticksPerSecond }, cells: { "0,-61,-3": "stone", ...doorCells(door) }, carried: { oak_door: 1 } });
      await harness.bot.look(YAW_SOUTH, 0, true);
      const heard = logAnswer(harness, lower);
      assert.equal(await settledPlacement(harness, { forceLook: "ignore", delta: new Vec3(door.clickX, 1, 0.5) }, UP, new Vec3(0, -61, -3)), null, `${ticksPerSecond} tps, ${door.label}`);
      assert.deepEqual(heard, DOOR_PLACED, `${ticksPerSecond} tps, ${door.label}: the answer`);
      assert.deepEqual(doorHalves(harness, lower), [`oak_door lower ${door.hinge} open=false south`, `oak_door upper ${door.hinge} open=false south`], `${ticksPerSecond} tps, ${door.label}: both halves`);
    }
  }
});

test("a trapdoor faces the side it is put on, and the opposite of the look on a top face (door-hinge-and-use V5)", async () => {
  const trapdoorOf = ({ bot }: FakeHarness, cell: Vec3) => {
    const block = bot.blockAt(cell)!;
    const { facing, half, open } = block.getProperties();
    return `${block.name} ${facing} ${half} open=${String(open)}`;
  };
  for (const ticksPerSecond of [20, 10]) {
    const side = placer({ server: { ticksPerSecond }, cells: { "1,-60,5": "stone" }, carried: { oak_trapdoor: 1 } });
    await side.bot.look(YAW_EAST, 0, true);
    assert.equal(await settledPlacement(side, { forceLook: "ignore", delta: new Vec3(0.5, 0.25, 0) }, NORTH, new Vec3(1, -60, 5)), null);
    assert.equal(trapdoorOf(side, new Vec3(1, -60, 4)), "oak_trapdoor north bottom open=false", `${ticksPerSecond} tps: a side face`);
    const top = placer({ server: { ticksPerSecond }, carried: { oak_trapdoor: 1 } });
    await top.bot.look(YAW_EAST, 0, true);
    assert.equal(await settledPlacement(top, { forceLook: "ignore", delta: new Vec3(0.5, 1, 0.5) }, UP, new Vec3(4, -61, 5)), null);
    assert.equal(trapdoorOf(top, new Vec3(4, -60, 5)), "oak_trapdoor west bottom open=false", `${ticksPerSecond} tps: a top face`);
  }
});

/** One click of the slab-merge check: the single slab, its half, the block clicked and its face, the call and what it must answer. */
interface Merge {
  readonly label: string;
  readonly slab: Vec3;
  readonly half: "top" | "bottom";
  readonly reference: Vec3;
  readonly face: Vec3;
  readonly delta?: Vec3;
  readonly call: "options" | "generic";
  readonly error?: RegExp;
  readonly type: "double" | "top" | "bottom";
  readonly packets: readonly string[];
}

/** The packets of a click that places a slab in the cell beyond the clicked face (the clicked block resent, the cell beyond twice). */
const placedAt = (clicked: string, beyond: string) => [`block_change(${clicked})`, `block_change(${beyond})`, `block_change(${beyond})`, "set_slot 36", "ack"];
/** The packets of a click that merges into the slab, the cell beyond the clicked face unchanged (air or the block there). */
const mergedAt = (beyond: string) => ["block_change(0,0,0 spruce_slab)", `block_change(${beyond})`, "block_change(0,0,0 spruce_slab)", "set_slot 36", "ack"];

const MERGES: readonly Merge[] = [
  // The face each click names: the stone's face toward the cell it lands in, or the slab's own face clicked.
  { label: "(a) the floor's top face under a bottom slab", slab: new Vec3(2, -60, -2), half: "bottom", reference: new Vec3(2, -61, -2), face: UP, call: "options", error: /did not fire within timeout of 5000ms/, type: "double", packets: placedAt("0,-1,0 stone", "0,0,0 spruce_slab") },
  { label: "(b) a side neighbour's face into a bottom slab", slab: new Vec3(2, -60, 2), half: "bottom", reference: new Vec3(3, -60, 2), face: WEST, call: "generic", type: "double", packets: placedAt("1,0,0 stone", "0,0,0 spruce_slab") },
  { label: "(c) the block above's bottom face into a top slab", slab: new Vec3(-2, -60, 2), half: "top", reference: new Vec3(-2, -59, 2), face: new Vec3(0, -1, 0), call: "generic", type: "double", packets: placedAt("0,1,0 stone", "0,0,0 spruce_slab") },
  { label: "(d) a bottom slab's own top face", slab: new Vec3(-2, -60, -2), half: "bottom", reference: new Vec3(-2, -60, -2), face: UP, delta: new Vec3(0.5, 0.5, 0.5), call: "options", error: /Server processed placement, but block at .* is still air/u, type: "double", packets: mergedAt("0,1,0 air") },
  { label: "(e) a bottom slab's own side face, low", slab: new Vec3(4, -60, 0), half: "bottom", reference: new Vec3(4, -60, 0), face: WEST, delta: new Vec3(0, 0.25, 0.5), call: "generic", type: "bottom", packets: placedAt("0,0,0 spruce_slab", "-1,0,0 spruce_slab") },
  { label: "(f) a bottom slab's own side face, high", slab: new Vec3(-4, -60, 0), half: "bottom", reference: new Vec3(-4, -60, 0), face: EAST, delta: new Vec3(1, 0.75, 0.5), call: "generic", type: "double", packets: mergedAt("1,0,0 air") },
  { label: "(g) a top slab's own bottom face", slab: new Vec3(0, -60, -4), half: "top", reference: new Vec3(0, -60, -4), face: new Vec3(0, -1, 0), delta: new Vec3(0.5, 0.5, 0.5), call: "generic", type: "double", packets: mergedAt("0,-1,0 stone") },
  { label: "(h) a top slab's own side face, low", slab: new Vec3(0, -60, 4), half: "top", reference: new Vec3(0, -60, 4), face: WEST, delta: new Vec3(0, 0.25, 0.5), call: "generic", type: "double", packets: mergedAt("-1,0,0 air") },
  { label: "(i) a top slab's own side face, high", slab: new Vec3(4, -60, -4), half: "top", reference: new Vec3(4, -60, -4), face: WEST, delta: new Vec3(0, 0.75, 0.5), call: "generic", type: "top", packets: placedAt("0,0,0 spruce_slab", "-1,0,0 spruce_slab") },
];

/** A slab-merge case's world: the single slab in its half, and the stone its click lands on when that is not the slab. */
function mergeWorld(merge: Merge, ticksPerSecond: number): FakeHarness {
  const cells: Record<string, FakeCell> = { [merge.slab.toArray().join(",")]: { name: "spruce_slab", properties: { type: merge.half, waterlogged: false } } };
  if (!merge.slab.equals(merge.reference)) cells[merge.reference.toArray().join(",")] = "stone";
  return placer({ cells, carried: { spruce_slab: 9 }, server: { ticksPerSecond } });
}

/** The case's Mineflayer call, as the contract check sends it; the error it threw, or null when it resolved. */
function mergeCall({ bot, clock }: FakeHarness, merge: Merge): Promise<Error | null> {
  const placing = bot as unknown as Placing;
  const options = { forceLook: "ignore" as const, swingArm: "right" as const, ...(merge.delta && { delta: merge.delta }) };
  const reference = bot.blockAt(merge.reference)!;
  const call = merge.call === "options" ? placing._placeBlockWithOptions(reference, merge.face, options) : placing._genericPlace(reference, merge.face, options);
  return clock.settle(call.then(() => null, (error: Error) => error), 6_000);
}

interface Placing {
  _placeBlockWithOptions(reference: unknown, face: Vec3, options: object): Promise<void>;
  _genericPlace(reference: unknown, face: Vec3, options: object): Promise<unknown>;
}

test("a slab put into a cell holding a single slab merges, or lands beside it when the click is in its filled half (slab-merge V2)", async () => {
  for (const ticksPerSecond of [20, 10]) {
    for (const merge of MERGES) {
      const harness = mergeWorld(merge, ticksPerSecond);
      const { bot, clock } = harness;
      bot.setQuickBarSlot(0);
      const label = `${ticksPerSecond} tps, ${merge.label}`;
      const updates: string[] = [];
      bot.on(blockUpdateEventOf(merge.slab), (_before, after) => void updates.push(String(after?.getProperties().type)));
      const heard = logAnswer(harness, merge.slab);
      const ended = await mergeCall(harness, merge);
      await clock.advance(1_000);
      if (merge.error === undefined) assert.equal(ended, null, `${label}: the call`);
      else assert.match(String(ended?.message), merge.error, `${label}: the call`);
      assert.deepEqual(heard, merge.packets, `${label}: the packets`);
      assert.deepEqual(updates, merge.type === "double" ? ["double", "double"] : [merge.type], `${label}: the slab cell's updates`);
      assert.equal(String(bot.blockAt(merge.slab)!.getProperties().type), merge.type, `${label}: the slab cell`);
      assert.equal(bot.heldItem!.count, 8, `${label}: one slab taken`);
    }
  }
});


