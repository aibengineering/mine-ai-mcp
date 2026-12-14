/** The beds this bot placed with `sleep`, by both their cells, so a take-back knows which bed it may carry again. */
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { Position3 } from "../../utils/index.js";
import type { WorldBlock } from "../../world/index.js";
import { bedHead, headStep } from "./bed-head.js";

export interface OwnBed {
  readonly head: Vec3;
  readonly foot: Vec3;
  readonly name: string;
}

const beds = new WeakMap<Bot, Map<string, OwnBed>>();

function cellKey(cell: Position3): string {
  return `${cell.x},${cell.y},${cell.z}`;
}

/** Both cells of a bed from either of its halves: the head as `bedHead` gives it, the foot one step back along the facing. */
export function bedCells(block: WorldBlock): { head: Vec3; foot: Vec3 } {
  const head = bedHead(block);
  if (block.getProperties().part === "foot") return { head, foot: block.position };
  const { facing } = block.getProperties();
  return { head, foot: head.minus(headStep(facing)) };
}

/** Remember a bed this bot placed; it is found again from either of its cells. */
export function rememberOwnBed(bot: Bot, block: WorldBlock): void {
  const { head, foot } = bedCells(block);
  const bed: OwnBed = { head, foot, name: block.name };
  let known = beds.get(bot);
  if (!known) beds.set(bot, (known = new Map()));
  known.set(cellKey(head), bed);
  known.set(cellKey(foot), bed);
}

/** The remembered bed of this name at `cell` (its head or its foot), or null. */
export function ownBedAt(bot: Bot, cell: Position3, name: string): OwnBed | null {
  const bed = beds.get(bot)?.get(cellKey(cell));
  return bed && bed.name === name ? bed : null;
}

const takingBack = new WeakSet<Bot>();

/** Whether a bed take-back is running now: false again once it answered or was aborted, a reflex's pause included. */
export function takingBackBed(bot: Bot): boolean {
  return takingBack.has(bot);
}

/** Run a take-back with `takingBackBed` true until it settles, however it ends. */
export async function whileTakingBackBed<Value>(bot: Bot, takeBack: () => Promise<Value>): Promise<Value> {
  takingBack.add(bot);
  try {
    return await takeBack();
  } finally {
    takingBack.delete(bot);
  }
}

/** Forget a bed: neither of its cells is one of this bot's beds any more. */
export function forgetOwnBed(bot: Bot, bed: OwnBed): void {
  const known = beds.get(bot);
  if (!known) return;
  known.delete(cellKey(bed.head));
  known.delete(cellKey(bed.foot));
}
