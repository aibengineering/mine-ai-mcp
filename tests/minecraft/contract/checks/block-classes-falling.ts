/** A default-state gravity sweep. T2 calibrated the waits and recorded the real server's answers before the fake used them. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import minecraftData from "minecraft-data";
import type { Entity } from "prismarine-entity";
import type { Block } from "prismarine-block";
import type { Vec3 } from "vec3";
import { DEFAULT_MINECRAFT_VERSION } from "../../../../src/server/config.ts";
import { isAir } from "../../../../src/world/block-classification.ts";
import { type BlockClassesFile, type FallingMeasurement, sweptBlocks } from "../../../../src/world/block-classes-write.ts";
import { serverTickPace, type ServerTickPace, type TickMark } from "../../../../src/world/server-tick-pace.ts";
import type { ContractCheck } from "../checks.ts";
import { blockArgument, type ContractSubject, settleWithin } from "../subject.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import { ARENA } from "../setup-commands.ts";
import { afterGameTicks, createMeasureReader, type MeasureReader } from "./combat-data-measure.ts";

export { sweptBlocks } from "../../../../src/world/block-classes-write.ts";

/** 2 x 7 ticks maximum of 52 measured falls at 20 and 10 tps, rounded up to a multiple of 10 (T2, 2026-11-28). */
export const FALL_WAIT_TICKS = 20;
/** T2 kept four batches per slice, with every slice under 90 seconds at 10 tps. */
const BATCHES_PER_SLICE = 4;
const FALLING_ENTITY = "falling_block";
/** Three advancing packets establish the packet pace before timing any falling entity (T1b, 2026-11-28). */
const PACE_WARMUP_TICKS = 60;

/** Interior even cells leave room for containing walls on every side, including the observer's chamber. */
export const ARENA_COLUMNS: readonly (readonly [number, number])[] = Array.from({ length: ARENA.radius * 2 + 1 }, (_, i) => i - ARENA.radius)
  .flatMap((x) => Array.from({ length: ARENA.radius * 2 + 1 }, (_, i) => [x, i - ARENA.radius] as const))
  .filter(([x, z]) => x % 2 === 0 && z % 2 === 0 && Math.abs(x) < ARENA.radius && Math.abs(z) < ARENA.radius && (x !== 0 || z !== 0));

const SLICE_COUNT = Math.ceil(sweptBlocks(minecraftData(DEFAULT_MINECRAFT_VERSION)).length / (ARENA_COLUMNS.length * BATCHES_PER_SLICE));

/** A lost bot invalidates the whole slice, including batches measured before the loss. */
export function watchSweepLife(bot: ContractSubject["bot"]): Disposable & { valid(): void } {
  let failure: Error | undefined;
  const block = bot.entity.position.floored();
  const moved = () => {
    if (!bot.entity.position.floored().equals(block)) failure ??= new Error("gravity sweep: bot left its measurement block");
  };
  const died = () => { failure ??= new Error("gravity sweep: bot died; no complete measurement"); };
  const ended = () => { failure ??= new Error("gravity sweep: bot ended; no complete measurement"); };
  bot.on("death", died);
  bot.on("end", ended);
  bot.on("move", moved);
  return {
    valid() { moved(); if (failure) throw failure; },
    [Symbol.dispose]() {
      bot.off("death", died);
      bot.off("end", ended);
      bot.off("move", moved);
    },
  };
}

/** One contiguous part of a complete sweep. */
export function sliceOf<T>(list: readonly T[], index: number, count: number): T[] {
  return list.slice(Math.floor(list.length * index / count), Math.floor(list.length * (index + 1) / count));
}

/** Falling is decided by the observed entity, independently of its final block cells. */
export function columnOutcome(name: string, spawned: boolean, below: string, above: string, remains = false) {
  return { falling: spawned, landed: below === name, broke: isAir({ name: below }) && isAir({ name: above }) && !remains, stayed: above === name };
}

interface SweepColumn {
  readonly name: string;
  readonly top: Vec3;
}

