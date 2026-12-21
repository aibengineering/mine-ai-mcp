/**
 * A door's hinge and the use of a block by hand, on the 1.21.4 server (Mine Labs, 2026-12-01, plan
 * 2026-11-29-build-block-states T1; spec V1, V3, V5-V7, each confirmed for what is
 * measured here; unmeasured: an iron door, a powered block, a sneaking use):
 * - V1 A door put looking south faces south, both halves `open=false` with the same hinge. Full blocks of both heights on
 *   one side win over the click: stone or an `axis=y` log on its left (east, counter-clockwise of its facing) gives
 *   `left`, on its right `right`; an `oak_fence` counts for nothing. A door standing on its left gives `right`, on its
 *   right `left`. A tie (no neighbour, a doorway) leaves the click on the floor's top face: x 0.25 (the west, clockwise,
 *   half) gives `right`, 0.75 `left`.
 * - V3 An empty-hand use, not sneaking, toggles `open` of an oak door (both halves), an oak trapdoor and an oak gate; an
 *   iron trapdoor stays closed. The answer is two resends (the used cell, the cell beyond the clicked face), the change
 *   (a `block_change`, a door's two halves one `multi_block_change`), then the acknowledgement; a barrel opens its window
 *   and sets `open=true`, and `open=false` once the window is closed.
 * - V5 A trapdoor put on a side face faces that face (north here, looking east), on a top face opposite the look (west).
 * - V6 A south-facing gate opened from its north side stays south; from its south side it turns north.
 * - V7 An iron trapdoor used holding cobblestone (not sneaking) passes the click on: the cobblestone is put in the cell
 *   beyond the clicked face (above it) and taken from the hand.
 * Packets are logged by kind (`ANSWER_PACKETS`), so a packet of another kind (a chunk, an entity) never enters an asserted
 * list. The check returns the server ticks between two exact readings around each use as its note (1 or less, measured).
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { Vec3 } from "vec3";
import type { Block } from "prismarine-block";
import type { ContractCheck, ContractFixture } from "../checks.ts";
import { type ContractSubject, settleWithin } from "../subject.ts";
import { stackOf } from "../window-packets.ts";
import { ANSWER_WALL_MS, afterClientTicks, afterServerTicks, answerArrives } from "../server-answer.ts";
import { type PacketLog, logPackets } from "./packet-log.ts";

const { nextInteractionSequence } = createRequire(import.meta.url)("mineflayer/lib/interaction_sequence.js") as {
  nextInteractionSequence(bot: object): number | undefined;
};

/** Mineflayer's own wait for the block update is 5 s; a server on time answers in a tick or two. */
const PLACEMENT_WALL_MS = 6_000;
/** The look goes out with the client's next physics tick (its own clock; the server reads the packets in the order sent). */
const LOOK_CLIENT_TICKS = 2;
/** An answer's packets come in the tick of its acknowledgement: one more proven tick shows nothing followed. */
const AFTER_ACK_TICKS = 1;
/** The span the iron trapdoor's empty-hand use is watched for: nothing comes after its resends. */
const WATCH_TICKS = 40;
/** Mineflayer's yaws (`atan2(-x, -z)`): the look the door's and the trapdoor's facing read. */
const YAW = { north: 0, east: -Math.PI / 2, south: Math.PI } as const;
const UP = new Vec3(0, 1, 0);
const NORTH = new Vec3(0, 0, -1);
const SOUTH = new Vec3(0, 0, 1);
/** The hotbar slot no carried stack fills: the empty hand. */
const EMPTY_HOTBAR = 8;
const DOOR_HOTBAR = 0;
const TRAPDOOR_HOTBAR = 1;
const COBBLESTONE_HOTBAR = 2;
/** The hotbar's first slot in the inventory window (`inventory.js`). */
const HOTBAR_START = 36;
/** The kinds a placement or a use answers with, and the ones a use could add (a block event, a block entity, a level event). */
export const ANSWER_PACKETS = ["block_change", "multi_block_change", "set_slot", "window_items", "open_window", "acknowledge_player_digging", "sound_effect", "block_action", "tile_entity_data", "world_event"] as const;
const ACK = "acknowledge_player_digging";

