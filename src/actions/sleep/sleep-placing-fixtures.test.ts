/** What the split sleep test files share: block-use count, a bed-placing bot, its walk and attempts. */
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { type FakeBotOptions, type FakeHarness, createFakeClock } from "../../test-support/fake-bot/index.js";
import { type Facing, region, sleeper } from "./sleep-fixtures.test.js";
import { beginSleep } from "./sleep.js";

/** Bed blocks written to the server by a `block_place`: how many times the bot used a block. */
export const blockUses = (harness: FakeHarness): number => harness.server.packets.filter((packet) => packet.name === "block_place").length;

/**
 * A bot carrying one bed that places it on the stone at y 63 inside its own protected region (a site the gate allows, spec
 * D2); `placements` counts how many beds were put down. `extra` sets the server's options (a tick rate) or the world's cells.
 */
export function bedPlacingBot(clock = createFakeClock({ mode: "mocked" }), walksOff = true, extra: { server?: FakeBotOptions["server"]; cells?: FakeBotOptions["cells"] } = {}) {
  const state = { placedAt: null as Vec3 | null, facing: "east" as Facing, placements: 0 };
  // The bot ends up eight blocks from the bed it places (placement walked it off), so every sleep has a route to take.
  const h = sleeper({ clock, cells: extra.cells, server: { timeOfDay: 15_000, startAge: 24_000, ...extra.server }, carried: { cyan_bed: 1 } });
  // The bot's own region covers the floor it places on and the walk-off cell; a bed beyond it is outside every safe zone.
  region(h, { x: -12, y: 55, z: -12 }, { x: 12, y: 75, z: 12 });
  // The fake server puts the bed whole, facing as she looks, and takes it from the stack (contract check `place-block-with-options`);
  // the test notes where and how, once the server has answered the click, and walks the bot off.
  h.server.onPacket("block_place", (data) => {
    const { location } = data as { location: Vec3 };
    // The use of a bed (to sleep in it) is a `block_place` too; only a click on any other block places the carried bed.
    if (h.bot.isABed(h.bot.blockAt(location)!)) return;
    h.server.answer(() => {
      state.placedAt = location.offset(0, 1, 0);
      state.placements += 1;
      state.facing = h.bot.blockAt(state.placedAt)!.getProperties().facing as Facing;
      if (walksOff) h.bot.entity.position = state.placedAt.offset(8, 0, 0);
    });
  });
  return { h, state };
}

/** A navigation that walks to the placed bed; given an owner, its first route is the one a reflex aborts. */
export function walkToPlacedBed(h: FakeHarness, state: { placedAt: Vec3 | null }, owner?: AbortController): NavigationRuntime {
  let routes = 0;
  return {
    navigate: async () => {
      routes += 1;
      if (owner && routes === 1) { owner.abort(new Error("hunger reflex")); throw owner.signal.reason; }
      h.bot.entity.position = state.placedAt!.offset(-1, 0, 0);
      return { status: "completed", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
}

/** One request's attempts: `begin` once, then an executor call per attempt with its own signal, each run on the clock. */
export function sleepAttempts(h: FakeHarness, navigation: NavigationRuntime) {
  const run = beginSleep(h.bot, navigation, {}, () => {});
  return (signal?: AbortSignal) => h.clock.settle(run({ signal }), 60_000);
}

/** The bot's next bed placement lands on the server, then the attempt is aborted before the bot learns of it. */
export function abortAfterPlacement(h: FakeHarness, owner: AbortController, reason: string): { placeCalls: number } {
  const place = (h.bot as unknown as { _placeBlockWithOptions: (...args: unknown[]) => Promise<void> })._placeBlockWithOptions;
  const counter = { placeCalls: 0 };
  Object.assign(h.bot, {
    _placeBlockWithOptions: async (...args: unknown[]) => {
      counter.placeCalls += 1;
      await place(...args);
      owner.abort(new Error(reason));
      throw owner.signal.reason;
    },
  });
  return counter;
}