interface FallingSample {
  readonly column: SweepColumn;
  readonly entity: Entity;
  readonly mark: TickMark;
  landing: boolean;
  gone: boolean;
  ticks?: number;
}

/** Packet traces are calibration diagnostics, separate from the writer's MEASURED records. */
function traceFall(part: FallingMeasurement, sample: FallingSample, event: string, pace: ServerTickPace, detail: object = {}): void {
  console.log(`FALL_TRACE ${JSON.stringify({ slice: part.slice, column: sample.column.top.toArray(),
    entityId: sample.entity.id, event, ticks: Math.ceil(pace.creditedSince(sample.mark)), ...detail })}`);
}

interface BatchFalls {
  readonly subject: ContractSubject;
  readonly part: FallingMeasurement;
  readonly pace: ServerTickPace;
  readonly queue: FallingSample[];
  retired: boolean;
  failure?: unknown;
  wake?: () => void;
  detach(): void;
}

/** Credit exactly the first observed terminal witness, independently of classification. */
function confirmFall(state: BatchFalls, sample: FallingSample, witness: "landing" | "server-query"): void {
  if (state.retired || sample.ticks !== undefined) return;
  const { part, pace } = state;
  sample.ticks = Math.ceil(pace.creditedSince(sample.mark));
  if (!part.timing!.fallTicks.some(({ name }) => name === sample.column.name)) {
    part.timing!.fallTicks.push({ name: sample.column.name, ticks: sample.ticks });
  }
  traceFall(part, sample, "terminal-confirmed", pace, { witness });
}

/** Retire queued work synchronously; the owner still awaits any active bounded reader. */
function retireFalls(state: BatchFalls): void {
  state.retired = true;
  state.queue.length = 0;
  state.detach();
  state.wake?.();
}

/** A genuine lower-cell landing and departure can be observed in either removal order. */
function confirmLanding(state: BatchFalls, sample: FallingSample): boolean {
  if (!sample.gone || !sample.landing) return false;
  const above = state.subject.bot.blockAt(sample.column.top);
  const below = state.subject.bot.blockAt(sample.column.top.offset(0, -1, 0));
  if (!above || !below || !isAir(above) || below.name !== sample.column.name) return false;
  confirmFall(state, sample, "landing");
  return true;
}

/** Validate captured final states and entity absence on the server, after removal. */
async function queryTerminal(state: BatchFalls, sample: FallingSample, reader: MeasureReader): Promise<void> {
  if (sample.ticks !== undefined || confirmLanding(state, sample)) return;
  const { top } = sample.column;
  const cells = [top, top.offset(0, -1, 0)].map((position) => state.subject.bot.blockAt(position));
  if (cells.some((block) => !block)) return;
  const commands = cells.map((block) => `if block ${block!.position.x} ${block!.position.y} ${block!.position.z} ${blockArgument({ name: block!.name, properties: block!.getProperties() })}`);
  commands.push(`unless entity @e[type=${FALLING_ENTITY},x=${top.x},y=${top.y - 1},z=${top.z},dx=0,dy=1,dz=0]`);
  const answers = await reader.read(commands);
  // The reply is a conservative packet-pace estimate, not a reconstructed physical breaking instant (T1b).
  if (answers.length === commands.length && answers.every(({ present }) => present)) confirmFall(state, sample, "server-query");
}

/** Run terminal queries serially during observation, after the arrangement owns its receipt. */
async function observeFalls(state: BatchFalls, reader: MeasureReader, valid: () => void): Promise<void> {
  let finished = false;
  const subject = { ...state.subject, async serverGameTime() {
    valid();
    if (state.retired) throw state.failure ?? new Error("gravity sweep: observation retired");
    const age = await state.subject.serverGameTime();
    valid();
    return age;
  } };
  const observation = (async () => {
    await afterGameTicks(subject, await gameTimeReply(subject), FALL_WAIT_TICKS);
  })().then(() => { finished = true; retireFalls(state); }, (error: unknown) => {
    state.failure ??= error;
    retireFalls(state);
  });
  try {
    while (!finished && !state.retired) {
      const sample = state.queue.shift();
      if (sample) await queryTerminal(state, sample, reader);
      else await new Promise<void>((resolve) => { state.wake = resolve; });
    }
  } catch (error) {
    state.failure = error;
  } finally {
    retireFalls(state);
    await observation;
  }
  if (state.failure) throw state.failure;
}

