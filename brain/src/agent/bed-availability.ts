// The runtime's two existing sources of a usable bed, without item-name guesses.
import type { BotSnapshot } from "../runtime-client.ts";
/** Inventory families and bed respawns qualify; reachability remains the sleep action's decision. */
export function hasBed(snapshot: BotSnapshot): boolean {
  return snapshot.inventory.some((stack) => stack.families?.includes("bed") === true) || snapshot.respawn?.kind === "bed";
}
