// Opens a freeze-watch sync section around each listener of the bot's and the packet client's events, so a stall names the
// listener it sat in. While no watch runs an emit is the original one (one check, no copy, no name); while one runs it
// costs one array walk, one name and one stamp per listener.
import type { EventEmitter } from "node:events";
import type { Bot } from "mineflayer";
import { activeFreezeViews, enterSection, leaveSection } from "./freeze-watch.js";

/**
 * The section name of an event: its name cut at the first `:` and with trailing digits removed (`setSlot:3` is
 * `setSlot`, `confirmTransaction12` is `confirmTransaction`). Null for raw events, for packets (their listeners are
 * named by the packet's own event) and for anything that is not a string.
 */
export function sectionName(event: string | symbol): string | null {
  if (typeof event !== "string") return null;
  if (event === "raw" || event.startsWith("raw.") || event === "packet") return null;
  const name = event.replace(/:.*$/, "").replace(/\d+$/, "");
  return name === "" ? null : name;
}

/** A listener's name as the section names it: a `once` listener's own function, not its wrapper. */
function listenerName(listener: Function): string {
  const wrapped = (listener as { listener?: Function }).listener;
  return (wrapped ?? listener).name || "anonymous";
}

/**
 * Makes every listener of `emitter`'s named events run inside its own section, `<scope> <event> #<index> <listener name>`.
 * The emit is the same as `EventEmitter.emit`: each listener of `rawListeners` in order (a `once` one removes itself when
 * it runs), a throw closes the section and propagates unchanged, an event with no listener goes to the original emit.
 */
function wrapEmit(emitter: EventEmitter, scope: "bot" | "packet"): void {
  const emitOriginal = emitter.emit;
  const names = new Map<string | symbol, string | null>();
  emitter.emit = function emitInSections(this: EventEmitter, event: string | symbol, ...args: unknown[]): boolean {
    if (activeFreezeViews() === null) return emitOriginal.call(this, event, ...args);
    let name = names.get(event);
    if (name === undefined) {
      name = sectionName(event);
      names.set(event, name);
    }
    const listeners = this.rawListeners(event);
    if (name === null || listeners.length === 0) return emitOriginal.call(this, event, ...args);
    for (const [index, listener] of listeners.entries()) {
      const depth = enterSection(`${scope} ${name} #${index} ${listenerName(listener)}`);
      try {
        listener.apply(this, args);
      } finally {
        leaveSection(depth);
      }
    }
    return true;
  };
}

/** Puts the bot's own events and its packet client's events under sync sections (`createWatchedBot` calls it once). */
export function watchSyncSections(bot: Bot): void {
  wrapEmit(bot as unknown as EventEmitter, "bot");
  wrapEmit(bot._client as unknown as EventEmitter, "packet");
}