type Local = readonly [number, number, number];
type Cell = ContractFixture["cells"][string];
type PlacementOptions = { delta?: Vec3; forceLook?: "ignore"; swingArm?: "right" };
type WithOptions = { _placeBlockWithOptions(reference: Block, face: Vec3, options: PlacementOptions): Promise<void> };

const stone = "stone";
const log = { name: "oak_log", properties: { axis: "y" } } as const;
const fence = "oak_fence";
const door = (half: "lower" | "upper") => ({ name: "oak_door", properties: { half, facing: "south", hinge: "left", open: false } }) as const;

/**
 * One door put on the floor looking south, clicked at `clickX` of the floor's top face (the door's cell has the same
 * x and z): its left is east (counter-clockwise of south), its right west. `left`/`right` stand at both heights on that
 * side; `doorOn` is a whole door there instead.
 */
interface DoorSetting {
  readonly label: string;
  readonly cell: Local;
  readonly clickX: 0.25 | 0.75;
  readonly left?: Cell;
  readonly right?: Cell;
  readonly doorOn?: "left" | "right";
  /** The hinge the server gave (measured). */
  readonly hinge: "left" | "right";
}

const DOOR_SETTINGS: readonly DoorSetting[] = [
  { label: "no neighbour, click west", cell: [-5, -60, -3], clickX: 0.25, hinge: "right" },
  { label: "no neighbour, click east", cell: [-2, -60, -3], clickX: 0.75, hinge: "left" },
  { label: "doorway, click west", cell: [1, -60, -3], clickX: 0.25, left: stone, right: stone, hinge: "right" },
  { label: "doorway, click east", cell: [4, -60, -3], clickX: 0.75, left: stone, right: stone, hinge: "left" },
  { label: "stone left only, click west", cell: [-5, -60, 1], clickX: 0.25, left: stone, hinge: "left" },
  { label: "stone right only, click east", cell: [-2, -60, 1], clickX: 0.75, right: stone, hinge: "right" },
  { label: "log left, fence right, click west", cell: [1, -60, 1], clickX: 0.25, left: log, right: fence, hinge: "left" },
  { label: "fence left, log right, click east", cell: [4, -60, 1], clickX: 0.75, left: fence, right: log, hinge: "right" },
  { label: "door left, click east", cell: [-5, -60, 5], clickX: 0.75, doorOn: "left", hinge: "right" },
  { label: "door right, click west", cell: [-2, -60, 5], clickX: 0.25, doorOn: "right", hinge: "left" },
];

/** A door's placement answer, cells from the lower half: the clicked floor's resend, the lower half, both halves together, the slot, the acknowledgement. */
const DOOR_PLACED = ["block_change(0,-1,0 stone)", "block_change(0,0,0 oak_door)", "multi_block_change", "set_slot", ACK];

/** The trapdoors put by the bot (V5) and the blocks used (V3, V6, V7). */
const TRAPDOOR_SIDE_STONE: Local = [1, -60, 5];
const TRAPDOOR_SIDE_CELL: Local = [1, -60, 4];
const TRAPDOOR_TOP_CELL: Local = [4, -60, 5];
const GATE: Local = [-1, -60, -1];
/** Off the cells the bot stands in to put the doors (each door's x, two cells north). */
const IRON_TRAPDOOR: Local = [3, -60, -1];
const BARREL: Local = [-4, -60, -1];
/** The click point on a bottom trapdoor's top face (its shape is 3/16 high). */
const TRAPDOOR_TOP_CLICK = new Vec3(0.5, 0.1875, 0.5);

const key = ([x, y, z]: Local) => `${x},${y},${z}`;
const plus = ([x, y, z]: Local, dx: number, dy: number, dz: number): Local => [x + dx, y + dy, z + dz];

