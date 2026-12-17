/**
 * What the combat-data checks share (`combat-data-mobs`, `combat-data-items-*`): reading numbers the server keeps through
 * commands. Mine Labs runs with `sendCommandFeedback false` (measured 2026-10-24, `subject.ts` `createGameTimeQueries`), so a
 * command's answer is never sent: each read stores its success and its result in command storage (`execute store`) and
 * one `tellraw` prints the whole batch, which is not command feedback. The server runs the commands in the order sent.
 * A missing attribute or NBT key is a stored success of 0 (`present: false`), never English text read from a reply
 * (measured 2026-11-07, 1.21.4: `attribute @s flying_speed base get` on a zombie and `data get entity ... ExplosionRadius` on a zombie).
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import type { CombatDataFile, MeasuredPart } from "../../../../src/world/combat-data-file.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import { type ContractSubject, settleWithin, stallWatch } from "../subject.ts";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, STALE_AGE_TICKS, waitForWorldAge } from "../../../../src/world/world-age.ts";

/** The command storage the reads go through; a key per bot and per read, so lanes never read each other's. */
const STORAGE = "mine_ai:cm";
/** The line a batch prints: this text, a batch number, then `<present> <value>` for each read. */
const LINE = "combat-measure ";
/** Reader lifetimes can overlap a late packet; a bot never reuses a retired batch prefix. */
const BATCHES = new WeakMap<ContractSubject["bot"], number>();
/**
 * An attribute is read multiplied by this (`attribute ... get <scale>`) and divided back: the command returns an integer
 * and cuts the rest (measured 2026-11-07: `attack_speed` 1.6 read at scale 1000 came back 1599, at 100000 it keeps 1.599999...).
 * The largest attribute (a mob's 500 health) times this stays inside the integer the command returns.
 */
export const ATTRIBUTE_SCALE = 100_000;
const ATTRIBUTE_DIGITS = 4;

/** What one read found. `raw` is the integer the command returned (0 when not present). */
export interface Reading {
  readonly present: boolean;
  readonly raw: number;
}

/** A command that answers a number: its text after `execute store ... ` (`run attribute ...`, `run data get entity ...`, or `if entity ...`). */
export type ReadCommand = string;

export type MeasureDeclaration = ReturnType<typeof declareMeasureBatch>;
export const measureDeclarations = new WeakMap<ContractSubject["bot"], MeasureDeclaration>();

/** Freeze the real sender's batch before acquisition without registering a listener or sending. */
export function declareMeasureBatch(username: string, commands: readonly ReadCommand[], previousBatch = 0) {
  assert(Number.isSafeInteger(previousBatch) && previousBatch >= 0 && previousBatch < Number.MAX_SAFE_INTEGER, "Invalid measure declaration batch");
  const number = previousBatch + 1, prefix = `${LINE}${number} `;
  const key = (kind: "p" | "v", index: number) => `${kind}${index}_${username}`;
  const extra = commands.flatMap((_, index) => [{ nbt: key("p", index), storage: STORAGE }, { text: " " }, { nbt: key("v", index), storage: STORAGE }, { text: " " }]);
  const sends = commands.map((command, index) => `/execute store success storage ${STORAGE} ${key("p", index)} int 1 store result storage ${STORAGE} ${key("v", index)} int 1 ${command}`);
  sends.push(`/tellraw @s ${JSON.stringify({ text: prefix, extra })}`);
  return Object.freeze({ username, commands: Object.freeze([...commands]), number, prefix, sends: Object.freeze(sends) });
}

/** Consume only the unchanged next batch for this actor; rejected reservations allocate nothing. */
export function consumeMeasureDeclaration(bot: ContractSubject["bot"], declaration: MeasureDeclaration, commands = declaration.commands) {
  assert.deepEqual(declaration, declareMeasureBatch(bot.username, commands, BATCHES.get(bot) ?? 0), "Invalid or consumed measure declaration");
  BATCHES.set(bot, declaration.number);
  return declaration;
}

/** The attribute a reading returned at `ATTRIBUTE_SCALE`, to four decimals (the game's numbers have at most that many); null when the attribute is missing. */
export function attributeOf(reading: Reading): number | null {
  return reading.present ? Number((reading.raw / ATTRIBUTE_SCALE).toFixed(ATTRIBUTE_DIGITS)) : null;
}

/** The text of `attribute <target> <id> base get` or `get`, scaled; `base` leaves out equipment and effects. */
export function attributeCommand(target: string, attribute: string, which: "base" | "total"): ReadCommand {
  return `run attribute ${target} ${attribute} ${which === "base" ? "base " : ""}get ${ATTRIBUTE_SCALE}`;
}

/** The shipped file of the server's version, or null when none is written yet (the first measurement). */
export function shippedCombatData(version: string): CombatDataFile | null {
  const file = new URL(`../../../../src/world/data/combat-data/${version}.json`, import.meta.url);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as CombatDataFile) : null;
}

