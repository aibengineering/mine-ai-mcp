// One pour's observed source and bucket lineage, retained until its owning save ends.
import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import { Vec3 } from "vec3";
import type { BlockPosition } from "../world/world.js";
import { isAir } from "../../world/block-classification.js";
import { bucketItem } from "../../world/buckets.js";
import { itemVariantKey } from "../../world/item-variant.js";
import { isLiquidSource } from "../../world/liquid.js";

type Block = ReturnType<Bot["blockAt"]>;
type Transition = { readonly kind: "sent" | "empty" | "source" | "recovery-sent" | "filled" | "removed" | "invalid"; readonly age: number | undefined };
type Send = { readonly epoch: number; readonly age: number | undefined; readonly slot: number; readonly baseline: string; readonly expectedEmpty: string };
export interface IssuedWater extends Disposable {
  readonly cell: BlockPosition;
  readonly sent: Send | null;
  readonly history: readonly Transition[];
  markSent(): void;
  markRecoverySent(): void;
  acknowledged(): boolean;
  valid(): boolean;
}
interface RecordState {
  sent: Send | null;
  invalid: boolean;
  source: boolean;
  empty: boolean;
  recovering: boolean;
  removed: boolean;
  filled: boolean;
}
/** Count and full variant distinguish a receipt from an ambiguous correction. */
function stackKey(item: Item | null): string {
  return item ? `${itemVariantKey(item)}:${item.count}` : "empty";
}
/** Record block transitions, including removals before any later recovery helper starts. */
function observeSource(state: RecordState, before: Block, after: Block, isSource: (block: Block) => boolean, record: (kind: Transition["kind"]) => void): void {
  if (!state.sent || before?.stateId === after?.stateId) return;
  if (!state.source && isAir(before) && isSource(after)) { state.source = true; record("source"); return; }
  if (state.recovering && !state.removed && isSource(before) && (isAir(after) || after?.type === before?.type && !isSource(after))) {
    state.removed = true; record("removed"); return;
  }
  record("invalid");
}
/** The selected slot's full-to-empty and empty-to-full transitions belong to this send only. */
function observeSlot(state: RecordState, before: Item | null, after: Item | null, full: string, record: (kind: Transition["kind"]) => void): void {
  const sent = state.sent;
  if (!sent || stackKey(before) === stackKey(after)) return;
  if (!state.empty && stackKey(before) === sent.baseline && stackKey(after) === sent.expectedEmpty) {
    state.empty = true; record("empty"); return;
  }
  if (state.recovering && !state.filled && stackKey(before) === sent.expectedEmpty && stackKey(after) === full) {
    state.filled = true; record("filled"); return;
  }
  record("invalid");
}
/** Arm before aiming; markSent is called immediately before activateItem, after final admission checks. */
export function trackIssuedWater(bot: Bot, cell: BlockPosition, signal: AbortSignal): IssuedWater {
  const intended = Object.freeze({ x: cell.x, y: cell.y, z: cell.z }), point = new Vec3(cell.x, cell.y, cell.z);
  const event = `blockUpdate:${point}` as "blockUpdate:(x, y, z)";
  const body = bot.entity, id = body.id, dimension = bot.game.dimension;
  const state: RecordState = { sent: null, invalid: signal.aborted, source: false, empty: false, recovering: false, removed: false, filled: false };
  const history: Transition[] = [];
  let disposed = false;
  const plain = (full: boolean) => `${itemVariantKey({ type: bot.registry.itemsByName[bucketItem("water", full)]!.id, metadata: 0 })}:1`;
  const isSource = (block: Block) => isLiquidSource(bot, block, "water");
  const record = (kind: Transition["kind"]) => {
    if (disposed || state.invalid) return;
    history.push({ kind, age: bot.time.age });
    if (kind === "invalid") state.invalid = true;
  };
  const invalidate = () => record("invalid");
  const checkBody = () => {
    if (signal.aborted || bot.entity !== body || body.id !== id || bot.health <= 0 || bot.game.dimension !== dimension) invalidate();
    return !disposed && !state.invalid;
  };
  const observeBody = () => { checkBody(); };
  const block = (before: Block, after: Block) => observeSource(state, before, after, isSource, record);
  const slot = (index: number, before: Item | null, after: Item | null) => {
    if (index === state.sent?.slot) observeSlot(state, before, after, plain(true), record);
  };
  for (const event of ["death", "respawn", "forcedMove", "end"] as const) bot.on(event, invalidate);
  bot.on("game", observeBody);
  bot.on("physicsTick", observeBody);
  bot.on(event, block);
  bot.inventory.on("updateSlot", slot);
  if (!signal.aborted) signal.addEventListener("abort", invalidate, { once: true });
  return {
    cell: intended, get sent() { return state.sent; }, history,
    valid: () => checkBody() && state.sent !== null,
    acknowledged: () => checkBody() && state.source && state.empty,
    markSent() {
      if (!checkBody()) return;
      if (state.sent || !isAir(bot.blockAt(point)) || bot.heldItem?.name !== bucketItem("water", true) || bot.heldItem.count !== 1) { invalidate(); return; }
      state.sent = { epoch: 1, age: bot.time.age, slot: bot.inventory.hotbarStart + bot.quickBarSlot, baseline: stackKey(bot.heldItem), expectedEmpty: plain(false) };
      record("sent");
    },
    markRecoverySent() {
      if (!checkBody()) return;
      if (!state.source || !state.empty || state.recovering || bot.inventory.hotbarStart + bot.quickBarSlot !== state.sent?.slot || !isSource(bot.blockAt(point)) || stackKey(bot.heldItem) !== state.sent?.expectedEmpty) { invalidate(); return; }
      state.recovering = true; record("recovery-sent");
    },
    [Symbol.dispose]() {
      if (disposed) return;
      disposed = true;
      for (const event of ["death", "respawn", "forcedMove", "end"] as const) bot.off(event, invalidate);
      bot.off("game", observeBody);
      bot.off("physicsTick", observeBody);
      bot.off(event, block);
      bot.inventory.off("updateSlot", slot);
      signal.removeEventListener("abort", invalidate);
    },
  };
}