/** The neighbour cells of a setting: east is the door's left, west its right. */
function settingCells({ cell, left, right, doorOn }: DoorSetting): [string, Cell][] {
  const sides: [Local, Cell | undefined][] = [[plus(cell, 1, 0, 0), left], [plus(cell, -1, 0, 0), right]];
  const blocks = sides.flatMap(([side, block]): [string, Cell][] => (block === undefined ? [] : [[key(side), block], [key(plus(side, 0, 1, 0)), block]]));
  const doorCells = doorOn === undefined ? [] : [plus(cell, doorOn === "left" ? 1 : -1, 0, 0)];
  return [...blocks, ...doorCells.flatMap((lower): [string, Cell][] => [[key(lower), door("lower")], [key(plus(lower, 0, 1, 0)), door("upper")]])];
}

/**
 * The packets of a log in arrival order, by name; a `block_change` also names its cell as the offset from `origin` (a
 * world cell) and the block it sets.
 */
export function answerPacketNames(subject: ContractSubject, log: PacketLog, origin: Vec3): string[] {
  const { registry } = subject.bot;
  return log.packets.map(({ name, packet }) => {
    const location = packet.location as { x: number; y: number; z: number } | undefined;
    if (name !== "block_change" || location === undefined) return name;
    const block = registry.blocksByStateId[packet.type as number]?.name ?? "?";
    return `block_change(${location.x - origin.x},${location.y - origin.y},${location.z - origin.z} ${block})`;
  });
}

/** The states of the block at an arena-local cell, as strings. */
function statesAt(subject: ContractSubject, cell: Local): Record<string, string> {
  const block = subject.bot.blockAt(subject.world(cell));
  return Object.fromEntries(Object.entries(block?.getProperties() ?? {}).map(([name, value]) => [name, String(value)]));
}

/** A door's two halves: name, `half`, `hinge`, `open`, `facing`. */
function doorAt(subject: ContractSubject, lower: Local): string[] {
  return [lower, plus(lower, 0, 1, 0)].map((cell) => {
    const { half, hinge, open, facing } = statesAt(subject, cell);
    return `${subject.bot.blockAt(subject.world(cell))?.name} ${half} ${hinge} open=${open} ${facing}`;
  });
}

/**
 * Teleport the body to `feet` (arena-local). The fake's teleport needs a held body, which stops its physics: the hold
 * ends with the teleport, so the look after it is sent by the client's own physics (`afterClientTicks`).
 */
async function teleportHeld(subject: ContractSubject, feet: Local): Promise<void> {
  using _body = subject.holdBodyStill();
  await subject.teleportFeet(subject.world(feet));
}

/** Stand at `feet` (arena-local) looking at `yaw`, the look sent to the server. */
async function standLooking(subject: ContractSubject, feet: Local, yaw: number): Promise<void> {
  await teleportHeld(subject, feet);
  await subject.bot.look(yaw, 0, true);
  await afterClientTicks(subject, LOOK_CLIENT_TICKS, "the look");
}

/** Put the held block with `_placeBlockWithOptions` against `face` of `reference` at `delta`; resolves with the packets heard (cells from the destination). */
async function placeAt(subject: ContractSubject, reference: Local, face: Vec3, delta: Vec3): Promise<string[]> {
  const { bot } = subject;
  const block = bot.blockAt(subject.world(reference))!;
  const heard = logPackets(subject, ANSWER_PACKETS);
  const names = () => answerPacketNames(subject, heard, block.position.plus(face));
  try {
    const placing = (bot as unknown as WithOptions)._placeBlockWithOptions(block, face, { delta, forceLook: "ignore", swingArm: "right" });
    const settled = await settleWithin(subject, placing, PLACEMENT_WALL_MS);
    assert.ok(settled !== null && settled.error === undefined, `_placeBlockWithOptions against ${key(reference)}: ${settled?.error?.message ?? "never ended"}`);
    await answerArrives(subject, () => names().includes(ACK), `the placement against ${key(reference)}`, () => names().join(" "));
    await afterServerTicks(subject, AFTER_ACK_TICKS, `the placement against ${key(reference)}`);
    return names();
  } finally {
    heard.stop();
  }
}

