/**
 * The fake bot's block use: a right click on a door, trapdoor, fence gate or barrel is answered as the 1.21.4 server answered
 * it (contract check `door-hinge-and-use`, Mine Labs 2026-12-01, plan 2026-11-29-build-block-states T1: V1 door toggle, V3 iron
 * trapdoor by hand, V5 trapdoor toggle, V6 gate turn, V7 held block above an iron trapdoor, the barrel window). Placement
 * (`fake-bot-placement.ts`) takes every other click. An iron block is not opened by hand here, and a held block is placed
 * against it instead; the iron door's own answer is unmeasured.
 */
import type { Vec3 } from "vec3";
import type { FakeBot } from "./fake-bot.js";
import { facingOfYaw, sendBlockChange, sendMultiBlockChange } from "./fake-bot-placement.js";
import { FACE_VECTORS } from "./fake-bot-look.js";
import type { FakeInventory } from "./fake-inventory.js";
import type { FakeServer } from "./fake-server.js";
import type { FakeWindows } from "./fake-window-server.js";
import type { FakeWorld } from "./fake-world.js";

/** The uses this module answers: a barrel opens its window, a block a test marks shut by hand stays shut, the rest toggle. */
export type UseKind = "door" | "trapdoor" | "gate" | "barrel" | "shut";

/** What `block_place` carries for the use (`fake-bot-placement.ts` reads the same packet). */
interface UseClick {
  readonly location: Vec3;
  readonly direction: number;
  readonly sequence?: number;
}

export interface BlockUseParts {
  server: FakeServer;
  world: FakeWorld;
  inventory: FakeInventory;
  windows: FakeWindows;
  /**
   * Whether a block with an `open` state is opened by a click in hand. The default is yes; a test names the blocks it measured as shut
   * (contract check `door-hinge-and-use` V3 measured an iron trapdoor only).
   */
  opensByHand: (name: string) => boolean;
}

/** What decides the use at a cell: the blocks' states, the windows that open there, and the blocks opened by hand. */
export type UseSight = Pick<BlockUseParts, "world" | "inventory" | "windows" | "opensByHand">;

const OPPOSITE = { north: "south", south: "north", west: "east", east: "west" } as const;

/** What a right click on the block at `location` uses, or null when it is not used and the click places a block. */
export function usedKindAt(sight: UseSight, location: Vec3): UseKind | null {
  const block = sight.world.blockAt(location);
  if (block === null) return null;
  // Only a block with an `open` state is used; which one it is comes from its other states, never its name (the registry's states).
  const states = block.getProperties();
  if (!("open" in states)) return null;
  if (sight.windows.opensWindowAt(location)) return "barrel";
  if (!sight.opensByHand(block.name)) return sight.inventory.heldItem === null ? "shut" : null;
  if ("hinge" in states) return "door";
  if ("in_wall" in states) return "gate";
  if ("half" in states) return "trapdoor";
  return null;
}

/** Set some of a block's states, the others kept. */
function setStates(world: FakeWorld, cell: Vec3, states: Record<string, string | boolean>): void {
  const block = world.blockAt(cell)!;
  world.setCell(cell, { name: block.name, properties: { ...block.getProperties(), ...states } });
}

/** The answer to one use: the barrel's sound and window, or the block's state turned, then the packets the server sends for it. */
function answerUse(bot: FakeBot, parts: BlockUseParts, click: UseClick, face: Vec3, kind: UseKind): void {
  const { world, windows } = parts;
  const location = click.location;
  const beyond = location.plus(face);
  const acknowledge = () => void bot._client.emit("acknowledge_player_digging", { sequenceId: click.sequence });
  if (kind === "barrel") {
    // A window the server cannot open (out of reach) is no use: only the acknowledgement (the answer out of reach is unmeasured).
    if (!windows.canOpenAt(location)) return acknowledge();
    bot._client.emit("sound_effect", {
      sound: { data: { soundName: "block.barrel.open" } },
      soundCategory: 0,
      x: (location.x + 0.5) * 8,
      y: (location.y + 0.5) * 8,
      z: (location.z + 0.5) * 8,
      volume: 1,
      pitch: 1,
    });
    windows.openAt(location);
    sendBlockChange(bot, world, location, false);
    sendBlockChange(bot, world, beyond, false);
    sendBlockChange(bot, world, location, true);
    return acknowledge();
  }
  if (kind === "shut") {
    sendBlockChange(bot, world, location, false);
    sendBlockChange(bot, world, beyond, false);
    return acknowledge();
  }
  if (kind === "door") {
    // Both halves turn together; the one multi_block_change carries them (contract check `door-hinge-and-use` V1).
    const lower = world.blockAt(location)!.getProperties().half === "upper" ? location.offset(0, -1, 0) : location;
    const cells = [lower, lower.offset(0, 1, 0)];
    const open = world.blockAt(lower)!.getProperties().open !== true;
    for (const cell of cells) setStates(world, cell, { open });
    sendBlockChange(bot, world, location, false);
    sendBlockChange(bot, world, beyond, false);
    sendMultiBlockChange(bot, world, cells);
    return acknowledge();
  }
  const open = world.blockAt(location)!.getProperties().open !== true;
  if (kind === "gate") {
    // A gate turns to face the side the player stands on when it faces the far side (contract check V6).
    const look = facingOfYaw(bot.entity.yaw).name;
    const facing = world.blockAt(location)!.getProperties().facing as keyof typeof OPPOSITE;
    setStates(world, location, { open, facing: facing === OPPOSITE[look] ? look : facing });
  } else {
    setStates(world, location, { open });
  }
  sendBlockChange(bot, world, location, false);
  sendBlockChange(bot, world, beyond, false);
  sendBlockChange(bot, world, location, true);
  acknowledge();
}

/** Give `bot` the answer to `block_place` on the blocks it uses. */
export function attachFakeBlockUse(bot: FakeBot, parts: BlockUseParts): void {
  parts.server.onPacket("block_place", (data) => {
    const click = data as UseClick;
    const face = FACE_VECTORS[click.direction];
    if (face === undefined) return;
    const kind = usedKindAt(parts, click.location);
    if (kind === null) return;
    parts.server.answer(() => answerUse(bot, parts, click, face, kind));
  });
}
