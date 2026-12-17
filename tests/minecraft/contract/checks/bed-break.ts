// Measure a survival break of a red bed: the block changes and dropped items the server sends, and a day use of a bed placed again.
import assert from "node:assert/strict";
import type { ChatMessage } from "prismarine-chat";
import type { Vec3 } from "vec3";
import { SERVER_ANSWER_TICKS } from "../../../../src/world/world-age.ts";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import { type ContractSubject, settleWithin } from "../subject.ts";
import { BED_FIXTURE, BED_FOOT, BED_HEAD, type Half, halfOf, recordCells, textOf, useBed } from "./bed-scene.ts";
import { type Mark, markNow, tickOf } from "./server-tick-marks.ts";

/** A bed cell change the client heard: its half, the packet or event, the state it carries, the world age and the server tick. */
type Heard = { half: Half; source: "block_change" | "multi_block_change" | "blockUpdate"; state: string; age: number; mark: Mark };

/** An item the server spawned on the break: its entity id, where, what and how many (`getDroppedItem`, once its metadata arrived), and when. */
type Dropped = { id: number; position: string; name: string | undefined; count: number | undefined; age: number; mark: Mark };

/** Record every bed-cell change the server sends and every item the break drops, each with its world age and server tick. */
function watchBreak(subject: ContractSubject) {
  const { bot } = subject;
  const heard: Heard[] = [];
  const dropped: Dropped[] = [];
  const onBlockChange = (packet: { location: { x: number; y: number; z: number }; type: unknown }) => {
    heard.push({ half: halfOf(subject, packet.location), source: "block_change", state: String(packet.type), age: bot.time.age, mark: markNow(subject) });
  };
  const onMulti = (packet: Parameters<typeof recordCells>[0]) => {
    for (const { location, state } of recordCells(packet)) {
      const half = halfOf(subject, location);
      if (half !== "other") heard.push({ half, source: "multi_block_change", state: String(state), age: bot.time.age, mark: markNow(subject) });
    }
  };
  const onUpdate = (oldBlock: { name: string; position: Vec3 } | null, newBlock: { name: string; position: Vec3 } | null) => {
    const position = newBlock?.position ?? oldBlock?.position;
    if (position) heard.push({ half: halfOf(subject, position), source: "blockUpdate", state: `${String(oldBlock?.name)}->${String(newBlock?.name)}`, age: bot.time.age, mark: markNow(subject) });
  };
  const onItem = (entity: { id: number; name?: string; position: Vec3; getDroppedItem: () => { name: string; count: number } | null }) => {
    if (entity.name !== "item") return;
    const item = entity.getDroppedItem();
    dropped.push({ id: entity.id, position: entity.position.floored().toString(), name: item?.name, count: item?.count, age: bot.time.age, mark: markNow(subject) });
  };
  bot._client.on("block_change", onBlockChange);
  bot._client.on("multi_block_change", onMulti);
  bot.on("blockUpdate", onUpdate);
  bot.on("itemDrop", onItem);
  return {
    heard,
    dropped,
    dispose: () => {
      bot._client.off("block_change", onBlockChange);
      bot._client.off("multi_block_change", onMulti);
      bot.off("blockUpdate", onUpdate);
      bot.off("itemDrop", onItem);
    },
  };
}

/** A recorded event with its server tick read (null when the server answered nothing). */
type Resolved<T extends { mark: Mark }> = Omit<T, "mark"> & { tick: number | null };

async function resolveMarks<T extends { mark: Mark }>(events: T[]): Promise<Resolved<T>[]> {
  const ticks = await Promise.all(events.map(event => event.mark.tick));
  return events.map((event, index) => ({ ...event, mark: undefined, tick: ticks[index] ?? null }) as unknown as Resolved<T>);
}

/** A fresh red bed in both cells (`setblock`, the server's own write). */
async function placeBed(subject: ContractSubject): Promise<void> {
  await subject.setBlock(subject.world(BED_FOOT), { name: "red_bed", properties: { facing: "east", occupied: "false", part: "foot" } });
  await subject.setBlock(subject.world(BED_HEAD), { name: "red_bed", properties: { facing: "east", occupied: "false", part: "head" } });
}