/** Use the block at `cell` by its `face` at `cursor`, with whatever the hand holds, not sneaking: `block_place` with the main hand, as `sign-answers.ts` sends it. */
function useBlock(subject: ContractSubject, cell: Local, face: Vec3, cursor: Vec3): void {
  const { bot } = subject;
  const direction = face.y < 0 ? 0 : face.y > 0 ? 1 : face.z < 0 ? 2 : face.z > 0 ? 3 : face.x < 0 ? 4 : 5;
  bot._client.write("block_place", {
    location: subject.world(cell), direction, hand: 0, cursorX: cursor.x, cursorY: cursor.y, cursorZ: cursor.z,
    insideBlock: false, sequence: nextInteractionSequence(bot), worldBorderHit: false,
  });
  bot.swingArm("right");
}

/** What one use brought back: the packets until its acknowledgement and `watchTicks` proven ticks on, and the server ticks between exact readings around it. */
interface UseAnswer {
  readonly packets: string[];
  readonly ticks: number;
}

/**
 * The server's tick now, exact (`subject.serverGameTime`). On the fake that read is an answer the clock must run: it
 * settles within the answer bound, or the check fails with what it said.
 */
export async function serverTimeNow(subject: ContractSubject, what: string): Promise<number> {
  // wall bound: a time query is answered by the server's reply, not paced by its ticks; a stopped server fails after ANSWER_WALL_MS.
  const settled = await settleWithin(subject, subject.serverGameTime(), ANSWER_WALL_MS);
  if (settled?.value === undefined) throw new Error(`${what}: the server's time did not answer within ${ANSWER_WALL_MS} ms: ${settled?.error?.message ?? "no answer"}`);
  return settled.value;
}

async function useAndHear(subject: ContractSubject, cell: Local, face: Vec3, cursor: Vec3, watchTicks = AFTER_ACK_TICKS): Promise<UseAnswer> {
  const heard = logPackets(subject, ANSWER_PACKETS);
  const names = () => answerPacketNames(subject, heard, subject.world(cell));
  try {
    const before = await serverTimeNow(subject, `the use of ${key(cell)}: before`);
    useBlock(subject, cell, face, cursor);
    await answerArrives(subject, () => names().includes(ACK), `the use of ${key(cell)}`, () => names().join(" "));
    const after = await serverTimeNow(subject, `the use of ${key(cell)}: after`);
    await afterServerTicks(subject, watchTicks, `the use of ${key(cell)}`);
    return { packets: names(), ticks: after - before };
  } finally {
    heard.stop();
  }
}

/** The answer to a use by its face `(dx,dy,dz)` that changes the block (one `block_change`, `multi` for a door's two halves). */
const usedAnswer = (block: string, beyond: string, change: string) => [`block_change(0,0,0 ${block})`, `block_change(${beyond} air)`, change, ACK];

/** V1: each setting's door, both halves. */
async function placeDoors(subject: ContractSubject): Promise<void> {
  subject.bot.setQuickBarSlot(DOOR_HOTBAR);
  for (const setting of DOOR_SETTINGS) {
    const [x, y, z] = setting.cell;
    await standLooking(subject, [x + 0.5, y, z - 1.5], YAW.south);
    const packets = await placeAt(subject, plus(setting.cell, 0, -1, 0), UP, new Vec3(setting.clickX, 1, 0.5));
    assert.deepEqual(packets, DOOR_PLACED, `${setting.label}: the placement's packets`);
    const { hinge } = setting;
    assert.deepEqual(doorAt(subject, setting.cell), [`oak_door lower ${hinge} open=false south`, `oak_door upper ${hinge} open=false south`], `${setting.label}: the door`);
  }
}

/** V3: the first door used by hand opens both halves, used again closes them. */
async function useDoor(subject: ContractSubject, ticks: number[]): Promise<void> {
  const { cell, hinge } = DOOR_SETTINGS[0]!;
  await standLooking(subject, [cell[0] + 0.5, cell[1], cell[2] - 1.5], YAW.south);
  subject.bot.setQuickBarSlot(EMPTY_HOTBAR);
  for (const open of [true, false]) {
    const answer = await useAndHear(subject, cell, NORTH, new Vec3(0.5, 0.5, 0));
    assert.deepEqual(answer.packets, usedAnswer("oak_door", "0,0,-1", "multi_block_change"), `the door's use to open=${open}`);
    assert.deepEqual(doorAt(subject, cell), [`oak_door lower ${hinge} open=${open} south`, `oak_door upper ${hinge} open=${open} south`], `the door used to open=${open}`);
    ticks.push(answer.ticks);
  }
}

