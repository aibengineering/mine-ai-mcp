/** The fake bot's world: named cells as real Prismarine blocks of one version, so shapes and states are the game's. */
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { NBT } from "prismarine-nbt";
import { Vec3 } from "vec3";
import { blockClass, type MineflayerBlock } from "../../navigation/mineflayer/world.js";
import { DEFAULT_MINECRAFT_VERSION } from "../../server/config.js";
import { cellKey } from "../../utils/index.js";
import {
  type CellState,
  type ChunkCoords,
  type DimensionRange,
  type FakeColumn,
  type FakeColumns,
  type ListedColumn,
  VOID,
  assertWithinRange,
  chunkClassOf,
  chunkIndexOf,
  createChunkedCells,
  createFakeColumns,
  createLoadedChunks,
  lazyRange,
} from "./fake-world-columns.js";
import { createFakeWorldLight, giveBlockItsLight } from "./fake-world-light.js";

/** A block by name, by name with state properties, by state id, or `"void"`: a cell in a chunk the bot has not loaded. */
export type FakeCell =
  | string
  | number
  | { readonly name: string; readonly properties: Readonly<Record<string, string | number | boolean>>; readonly entity?: NBT };

export interface FakeWorldOptions {
  /** `"x,y,z"` to the block there; every other cell is air, or stone at and below `groundY`. */
  readonly cells?: Readonly<Record<string, FakeCell>>;
  /** Stone at this level and below; omitted or null for open air. */
  readonly groundY?: number | null;
  /** Called with every cell `blockAt` reads, to assert on a rule's cost. */
  readonly onRead?: (cell: Vec3) => void;
  /** The feet the loaded square is centred on; the origin when omitted. */
  readonly feet?: { readonly x: number; readonly z: number };
  /**
   * The chunks the server sent, exactly (`[]`: none, so every read is null). Omitted: the square of chunks around the
   * feet plus every chunk holding a named cell that is not `"void"` (`DEFAULT_LOADED_CHUNK_RADIUS`). A `setCell` into an
   * unlisted chunk lists it.
   */
  readonly loadedColumns?: readonly ChunkCoords[];
  /** The dimension's floor and height, read on first use (the bot's `game` is made after its world); the version's default when omitted. */
  readonly heights?: () => DimensionRange;
}

/** Whatever hears the world's block updates: the bot, as Mineflayer forwards them to it. */
export interface BlockUpdateSink {
  emit(event: "blockUpdate" | "blockUpdate:(x, y, z)", before: MineflayerBlock | null, after: MineflayerBlock | null): boolean;
  emit(event: "chunkColumnLoad", corner: Vec3): boolean;
}

export type FakeRaycastHit = MineflayerBlock & { face: number; intersect: Vec3 };

export interface FakeWorld {
  readonly version: string;
  readonly registry: Bot["registry"];
  /** `bot.blockAt`: a block placed at the cell, or null when the cell is `"void"` or in a chunk the server has not sent. */
  blockAt(cell: Vec3): MineflayerBlock | null;
  /** `bot.world.getBlockStateId`: the cell's state id; 0 for `"void"`, as Prismarine answers an unloaded column. */
  getBlockStateId(cell: Vec3): number;
  /** `bot.world.getColumn` (`worldsync.js:81`): the chunk's Prismarine column, undefined where `blockAt` answers null. */
  getColumn(chunkX: number, chunkZ: number): FakeColumn | undefined;
  /** `bot.world.getColumnAt` (`worldsync.js:86`, `world.js:206-210`): the loaded column holding the point. The fake's columns hold no light sections: the light is on the blocks (`fake-world-light.ts`). */
  getColumnAt(point: Vec3): FakeColumn | undefined;
  /** `bot.world.getColumns` (`worldsync.js:78`): every loaded column, its coordinates as strings. */
  getColumns(): ListedColumn[];
  /** Change a cell and emit `blockUpdate` and `blockUpdate:(x, y, z)` with the old and the new block. */
  setCell(cell: Vec3, block: FakeCell): void;
  /**
   * Emit the same two events for the cell's present block, old and new alike, and change nothing: a second `block_change` of
   * the state the cell already has (`blocks.js` `updateBlockState` sets it again, and prismarine-world `_emitBlockUpdate`
   * emits for it whether or not it changed). Nothing for a cell in a chunk the server has not sent.
   */
  resend(cell: Vec3): void;
  /** `bot.world.raycast`: the first block with a collision shape on the ray (fluids have none), with face and point. */
  raycast(origin: Vec3, direction: Vec3, maxDistance: number): FakeRaycastHit | null;
  /** Emit every block update on `sink` too, as Mineflayer forwards the world's events to the bot. */
  forwardTo(sink: BlockUpdateSink): void;
}