/** Departure and unchanged resends cannot create a lower-cell landing witness. */
function observeColumnUpdate(state: BatchFalls, sample: FallingSample, before: Block | null, after: Block | null): void {
  const position = after?.position ?? before?.position;
  const { top } = sample.column;
  if (!position || (!position.equals(top) && !position.equals(top.offset(0, -1, 0)))) return;
  const snapshot = (block: Block | null) => block && ({ name: block.name, stateId: block.stateId });
  traceFall(state.part, sample, "blockUpdate", state.pace, { position: position.toArray(), before: snapshot(before), after: snapshot(after) });
  if (position.equals(top.offset(0, -1, 0)) && before && after && before.stateId !== after.stateId) {
    sample.landing = after.name === sample.column.name;
  }
  confirmLanding(state, sample);
}

/** Own only this batch's listeners; the caller owns the borrowed packet-pace observer. */
function watchBatchFalls(subject: ContractSubject, columns: readonly SweepColumn[], part: FallingMeasurement, pace: ServerTickPace, valid: () => void) {
  const samples = new Map<number, FallingSample>();
  const spawns = new Set<string>();
  const onSpawn = (entity: Entity) => {
    const column = columns.find((candidate) => spawnedInColumn(entity, candidate));
    if (!column || samples.has(entity.id)) return;
    const sample: FallingSample = { column, entity, mark: pace.mark(), landing: false, gone: false };
    samples.set(entity.id, sample);
    spawns.add(column.name);
    traceFall(part, sample, "spawn", pace);
  };
  const onBlock = (before: Block | null, after: Block | null) => {
    for (const sample of samples.values()) observeColumnUpdate(state, sample, before, after);
  };
  const onGone = (entity: Entity) => {
    const sample = samples.get(entity.id);
    if (!sample || sample.entity !== entity || sample.gone) return;
    // entityGone precedes invalidation/unlisting (entity-removal.ts, Mineflayer entities.js:309-320).
    sample.gone = true;
    traceFall(part, sample, "entityGone", pace);
    if (!confirmLanding(state, sample)) state.queue.push(sample);
    state.wake?.();
  };
  const onLife = () => {
    try { valid(); }
    catch (error) { state.failure ??= error; retireFalls(state); }
  };
  const state: BatchFalls = { subject, part, pace, queue: [], retired: false, detach() {
    subject.bot.off("entitySpawn", onSpawn);
    subject.bot.off("blockUpdate", onBlock);
    subject.bot.off("entityGone", onGone);
    for (const event of ["death", "end", "move"] as const) subject.bot.off(event, onLife);
  } };
  subject.bot.on("entitySpawn", onSpawn);
  subject.bot.on("blockUpdate", onBlock);
  subject.bot.on("entityGone", onGone);
  for (const event of ["death", "end", "move"] as const) subject.bot.on(event, onLife);
  return {
    spawns,
    observe: (reader: MeasureReader) => observeFalls(state, reader, valid),
    complete() {
      for (const sample of samples.values()) assert.ok(sample.ticks !== undefined, `${sample.column.name}: unresolved falling entity ${sample.entity.id}; no complete measurement`);
    },
    [Symbol.dispose]() {
      retireFalls(state);
    },
  };
}

/** A spawn belongs only to its measured x/z column and the set cell or the cell immediately under it. */
export function spawnedInColumn(entity: Pick<Entity, "name" | "position">, column: SweepColumn): boolean {
  const { x, y, z } = entity.position.floored();
  return entity.name === FALLING_ENTITY && x === column.top.x && z === column.top.z && (y === column.top.y || y === column.top.y - 1);
}

