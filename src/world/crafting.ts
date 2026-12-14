import type { Bot } from "mineflayer";
import type { Item } from "prismarine-item";
import type { CraftApplication } from "../utils/craft-plan.js";
import { raceSignal } from "../utils/race-signal.js";
import { sleepMs } from "../utils/wall-timers.js";
import { sameItemVariant } from "./item-variant.js";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, waitForServerAnswer, waitForServerTicks } from "./world-age.js";

export type CraftExecution =
  | { readonly kind: "completed"; readonly completedSteps: number }
  | { readonly kind: "failed"; readonly completedSteps: number; readonly cause: unknown };

type ItemLoader = (registry: Bot["registry"]) => typeof Item;
// A literal `require`, not `createRequire(import.meta.url)`: the setup's bundle follows it (a createRequire resolves at run time from a folder with no node_modules).
const loadItem = require("prismarine-item") as ItemLoader;

/** Native craft stores each application's output before starting the next one. */
function requireApplicationRoom(bot: Bot, recipe: CraftApplication["recipe"]): void {
  const Item = loadItem(bot.registry);
  const stacks = bot.inventory.items().map((item) => ({ item, count: item.count }));
  let emptySlots = bot.inventory.inventoryEnd - bot.inventory.inventoryStart - stacks.length;
  for (const ingredient of recipe.delta) {
    if (ingredient.count >= 0) continue;
    let remaining = -ingredient.count;
    for (const stack of stacks) {
      if (
        stack.item.type !== ingredient.id ||
        (ingredient.metadata != null && stack.item.metadata !== ingredient.metadata)
      )
        continue;
      const consumed = Math.min(remaining, stack.count);
      if (consumed === 0) continue;
      stack.count -= consumed;
      remaining -= consumed;
      if (stack.count === 0) emptySlots += 1;
      if (remaining === 0) break;
    }
  }
  for (const output of recipe.delta) {
    if (output.count <= 0) continue;
    const item = new Item(output.id, output.count, output.metadata ?? 0);
    let remaining = output.count;
    for (const stack of stacks) {
      if (stack.count === 0 || !sameItemVariant(stack.item, item)) continue;
      const stored = Math.min(remaining, Math.max(0, stack.item.stackSize - stack.count));
      stack.count += stored;
      remaining -= stored;
    }
    const neededSlots = Math.ceil(remaining / item.stackSize);
    if (neededSlots > emptySlots) {
      // Minecraft may permit a different click sequence; this executor stores
      // every native application separately and must not let putAway toss it.
      throw new Error(
        `This crafting execution needs inventory room to store ${output.count} ${item.name} before the next recipe application.`,
      );
    }
    emptySlots -= neededSlots;
  }
}

/** Time for the slot updates that follow an unreadable whole-inventory packet (see `craftOnce`). */
const UNSEEN_RESULT_SETTLE_MS = 1_500;

type CraftOutput = { readonly id: number; readonly count: number };

/**
 * The native craft calls a request's attempts abandoned, which may still prove a receipt or clean up. A raced abort
 * returns the attempt at once; the call it left behind is the server's work, so a resume waits for it before it plans.
 */
export interface PendingNativeCrafts {
  readonly settling: Set<Promise<void>>;
  /** An abandoned 2x2 craft: its grid and cursor go back to the inventory when the executor closes window 0. */
  gridAbandoned: boolean;
}

export function newPendingNativeCrafts(): PendingNativeCrafts {
  return { settling: new Set(), gridAbandoned: false };
}

/**
 * Before any attempt plans (a fresh request too): the earlier native calls end (read-only, bounded by their own
 * timeouts), then the server's answer to a close that held the cursor arrives (the patch's `bot.cursorHeldAtClose`, the
 * age of that close): world age moved `SERVER_ANSWER_TICKS` past it, which also covers an abandoned 2x2 craft's grid.
 * The client's cursor then goes (the server's `set_cursor_item` is not applied by Mineflayer; the cursor of an
 * answered close is empty or was returned as `set_slot`; `src/actions/use-container/window-answer.ts:62` and the scenarios `craft-player-cancel`
 * and `craft-cursor-cancel` measure it), never before and never on a stopped clock (no answer, no prediction). An abandoned 2x2 craft without a held cursor waits the same time from now. `signal` is the resume's: a
 * reflex interrupts the wait and the next resume still waits.
 */
export async function settlePendingNativeCrafts(bot: Bot, pending: PendingNativeCrafts, signal?: AbortSignal): Promise<void> {
  if (pending.settling.size > 0) await raceSignal(Promise.all([...pending.settling]), signal);
  const closed = bot.cursorHeldAtClose;
  if (!closed && !pending.gridAbandoned) return;
  if (!closed) {
    await waitForServerTicks(bot, SERVER_ANSWER_TICKS, { signal });
    pending.gridAbandoned = false;
    return;
  }
  const answer = await waitForServerAnswer(bot, closed.age, { wallMs: Number.POSITIVE_INFINITY, stallMs: SERVER_CLOCK_STOPPED_MS, signal });
  // A later close during the wait replaced the record: its answer is the next settle's to wait for.
  if (bot.cursorHeldAtClose !== closed) return;
  bot.cursorHeldAtClose = null;
  if (answer === "moved") bot.inventory.selectedItem = null;
  pending.gridAbandoned = false;
}