/** V5 and V3: an oak trapdoor put on a stone's north face and one on the floor's top face, looking east; the first used by hand. */
async function placeAndUseTrapdoors(subject: ContractSubject, ticks: number[]): Promise<void> {
  subject.bot.setQuickBarSlot(TRAPDOOR_HOTBAR);
  await standLooking(subject, [-0.5, -60, 3.5], YAW.east);
  await placeAt(subject, TRAPDOOR_SIDE_STONE, NORTH, new Vec3(0.5, 0.25, 0));
  assert.deepEqual(statesAt(subject, TRAPDOOR_SIDE_CELL), { facing: "north", half: "bottom", open: "false", powered: "false", waterlogged: "false" }, "a trapdoor put on a north face looking east faces the face");
  await standLooking(subject, [2.5, -60, 5.5], YAW.east);
  await placeAt(subject, plus(TRAPDOOR_TOP_CELL, 0, -1, 0), UP, new Vec3(0.5, 1, 0.5));
  assert.deepEqual(statesAt(subject, TRAPDOOR_TOP_CELL), { facing: "west", half: "bottom", open: "false", powered: "false", waterlogged: "false" }, "a trapdoor put on a top face looking east faces opposite the look");
  subject.bot.setQuickBarSlot(EMPTY_HOTBAR);
  const answer = await useAndHear(subject, TRAPDOOR_SIDE_CELL, UP, TRAPDOOR_TOP_CLICK);
  assert.deepEqual(answer.packets, usedAnswer("oak_trapdoor", "0,1,0", "block_change(0,0,0 oak_trapdoor)"), "the trapdoor's use");
  assert.equal(statesAt(subject, TRAPDOOR_SIDE_CELL).open, "true", "an oak trapdoor used by hand opens");
  ticks.push(answer.ticks);
}

/** V6: the south-facing gate used from its north side (open, then closed), then from its south side. */
async function useGate(subject: ContractSubject, ticks: number[]): Promise<void> {
  subject.bot.setQuickBarSlot(EMPTY_HOTBAR);
  const [x, y, z] = GATE;
  const uses = [
    { side: "north", feet: [x + 0.5, y, z - 1.5] as Local, yaw: YAW.south, face: NORTH, cursor: new Vec3(0.5, 0.5, 0), beyond: "0,0,-1", after: { open: "true", facing: "south" } },
    { side: "north", feet: [x + 0.5, y, z - 1.5] as Local, yaw: YAW.south, face: NORTH, cursor: new Vec3(0.5, 0.5, 0), beyond: "0,0,-1", after: { open: "false", facing: "south" } },
    { side: "south", feet: [x + 0.5, y, z + 1.5] as Local, yaw: YAW.north, face: SOUTH, cursor: new Vec3(0.5, 0.5, 1), beyond: "0,0,1", after: { open: "true", facing: "north" } },
  ];
  for (const use of uses) {
    await standLooking(subject, use.feet, use.yaw);
    const answer = await useAndHear(subject, GATE, use.face, use.cursor);
    assert.deepEqual(answer.packets, usedAnswer("oak_fence_gate", use.beyond, "block_change(0,0,0 oak_fence_gate)"), `the gate's use from its ${use.side} side`);
    const { open, facing } = statesAt(subject, GATE);
    assert.deepEqual({ open, facing }, use.after, `the gate used from its ${use.side} side`);
    ticks.push(answer.ticks);
  }
}

