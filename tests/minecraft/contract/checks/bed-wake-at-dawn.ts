/**
 * A night sleep that nobody skips: with the `playersSleepingPercentage` gamerule above 100 no share of sleepers reaches it, so one sleeper alone
 * is still asleep 200 server ticks on, and she wakes where the bed's window ends (the server's own rule, at the dawn), with the day time running on past it and no jump.
 * Plan 2026-11-08-p4-10-upkeep-purpose-a7 Task 1: the measure the dawn wake of `sleep` (its 30 s answer) is judged against, without the skip.
 */
import assert from "node:assert/strict";
import { SERVER_ANSWER_TICKS } from "../../../../src/world/world-age.ts";
import type { ContractCheck } from "../checks.ts";
import { afterServerTicks, answerArrivesWhileMoving } from "../server-answer.ts";
import { BED_FIXTURE, dawnWakeGiveUpTicks, NIGHT_FROM, trySleep, untilBedOccupied, WINDOW_END } from "./bed-scene.ts";

/** The night the sleep starts in, inside the bed window. */
const SLEEP_START = 23_000;
/** A time packet comes every 20 server ticks (`fake-server.ts` "Time packets"): the day the client holds at the wake is at most one packet stale. */
const TIME_PACKET_TICKS = 20;
/** The sleeper alone is still asleep this many server ticks on (a skip, when it happens, is at 100). */
const ASLEEP_TICKS = 200;
/** The latest wake the check accepts. */
const WAKE_GIVE_UP_TICKS = dawnWakeGiveUpTicks(SLEEP_START);
/** A day that jumped to the dawn (a skip) reads 24000 at once: below this bound the day ran on from the window's end, 142 ticks of slack. */
const NO_JUMP_BELOW = 23_600;

export const bedWakeAtDawn: ContractCheck = {
  name: "bed-wake-at-dawn",
  // Our runtime would walk to or sleep in the bed.
  withoutRuntime: true,
  exclusive: "the sleeping share and the day time are the whole server's: another lane's sleeper or a `time set` at its trial changes when she wakes",
  fakeTickRates: [20, 10],
  fixture: { ...BED_FIXTURE, timeOfDay: SLEEP_START, daylightCycle: true, playersSleepingPercentage: 101 },
  async run(subject) {
    const { bot } = subject;
    assert.equal(bot.isSleeping, false, "awake at the start");
    assert.ok(bot.time.timeOfDay >= NIGHT_FROM && bot.time.timeOfDay <= WINDOW_END, `it is night: ${bot.time.timeOfDay}`);
    const events: string[] = [];
    let dayAtWake = Number.NaN;
    const onSleep = () => void events.push("sleep");
    const onWake = () => {
      dayAtWake = bot.time.timeOfDay;
      events.push("wake");
    };
    bot.on("sleep", onSleep);
    bot.on("wake", onWake);
    try {
      const slept = await trySleep(subject);
      assert.deepEqual({ slept: slept.slept, error: slept.error }, { slept: true, error: undefined }, "the night bed accepts the sleep");
      await untilBedOccupied(subject, true);

      // Alone, asleep 200 server ticks on: the share above 100 never skips the night.
      await afterServerTicks(subject, ASLEEP_TICKS, "the sleeper alone");
      assert.deepEqual(events, ["sleep"], `still asleep ${ASLEEP_TICKS} server ticks on, with no skip`);
      assert.equal(bot.isSleeping, true);

      // Woken where the window ends: the wait gives up once the world age is `WAKE_GIVE_UP_TICKS` past the sleep's start.
      const ageAtSleep = bot.time.age;
      await answerArrivesWhileMoving(
        subject,
        () => !bot.isSleeping || bot.time.age - ageAtSleep > WAKE_GIVE_UP_TICKS,
        () => bot.time.age,
        "no wake at the end of the sleep window",
      );
      assert.equal(bot.isSleeping, false, `no wake within ${WAKE_GIVE_UP_TICKS} server ticks of the sleep's start`);
      // The wake is at the window's end, not earlier: the day the client held at the wake is at most one time packet stale.
      assert.ok(
        dayAtWake >= WINDOW_END - TIME_PACKET_TICKS && dayAtWake <= WINDOW_END + TIME_PACKET_TICKS + SERVER_ANSWER_TICKS,
        `woke at day ${dayAtWake}, not at the window's end ${WINDOW_END}`,
      );
      await untilBedOccupied(subject, false);

      // The day runs on past the window's end, and does not jump: one wake only.
      await answerArrivesWhileMoving(subject, () => bot.time.timeOfDay > WINDOW_END, () => bot.time.age, "the day time did not run on past the window");
      assert.ok(bot.time.timeOfDay > WINDOW_END && bot.time.timeOfDay < NO_JUMP_BELOW, `the day runs on past ${WINDOW_END} with no jump: ${bot.time.timeOfDay}`);
      assert.deepEqual(events, ["sleep", "wake"], "one wake, at the window's end");
    } finally {
      bot.off("sleep", onSleep);
      bot.off("wake", onWake);
    }
  },
};
