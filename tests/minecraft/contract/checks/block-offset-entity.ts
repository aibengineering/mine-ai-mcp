/** Server item acquisition is unverified until the real qualification controls pass. */
import assert from "node:assert/strict";
import type { ContractCheck } from "../checks.ts";
import type { ContractSubject } from "../subject.ts";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS, STALE_AGE_TICKS, waitForWorldAge } from "../../../../src/world/world-age.ts";
import { createMeasureReader, waitForCommandReply, type Reading } from "./combat-data-measure.ts";

type Point = readonly [number, number, number];
type ClockSubject = Pick<ContractSubject, "bot" | "now" | "wait">;
export interface ContactRay { readonly start: Point; readonly velocity: Point; readonly axis: 0 | 2; readonly face: number }
const STORAGE = "mine_ai:offset", EPSILON = 1e-7;
const SEQUENCES = new WeakMap<ContractSubject["bot"], number>(), ACTIVE = new WeakSet<ContractSubject["bot"]>();

/** Attach the live record on any exit, preserving nested acquisition evidence and the original error. */
export async function recordContactFailure<T>(record: object, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch (error) {
    if (error instanceof Error) {
      const previous = (error as Error & { contactEvidence?: object }).contactEvidence;
      Object.assign(error, { contactEvidence: previous === undefined ? record : { ...record, acquisition: previous } });
    }
    throw error;
  }
}

/** Registry height fits the ray; horizontal width is independently qualified by stone faces. */
export function contactDimensions(dimensions: { width: number | null; height: number | null } | undefined) {
  assert.ok(dimensions && dimensions.width !== null && dimensions.height !== null && Number.isFinite(dimensions.width)
    && dimensions.width > 0 && dimensions.height > 0 && dimensions.height < 0.5, "item dimensions do not fit the control ray");
  return { width: dimensions.width, height: dimensions.height };
}

/** Observer input has the existing body query's 1/1000-block resolution, unlike raw item NBT. */
export function assertObserverStationary(before: Point, after: Point): void {
  assert.ok(Math.hypot(...after.map((value, axis) => value - before[axis]!)) <= EPSILON, "remote observer feet moved during item control");
}

/** Time is a numeric command answer with the reader's age/stall bounds, including cleanup. */
export async function readContactTime(subject: ClockSubject): Promise<number> {
  const [answer] = await createMeasureReader(subject).read(["run time query gametime"]);
  assert.ok(answer?.present && Number.isSafeInteger(answer.raw) && answer.raw >= 0, "contact game time missing or invalid");
  return answer.raw;
}

/** Same 20 proven ticks as afterServerTicks, using its shared age wait with cancellation. */
export async function observeContactWindow(subject: ClockSubject, signal?: AbortSignal): Promise<void> {
  const result = await waitForWorldAge(subject.bot, 20 + STALE_AGE_TICKS, { wallMs: Infinity,
    stallMs: SERVER_CLOCK_STOPPED_MS, now: subject.now, sleep: subject.wait, signal });
  assert.equal(result, "moved", "item observation: server stalled");
}

/** These geometry assertions qualify acquisition; they never assign a candidate maximum. */
export function assertContactControl(reading: Pick<Awaited<ReturnType<typeof readEntityContact>>, "ray" | "start" | "first" | "second"> & { before: boolean; after: boolean }, block: "stone" | "air", width: number): void {
  assert.ok(reading.before && reading.after, "control state changed");
  const { ray } = reading, sign = Math.sign(ray.velocity[ray.axis]);
  assert.ok(reading.start.position.every((value, axis) => Math.abs(value - ray.start[axis]!) <= EPSILON), "contact start differs from commanded absolute position");
  for (const snapshot of [reading.start, reading.first, reading.second])
    for (const axis of [0, 1, 2]) if (axis !== ray.axis)
      assert.ok(Math.abs(snapshot.position[axis]! - ray.start[axis]!) <= EPSILON, `item orthogonal/y drift on axis ${axis}`);
  for (const snapshot of [reading.first, reading.second]) {
    const face = snapshot.position[ray.axis] + sign * width / 2;
    if (block === "stone") assert.ok(Math.abs(face - ray.face) <= EPSILON, `stone contact face ${face}, expected ${ray.face}`);
    else assert.ok(sign * (snapshot.position[ray.axis] - ray.face) > 1 + width / 2, "air item did not pass the far bound");
  }
}

