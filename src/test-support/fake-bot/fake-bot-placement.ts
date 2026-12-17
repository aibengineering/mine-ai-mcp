/**
 * The fake bot's block placement. `_genericPlace` is Mineflayer's own `generic_place.js` (the look at the face, the swing,
 * the click with its cursor inside the face, the sequence), installed on the bot; `_placeBlockWithOptions` and
 * `placeBlock` mirror `place_block.js` line for line, but for its timer, which is the fake clock's (the library's is the
 * global `setTimeout`, which a manual clock does not move). The server's answer is as the 1.21.4 server gave it (contract
 * check `place-block-with-options`, Mine Labs 2026-10-23): the clicked block, the placed block twice, the slot, then the
 * acknowledgement of the click's sequence; a slab or a stair on a side face takes the half the click was in, on the top
 * face the bottom half; a taken destination is only acknowledged (Mineflayer's own wait then runs out).
 * A bed is put whole: its foot at the destination and its head one block on, the way she looks (`facing`), and the server
 * resends the destination once (the chunk's own change carries both halves, as a `multi_block_change` the fake does not send).
 * Mineflayer emits a `blockUpdate` for every `block_change` packet, so the cell of a block put alone hears two, both to the
 * placed block, within one tick (contract check `placement-block-update`, Mine Labs 2026-10-24, 10 of 10 runs), and the
 * clicked block hears one, unchanged (`blocks.js` `updateBlockState`; the game was measured to send the packet).
 * Vanilla's rules, not measured: a creative bot keeps its stack, a stair's facing and shape, a slab onto a slab, a bed's head
 * needing an empty cell (nothing is put otherwise), the server's yaw being the client's at the moment it answers.
 */
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { type MineflayerBlock, blockClass } from "../../navigation/mineflayer/world.js";
import { hasItemFamily, signBlockFor } from "../../world/item-families.js";
import { itemTagsOf } from "../../world/item-tags.js";
import type { FakeBot } from "./fake-bot.js";
import { FACE_VECTORS } from "./fake-bot-look.js";
import type { FakeClock } from "./fake-clock.js";
import { EQUIPMENT_SLOTS, type FakeInventory, itemOf } from "./fake-inventory.js";
import type { FakeServer } from "./fake-server.js";
import type { FakeSigns } from "./fake-bot-signs.js";
import type { FakeWindows } from "./fake-window-server.js";
import { type FakeCell, type FakeWorld, blockUpdateEventOf } from "./fake-world.js";

const require = createRequire(import.meta.url);

/** Mineflayer's wait for a placement's block update, counted from the packet (`place_block.js`). */
const PLACEMENT_TIMEOUT_MS = 5_000;
/** `block_place`'s hand: 0 the main hand, 1 the off hand. */
const OFF_HAND = 1;
/** `arm_animation`'s hand for each arm (`entities.js` `swingArm`). */
const ARM_HANDS = { right: 0, left: 1 } as const;
/** A click above this share of a face's height is in its upper half. */
const UPPER_HALF = 0.5;
const SLABS_TAG = "slabs";
const STAIRS_TAG = "stairs";

/** What `place_block.js` takes: the half a stair or slab is clicked in, the exact cursor, whether to turn the head, the hand and the arm. */
export interface PlacementOptions {
  readonly half?: "top" | "bottom";
  readonly delta?: Vec3;
  readonly forceLook?: boolean | "ignore";
  readonly offhand?: boolean;
  readonly swingArm?: "right" | "left";
  readonly showHand?: boolean;
}
export type PlaceBlockWithOptions = (referenceBlock: MineflayerBlock, faceVector: Vec3, options: PlacementOptions) => Promise<void>;

type GenericPlace = (referenceBlock: MineflayerBlock, faceVector: Vec3, options: PlacementOptions & { onSent?: (sequence: number | undefined) => void }) => Promise<void>;
type PlacingBot = FakeBot & { _genericPlace: GenericPlace };

/** What the client wrote to place a block (`generic_place.js`, the 1.21.4 packet). */
interface BlockPlaceClick {
  readonly location: Vec3;
  readonly direction: number;
  readonly hand: number;
  readonly cursorX: number;
  readonly cursorY: number;
  readonly sequence?: number;
}

type Outcome =
  | { readonly kind: "changed"; readonly before: MineflayerBlock | null; readonly after: MineflayerBlock | null }
  | { readonly kind: "unchanged"; readonly name: string }
  | { readonly kind: "timeout" }
  | { readonly kind: "ended" };

