// Test-only seams around a real native craft: hold it at a cursor store, count what it writes, record its receipts.
// Each seam restores what it wrapped in `dispose`, last installed first.
import type { Bot } from "mineflayer";

type Window = NonNullable<Bot["currentWindow"]>;
type Store = Bot["putSelectedItemRange"];
type Table = Parameters<Bot["craft"]>[2];

export interface HoldOptions {
  /** The player's 2x2 window instead of a table. */
  player?: boolean;
  /** The Nth store of a non-empty cursor on that window (the first leaves the leftover ingredients, the second the output). */
  nth?: number;
  /** Hold once the store has been answered, before the native call goes on to its receipt. */
  after?: boolean;
}

/** A native call parked inside a cursor store. `ended` settles when the call went on (it threw or returned). */
export interface Hold {
  reached: Promise<Window>;
  ended: Promise<void>;
  release(): void;
}

/** Native writes by name and window id, counted from the last `reset` (a count past `limit` throws: it ends a spin). */
export interface Writes {
  count(name: string, windowId?: number): number;
  /** The window clicks written since the last `reset`, each with window, slot, button and mode. */
  clicks(): string;
  reset(limit?: number): void;
}

export interface CraftCall {
  readonly receipts: number;
  readonly table: boolean;
  /** The native call settled (resolved or rejected): nothing more of it can be written. */
  readonly done: boolean;
  /** The window clicks and window closes written since the last `reset`, read the moment the call settled. */
  readonly atEnd: { readonly clicks: number; readonly closes: number; readonly detail: string } | null;
}

export interface Seams {
  writes: Writes;
  /** One entry per native `bot.craft` call, in order; `receipts` counts its `onCrafted` calls. */
  crafts: CraftCall[];
  /** Ordered marks: `answer` (a tab_complete reply), `receipt` (an onCrafted), plus the driver's own. */
  trail: string[];
  hold(options?: HoldOptions): Hold;
  /** Hold the native look at the crafting table (before the table use is sent). */
  holdAfterLook(table: Table): Hold;
  /** Run `cleanup` at `dispose` with the seams' own restores (an observer the driver registered). */
  defer(cleanup: () => void): void;
  dispose(): void;
}

function parked(): { hold: Hold; reach(window: Window): void; end(): void; gate: Promise<void> } {
  let reach!: (window: Window) => void;
  let end!: () => void;
  let release!: () => void;
  const reached = new Promise<Window>((resolve) => { reach = resolve; });
  const ended = new Promise<void>((resolve) => { end = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { hold: { reached, ended, release }, reach, end, gate };
}

/** Counts the client's packet writes; a driver step that waits for a stale call resets it first. */
function countWrites(bot: Bot): { writes: Writes; restore(): void } {
  const client = bot._client;
  const write = client.write;
  const log: string[] = [];
  let limit = Number.POSITIVE_INFINITY;
  const clicks: string[] = [];
  const watching = function (this: unknown, name: string, data: { windowId?: number; slot?: number; mouseButton?: number; mode?: number }) {
    log.push(`${name}:${data.windowId ?? ""}`);
    if (name === "window_click") clicks.push(`window ${data.windowId} slot ${data.slot} button ${data.mouseButton} mode ${data.mode}`);
    if (name === "window_click" && log.filter((entry) => entry.startsWith("window_click")).length > limit) {
      throw new Error(`a stale native craft wrote more than ${limit} window clicks after it was abandoned`);
    }
    return write.call(this, name, data);
  } as typeof client.write;
  client.write = watching;
  const writes: Writes = {
    count: (name, windowId) => log.filter((entry) => entry === `${name}:${windowId ?? ""}` || (windowId === undefined && entry.startsWith(`${name}:`))).length,
    clicks: () => clicks.join(", "),
    reset(max = Number.POSITIVE_INFINITY) { log.length = 0; clicks.length = 0; limit = max; },
  };
  return { writes, restore: () => { if (client.write === watching) client.write = write; } };
}

/** Every native `bot.craft` call with the receipts it gave; the server's tab_complete replies and the receipts join `trail`. */
function recordCrafts(bot: Bot, trail: string[], writes: Writes): { crafts: CraftCall[]; restore(): void } {
  const crafts: { receipts: number; table: boolean; done: boolean; atEnd: CraftCall["atEnd"] }[] = [];
  const onPacket = (_data: unknown, { name }: { name: string }) => { if (name === "tab_complete") trail.push("answer"); };
  bot._client.on("packet", onPacket);
  const craft = bot.craft;
  bot.craft = ((recipe, count, table, options) => {
    const call: (typeof crafts)[number] = { receipts: 0, table: Boolean(table), done: false, atEnd: null };
    crafts.push(call);
    const crafting = craft.call(bot, recipe, count, table, {
      ...options,
      onCrafted: (output: { id: number; count: number }) => {
        call.receipts += 1;
        trail.push("receipt");
        options?.onCrafted?.(output);
      },
    });
    const finished = () => {
      call.done = true;
      call.atEnd = { clicks: writes.count("window_click"), closes: writes.count("close_window"), detail: writes.clicks() };
    };
    crafting.then(finished, finished);
    return crafting;
  }) as Bot["craft"];
  return { crafts, restore: () => { bot.craft = craft; bot._client.removeListener("packet", onPacket); } };
}

export function installSeams(bot: Bot): Seams {
  const trail: string[] = [];
  const counted = countWrites(bot);
  const recorded = recordCrafts(bot, trail, counted.writes);
  const restores: (() => void)[] = [counted.restore, recorded.restore];
  const { writes } = counted;
  const { crafts } = recorded;

  function hold({ player = false, nth = 1, after = false }: HoldOptions = {}): Hold {
    const store: Store = bot.putSelectedItemRange.bind(bot);
    const original = bot.putSelectedItemRange;
    const { hold: held, reach, end, gate } = parked();
    let stores = 0;
    bot.putSelectedItemRange = (async (...args: Parameters<Store>) => {
      const window = args[2];
      if ((window === bot.inventory) !== player || !window.selectedItem || ++stores !== nth) return store(...args);
      try {
        if (after) await store(...args);
        reach(window);
        await gate;
        if (!after) await store(...args);
      } finally {
        end();
      }
    }) as Store;
    restores.push(() => { bot.putSelectedItemRange = original; held.release(); });
    return held;
  }

  function holdAfterLook(table: Table): Hold {
    const original = bot.lookAt;
    const { hold: held, reach, end, gate } = parked();
    let done = false;
    bot.lookAt = (async (point, force) => {
      await original.call(bot, point, force);
      // The native table use looks at the block's centre without forcing; only that first look is held.
      if (done || force !== false || !table || point.distanceTo(table.position.offset(0.5, 0.5, 0.5)) > 0.01) return;
      done = true;
      try {
        reach(bot.currentWindow ?? bot.inventory);
        await gate;
      } finally {
        end();
      }
    }) as Bot["lookAt"];
    restores.push(() => { bot.lookAt = original; held.release(); });
    return held;
  }

  return { writes, crafts, trail, hold, holdAfterLook, defer: (cleanup) => { restores.push(cleanup); }, dispose() { for (const restore of restores.reverse()) restore(); } };
}