/** Strict numeric SNBT, not command feedback or integer-scaled positions. */
export function parseContactSnapshot(text: string) {
  const parts = text.split("|");
  const vector = (part = ""): [number, number, number] => {
    assert.match(part.trim(), /^\[\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[dD](?:\s*,\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?[dD]){2}\s*\]$/, "invalid contact snapshot vector");
    const values = part.trim().slice(1, -1).split(",").map(value => Number(value.trim().slice(0, -1)));
    assert.ok(values.every(Number.isFinite), "nonfinite contact snapshot");
    return values as [number, number, number];
  };
  assert.ok(parts.length === 3 && /^\d+$/.test(parts[2]!.trim()) && Number.isSafeInteger(Number(parts[2])), "invalid contact snapshot time");
  return { position: vector(parts[0]), motion: vector(parts[1]), time: Number(parts[2]) };
}

/** Arm the private reply before sending; late retired sequences have no listener to answer. */
export async function readContactReply(subject: ClockSubject, prefix: string, send: () => void, signal?: AbortSignal, capture?: (raw: string) => void) {
  let answer: string | undefined, duplicate = false;
  const onMessage = (text: string) => { if (text.startsWith(prefix)) { duplicate ||= answer !== undefined; answer = text.slice(prefix.length); capture?.(answer); } };
  signal?.throwIfAborted();
  subject.bot.on("messagestr", onMessage);
  try {
    send();
    await waitForCommandReply(subject.bot, () => answer !== undefined, { observedTicks: SERVER_ANSWER_TICKS,
      stallMs: SERVER_CLOCK_STOPPED_MS, now: subject.now, sleep: subject.wait, signal });
    assert.ok(!duplicate, "duplicate contact snapshot reply");
    return { ...parseContactSnapshot(answer!), raw: answer! };
  } finally { subject.bot.off("messagestr", onMessage); }
}

/** Every owned resource and correlated prefix includes lane, actor and never-reused sequence. */
export function contactCommands(actor: string, origin: Point, sequence: number, ray: ContactRay) {
  assert.match(actor, /^\w+$/);
  assert.ok(Number.isSafeInteger(sequence) && sequence > 0);
  assert.ok([...origin, ...ray.start, ...ray.velocity, ray.face].every(Number.isFinite));
  const tag = `offset_${origin[0]}_${origin[2]}_${actor}_${sequence}`.replaceAll("-", "m"), path = tag;
  const selector = `@e[type=minecraft:item,tag=${tag},limit=1]`, prefix = (sample: number) => `offset-contact ${tag} ${sample} `;
  const nbt = `Item:{id:"minecraft:stone",count:1},Tags:["${tag}"],NoGravity:1b,PickupDelay:32767s,Motion:[0d,0d,0d]`;
  return { tag, selector, path, prefix,
    summon: `summon minecraft:item ${ray.start.map(value => Number.isInteger(value) ? `${value}.0` : String(value)).join(" ")} {${nbt}}`,
    move: `data merge entity ${selector} {Motion:[${ray.velocity.map(value => `${value}d`).join(",")}]}`,
    snapshot: (sample: number) => [
      `data modify storage ${STORAGE} ${path}.s${sample}.pos set from entity ${selector} Pos`,
      `data modify storage ${STORAGE} ${path}.s${sample}.motion set from entity ${selector} Motion`,
      `execute store result storage ${STORAGE} ${path}.s${sample}.time int 1 run time query gametime`,
      `tellraw @s ${JSON.stringify({ text: prefix(sample), extra: [{ nbt: `${path}.s${sample}.pos`, storage: STORAGE }, { text: "|" }, { nbt: `${path}.s${sample}.motion`, storage: STORAGE }, { text: "|" }, { nbt: `${path}.s${sample}.time`, storage: STORAGE }] })}`,
    ],
    cleanup: [`kill ${selector}`, `data remove storage ${STORAGE} ${path}`],
  };
}

/** Preserve an acquisition error even when its independently bounded cleanup also fails. */
export async function contactLifetime<T>(run: () => Promise<T>, cleanup: () => Promise<void>): Promise<T> {
  let original: unknown;
  try { return await run(); }
  catch (error) { original = error; throw error; }
  finally {
    try { await cleanup(); }
    catch (error) { if (original === undefined) throw error; if (original instanceof Error) Object.assign(original, { contactCleanupError: error }); }
  }
}