type PlacementParts = { clock: FakeClock; server: FakeServer; world: FakeWorld; inventory: FakeInventory; windows: FakeWindows; signs: FakeSigns; takesClick: (location: Vec3) => boolean };

/** What `place_block.js` listens to while a placement runs, and what it learns from it. */
interface PlacementWatch {
  /** The destination as it was when the click was sent. */
  oldBlock(): MineflayerBlock | null;
  /** The click went out with this sequence; the connection ending before it throws. */
  sent(sequence: number | undefined): void;
  stop(): void;
}

/** The listeners of `place_block.js`: the destination's update, the server's correction with its acknowledgement, the end of the connection. */
function watchPlacement(bot: PlacingBot, destination: Vec3, finish: (outcome: Outcome) => void, endPlacement: () => void): PlacementWatch {
  const client = bot._client;
  const eventName = blockUpdateEventOf(destination);
  let oldBlock = bot.blockAt(destination);
  let isSent = false;
  let sequence: number | undefined;
  let correctedState: number | undefined;
  let acknowledged = false;
  let ended = false;

  const onBlockUpdate = (before: MineflayerBlock | null, after: MineflayerBlock | null) => {
    if (isSent && (!before || !after || before.type !== after.type)) finish({ kind: "changed", before, after });
  };
  const observeProcessed = () => {
    // An acknowledgement proves processing, not success. A post-send server correction must also show the original state still at the destination.
    if (acknowledged && correctedState !== undefined && correctedState === oldBlock?.stateId && bot.blockAt(destination)?.stateId === correctedState) {
      finish({ kind: "unchanged", name: bot.blockAt(destination)!.name });
    }
  };
  const onCorrection = (packet: { location: Vec3; type: number }) => {
    if (!isSent || !destination.equals(packet.location)) return;
    correctedState = packet.type;
    observeProcessed();
  };
  const onAcknowledgement = (packet: { sequenceId: number }) => {
    if (sequence === undefined || !Number.isInteger(packet.sequenceId) || packet.sequenceId < sequence) return;
    acknowledged = true;
    observeProcessed();
  };
  const onEnd = () => {
    ended = true;
    endPlacement();
    finish({ kind: "ended" });
  };

  bot.on(eventName, onBlockUpdate);
  client.on("end", onEnd);
  const sequenced = bot.registry.version[">="]("1.19");
  if (sequenced) {
    client.on("block_change", onCorrection);
    client.on("acknowledge_player_digging", onAcknowledgement);
  }
  return {
    oldBlock: () => oldBlock,
    sent(sentSequence) {
      if (ended) throw new Error("Connection ended while placing block");
      oldBlock = bot.blockAt(destination);
      sequence = sentSequence;
      isSent = true;
    },
    stop() {
      bot.removeListener(eventName, onBlockUpdate);
      client.removeListener("end", onEnd);
      client.removeListener("block_change", onCorrection);
      client.removeListener("acknowledge_player_digging", onAcknowledgement);
    },
  };
}

/** `place_block.js` `placeBlockWithOptions`: `_genericPlace`, then the cell's update, the server's correction with its acknowledgement, the end of the connection, or 5 s of nothing. */
async function placeBlockWithOptions(bot: PlacingBot, clock: FakeClock, referenceBlock: MineflayerBlock, faceVector: Vec3, options: PlacementOptions): Promise<void> {
  const destination = referenceBlock.position.plus(faceVector);
  let cancelTimeout = () => undefined as void;
  let endPlacement = () => undefined as void;
  let finish = (_outcome: Outcome) => undefined as void;
  const disconnected = new Promise<void>((resolve) => void (endPlacement = resolve));
  const observed = new Promise<Outcome>((resolve) => void (finish = resolve));
  const watch = watchPlacement(bot, destination, finish, endPlacement);
  try {
    await Promise.race([
      bot._genericPlace(referenceBlock, faceVector, { ...options, onSent: (sequence) => watch.sent(sequence) }),
      disconnected.then(() => {
        throw new Error("Connection ended while placing block");
      }),
    ]);
    const [oldBlock, current] = [watch.oldBlock(), bot.blockAt(destination)];
    if (oldBlock && current && oldBlock.type !== current.type) finish({ kind: "changed", before: oldBlock, after: current });
    // Preserve the existing timeout when the protocol or server supplies no conclusive correction/ack pair. It starts after the placement is sent.
    cancelTimeout = clock.after(PLACEMENT_TIMEOUT_MS, () => finish({ kind: "timeout" }));
    const result = await observed;
    if (result.kind === "unchanged") throw new Error(`Server processed placement, but block at ${destination} is still ${result.name}`);
    if (result.kind === "ended") throw new Error("Connection ended while placing block");
    if (result.kind === "timeout") throw new Error(`Event ${blockUpdateEventOf(destination)} did not fire within timeout of ${PLACEMENT_TIMEOUT_MS}ms`);
    const { before, after } = result;
    // `blockUpdate` emits (null, null) when the world unloads.
    if (!before && !after) return;
    if (before?.type === after?.type) throw new Error(`No block has been placed : the block is still ${before?.name}`);
    bot.emit("blockPlaced" as never, before as never, after as never);
  } finally {
    cancelTimeout();
    watch.stop();
  }
}