const require = createRequire(import.meta.url);

/** prismarine-world's ray walk (`iterators.js`), the one `bot.world.raycast` steps with; it ships no typings. */
interface RaycastIterator {
  next(): { x: number; y: number; z: number } | null;
  intersect(shapes: MineflayerBlock["shapes"], offset: Vec3): { face: number; pos: Vec3 } | null;
}
const { RaycastIterator } = require("prismarine-world/src/iterators.js") as {
  RaycastIterator: new (origin: Vec3, direction: Vec3, maxDistance: number) => RaycastIterator;
};

/** Mineflayer's per-cell block event (`blockUpdate:(x, y, z)`), which its typings name by that one literal. */
export function blockUpdateEventOf(cell: Vec3): "blockUpdate:(x, y, z)" {
  return `blockUpdate:${cell.floored()}` as "blockUpdate:(x, y, z)";
}

/** The world's two block events for `cell`, on every bot it feeds. */
function announce(sinks: ReadonlySet<BlockUpdateSink>, cell: Vec3, before: MineflayerBlock | null, after: MineflayerBlock | null): void {
  for (const sink of sinks) {
    sink.emit("blockUpdate", before, after);
    sink.emit(blockUpdateEventOf(cell), before, after);
  }
}

/** The state id a cell stands for, or `VOID`; throws naming a block or property the version does not have. */
function stateIdOf(registry: Bot["registry"], Block: ReturnType<typeof blockClass>, cell: FakeCell): number | typeof VOID {
  if (cell === VOID) return VOID;
  if (typeof cell === "number") {
    if (registry.blocksByStateId[cell] === undefined) throw new Error(`unknown block state id ${cell} in ${registry.version.minecraftVersion}`);
    return cell;
  }
  const name = typeof cell === "string" ? cell : cell.name;
  const registered = registry.blocksByName[name];
  if (!registered) throw new Error(`unknown block ${name} in ${registry.version.minecraftVersion}`);
  if (typeof cell === "string") return registered.defaultState!;
  const properties = Object.fromEntries(Object.entries(cell.properties).map(([key, value]) => [key, String(value)]));
  const known = new Set((registered.states ?? []).map((state) => state.name));
  for (const key of Object.keys(properties)) if (!known.has(key)) throw new Error(`${name} has no state ${key}`);
  // A property the cell leaves out is the block's default, as every game block state has all of them (a partial cell read at index 0 is another state).
  const defaults = Block.fromStateId(registered.defaultState!, 0).getProperties();
  const full = Object.fromEntries(Object.entries({ ...defaults, ...properties }).map(([key, value]) => [key, String(value)]));
  return Block.fromProperties(registered.id, full, 0).stateId;
}

/** Mineflayer's own registry (`loader.js`): minecraft-data plus Prismarine's indexes. */
function registryOf(version: string): Bot["registry"] {
  return (require("prismarine-registry") as (version: string) => Bot["registry"])(version);
}

// Read the default version's data when the module loads: bun's 5 s test limit counts a test's body, not the imports
// before it, and this read (0.45-0.53 s unloaded) is 8 s in a first test at load average 28 (quiet-machine plan Q7).
chunkClassOf(registryOf(DEFAULT_MINECRAFT_VERSION));

/** The entities supplied with the initially loaded cells. */
function initialEntities(cells: Readonly<Record<string, FakeCell>>): Map<string, NBT> {
  const entities = new Map<string, NBT>();
  for (const [key, cell] of Object.entries(cells)) if (typeof cell === "object" && cell.entity) entities.set(key, cell.entity);
  return entities;
}

/** Replace the entity along with its cell's block. */
function setCellEntity(entities: Map<string, NBT>, columns: FakeColumns, cell: Vec3, block: FakeCell): void {
  if (typeof block === "object" && block.entity) entities.set(cellKey(cell), block.entity);
  else entities.delete(cellKey(cell));
  columns.setEntity(cell, typeof block === "object" ? block.entity : undefined);
}

/** Read the column's authoritative entity once built, otherwise the staged entity. */
function cellEntity(entities: Map<string, NBT>, columns: FakeColumns, cell: Vec3): NBT | null {
  const entity = columns.entityAt(cell);
  return entity === undefined ? entities.get(cellKey(cell)) ?? null : entity;
}