/** Fresh item, exact raw snapshots, two existing 20-tick windows, and confirmed owned cleanup. */
export async function readEntityContact(subject: ContractSubject, ray: ContactRay, signal?: AbortSignal) {
  assert.ok(!ACTIVE.has(subject.bot), "an owned contact item is already active");
  const sequence = (SEQUENCES.get(subject.bot) ?? 0) + 1;
  SEQUENCES.set(subject.bot, sequence);
  const commands = contactCommands(subject.bot.username, subject.world([0, 0, 0]).toArray() as [number, number, number], sequence, ray);
  ACTIVE.add(subject.bot);
  const reader = createMeasureReader(subject), sent: string[] = [], queries: { commands: readonly string[]; answer?: Reading[] }[] = [];
  const cleanup = { confirmed: false, answer: [] as Reading[] };
  const evidence = { ray, sent, queries, cleanup, snapshots: [] as { sample: number; raw: string }[] };
  const send = (command: string) => { sent.push(command); reader.send(command); };
  const read = async (asked: readonly string[], signal?: AbortSignal) => {
    const query: typeof queries[number] = { commands: asked }; queries.push(query);
    return query.answer = await reader.read(asked, signal);
  };
  const snapshot = (sample: number) => readContactSnapshot(subject, commands, read, send, sample, signal, raw => evidence.snapshots.push({ sample, raw }));
  try {
    return await recordContactFailure(evidence, () => contactLifetime(async () => {
      const since = await readContactTime(subject);
      signal?.throwIfAborted(); send(commands.summon);
      const start = await snapshot(0), motionBefore = await readContactTime(subject);
      signal?.throwIfAborted(); send(commands.move);
      const motionAfter = await readContactTime(subject);
      await observeContactWindow(subject, signal);
      const first = await snapshot(1);
      signal?.throwIfAborted();
      await observeContactWindow(subject, signal);
      const second = await snapshot(2);
      return { ...evidence, tag: commands.tag, since, start, motionBefore, motionAfter, first, second };
    }, async () => {
      commands.cleanup.forEach(send);
      cleanup.answer = await read([`if entity ${commands.selector}`, `run data get storage ${STORAGE} ${commands.path}`]);
      assert.ok(cleanup.answer.every(value => !value.present), `contact cleanup failed for ${commands.tag}`);
      cleanup.confirmed = true;
    }));
  } finally { if (cleanup.confirmed) ACTIVE.delete(subject.bot); }
}

/** Each sample has a distinct storage path so a failed copy cannot expose a previous position. */
async function readContactSnapshot(subject: ClockSubject, commands: ReturnType<typeof contactCommands>,
  read: (asked: readonly string[], signal?: AbortSignal) => Promise<Reading[]>, send: (command: string) => void, sample: number, signal?: AbortSignal, capture?: (raw: string) => void) {
  const status = await read([`if entity ${commands.selector}`], signal);
  assert.ok(status[0]!.present, `contact item absent at snapshot ${sample}`);
  const value = await readContactReply(subject, commands.prefix(sample), () => commands.snapshot(sample).forEach(send), signal, capture);
  const fields = await read([`run data get storage ${STORAGE} ${commands.path}.s${sample}.pos`, `run data get storage ${STORAGE} ${commands.path}.s${sample}.motion`], signal);
  assert.ok(fields.every(field => field.present), "contact snapshot NBT missing");
  return { ...value, exists: status[0]!.present, presence: status, status: fields };
}

