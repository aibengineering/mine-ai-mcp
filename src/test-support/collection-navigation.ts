// Navigation stand-ins for collect_block tests that keep the real target scan and never route.
import type { collectBlock } from "../actions/collect-block/collect-block.js";
import type { NavigationRuntime } from "../navigation/index.js";
import { liveBlockReader } from "../navigation/mineflayer/world.js";
import type { FakeHarness } from "./fake-bot/index.js";

/** The mine process a collect_block test hands in place of the real one (`collectBlock`'s last parameter). */
export type MineRun = NonNullable<Parameters<typeof collectBlock>[5]>;

/** A navigation runtime that fails the test on any use: a refusal decided before routing must never reach it. */
export const untouchedNavigation = new Proxy({}, {
  get: (_target, property) => { throw new Error(`the refusal reached navigation.${String(property)}`); },
}) as unknown as NavigationRuntime;

/** Keep the real scan and preparation (the live world read); any route or break through navigation fails the test. */
export function shoreNavigation(harness: FakeHarness): NavigationRuntime {
  return new Proxy(untouchedNavigation, {
    get: (navigation, property) => {
      if (property === "world") return { blockAt: liveBlockReader(harness.bot), revision: 0, subscribe: () => () => {} };
      return Reflect.get(navigation, property);
    },
  });
}
