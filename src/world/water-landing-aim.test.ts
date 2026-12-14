/** Ownership and immediate cancellation of one bot's required water aim. */
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { createFakeBot } from "../test-support/fake-bot/index.js";
import { acquireWaterLandingAim, waterLandingAimActive } from "./water-landing-aim.js";

test("water aim rejects aborted or nested acquisition without replacing its owner", () => {
  const { bot } = createFakeBot();
  assert.throws(() => acquireWaterLandingAim(bot, AbortSignal.abort(new Error("cancelled"))), /cancelled/);
  assert.equal(waterLandingAimActive(bot), false);
  const abort = new AbortController();
  const owner = acquireWaterLandingAim(bot, abort.signal);
  assert.equal(waterLandingAimActive(bot), true);
  const nested = new AbortController();
  assert.throws(() => acquireWaterLandingAim(bot, nested.signal), /already owned/);
  nested.abort();
  assert.equal(waterLandingAimActive(bot), true);
  assert.equal(getEventListeners(nested.signal, "abort").length, 0);
  owner[Symbol.dispose]();
  owner[Symbol.dispose]();
  assert.equal(waterLandingAimActive(bot), false);
  assert.equal(getEventListeners(abort.signal, "abort").length, 0);
});

test("abort releases water aim immediately and a stale disposer cannot clear its replacement", () => {
  const { bot } = createFakeBot();
  const abort = new AbortController();
  const old = acquireWaterLandingAim(bot, abort.signal);
  abort.abort();
  assert.equal(waterLandingAimActive(bot), false);
  assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  using _fresh = acquireWaterLandingAim(bot, new AbortController().signal);
  old[Symbol.dispose]();
  assert.equal(waterLandingAimActive(bot), true);
});
