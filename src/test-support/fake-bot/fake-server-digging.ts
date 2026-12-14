// Server-side digging measured by native-dig-clock and P2b's uninterrupted native-dig probe.
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import type { FakeBot } from "./fake-bot.js";
import type { FakeServer } from "./fake-server.js";
import type { FakeWorld } from "./fake-world.js";

/** The cells' current states as one `multi_block_change` per chunk. 1.21.4 (`usesMultiblockSingleLong`, `blocks.js:369-372`): each record is one number, `stateId << 12 | x << 8 | z << 4 | y`, with section-local x, y, z. */
export function sendCellStates(bot: FakeBot, world: FakeWorld, cells: Vec3[]): void {
  const chunks = new Map<string, { chunk: Vec3; cells: Vec3[] }>();
  for (const cell of cells) {
    const chunk = new Vec3(cell.x >> 4, cell.y >> 4, cell.z >> 4);
    const key = `${chunk.x},${chunk.y},${chunk.z}`;
    chunks.set(key, { chunk, cells: [...(chunks.get(key)?.cells ?? []), cell] });
  }
  for (const { chunk, cells: inChunk } of chunks.values()) {
    bot._client.emit("multi_block_change", {
      chunkCoordinates: { x: chunk.x, y: chunk.y, z: chunk.z },
      records: inChunk.map((cell) => (world.getBlockStateId(cell) << 12) | ((cell.x & 0xf) << 8) | ((cell.z & 0xf) << 4) | (cell.y & 0xf)),
    });
  }
}

/** A bed as the dig sees it: its block name, both cells and the head. */
type Bed = { name: string; cells: [Vec3, Vec3]; head: Vec3 };

/** Whether `cell` holds half of `bed` with the given part: the same bed name, and `metadata.part` true for the head (`bed.js`; probe over all 16 red_bed states). */
function holdsHalf(bot: FakeBot, world: FakeWorld, bed: { name: string; head: Vec3 }, cell: Vec3): boolean {
  const block = world.blockAt(cell);
  if (block === null || block.name !== bed.name || !bot.isABed(block)) return false;
  return bot.parseBedMetadata(block as unknown as Block).part === cell.equals(bed.head);
}

/** The bed the dug cell belongs to, when its partner cell holds the other half; null for any other block and for a bed cell with no partner. */
function bedOf(bot: FakeBot, world: FakeWorld, position: Vec3): Bed | null {
  const block = world.blockAt(position);
  if (block === null || !bot.isABed(block)) return null;
  const { headOffset, part } = bot.parseBedMetadata(block as unknown as Block);
  const head = part ? position : position.plus(headOffset);
  const foot = head.minus(headOffset);
  const bed: Bed = { name: block.name, cells: [head, foot], head };
  return holdsHalf(bot, world, bed, part ? foot : head) ? bed : null;
}

/** A started dig is removed only after its mining ticks and a finish request; cancel forgets it. */
export function attachServerDigging(bot: FakeBot, server: FakeServer, world: FakeWorld, spawn: (entity: { name: "item"; position: Vec3; item: { name: string; count: number } }) => unknown): void {
  // The bed is read when the dig starts: the client sets the dug cell to air at its timer's end, before the server answers (fake-bot-digging.ts `finish`).
  let pending: { position: Vec3; startedTick: number; ticks: number; finished: boolean; bed: Bed | null } | undefined;
  const answer = () => {
    if (!pending?.finished || server.gameTime - pending.startedTick < pending.ticks) return;
    const { position, bed } = pending;
    pending = undefined;
    // The partner is read again at the answer: a bed whose other half is no longer the bed breaks as one cell, with no drop.
    const other = bed?.cells.find((cell) => !cell.equals(position));
    if (bed && other && holdsHalf(bot, world, bed, other)) {
      // Both halves go to air in one `multi_block_change` (contract check `bed-break`, real 1.21.4, 3 runs at 20 tps and 3 at 10: no `block_change`
      // packet, both halves heard as `blockUpdate` at one age, the multi packet's own records).
      for (const cell of bed.cells) world.setCell(cell, "air");
      sendCellStates(bot, world, bed.cells);
      // A broken bed drops one item of its own block at the head cell, whichever half was dug (the same runs, red bed: one item at the head cell, for either half).
      spawn({ name: "item", position: bed.head.offset(0.5, 0.5, 0.5), item: { name: bed.name, count: 1 } });
      return;
    }
    world.setCell(position, "air");
    // Protocol positions have coordinates without Vec3 methods (occupied-fire-dig, 2026-11-17).
    bot._client.emit("block_change", { location: { x: position.x, y: position.y, z: position.z }, type: 0 });
  };
  server.onTick(answer);
  server.onPacket("block_dig", data => {
    if (!bot._startServerDig) return;
    const packet = data as { status: number; location: Vec3 };
    if (packet.status === 0) {
      const block = world.blockAt(packet.location);
      if (block) pending = { position: block.position.clone(), startedTick: server.gameTime, ticks: Math.ceil(bot.digTime(block) / 50), finished: false, bed: bedOf(bot, world, block.position) };
    } else if (packet.status === 1) {
      pending = undefined;
    } else if (packet.status === 2 && pending?.position.equals(packet.location)) {
      pending.finished = true;
      server.answer(answer);
    }
  });
}