/** Partition receipts precede every default placement; unchanged fills need not report changed blocks. */
async function buildPartitions(subject: ContractSubject, reader: MeasureReader): Promise<void> {
  const commands: string[] = [];
  for (let coordinate = -ARENA.radius + 1; coordinate < ARENA.radius; coordinate += 1) {
    if (coordinate % 2 === 0) continue;
    for (const alongX of [true, false]) {
      const min = subject.world([alongX ? coordinate : -ARENA.radius, -60, alongX ? -ARENA.radius : coordinate]);
      const max = subject.world([alongX ? coordinate : ARENA.radius, -58, alongX ? ARENA.radius : coordinate]);
      commands.push(`run fill ${min.x} ${min.y} ${min.z} ${max.x} ${max.y} ${max.z} stone`);
    }
  }
  await reader.read(commands);
}

/** Remove active sources inside their chambers before clearing entities and restoring the rig. */
async function clearBatch(subject: ContractSubject, reader: MeasureReader): Promise<void> {
  const min = subject.world([-ARENA.radius, ARENA.floorY + 1, -ARENA.radius]);
  const max = subject.world([ARENA.radius, ARENA.airTopY, ARENA.radius]);
  const box = `x=${min.x},y=${min.y},z=${min.z},dx=${max.x - min.x},dy=${max.y - min.y},dz=${max.z - min.z}`;
  const commands = [
    ...ARENA_COLUMNS.map(([x, z]) => {
      const cell = subject.world([x, min.y, z]);
      return `fill ${cell.x} ${cell.y} ${cell.z} ${cell.x} ${max.y} ${cell.z} air`;
    }),
    `kill @e[type=${FALLING_ENTITY},${box}]`, `kill @e[type=item,${box}]`,
    `fill ${min.x} ${ARENA.floorY} ${min.z} ${max.x} ${ARENA.floorY} ${max.z} stone`,
  ];
  const failures: Error[] = [];
  for (const command of commands) {
    try { reader.send(command); }
    catch (error) { failures.push(error instanceof Error ? error : new Error(String(error))); }
  }
  try { await buildPartitions(subject, reader); }
  catch (error) { failures.push(error instanceof Error ? error : new Error(String(error))); }
  // The reply proves the server processed the preceding cleanup commands, without a client prediction or a sleep.
  try { await gameTimeReply(subject); }
  catch (error) { failures.push(error instanceof Error ? error : new Error(String(error))); }
  if (failures.length > 0) throw new AggregateError(failures, failures.map(({ message }) => message).join("; "));
}

/** Bound an initial or cleanup query too: unlike a progressing tick wait, it has not seen any advance yet. */
async function gameTimeReply(subject: ContractSubject): Promise<number> {
  const answer = await settleWithin(subject, subject.serverGameTime(), ANSWER_WALL_MS);
  assert.ok(answer !== null, "gravity sweep: server game time did not answer within its stall bound");
  if (answer.error) throw answer.error;
  return answer.value!;
}

/** Send all setup commands together, retaining the server's success for each placed default state. */
async function arrangeBatch(reader: MeasureReader, columns: readonly SweepColumn[]): Promise<void> {
  const commands = columns.flatMap(({ name, top: { x, y, z } }) => [
    `run setblock ${x} ${y - 2} ${z} stone`, `run setblock ${x} ${y - 1} ${z} air`, `run setblock ${x} ${y} ${z} ${name}`,
  ]);
  const answers = await reader.read(commands);
  for (let i = 0; i < columns.length; i += 1) assert.ok(answers[i * 3 + 2]?.present, `${columns[i]!.name}: default-state setblock failed; no complete measurement`);
}

/** Read the final cells only after the observation window; an unloaded column invalidates the slice. */
function recordBatch(subject: ContractSubject, columns: readonly SweepColumn[], spawns: ReadonlySet<string>, part: FallingMeasurement): void {
  for (const column of columns) {
    const below = subject.bot.blockAt(column.top.offset(0, -1, 0));
    const above = subject.bot.blockAt(column.top);
    assert.ok(below && above, `${column.name}: measurement column is unloaded`);
    const remains = Object.values(subject.bot.entities).some((entity) => entity.name === FALLING_ENTITY &&
      Math.floor(entity.position.x) === column.top.x && Math.floor(entity.position.z) === column.top.z);
    const outcome = columnOutcome(column.name, spawns.has(column.name), below.name, above.name, remains);
    for (const field of ["falling", "landed", "broke", "stayed"] as const) if (outcome[field]) part[field].push(column.name);
  }
}

