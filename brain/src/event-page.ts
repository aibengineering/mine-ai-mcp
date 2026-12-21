// Retaining fight history at startup, while old chat is discarded.
import type { BotRuntime } from "./runtime-client.ts";

/** Discard old chat while retaining fight history, even if its startup query fails. */
export async function readStartupFights(runtime: BotRuntime, username: string, log: (line: string) => void): Promise<void> {
  await runtime.readEvents();
  await runtime.loadFights(username).catch((error) => log(`fight history unreadable: ${String(error)}; keeping streamed fights`));
}