/** The half a stair or slab is in when clicked on `face` at `cursorY` of the face's height: the top face gives the bottom half, the bottom face the top half. */
function halfClicked(face: Vec3, cursorY: number): "top" | "bottom" {
  if (face.y !== 0) return face.y > 0 ? "bottom" : "top";
  return cursorY > UPPER_HALF ? "top" : "bottom";
}

/** A cell a placement fills, and the block it holds. */
interface PlacedCell {
  readonly cell: Vec3;
  readonly block: FakeCell;
}

/** The side a look faces, as the game's `getDirection` names it: the nearest of the four (Mineflayer's yaw 0 faces north, a quarter turn left is west). */
export function facingOfYaw(yaw: number): { name: "north" | "south" | "west" | "east"; vector: Vec3 } {
  const x = -Math.sin(yaw);
  const z = -Math.cos(yaw);
  if (Math.abs(x) > Math.abs(z)) return x > 0 ? { name: "east", vector: new Vec3(1, 0, 0) } : { name: "west", vector: new Vec3(-1, 0, 0) };
  return z > 0 ? { name: "south", vector: new Vec3(0, 0, 1) } : { name: "north", vector: new Vec3(0, 0, -1) };
}

/** The block `name` with the states named set and every other state at the block's default (a state left out would read as the first of its values). */
function blockWith(bot: FakeBot, name: string, states: Record<string, string>): FakeCell {
  const defaults = blockClass(bot).fromStateId(bot.registry.blocksByName[name]!.defaultState!, 0).getProperties();
  return { name, properties: { ...defaults, ...states } };
}

/** The compass name of a horizontal vector (the nearest of the four). */
export function directionOf(vector: Vec3): "north" | "south" | "west" | "east" {
  if (Math.abs(vector.x) > Math.abs(vector.z)) return vector.x > 0 ? "east" : "west";
  return vector.z > 0 ? "south" : "north";
}

/** A block whose collision is the whole cube: a stone or a log counts for a door's hinge; a fence or a door does not. */
function isFullBlock(block: MineflayerBlock | null): boolean {
  return block !== null && block.shapes.length === 1 && block.shapes[0]!.join() === "0,0,0,1,1,1";
}

/**
 * A door's two halves, facing the look. The hinge is on the side with more full blocks, where a door of its own name on the
 * far side counts for the near hinge; a tie goes to the click's side of the cell (contract check `door-hinge-and-use` V1,
 * measured for a door on a floor, south-facing; the rest is vanilla's rule, unmeasured).
 */
function doorCells(bot: FakeBot, world: FakeWorld, name: string, destination: Vec3, cursorX: number): PlacedCell[] {
  const look = facingOfYaw(bot.entity.yaw);
  const left = new Vec3(look.vector.z, 0, -look.vector.x);
  const column = (side: Vec3) => [destination.plus(side), destination.plus(side).offset(0, 1, 0)];
  const leftCells = column(left);
  const rightCells = column(left.scaled(-1));
  const count = (cells: Vec3[], matches: (block: MineflayerBlock | null) => boolean) => cells.filter((cell) => matches(world.blockAt(cell))).length;
  const sameDoor = (block: MineflayerBlock | null) => block?.name === name;
  const leftScore = count(leftCells, isFullBlock) + count(rightCells, sameDoor);
  const rightScore = count(rightCells, isFullBlock) + count(leftCells, sameDoor);
  let hinge: "left" | "right" = cursorX < UPPER_HALF ? "right" : "left";
  if (leftScore !== rightScore) hinge = leftScore > rightScore ? "left" : "right";
  const states = { facing: look.name, hinge };
  return [
    { cell: destination, block: blockWith(bot, name, { ...states, half: "lower" }) },
    { cell: destination.offset(0, 1, 0), block: blockWith(bot, name, { ...states, half: "upper" }) },
  ];
}