/**
 * Fails the check with what was measured, on one `MEASURED <json>` line: `src/world/combat-data-write.ts` reads that line from the
 * run's log, so the shipped file is rewritten from a failing run (a new server version, a changed number) with no other tool.
 */
export function failWithMeasured(measured: MeasuredPart, differences: readonly string[]): never {
  assert.fail(`${differences.length === 0 ? "no shipped file" : `shipped file differs: ${differences.join("; ")}`}. MEASURED ${JSON.stringify(measured)}`);
}

/** Reads batches of commands on a real server; one batch at a time. */
export interface MeasureReader {
  /** Runs every command in order; waits on server age and fails on a missing reply or a stopped clock. */
  read(commands: readonly ReadCommand[], signal?: AbortSignal): Promise<Reading[]>;
  /** Sends a command that answers nothing we read (a summon, an item replace); it keeps its order with the reads. */
  send(command: string): void;
}

/** Await an answer for the stated observed-age budget, with an independent stopped-clock bound. */
export async function waitForCommandReply(bot: Pick<ContractSubject["bot"], "time">, arrived: () => boolean,
  options: { observedTicks: number; stallMs: number; now?: () => number; sleep?: (ms: number) => Promise<void>; signal?: AbortSignal }): Promise<void> {
  const result = await waitForWorldAge(bot, options.observedTicks, { wallMs: Infinity, stallMs: options.stallMs,
    until: arrived, now: options.now, sleep: options.sleep, signal: options.signal });
  if (result !== "until") throw new Error(result === "stalled" ? "server stalled" : "reply missing");
}

export function createMeasureReader(subject: Pick<ContractSubject, "bot"> & Partial<Pick<ContractSubject, "now" | "wait">>, timing?: { responseWithinTicks: number; stallMs: number }): MeasureReader {
  const { bot } = subject;
  const readBatch = async ({ number, commands, prefix, sends }: MeasureDeclaration, signal?: AbortSignal): Promise<Reading[]> => {
    signal?.throwIfAborted();
    let answer: string | undefined;
    const onMessage = (text: string) => {
      if (text.startsWith(prefix)) answer = text.slice(prefix.length);
    };
    bot.on("messagestr", onMessage as never);
    try {
      for (const command of sends) {
        signal?.throwIfAborted();
        bot.chat(command);
      }
      signal?.throwIfAborted();
      await waitForCommandReply(bot, () => answer !== undefined, {
        observedTicks: timing ? timing.responseWithinTicks + STALE_AGE_TICKS : SERVER_ANSWER_TICKS,
        stallMs: timing?.stallMs ?? SERVER_CLOCK_STOPPED_MS,
        signal,
        now: subject.now, sleep: subject.wait,
      });
      const numbers = answer!.trim().split(/\s+/).map(Number);
      if (numbers.length !== commands.length * 2 || numbers.some((value) => !Number.isFinite(value))) throw new Error(`measure batch ${number}: malformed reply ${answer}`);
      return commands.map((_, index) => ({ present: numbers[2 * index] === 1, raw: numbers[2 * index + 1]! }));
    } finally {
      bot.off("messagestr", onMessage as never);
    }
  };
  return {
    send: (command) => void bot.chat(`/${command}`),
    read: (commands, signal) => {
      const declaration = consumeMeasureDeclaration(bot, measureDeclarations.get(bot) ?? declareMeasureBatch(bot.username, commands, BATCHES.get(bot) ?? 0), commands);
      measureDeclarations.delete(bot);
      return readBatch(declaration, signal);
    },
  };
}

/**
 * The ticks the server has run: `subject.serverGameTime()` until it moved `ticks` past `since` (each ask is a round trip, a fraction of a tick).
 * One ask is outstanding at a time, and each is bounded by `ANSWER_WALL_MS` (`settleWithin`); the wait also fails when the game time has not grown
 * for `ANSWER_WALL_MS` since its last advance (a stopped server answers nothing, a frozen age answers the same value for ever). A query that lost
 * is left to the subject: it holds no listener of ours.
 */
export async function afterGameTicks(subject: ContractSubject, since: number, ticks: number): Promise<void> {
  let age = since;
  const stall = stallWatch(subject);
  const stalled = (why: string): never => assert.fail(`afterGameTicks: the server's game time moved ${age - since} of ${ticks} ticks, then ${why}`);
  const stoodStill = () => stalled(`the game time stood still for ${ANSWER_WALL_MS} ms (the server is stalled)`);
  while (age < since + ticks) {
    // Each ask gets what is left of the stall bound, so answers that repeat the same age do not renew it.
    const leftMs = ANSWER_WALL_MS - stall.stalledMs();
    if (leftMs <= 0) stoodStill();
    const answer = await settleWithin(subject, subject.serverGameTime(), leftMs);
    if (answer === null) stoodStill();
    else if (answer.error !== undefined) stalled(`the game time query failed: ${answer.error.message}`);
    else if (answer.value! > age) {
      age = answer.value!;
      stall.moved();
    }
  }
}