/** Both bed cells as the server holds them now (`blockIs` is the server's answer, not the client's prediction). */
async function bedCells(subject: ContractSubject): Promise<{ head: boolean; foot: boolean }> {
  return {
    head: await subject.blockIs(subject.world(BED_HEAD), "red_bed", { part: "head" }),
    foot: await subject.blockIs(subject.world(BED_FOOT), "red_bed", { part: "foot" }),
  };
}

/** What one break showed: its outcome, both cells before and after, the ticks until the break returned, the changes heard and the items dropped. */
type BreakResult = {
  outcome: string;
  before: { head: boolean; foot: boolean };
  after: { head: boolean; foot: boolean };
  ticksToReturn: number | null;
  heard: Resolved<Heard>[];
  dropped: Resolved<Dropped>[];
};

/** A chat line the bed gave: its translation key and where it came from. */
type UseMessage = { key: string | undefined; position: string };

/** Dig one half of a fresh bed in survival; the server's answers are read for the whole observation window. */
async function measureBreak(subject: ContractSubject, half: "head" | "foot"): Promise<BreakResult> {
  const { bot } = subject;
  await placeBed(subject);
  const cell = subject.world(half === "head" ? BED_HEAD : BED_FOOT);
  const before = await bedCells(subject);
  const watch = watchBreak(subject);
  const started = markNow(subject);
  try {
    const result = await settleWithin(subject, bot.dig(bot.blockAt(cell)!, true), ANSWER_WALL_MS);
    const ended = markNow(subject);
    assert.ok(await subject.serverTicks(SERVER_ANSWER_TICKS, ANSWER_WALL_MS), `${half} break: server stopped before the observation ended`);
    const after = await bedCells(subject);
    const startTick = await tickOf(subject, started).catch(() => null);
    const endTick = await tickOf(subject, ended).catch(() => null);
    return {
      outcome: result === null ? "unsettled" : result.error?.message ?? "completed",
      before,
      after,
      ticksToReturn: startTick === null || endTick === null ? null : endTick - startTick,
      heard: await resolveMarks(watch.heard),
      dropped: await resolveMarks(watch.dropped),
    };
  } finally {
    watch.dispose();
    bot.stopDigging();
  }
}

/** Use the bed by day, then break its head and place the bed again in the same cells, then use it by day again: the server's chat lines, by key and position. */
async function measureDayUseAfterBreak(subject: ContractSubject): Promise<{ firstUse: UseMessage[]; secondUse: UseMessage[] }> {
  const { bot } = subject;
  const messages: UseMessage[] = [];
  const onMessage = (line: ChatMessage, position: string) => void messages.push({ key: line.translate, position });
  bot.on("message", onMessage);
  try {
    await placeBed(subject);
    messages.length = 0;
    await useBed(subject);
    assert.ok(await subject.serverTicks(SERVER_ANSWER_TICKS, ANSWER_WALL_MS), "first day use: server stopped");
    const firstUse = messages.splice(0);
    const broke = await settleWithin(subject, bot.dig(bot.blockAt(subject.world(BED_HEAD))!, true), ANSWER_WALL_MS);
    assert.ok(await subject.serverTicks(SERVER_ANSWER_TICKS, ANSWER_WALL_MS), "the break: server stopped");
    assert.deepEqual(await bedCells(subject), { head: false, foot: false }, `the break between the day uses (${broke === null ? "unsettled" : broke.error?.message ?? "completed"}) left a bed half on the server`);
    await placeBed(subject);
    messages.length = 0;
    await useBed(subject);
    assert.ok(await subject.serverTicks(SERVER_ANSWER_TICKS, ANSWER_WALL_MS), "second day use: server stopped");
    return { firstUse, secondUse: messages.splice(0) };
  } finally {
    bot.off("message", onMessage);
  }
}