/** The cells a held block item fills at `destination`: a slab or stair in the half the click was in, a bed whole, a door both halves, a trapdoor turned, any other block in its default state. */
/** Whether the block's registry states include `state`: a door has `hinge`, a trapdoor `open` and `half` without one. */
function hasState(bot: FakeBot, name: string, state: string): boolean {
  return (bot.registry.blocksByName[name]?.states ?? []).some((candidate: { name: string }) => candidate.name === state);
}

/** A slab, read from the registry: its `type` state lists `double` (as the runtime's `takesTwoSlabs`). */
function takesDouble(bot: FakeBot, name: string): boolean {
  const states = bot.registry.blocksByName[name]?.states ?? [];
  return states.some((state) => state.name === "type" && state.values?.includes("double") === true);
}

function isDoor(bot: FakeBot, name: string): boolean {
  return hasState(bot, name, "hinge");
}

function isTrapdoor(bot: FakeBot, name: string): boolean {
  return hasState(bot, name, "open") && hasState(bot, name, "half") && !hasState(bot, name, "hinge");
}

function placedCells(bot: FakeBot, world: FakeWorld, name: string, destination: Vec3, face: Vec3, cursor: { readonly x: number; readonly y: number }): PlacedCell[] {
  if (hasItemFamily(bot, name, "sign")) {
    // Underside refusal is unmeasured; T1 measured top and side only (2026-11-15).
    if (face.y < 0) return [];
    const block = signBlockFor(bot, name, face.y > 0 ? "ground" : "wall");
    if (block === null) return [];
    const facing = face.x > 0 ? "east" : face.x < 0 ? "west" : face.z > 0 ? "south" : "north";
    const rotation = String(((Math.round(-bot.entity.yaw * 8 / Math.PI) % 16) + 16) % 16);
    return [{ cell: destination, block: blockWith(bot, block, face.y > 0 ? { rotation } : { facing }) }];
  }
  if (itemTagsOf(name, bot.version).includes(SLABS_TAG)) return [{ cell: destination, block: blockWith(bot, name, { type: halfClicked(face, cursor.y) }) }];
  if (itemTagsOf(name, bot.version).includes(STAIRS_TAG)) return [{ cell: destination, block: blockWith(bot, name, { half: halfClicked(face, cursor.y) }) }];
  if (isDoor(bot, name)) return doorCells(bot, world, name, destination, cursor.x);
  if (isTrapdoor(bot, name)) {
    // A side face turns the trapdoor to that face; the top or bottom face to the side opposite the look (contract check `door-hinge-and-use` V5).
    const facing = face.y === 0 ? directionOf(face) : directionOf(facingOfYaw(bot.entity.yaw).vector.scaled(-1));
    return [{ cell: destination, block: blockWith(bot, name, { facing, half: halfClicked(face, cursor.y) }) }];
  }
  if (hasItemFamily(bot, name, "bed")) {
    const facing = facingOfYaw(bot.entity.yaw);
    return [
      { cell: destination, block: blockWith(bot, name, { part: "foot", facing: facing.name }) },
      { cell: destination.plus(facing.vector), block: blockWith(bot, name, { part: "head", facing: facing.name }) },
    ];
  }
  return [{ cell: destination, block: name }];
}

/**
 * The server sends a block as the client's `block_change` packet; Mineflayer sets the state it carries and the world
 * emits a `blockUpdate` for it, changed or not. The update of the first packet that changes the cell is `setCell`'s own,
 * so only a packet that repeats the state the world already has (`repeats`) emits its update here.
 */
export function sendBlockChange(bot: FakeBot, world: FakeWorld, cell: Vec3, repeats: boolean): void {
  // Mineflayer's own `block_change` listener (the world and its update) runs before `place_block.js`'s.
  if (repeats) world.resend(cell);
  bot._client.emit("block_change", { location: { x: cell.x, y: cell.y, z: cell.z }, type: world.getBlockStateId(cell) });
}

