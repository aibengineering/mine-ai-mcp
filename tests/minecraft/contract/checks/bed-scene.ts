/** The bed checks' shared scene and steps: a red bed beside the feet, what the client hears when it is slept in, and a sleep that is tried. */
import assert from "node:assert/strict";
import type { Block } from "prismarine-block";
import { SERVER_ANSWER_TICKS } from "../../../../src/world/world-age.ts";
import type { ContractFixture } from "../checks.ts";
import { ANSWER_WALL_MS, answerArrives } from "../server-answer.ts";
import { type ContractBot, type ContractSubject, type LocalPoint, settleWithin } from "../subject.ts";

/** A red bed one block east of the feet, its head further east (`bed.js:parseBedMetadata`: facing east puts the head at +x). */
export const BED_FOOT = [1, -60, 0] as const;
export const BED_HEAD = [2, -60, 0] as const;
export const BED_FIXTURE: ContractFixture = {
  cells: {
    [BED_FOOT.join(",")]: { name: "red_bed", properties: { facing: "east", occupied: "false", part: "foot" } },
    [BED_HEAD.join(",")]: { name: "red_bed", properties: { facing: "east", occupied: "false", part: "head" } },
  },
  carried: {},
  position: [0.5, -60, 0.5],
};

/** A value as JSON text for a check's failure message, bigints included. */
export const textOf = (value: unknown): string => JSON.stringify(value, (_key, field: unknown) => (typeof field === "bigint" ? `${field}n` : field));

/** A bed cell as the server names it in the bed's half: `head`, `foot`, or `other` for any other cell. */
export type Half = "head" | "foot" | "other";

/** Which bed cell a protocol location (plain `{x, y, z}`) is, by its coordinates. */
export function halfOf(subject: ContractSubject, location: { x: number; y: number; z: number }): Half {
  const same = (local: LocalPoint) => {
    const cell = subject.world(local);
    return cell.x === location.x && cell.y === location.y && cell.z === location.z;
  };
  if (same(BED_HEAD)) return "head";
  if (same(BED_FOOT)) return "foot";
  return "other";
}

/** The cells of a 1.21.4 multi-block change with their state: record = stateId << 12 | x << 8 | z << 4 | y, section-local (`blocks.js:369-372`); the section origin is chunkCoordinates x 16, y 16, z 16. */
export function recordCells(packet: { chunkCoordinates: { x: number; y: number; z: number }; records: number[] }): { location: { x: number; y: number; z: number }; state: number }[] {
  return packet.records.map(record => ({
    location: { x: packet.chunkCoordinates.x * 16 + ((record >> 8) & 0xf), y: packet.chunkCoordinates.y * 16 + (record & 0xf), z: packet.chunkCoordinates.z * 16 + ((record >> 4) & 0xf) },
    state: record >> 12,
  }));
}

/** The bed window Mineflayer allows a sleep in: the day times `bed-sleep-and-wake` names (12541 to 23458). */
export const NIGHT_FROM = 12_541;
export const WINDOW_END = 23_458;

/**
 * The latest the dawn wake of a sleep begun at day time `sleepStart` is accepted, in server ticks: the ticks to the window's end, the answer's own
 * 40 ticks (`SERVER_ANSWER_TICKS`) and two time packets (20 ticks each) for the age read stale at each end.
 */
export const dawnWakeGiveUpTicks = (sleepStart: number): number => WINDOW_END - sleepStart + 1 + SERVER_ANSWER_TICKS + 2 * 20;

/** The sleep Mineflayer waits for (`bed.js:waitUntilSleep`) is its own 3 s timer on the wall clock, a client duration the server's ticks do not move; one more second so its error is the one seen. */
export const SLEEP_WALL_MS = 4_000;

/** The bed's foot block as the client has it. */
export function bedFoot(subject: ContractSubject): Block {
  const { bot } = subject;
  const at = subject.world(BED_FOOT);
  const block = bot.blockAt(at);
  assert.ok(block !== null && bot.isABed(block), `no bed at ${at}: ${String(block?.name)}`);
  return block;
}

/** Whether the client's world shows the bed taken (`occupied=true`), which `sleep.ts` reads to skip a bed. */
export function bedOccupied(subject: ContractSubject): boolean {
  return String(bedFoot(subject).getProperties().occupied) === "true";
}

/** The player's `pose` and `sleeping_pos` as the client filed them from the metadata (`entities.js:481-484`), by the version's keys. */
export function sleepMetadataOf(bot: ContractBot): { pose: unknown; sleepingPos: unknown } {
  const keys = bot.registry.entitiesByName.player!.metadataKeys!;
  return { pose: Reflect.get(bot.entity.metadata, keys.indexOf("pose")), sleepingPos: Reflect.get(bot.entity.metadata, keys.indexOf("sleeping_pos")) };
}

/** Counts the packets of one name the client writes while a step runs (`bot._client.write`), to show a refusal sent none. */
export function countWrites(bot: ContractBot, name: string): { readonly count: () => number; readonly stop: () => void } {
  const client = bot._client as unknown as { write: (packet: string, data: unknown) => void };
  const write = client.write;
  let written = 0;
  client.write = function (this: unknown, packet: string, data: unknown) {
    if (packet === name) written += 1;
    return write.call(this, packet, data);
  };
  return { count: () => written, stop: () => void (client.write = write) };
}

/** Sleep in the bed, resolved once the client heard `sleep`; the error Mineflayer or the server gave otherwise. */
export async function trySleep(subject: ContractSubject): Promise<{ readonly slept: boolean; readonly error?: string; readonly atMs: number }> {
  const settled = await settleWithin(subject, subject.bot.sleep(bedFoot(subject)), SLEEP_WALL_MS);
  assert.ok(settled !== null, "bot.sleep never settled");
  return { slept: settled.error === undefined, error: settled.error?.message, atMs: settled.atMs };
}

/** Wait until the client's world shows the bed's occupied state as `occupied`. */
export async function untilBedOccupied(subject: ContractSubject, occupied: boolean): Promise<void> {
  await answerArrives(subject, () => bedOccupied(subject) === occupied, `the bed never showed occupied=${occupied}`);
}

/** Use the bed without Mineflayer's sleep checks (`activateBlock`: the look, the packet, the swing), so the server's own answer is the one heard. */
export async function useBed(subject: ContractSubject): Promise<void> {
  const settled = await settleWithin(subject, subject.bot.activateBlock(bedFoot(subject)), ANSWER_WALL_MS);
  assert.ok(settled !== null && settled.error === undefined, `activateBlock: ${settled?.error?.message ?? "never settled"}`);
}