/** Server ticks an item may lead or trail its cell's air change: measured 1 tick apart at 20 tps (run l4b-b20-bed-break, 3 runs, both halves). */
const BED_DROP_TICKS = 1;
/** Server ticks until a break returns: measured 7 at 20 tps (l4b-b20-bed-break), 6 at 10 tps (l4b-t10); the bound is one second of server time. */
const MAX_TICKS_TO_RETURN = 20;
/** The chat key the bed gives in daylight (measured: the first and the second day use after a break). */
const NO_SLEEP = "block.minecraft.bed.no_sleep";
/** The chat key a changed spawn gives, from the system (measured: the first day use after a break, before its `no_sleep`). */
const SET_SPAWN = "block.minecraft.set_spawn";

export const bedBreak: ContractCheck = {
  name: "bed-break",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  fixture: { ...BED_FIXTURE, difficulty: "peaceful", timeOfDay: 6_000 },
  async run(subject) {
    using _body = subject.holdBodyStill();
    const head = await measureBreak(subject, "head");
    const foot = await measureBreak(subject, "foot");
    const dayUse = await measureDayUseAfterBreak(subject);
    const headCell = subject.world(BED_HEAD).floored().toString();
    for (const [name, result] of [["head", head], ["foot", foot]] as const) {
      assert.equal(result.outcome, "completed", `${name} break: ${result.outcome}`);
      assert.deepEqual(result.before, { head: true, foot: true }, `${name} break: the bed was not whole before the break`);
      assert.deepEqual(result.after, { head: false, foot: false }, `${name} break: a half is still on the server after the break`);
      assert.ok(result.ticksToReturn !== null && result.ticksToReturn > 0 && result.ticksToReturn <= MAX_TICKS_TO_RETURN, `${name} break returned after ${result.ticksToReturn} ticks`);
      // Both halves go air on one server tick, as one multi-block change.
      const airTicks = (half: Half) => result.heard.filter(event => event.source === "multi_block_change" && event.half === half && event.state === "0").map(event => event.tick);
      const headAir = airTicks("head");
      assert.equal(headAir.length, 1, `${name} break: the head half changed to air ${headAir.length} times`);
      assert.deepEqual(airTicks("foot"), headAir, `${name} break: the halves did not go air on one tick`);
      // One red bed comes out, at the head cell, its item count 1; it appears within BED_DROP_TICKS of the air change.
      // One item entity per break (none fails too: the set of zero ids is not 1): every drop of the break carries the same entity id.
      assert.equal(new Set(result.dropped.map(drop => drop.id)).size, 1, `${name} break: ${textOf(result.dropped)}`);
      for (const drop of result.dropped) {
        assert.equal(drop.name, "red_bed", `${name} break dropped ${String(drop.name)}`);
        assert.equal(drop.count, 1, `${name} break dropped ${String(drop.count)} of them`);
        assert.equal(drop.position, headCell, `${name} break dropped at ${drop.position}, not the head cell`);
        assert.ok(drop.tick !== null && Math.abs(drop.tick - (headAir[0] ?? Number.NaN)) <= BED_DROP_TICKS, `${name} break: the drop at tick ${String(drop.tick)} is not within ${BED_DROP_TICKS} tick of the air change at ${String(headAir[0])}`);
      }
    }
    const firstBedLines = dayUse.firstUse.filter(message => message.key?.startsWith("block.minecraft."));
    const secondBedLines = dayUse.secondUse.filter(message => message.key?.startsWith("block.minecraft."));
    assert.ok(dayUse.firstUse.some(message => message.key === SET_SPAWN && message.position === "system"), `first day use after a break: ${textOf(firstBedLines)}`);
    assert.ok(firstBedLines.some(message => message.key === NO_SLEEP), `first day use after a break: ${textOf(firstBedLines)}`);
    assert.deepEqual(secondBedLines, [{ key: NO_SLEEP, position: "game_info" }], `second day use, after the break and a new bed: ${textOf(secondBedLines)}`);
  },
};