/**
 * A `multi_block_change` for cells of one section (Mineflayer's `blocks.js` reads the section's coordinates and each record's
 * y inside it). The cells' updates come from `setCell`, so the packet only tells the client what the world already holds.
 */
export function sendMultiBlockChange(bot: FakeBot, world: FakeWorld, cells: readonly Vec3[]): void {
  const first = cells[0]!;
  bot._client.emit("multi_block_change", {
    chunkCoordinates: { x: Math.floor(first.x / 16), y: Math.floor(first.y / 16), z: Math.floor(first.z / 16) },
    records: cells.map((cell) => ({ horizontalPos: ((cell.x & 15) << 4) | (cell.z & 15), y: cell.y & 15, blockId: world.getBlockStateId(cell) })),
  });
}

/** Deliver the remaining sign packets on the next server tick, including through a stall. */
function afterNextTick(server: FakeServer, answer: () => void): void {
  const remove = server.onTick(() => { remove(); answer(); });
}

/** Deliver the sign's later block, entity, slot and acknowledgement packets. */
function finishSignPlacement(bot: FakeBot, parts: PlacementParts, destination: Vec3, held: NonNullable<FakeInventory["heldItem"]>, acknowledge: () => void): void {
  sendBlockChange(bot, parts.world, destination, true);
  parts.signs.sendText(destination);
  if (bot.game.gameMode !== "creative") {
    const Item = require("prismarine-item")(bot.registry);
    const remaining = held.count > 1 ? itemOf(bot.registry, held.name, held.count - 1) : null;
    bot.updateHeldItem();
    bot._client.emit("set_slot", { windowId: 0, stateId: 0, slot: held.slot, item: Item.toNotch(remaining) });
  }
  acknowledge();
}

/**
 * A slab that takes the held one instead of filling the destination: `self` when the clicked single slab takes it (through its
 * open face, or its side face in the half it does not fill), `neighbour` when the destination holds a single slab of the same name
 * (contract check `slab-merge`, 1.21.4), else null.
 */
function mergeOf(bot: FakeBot, world: FakeWorld, name: string, clicked: Vec3, destination: Vec3, face: Vec3, cursorY: number): "self" | "neighbour" | null {
  if (!takesDouble(bot, name)) return null;
  const single = (cell: Vec3): string | null => {
    const block = world.blockAt(cell);
    if (block?.name !== name) return null;
    const type = block.getProperties().type as string;
    return type === "double" ? null : type;
  };
  const half = single(clicked);
  if (half !== null) {
    const openFace = face.y !== 0 && (face.y > 0) === (half === "bottom");
    const sideHalf = face.y === 0 && halfClicked(face, cursorY) !== half;
    if (openFace || sideHalf) return "self";
  }
  return single(destination) !== null ? "neighbour" : null;
}