/** V3 and V7: an iron trapdoor used by hand stays closed (watched 40 ticks); used holding cobblestone, the cobblestone goes above it. */
async function useIronTrapdoor(subject: ContractSubject, ticks: number[]): Promise<void> {
  const { bot } = subject;
  await standLooking(subject, [0.5, -60, 0.5], YAW.east);
  bot.setQuickBarSlot(EMPTY_HOTBAR);
  const above = plus(IRON_TRAPDOOR, 0, 1, 0);
  const byHand = await useAndHear(subject, IRON_TRAPDOOR, UP, TRAPDOOR_TOP_CLICK, WATCH_TICKS);
  assert.deepEqual(byHand.packets, ["block_change(0,0,0 iron_trapdoor)", "block_change(0,1,0 air)", ACK], "an iron trapdoor used by hand: the resends only");
  assert.equal(statesAt(subject, IRON_TRAPDOOR).open, "false", "an iron trapdoor used by hand stays closed");
  bot.setQuickBarSlot(COBBLESTONE_HOTBAR);
  const holding = await useAndHear(subject, IRON_TRAPDOOR, UP, TRAPDOOR_TOP_CLICK);
  assert.deepEqual(holding.packets, ["block_change(0,0,0 iron_trapdoor)", "block_change(0,1,0 cobblestone)", "block_change(0,1,0 cobblestone)", "set_slot", ACK], "an iron trapdoor used holding cobblestone: the placement's answer");
  assert.equal(statesAt(subject, IRON_TRAPDOOR).open, "false", "the iron trapdoor stays closed");
  assert.equal(bot.blockAt(subject.world(above))?.name, "cobblestone", "the held cobblestone is put above the iron trapdoor");
  assert.equal(stackOf(bot.inventory.slots[HOTBAR_START + COBBLESTONE_HOTBAR]), null, "the cobblestone was taken from the hand");
  ticks.push(byHand.ticks, holding.ticks);
}

/** A barrel used by hand opens its window and sets `open`, which goes back once the window is closed. */
async function useBarrel(subject: ContractSubject, ticks: number[]): Promise<void> {
  const { bot } = subject;
  bot.setQuickBarSlot(EMPTY_HOTBAR);
  const answer = await useAndHear(subject, BARREL, UP, new Vec3(0.5, 1, 0.5));
  assert.deepEqual(answer.packets, ["sound_effect", "open_window", "window_items", "block_change(0,0,0 barrel)", "block_change(0,1,0 air)", "block_change(0,0,0 barrel)", ACK], "the barrel's use");
  assert.equal(statesAt(subject, BARREL).open, "true", "a barrel used opens");
  assert.equal(bot.currentWindow?.type, "minecraft:generic_9x3", "the barrel's window");
  bot.closeWindow(bot.currentWindow!);
  await answerArrives(subject, () => statesAt(subject, BARREL).open === "false", "the barrel's close");
  ticks.push(answer.ticks);
}

export const doorHingeAndUse: ContractCheck = {
  name: "door-hinge-and-use",
  fixture: {
    cells: {
      ...Object.fromEntries(DOOR_SETTINGS.flatMap(settingCells)),
      [key(TRAPDOOR_SIDE_STONE)]: stone,
      [key(GATE)]: { name: "oak_fence_gate", properties: { facing: "south" } },
      [key(IRON_TRAPDOOR)]: { name: "iron_trapdoor", properties: { facing: "north", half: "bottom" } },
      [key(BARREL)]: "barrel",
    },
    carried: { oak_door: DOOR_SETTINGS.length, oak_trapdoor: 2, cobblestone: 1 },
    position: [0.5, -60, 0.5],
    // V3 measured the iron trapdoor shut by hand; iron doors are unmeasured, so no other block is named.
    opensByHand: (name) => name !== "iron_trapdoor",
  },
  // Bare bot: our runtime would act on the blocks she places.
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  async run(subject) {
    const ticks: number[] = [];
    await placeDoors(subject);
    await useDoor(subject, ticks);
    await placeAndUseTrapdoors(subject, ticks);
    await useGate(subject, ticks);
    await useIronTrapdoor(subject, ticks);
    await useBarrel(subject, ticks);
    return `server ticks around each use (exact readings before the send and after the acknowledgement): ${ticks.join(" ")}`;
  },
};
