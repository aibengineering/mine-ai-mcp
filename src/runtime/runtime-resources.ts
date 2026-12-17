// The runtime disposal stack releases lazy observations after its other facilities stop.
import type { Bot } from "mineflayer";
import { releaseBurnObservation } from "../survival/perception/burn.js";
import { retainBiteObservation } from "../actions/eat-food/bite.js";

/** Defer observation release before facilities, even when construction or another disposer throws. */
export function createRuntimeResources(bot: Bot): AsyncDisposableStack {
  const resources = new AsyncDisposableStack();
  resources.defer(retainBiteObservation(bot));
  resources.defer(() => releaseBurnObservation(bot));
  return resources;
}
