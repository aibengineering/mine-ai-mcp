/** Per-bot ownership of the look/use pair for required water placement and recovery. */
import type { Bot } from "mineflayer";

const owners = new WeakMap<Bot, Disposable>();

/** Whether a validated water operation currently owns this bot's aim. */
export function waterLandingAimActive(bot: Bot): boolean { return owners.has(bot); }

/** Release on abort even when Mineflayer's look never answers; stale releases leave newer owners alone. */
export function acquireWaterLandingAim(bot: Bot, signal: AbortSignal): Disposable {
  signal.throwIfAborted();
  if (owners.has(bot)) throw new Error("Water landing aim is already owned; wait for its operation to finish.");
  const dispose = () => {
    signal.removeEventListener("abort", dispose);
    if (owners.get(bot) === owner) owners.delete(bot);
  };
  const owner = { [Symbol.dispose]: dispose };
  owners.set(bot, owner);
  signal.addEventListener("abort", dispose, { once: true });
  return owner;
}
