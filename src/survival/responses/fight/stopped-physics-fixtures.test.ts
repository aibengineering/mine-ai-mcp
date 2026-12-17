// The check every fight wait of one tick answers: bounded on stopped physics, nothing left, usable again.
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { FakeClock } from "../../../test-support/fake-bot/index.js";
import { PHYSICS_TICK_WALL_MS, PhysicsStoppedError } from "../../../utils/physics-ticks.js";

/** With physics off the wait ends at its wall bound; with physics back the same call ends on a tick. */
export async function assertWaitEnds(bot: Bot, clock: FakeClock, wait: () => Promise<unknown>,
  { before = () => {}, nextMs = 200 } = {}): Promise<unknown> {
  const listeners = bot.listenerCount("physicsTick");
  bot.physicsEnabled = false;
  const ended = wait().then(() => "resolved", (cause: unknown) => cause);
  await clock.advance(PHYSICS_TICK_WALL_MS);
  const outcome = await Promise.race([ended, "pending"]);
  assert.ok(outcome instanceof PhysicsStoppedError, `with physics stopped the wait is: ${String(outcome)}`);
  assert.equal(bot.listenerCount("physicsTick"), listeners);
  assert.equal(clock.pendingGlobalTimers(), 0);
  bot.physicsEnabled = true;
  before();
  const next = wait();
  await clock.advance(nextMs);
  const value = await next;
  assert.equal(clock.pendingGlobalTimers(), 0);
  return value;
}