/** The server's side of a click on a block's face: the held block put in an empty destination, one taken from the stack outside creative, then the acknowledgement. */
function answerPlacement(bot: FakeBot, parts: PlacementParts, click: BlockPlaceClick, face: Vec3): void {
  const { world, inventory } = parts;
  const destination = click.location.plus(face);
  const held = click.hand === OFF_HAND ? (inventory.slots[EQUIPMENT_SLOTS["off-hand"]] ?? null) : inventory.heldItem;
  const block = held === null ? undefined : bot.registry.blocksByName[held.name];
  const acknowledge = () => void bot._client.emit("acknowledge_player_digging", { sequenceId: click.sequence });
  if (parts.signs.isSign(click.location)) {
    sendBlockChange(bot, world, click.location, true);
    parts.signs.open(click.location);
    sendBlockChange(bot, world, click.location, true);
    sendBlockChange(bot, world, click.location, true);
    return afterNextTick(parts.server, acknowledge);
  }
  // 1.21.4 sends the cursor as a share of the face; older versions as sixteenths.
  const share = (value: number) => (bot.supportFeature("blockPlaceHasHandAndIntCursor") ? value / 16 : value);
  const cursor = { x: share(click.cursorX), y: share(click.cursorY) };
  if (held === null || block === undefined) return acknowledge();
  const takeOne = () => {
    if (bot.game.gameMode !== "creative") parts.windows.setPlayerSlot(held.slot, held.count > 1 ? itemOf(bot.registry, held.name, held.count - 1) : null);
  };
  const merge = mergeOf(bot, world, block.name, click.location, destination, face, cursor.y);
  if (merge !== null) {
    const double = blockWith(bot, block.name, { type: "double" });
    if (merge === "self") {
      sendBlockChange(bot, world, click.location, false);
      sendBlockChange(bot, world, destination, true);
      world.setCell(click.location, double);
      sendBlockChange(bot, world, click.location, true);
    } else {
      sendBlockChange(bot, world, click.location, true);
      world.setCell(destination, double);
      sendBlockChange(bot, world, destination, false);
      sendBlockChange(bot, world, destination, true);
    }
    takeOne();
    return acknowledge();
  }
  const placed = placedCells(bot, world, block.name, destination, face, cursor);
  const free = placed.length > 0 && placed.every(({ cell }) => {
    const there = world.blockAt(cell);
    return there !== null && there.shapes.length === 0;
  });
  if (!free) return acknowledge();
  // Ordinary carried block denial and packet order measured by refused-shaft-cap-a3, 2026-12-04.
  const components = (Reflect.get(held, "components") ?? []) as readonly unknown[];
  const removed = (Reflect.get(held, "removedComponents") ?? Reflect.get(held, "removeComponents") ?? []) as readonly unknown[];
  if (bot.game.gameMode === "adventure" && placed.length === 1 && typeof placed[0]!.block === "string" && components.length === 0 && removed.length === 0) {
    sendBlockChange(bot, world, click.location, true);
    sendBlockChange(bot, world, destination, true);
    return acknowledge();
  }
  sendBlockChange(bot, world, click.location, true);
  for (const { cell, block: placedBlock } of placed) world.setCell(cell, placedBlock);
  if (isDoor(bot, block.name)) {
    // Both halves go in one multi_block_change; the destination's block_change repeats the lower half (contract check `door-hinge-and-use` V1).
    sendBlockChange(bot, world, destination, false);
    sendMultiBlockChange(bot, world, placed.map(({ cell }) => cell));
    takeOne();
    return acknowledge();
  }
  const isSign = parts.signs.isSign(destination);
  if (isSign) parts.signs.open(destination);
  // A block put alone is announced twice (the chunk's change and the click's resend), the cell hearing two `blockUpdate`s
  // within the tick (contract check `placement-block-update`, 10 of 10); a bed's halves go in one `multi_block_change`
  // (`setCell`'s updates stand for it), then the destination's `block_change` repeats the foot: the foot hears two, the head one.
  const bed = placed.length > 1;
  sendBlockChange(bot, world, destination, bed);
  if (!bed) sendBlockChange(bot, world, destination, true);
  if (isSign) {
    afterNextTick(parts.server, () => finishSignPlacement(bot, parts, destination, held, acknowledge));
    return;
  }
  takeOne();
  acknowledge();
}

/** Give `bot` `swingArm`, `placeBlock`, `_placeBlockWithOptions` and the server's answer to `block_place`. */
export function attachFakePlacement(bot: FakeBot, parts: PlacementParts): void {
  const placing = bot as PlacingBot;
  (require("mineflayer/lib/plugins/generic_place") as (bot: Bot) => void)(placing);
  // `entities.js` `swingArm`: the arm told to the server, the hand left out when it is not shown.
  bot.swingArm = (arm = "right", showHand = true) => bot._client.write("arm_animation", showHand ? { hand: ARM_HANDS[arm] } : {});
  bot._placeBlockWithOptions = (referenceBlock, faceVector, options) => placeBlockWithOptions(placing, parts.clock, referenceBlock, faceVector, options);
  // `place_block.js` `placeBlock` calls its own closure: a test that scripts `_placeBlockWithOptions` does not change `placeBlock`.
  bot.placeBlock = (referenceBlock, faceVector) => placeBlockWithOptions(placing, parts.clock, referenceBlock, faceVector, { swingArm: "right" });
  parts.server.onPacket("block_place", (data) => {
    const click = data as BlockPlaceClick;
    const face = FACE_VECTORS[click.direction];
    // A block the server uses takes the click and nothing is placed against it: a bed (fake-bot-sleep.ts answers it) or a container (it opens its window, `fake-window-server.ts`).
    const clicked = parts.world.blockAt(click.location);
    if (parts.takesClick(click.location)) return;
    if (clicked !== null && bot.isABed(clicked as never)) return;
    if (face !== undefined && !parts.windows.opensWindowAt(click.location)) parts.server.answer(() => answerPlacement(bot, parts, click, face));
  });
}