/** A batch always releases its listener and attempts cleanup once, including when setup or the bot fails. */
async function measureBatch(subject: ContractSubject, reader: MeasureReader, names: readonly string[], part: FallingMeasurement, pace: ServerTickPace, valid: () => void): Promise<void> {
  const columns = names.map((name, i) => ({ name, top: subject.world([ARENA_COLUMNS[i]![0], -59, ARENA_COLUMNS[i]![1]]) }));
  try {
    using falls = watchBatchFalls(subject, columns, part, pace, valid);
    valid();
    await buildPartitions(subject, reader);
    valid();
    await arrangeBatch(reader, columns);
    valid();
    await falls.observe(reader);
    valid();
    falls.complete();
    recordBatch(subject, columns, falls.spawns, part);
  } catch (error) {
    try { await clearBatch(subject, reader); }
    catch (cleanupError) {
      const failure = error instanceof Error ? error : new Error(String(error));
      failure.cause = cleanupError;
      throw failure;
    }
    throw error;
  }
  await clearBatch(subject, reader);
}

/** One complete slice, never emitting measurements from a failed batch or a lost bot. */
export async function measureFallingSlice(subject: ContractSubject, index: number, pace: ServerTickPace, reader: MeasureReader = createMeasureReader(subject)): Promise<FallingMeasurement> {
  const started = pace.mark();
  using life = watchSweepLife(subject.bot);
  const blocks = sweptBlocks(subject.bot.registry);
  const covered = sliceOf(blocks, index, SLICE_COUNT).map(({ name }) => name);
  const part: FallingMeasurement = { kind: "block-classes-falling", version: subject.bot.version,
    registryBlocks: blocks.length, slice: index, slices: SLICE_COUNT, covered, falling: [], landed: [], broke: [], stayed: [],
    timing: { fallTicks: [], longestStillTicks: 0 } };
  await afterGameTicks(subject, await gameTimeReply(subject), PACE_WARMUP_TICKS);
  life.valid();
  for (let offset = 0; offset < covered.length; offset += ARENA_COLUMNS.length) {
    await measureBatch(subject, reader, covered.slice(offset, offset + ARENA_COLUMNS.length), part, pace, life.valid);
    life.valid();
  }
  part.timing!.longestStillTicks = Math.ceil(pace.creditedSince(started));
  return part;
}

/** Compare projections to the shipped data; the first run reports the complete slice for the writer. */
function assertMeasured(part: FallingMeasurement): string {
  const file = new URL(`../../../../src/world/data/block-classes/${part.version}.json`, import.meta.url);
  const measured = `MEASURED ${JSON.stringify(part)}`;
  if (!existsSync(file)) assert.equal(JSON.stringify(part), "", measured);
  const shipped = JSON.parse(readFileSync(file, "utf8")) as BlockClassesFile;
  for (const field of ["falling", "landed", "broke"] as const) {
    assert.deepEqual([...part[field]].sort(), shipped[field].filter((name) => part.covered.includes(name)).sort(), `${field}: ${measured}`);
  }
  return `${part.covered.length} blocks, ${part.falling.length} falling; equal to shipped data`;
}

export const BLOCK_CLASS_FALLING_CHECKS: readonly ContractCheck[] = Array.from({ length: SLICE_COUNT }, (_, index) => ({
  name: `block-classes-falling-${index + 1}`,
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5] },
  withoutRuntime: true,
  waitsForFake: "the fake has no gravity: its falling class comes from this check's shipped file",
  async run(subject) {
    using pace = serverTickPace(subject.bot);
    return assertMeasured(await measureFallingSlice(subject, index, pace));
  },
}));
