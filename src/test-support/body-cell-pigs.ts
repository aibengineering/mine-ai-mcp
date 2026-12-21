// Pigs the shared fake's server holds in cells, the placements tried against them, and the checks of a look at them.
import assert from "node:assert/strict";
import type { Vec3 } from "vec3";
import { createMovements } from "../navigation/runtime.js";
import type { BlockPlacementResult } from "../world/placement.js";
import { SERVER_CLOCK_STOPPED_MS } from "../world/world-age.js";
import { listenersAddedSince, type createFakeBot, type createFakeClock } from "./fake-bot/index.js";

/** Server ticks after which a body leaves its cell, counted from the event that schedules it. */
export const LEAVES_AFTER_TICKS = 10;
/** One cached world age is up to 19 ticks old: a 40-tick wait lasts 21 to 40 server ticks, plus one poll. */
export const FEWEST_LOOK_TICKS = 21;
export const MOST_LOOK_TICKS = 42;
/** Two time packets at 10 tps, so the bot has heard the world age before the work starts. */
export const AGE_HEARD_MS = 4_000;
/** A step that waits for nothing: no server tick passes beside the one a slice may carry. */
export const NO_WAIT_TICKS = 1;

export const keyOf = (cell: { x: number; y: number; z: number }) => `${cell.x},${cell.y},${cell.z}`;

export interface PlacementAttempt {
  readonly cell: string;
  readonly kind: BlockPlacementResult["kind"];
  readonly cause: string | undefined;
  /** The server's game time when the placement was asked for, and when it returned. */
  readonly askedAt: number;
  readonly tick: number;
}

export interface PlacementHooks {
  /** Before a placement, with how many times this cell was tried before. */
  before?(cell: Vec3, triedBefore: number): void;
  after?(cell: Vec3, result: BlockPlacementResult, triedBefore: number): void;
}

/** The pigs the fake server holds in cells, and the placements recorded against them. */
export function createBodyCells({ server, entities }: ReturnType<typeof createFakeBot>) {
  const attempts: PlacementAttempt[] = [];
  const hooks: PlacementHooks = {};
  const bodies = new Map<string, number>();
  const pigIn = (cell: Vec3) => {
    bodies.set(keyOf(cell), entities.spawn({ name: "pig", position: cell.offset(0.5, 0, 0.5) }).id);
  };
  const pigOut = (cell: Vec3) => {
    const id = bodies.get(keyOf(cell));
    if (id !== undefined) entities.remove(id);
    bodies.delete(keyOf(cell));
  };
  /** Call `act` once the server has run `ticks` more ticks. */
  const afterTicks = (ticks: number, act: () => void) => {
    let left = ticks;
    const off = server.onTick(() => {
      if (--left > 0) return;
      off();
      act();
    });
  };
  /** Run `place` on `cell` between the hooks, and record how it ended. */
  const record = async (cell: Vec3, place: () => Promise<BlockPlacementResult>) => {
    const triedBefore = attempts.filter((attempt) => attempt.cell === keyOf(cell)).length;
    hooks.before?.(cell, triedBefore);
    const askedAt = server.gameTime;
    const result = await place();
    attempts.push({ cell: keyOf(cell), kind: result.kind, cause: result.kind === "failed" ? result.cause : undefined, askedAt, tick: server.gameTime });
    hooks.after?.(cell, result, triedBefore);
    return result;
  };
  const tried = () => attempts.map((attempt) => `${attempt.cell} ${attempt.cause ?? attempt.kind}`);
  return { attempts, hooks, pigIn, pigOut, afterTicks, record, tried };
}

type BodyCells = ReturnType<typeof createBodyCells>;

/** A pig in `cell` that leaves `LEAVES_AFTER_TICKS` server ticks after the first refusal of that cell. */
export function passingPig(world: BodyCells, cell: Vec3): void {
  world.pigIn(cell);
  world.hooks.after = (tried, result, triedBefore) => {
    if (tried.equals(cell) && result.kind === "failed" && triedBefore === 0) world.afterTicks(LEAVES_AFTER_TICKS, () => world.pigOut(cell));
  };
}

/**
 * Takes what is idle now; the returned check runs the clock past the stopped-clock bound and finds the same timers, no
 * listener more and no further placement.
 */
export function idleNow(world: BodyCells & Pick<ReturnType<typeof createFakeBot>, "bot" | "windows"> & { clock: ReturnType<typeof createFakeClock> }): () => Promise<void> {
  // The movement policy's break plans listen once per bot, from the first policy on.
  createMovements(world.bot);
  // The fake's window plugins are installed at the first slot the server sets (a placement takes one block): once per
  // bot, thirty listeners, so a first placement inside the run would read as listeners left behind.
  const held = world.bot.heldItem;
  if (held !== null) world.windows.setPlayerSlot(held.slot, held);
  const added = listenersAddedSince(world.bot);
  const timers = world.clock.pendingGlobalTimers();
  return async () => {
    const tried = world.attempts.length;
    await world.clock.advance(SERVER_CLOCK_STOPPED_MS + 5_000);
    const listening = world.bot.eventNames().filter((event) => added(String(event)) > 0);
    assert.deepEqual([world.clock.pendingGlobalTimers(), world.attempts.length, listening], [timers, tried, []]);
  };
}
