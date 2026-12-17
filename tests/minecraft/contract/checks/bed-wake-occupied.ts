// Measure the order of a sleeper's wake and the bed's occupied flag clearing on each half of the server's answer.
import assert from "node:assert/strict";
import { SERVER_ANSWER_TICKS } from "../../../../src/world/world-age.ts";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS, answerArrives } from "../server-answer.ts";
import { BED_FIXTURE, BED_FOOT, type Half, bedOccupied, halfOf, recordCells, textOf, trySleep } from "./bed-scene.ts";
import { type Mark, markNow } from "./server-tick-marks.ts";

/** One event the observation heard: its source, the cell's half, the state it carries, the world age and the server tick it was heard at. */
type Heard = {
  source: "wake" | "block_change" | "blockUpdate" | "multi_block_change";
  half: Half | "none";
  location?: { x: number; y: number; z: number };
  state?: number | string;
  age: number;
  mark: Mark;
};

/** Red bed block states on 1.21.4 (measured in the bed checks: the head occupied and free, the foot occupied and free). */
const HEAD_OCCUPIED = 1967;
const HEAD_FREE = 1969;
const FOOT_OCCUPIED = 1968;
const FOOT_FREE = 1970;

export const bedWakeOccupied: ContractCheck = {
  name: "bed-wake-occupied",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  exclusive: "the sleeping share and the day time are the whole server's: another lane's sleeper or a `time set` at its trial changes when she wakes",
  fixture: { ...BED_FIXTURE, timeOfDay: 23_000, daylightCycle: true, playersSleepingPercentage: 101 },
  async run(subject) {
    const { bot } = subject;
    assert.equal(bot.isSleeping, false, "awake at the start");
    const heard: Heard[] = [];
    const onWake = () => void heard.push({ source: "wake", half: "none", age: bot.time.age, mark: markNow(subject) });
    const onBlockChange = (packet: { location: { x: number; y: number; z: number }; type: unknown }) => {
      heard.push({ source: "block_change", half: halfOf(subject, packet.location), location: packet.location, state: packet.type as number, age: bot.time.age, mark: markNow(subject) });
    };
    const onMulti = (packet: Parameters<typeof recordCells>[0]) => {
      for (const { location, state } of recordCells(packet)) {
        const half = halfOf(subject, location);
        if (half !== "other") heard.push({ source: "multi_block_change", half, location, state, age: bot.time.age, mark: markNow(subject) });
      }
    };
    const onUpdate = (oldBlock: { name: string; position: { x: number; y: number; z: number } } | null, newBlock: { name: string; position: { x: number; y: number; z: number } } | null) => {
      const position = newBlock?.position ?? oldBlock?.position;
      if (!position) return;
      const half = halfOf(subject, position);
      if (half !== "other") heard.push({ source: "blockUpdate", half, location: position, state: `${String(oldBlock?.name)}->${String(newBlock?.name)}`, age: bot.time.age, mark: markNow(subject) });
    };
    bot.on("wake", onWake);
    bot.on("blockUpdate", onUpdate);
    bot._client.on("block_change", onBlockChange);
    bot._client.on("multi_block_change", onMulti);
    try {
      const sleep = await trySleep(subject);
      const sleptAge = bot.time.age;
      const occupiedAsleep = bedOccupied(subject);
      // The wake is her own (`bot.wake()`, as bed-sleep-and-wake): the night is kept at 101 sleeping, so no skip wakes her, and waiting for the dawn
      // would outlast the trial's no-progress bound (520 game ticks, client.log of run l4b-bed-m1).
      // A sleep refused (its error is in the measurement) wakes nobody: there is nothing to wake.
      if (sleep.slept) {
        await bot.wake();
        await answerArrives(subject, () => heard.some(event => event.source === "wake"), "wake() did not free her");
      }
      assert.ok(await subject.serverTicks(SERVER_ANSWER_TICKS, ANSWER_WALL_MS), "the observation after the wake: server stopped");
      const occupiedNow = bedOccupied(subject);
      const ticks = await Promise.all(heard.map(event => event.mark.tick));
      const events = heard.map((event, index) => ({ ...event, mark: undefined, tick: ticks[index] ?? null }));
      const log = { sleep: { slept: sleep.slept, error: sleep.error, sleptAge }, occupiedAsleep, occupiedNow, heard: events };
      assert.equal(sleep.slept, true, `the sleep was refused: ${sleep.error}`);
      assert.equal(occupiedAsleep, true, `the bed is not occupied while she sleeps: ${textOf(log)}`);
      // The order the server sends, read by packet position: the seat (the foot occupied, the air above it), both halves occupied in one
      // multi-block change, the wake, then both halves free in one multi-block change. Measured order (runs l4b-w1 at 20 tps, l4b-w10 at 10 tps).
      // The ticks are not asserted here: a tick read is off by up to READING_TICKS, so the one-tick gap is pinned by the fake's unit test.
      const at = (match: (event: (typeof events)[number]) => boolean): number[] => events.flatMap((event, index) => (match(event) ? [index] : []));
      const seat = at(event => event.source === "block_change" && event.half === "foot" && event.state === FOOT_OCCUPIED);
      const airAbove = at(event => event.source === "block_change" && event.location?.y === (BED_FOOT[1] + 1) && event.state === 0);
      const wakes = at(event => event.source === "wake");
      const occupied = at(event => event.source === "multi_block_change" && (event.state === HEAD_OCCUPIED || event.state === FOOT_OCCUPIED));
      const freed = at(event => event.source === "multi_block_change" && (event.state === HEAD_FREE || event.state === FOOT_FREE));
      assert.equal(seat.length, 1, `the foot was seated ${seat.length} times: ${textOf(log)}`);
      assert.equal(airAbove.length, 1, `the air above the foot was sent ${airAbove.length} times: ${textOf(log)}`);
      assert.equal(wakes.length, 1, `the wake was heard ${wakes.length} times: ${textOf(log)}`);
      assert.equal(occupied.length, 2, `both halves were not occupied in one change: ${textOf(log)}`);
      assert.equal(freed.length, 2, `both halves were not freed in one change: ${textOf(log)}`);
      const [seatAt] = seat;
      const [wakeAt] = wakes;
      assert.ok((seatAt ?? Number.POSITIVE_INFINITY) < (occupied[0] ?? Number.NEGATIVE_INFINITY) && (occupied[1] ?? -1) < (wakeAt ?? -1), `the occupied change is not between the seat and the wake: ${textOf(log)}`);
      assert.ok((wakeAt ?? Number.POSITIVE_INFINITY) < (freed[0] ?? Number.NEGATIVE_INFINITY) && (freed[1] ?? -1) < events.length, `the clear is not after the wake: ${textOf(log)}`);
      assert.equal(occupiedNow, false, `the bed is still occupied after the wake: ${textOf(log)}`);
    } finally {
      bot.off("wake", onWake);
      bot.off("blockUpdate", onUpdate);
      bot._client.off("block_change", onBlockChange);
      bot._client.off("multi_block_change", onMulti);
    }
  },
};