export function createFakeWorld(version: string, options: FakeWorldOptions = {}): FakeWorld {
  const registry = registryOf(version);
  const Block = blockClass({ registry } as Parameters<typeof blockClass>[0]);
  const groundY = options.groundY ?? null;
  const stone = registry.blocksByName.stone!.defaultState!;
  const air = registry.blocksByName.air!.defaultState!;
  const cells = createChunkedCells();
  const entities = initialEntities(options.cells ?? {});
  for (const [key, cell] of Object.entries(options.cells ?? {})) cells.set(key, stateIdOf(registry, Block, cell));
  const sinks = new Set<BlockUpdateSink>();
  const range = lazyRange(registry, options.heights, cells);
  const loaded = createLoadedChunks({ feet: options.feet ?? { x: 0, z: 0 }, loadedColumns: options.loadedColumns, namedChunks: cells.chunksOfBlocks() });
  const columns = createFakeColumns(registry, loaded, { range, groundY, groundStateId: stone, namedCells: cells.inChunk, entityAt: (x, y, z) => entities.get(`${x},${y},${z}`) });

  // Where the server sent no chunk the cell is VOID; past the dimension's floor and height the game keeps nothing: air.
  const stateAtXYZ = (x: number, y: number, z: number): CellState => {
    if (!loaded.has(x >> 4, z >> 4)) return VOID;
    const { minY, height } = range();
    if (y < minY || y >= minY + height) return air;
    return cells.get(`${x},${y},${z}`) ?? (groundY !== null && y <= groundY ? stone : air);
  };
  const stateAt = (cell: Vec3): CellState => stateAtXYZ(Math.floor(cell.x), Math.floor(cell.y), Math.floor(cell.z));
  // The light of the measured shapes (`fake-world-light.ts`).
  const worldLight = createFakeWorldLight({ registry, cells, groundY, range, stateAt: stateAtXYZ });
  const placed = (stateId: number, cell: Vec3) => {
    const block = Block.fromStateId(stateId, 0);
    block.position = cell.floored();
    block.entity = cellEntity(entities, columns, cell);
    giveBlockItsLight(block, stateId, worldLight);
    return block;
  };
  const read = (cell: Vec3) => {
    const stateId = stateAt(cell);
    return stateId === VOID ? null : placed(stateId, cell);
  };
  return {
    version,
    registry,
    blockAt(cell) {
      options.onRead?.(cell);
      return read(cell);
    },
    getBlockStateId(cell) {
      const stateId = stateAt(cell);
      return stateId === VOID ? 0 : stateId;
    },
    getColumn: columns.getColumn,
    getColumnAt: (point) => columns.getColumn(Math.floor(point.x / 16), Math.floor(point.z / 16)),
    getColumns: columns.getColumns,
    setCell(cell, block) {
      const before = read(cell);
      const state = stateIdOf(registry, Block, block);
      assertWithinRange(range(), cellKey(cell));
      cells.set(cellKey(cell), state);
      setCellEntity(entities, columns, cell, block);
      worldLight.cellChanged();
      // The server had not sent this chunk; a test that sets a block in it is staging a chunk it did send, with its event
      // (`worldsync.js` `setColumn` emits `chunkColumnLoad` at the column's corner, which Mineflayer forwards to the bot).
      const sent = state !== VOID && loaded.add(chunkIndexOf(cell.x), chunkIndexOf(cell.z));
      columns.setBlockStateId(Math.floor(cell.x), Math.floor(cell.y), Math.floor(cell.z), state === VOID ? 0 : state);
      if (sent) for (const sink of sinks) sink.emit("chunkColumnLoad", new Vec3(chunkIndexOf(cell.x) * 16, 0, chunkIndexOf(cell.z) * 16));
      announce(sinks, cell, before, read(cell));
    },
    resend(cell) {
      if (stateAt(cell) !== VOID) announce(sinks, cell, read(cell), read(cell));
    },
    raycast(origin, direction, maxDistance) {
      // prismarine-world `raycast` (`worldsync.js:40-60`): each cell on the walk is met only where its shapes are.
      const iterator = new RaycastIterator(origin, direction, maxDistance);
      for (let cell: { x: number; y: number; z: number } | null = origin; cell !== null; cell = iterator.next()) {
        const position = new Vec3(cell.x, cell.y, cell.z);
        const block = read(position);
        const hit = block === null ? null : iterator.intersect(block.shapes, position);
        if (hit !== null) return Object.assign(block!, { face: hit.face, intersect: hit.pos });
      }
      return null;
    },
    forwardTo: (sink) => void sinks.add(sink),
  };
}

