/**
 * Where the server puts a sleeper it wakes at the dawn (a night nobody skips, `bed-wake-at-dawn`): the leave-bed animation, then one `position`.
 * Two shapes of the same bed: on open ground, and in a closed 1-wide stone pocket with the sleeper using the bed from the shaft before its foot.
 * Plan 2026-12-07-l4b-shelter-bed-3 Task 15a. The night skip and a `wake()` the client asks for are not measured here.
 */
import assert from "node:assert/strict";
import type { ContractCheck, ContractFixture } from "../checks.ts";
import { answerArrivesWhileMoving, serverQuiet } from "../server-answer.ts";
import type { ContractSubject, LocalPoint } from "../subject.ts";
import { BED_FIXTURE, dawnWakeGiveUpTicks, NIGHT_FROM, textOf, trySleep, untilBedOccupied, WINDOW_END } from "./bed-scene.ts";
import { type Heard, namesOf, positionsOf, recordDeath, samePlace } from "./respawn-scene.ts";

/** 158 server ticks before the bed window ends: the wake comes well under the trial's 520-tick no-progress bound. */
const SLEEP_START = 23_300;
const WAKE_GIVE_UP_TICKS = dawnWakeGiveUpTicks(SLEEP_START);

/** Stone around and over the bed and the shaft before its foot: the two bed cells, the shaft and the cell over each stay free. */
function pocketCells(): ContractFixture["cells"] {
  const cells: Record<string, string> = {};
  for (const x of [0, 1, 2]) for (const z of [-1, 1]) for (const y of [-60, -59]) cells[`${x},${y},${z}`] = "stone";
  for (const x of [-1, 3]) for (const y of [-60, -59]) cells[`${x},${y},0`] = "stone";
  for (const x of [0, 1, 2]) cells[`${x},-58,0`] = "stone";
  return cells;
}

const NIGHT_NOT_SKIPPED = { timeOfDay: SLEEP_START, daylightCycle: true, playersSleepingPercentage: 101 } as const;

/**
 * Sleep to the dawn wake and return the packets heard from before the sleep until the server had time to send no more. The recording starts
 * before the sleep because the real server also sends a `position` with the seat, which may reach the client after the bed shows taken: no wait
 * here separates the two, the leave-bed animation does.
 */
async function sleepToDawnWake(subject: ContractSubject): Promise<{ readonly heard: Heard[]; readonly wakes: number }> {
  const { bot } = subject;
  assert.ok(bot.time.timeOfDay >= NIGHT_FROM && bot.time.timeOfDay < WINDOW_END, `it is night: ${bot.time.timeOfDay}`);
  let wakes = 0;
  const onWake = () => void (wakes += 1);
  bot.on("wake", onWake);
  const recorded = recordDeath(subject);
  try {
    const slept = await trySleep(subject);
    assert.deepEqual({ slept: slept.slept, error: slept.error }, { slept: true, error: undefined }, "the night bed accepts the sleep");
    await untilBedOccupied(subject, true);
    const ageAsleep = bot.time.age;
    await answerArrivesWhileMoving(
      subject,
      () => !bot.isSleeping || bot.time.age - ageAsleep > WAKE_GIVE_UP_TICKS,
      () => bot.time.age,
      "no wake at the end of the sleep window",
    );
    assert.equal(bot.isSleeping, false, `no wake within ${WAKE_GIVE_UP_TICKS} server ticks`);
    await untilBedOccupied(subject, false);
    await serverQuiet(subject, "after the wake");
    return { heard: recorded.heard.filter(({ name }) => !name.startsWith("event:")), wakes };
  } finally {
    recorded.stop();
    bot.off("wake", onWake);
  }
}

/** `stands` is where the server's `position` puts her (arena-local), `cell` the block cell she is then in. */
function wakePositionCheck(name: string, fixture: ContractFixture, stands: LocalPoint, cell: LocalPoint): ContractCheck {
  return {
    name,
    // Our runtime would walk to or sleep in the bed.
    withoutRuntime: true,
    exclusive: "the sleeping share and the day time are the whole server's: another lane's sleeper or a `time set` at its trial changes when she wakes",
    fakeTickRates: [20, 10],
    fixture,
    async run(subject) {
      const { bot } = subject;
      const { heard, wakes } = await sleepToDawnWake(subject);
      const wokeAt = heard.findIndex(({ name }) => name === "animation:2");
      const wake = wokeAt < 0 ? [] : heard.slice(wokeAt);
      const names = namesOf(wake);
      const places = positionsOf(wake);
      const origin = subject.world([0, 0, 0]);
      const local = (heardPlaces: typeof places) => textOf(heardPlaces.map(({ x, y, z }) => ({ x: x - origin.x, y: y - origin.y, z: z - origin.z })));
      const at = bot.entity.position.floored().minus(origin);
      const measured = `packets ${names.join(", ") || "none"}; position ${local(places)}; cell after the wake ${at.x},${at.y},${at.z}; positions before the wake ${local(positionsOf(heard.slice(0, wokeAt)))}`;
      assert.equal(wakes, 1, `one wake: ${measured}`);
      assert.deepEqual(names, ["animation:2", "position"], `the wake, then one position: ${measured}`);
      assert.ok(samePlace(places[0]!, subject.world(stands)), `not at ${stands.join(",")}: ${measured}`);
      assert.deepEqual([at.x, at.y, at.z], [...cell], `the cell after the wake: ${measured}`);
      return `dawn wake: ${measured}`;
    },
  };
}

export const bedWakePosition = wakePositionCheck(
  "bed-wake-position",
  { ...BED_FIXTURE, ...NIGHT_NOT_SKIPPED },
  [2.5, -60, 1.5],
  [2, -60, 1],
);

export const bedWakePositionPocket = wakePositionCheck(
  "bed-wake-position-pocket",
  { ...BED_FIXTURE, ...NIGHT_NOT_SKIPPED, cells: { ...BED_FIXTURE.cells, ...pocketCells() } },
  [0.5, -60, 0.5],
  [0, -60, 0],
);