/**
 * Close the player window, only while no other window is current: `closeWindow` clears whatever window is current,
 * so a container a successor opened is left alone (the native call closes its own table).
 */
function closePlayerWindowIfFree(bot: Bot): void {
  if (bot.currentWindow !== null) return;
  // A close that fails (a lost socket) must not replace what ended the attempt: its outcome stands, like the patch's closeTableQuietly.
  try {
    void Promise.resolve(bot.closeWindow(bot.inventory)).catch(() => undefined);
  } catch {}
}

/**
 * One native application. On a server whose whole-inventory packet this client cannot read (modded items, NeoForge,
 * live 2026-10-07), the crafting result can arrive inside it and Mineflayer reports "Server did not update crafting
 * result" for a craft the server did: the 2x2 window is closed (the grid goes back to the inventory), and once the slot
 * updates have come, a result in the inventory counts as crafted.
 */
async function craftOnce(
  bot: Bot,
  recipe: CraftApplication["recipe"],
  craftingTable: NonNullable<Parameters<Bot["craft"]>[2]> | null,
  signal?: AbortSignal,
  onCrafted?: (output: CraftOutput) => void,
  pending?: PendingNativeCrafts,
): Promise<void> {
  const output = recipe.result as CraftOutput;
  const before = bot.inventory.count(output.id, null);
  // A craft the race below gave up on (a death, a reflex) is still the server's: it is credited by its own receipt (the
  // native call proved the take and its storage) or, with none, the moment its own call resolves, abort or not, so a
  // resume never crafts it twice. One flag for both; registered before the race, it runs before the abort unwinds.
  let credited = false;
  const credit = () => {
    if (credited) return;
    credited = true;
    onCrafted?.(output);
  };
  // The signal invalidates the native call synchronously on abort: it writes nothing more and closes only its own table.
  const crafting = bot.craft(recipe, 1, craftingTable ?? undefined, { signal, onCrafted: credit });
  void crafting.then(credit, () => undefined);
  // Kept for the resume while the call runs (a late rejection ends here too, so none goes unhandled).
  let nativeEnded = false;
  const ended = () => {
    nativeEnded = true;
    pending?.settling.delete(settled);
  };
  const settled: Promise<void> = crafting.then(ended, ended);
  pending?.settling.add(settled);
  try {
    await raceSignal(crafting, signal);
  } catch (cause) {
    // A call still running when the abort came leaves its grid and cursor to the server (the close of window 0 returns them).
    if (signal?.aborted && !nativeEnded && !craftingTable && pending) pending.gridAbandoned = true;
    signal?.throwIfAborted();
    if (!/did not update crafting result/u.test(String(cause))) throw cause;
    if (!craftingTable) closePlayerWindowIfFree(bot); // a table's own call closed it
    await sleepMs(UNSEEN_RESULT_SETTLE_MS);
    if (bot.inventory.count(output.id, null) < before + output.count) throw cause;
  }
  credit();
}

/**
 * Execute one native recipe application at a time and close the inventory afterward. `onCrafted` hears each
 * application's output the moment its native call proves it (or resolves), so a caller that is aborted later still knows
 * what it made. `pending` keeps the calls an abort leaves running, for the resume.
 */
export async function executeCraftPlan(
  bot: Bot,
  applications: readonly CraftApplication[],
  craftingTable: NonNullable<Parameters<Bot["craft"]>[2]> | null,
  signal?: AbortSignal,
  onCrafted?: (output: CraftOutput) => void,
  pending?: PendingNativeCrafts,
): Promise<CraftExecution> {
  let completedSteps = 0;
  if (bot.currentWindow) bot.closeWindow(bot.currentWindow);
  bot.closeWindow(bot.inventory);
  try {
    for (const application of applications) {
      for (let made = 0; made < application.applications; made += 1) {
        signal?.throwIfAborted();
        requireApplicationRoom(bot, application.recipe);
        await craftOnce(bot, application.recipe, craftingTable, signal, onCrafted, pending);
      }
      completedSteps += 1;
    }
    signal?.throwIfAborted();
    return { kind: "completed", completedSteps };
  } catch (cause) {
    signal?.throwIfAborted();
    return { kind: "failed", completedSteps, cause };
  } finally {
    // Also the 2x2 grid and cursor of an abandoned craft, which the server then returns (T4b measures it).
    closePlayerWindowIfFree(bot);
  }
}