/** Complete placement/query/acquisition/cleanup primitive, also measuring B's common fixture overhead. */
async function controlRay(subject: ContractSubject, block: "stone" | "air", pedestal: boolean, axis: 0 | 2, sign: number) {
  const cell = subject.world([4, -59, 4]), reader = createMeasureReader(subject), since = await readContactTime(subject);
  const start = cell.offset(0.5, 0.5, 0.5).toArray() as [number, number, number], velocity: [number, number, number] = [0, 0, 0];
  start[axis] = cell.toArray()[axis]! + (sign > 0 ? -1 : 2); velocity[axis] = 3 * sign;
  const ray = { start, velocity, axis, face: cell.toArray()[axis]! + (sign > 0 ? 0 : 1) };
  const fixtureCommands = [`setblock ${cell.x} ${cell.y - 1} ${cell.z} ${pedestal ? "dirt" : "air"}`, `setblock ${cell.x} ${cell.y} ${cell.z} ${block}`];
  const evidence = { block, pedestal, physicsEnabled: subject.bot.physicsEnabled, cell: cell.toArray(), since, fixtureCommands,
    state: {} as { before?: boolean; after?: boolean }, contact: undefined as Awaited<ReturnType<typeof readEntityContact>> | undefined };
  return recordContactFailure(evidence, async () => {
    const reading = await contactLifetime(async () => {
      fixtureCommands.forEach(reader.send);
      const before = await subject.blockIs(cell, block, {});
      evidence.state.before = before;
      assert.ok(before, "control placement changed before contact");
      const contact = await readEntityContact(subject, ray);
      evidence.contact = contact;
      const after = await subject.blockIs(cell, block, {});
      evidence.state.after = after;
      return { block, pedestal, physicsEnabled: subject.bot.physicsEnabled, cell: cell.toArray(), before, after, fixtureCommands, ...contact };
    }, async () => {
      reader.send(`setblock ${cell.x} ${cell.y} ${cell.z} air`);
      reader.send(`setblock ${cell.x} ${cell.y - 1} ${cell.z} air`);
      assert.ok(await subject.blockIs(cell, "air", {}) && await subject.blockIs(cell.offset(0, -1, 0), "air", {}), "control fixture cleanup failed");
    });
    const until = await readContactTime(subject);
    return { ...reading, lifecycle: { since, until, ticks: until - since } };
  });
}

/** Full 32-ray matrix (or the explicitly bounded two-ray bootstrap). */
export async function qualifyItemContact(subject: ContractSubject, calibration = false) {
  const started = await readContactTime(subject), feet = await subject.readBodyOnServer(), enabled = subject.bot.physicsEnabled;
  const dimensions = contactDimensions(subject.bot.registry.entitiesByName.item);
  const width = dimensions.width;
  const readings: Awaited<ReturnType<typeof controlRay>>[] = [];
  const note = () => ({ kind: "block-offset-assay", protocol: "server-item-contact-v1", calibration,
    dimensions: { width: dimensions.width, height: dimensions.height }, uncertainty: EPSILON, started, observer: feet.feet.toArray(), readings });
  try {
    await contactLifetime(async () => {
      subject.bot.clearControlStates();
      for (const control of contactControls(calibration, enabled)) {
        subject.bot.physicsEnabled = control.physics;
        const reading = await controlRay(subject, control.block, control.pedestal, control.axis, control.sign);
        readings.push(reading);
        assertContactControl(reading, control.block, width);
        const observed = await subject.readBodyOnServer();
        assertObserverStationary(feet.feet.toArray() as [number, number, number], observed.feet.toArray() as [number, number, number]);
      }
    }, async () => { subject.bot.physicsEnabled = enabled; });
    const ended = await readContactTime(subject), stationaryTicks = ended - started;
    return { ...note(), ended, stationaryTicks, nonRayTicks: stationaryTicks - readings.reduce((sum, reading) => sum + reading.lifecycle.ticks, 0) };
  } catch (error) {
    const partial = error instanceof Error ? (error as Error & { contactEvidence?: unknown }).contactEvidence : undefined;
    throw new Error(`item contact qualification failed: ${String(error)}. MEASURED ${JSON.stringify({ ...note(), partial })}`, { cause: error });
  }
}

/** Cartesian controls, with a two-ray bootstrap that changes no fixture/ray settings. */
function contactControls(calibration: boolean, enabled: boolean) {
  const rays = (calibration ? [0 as const] : [0, 2] as const).flatMap(axis =>
    (calibration ? [1] : [1, -1]).flatMap(sign => (["stone", "air"] as const).map(block => ({ axis, sign, block }))));
  const fixtures = (calibration ? [true] : [true, false]).flatMap(pedestal => rays.map(ray => ({ ...ray, pedestal })));
  return (calibration ? [enabled] : [true, false]).flatMap(physics => fixtures.map(fixture => ({ ...fixture, physics })));
}

const ASSAY_FIXTURE = { cells: {}, carried: {}, position: [0.5, -60, 0.5] } as const;
export const BLOCK_OFFSET_ASSAY_CHECKS: readonly ContractCheck[] = [true, false].map(calibration => ({
  name: calibration ? "block-offset-assay-calibration" : "block-offset-assay", withoutRuntime: true,
  waitsForFake: "server item contact/NBT doubles await real qualification; the fake supplies no collision answer",
  fixture: ASSAY_FIXTURE,
  run: async subject => `MEASURED ${JSON.stringify(await qualifyItemContact(subject, calibration))}`,
}));
