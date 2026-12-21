// Exercise sign scenario control flow against a bounded test context.
import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";
import { run } from "./signs.ts";

function setup(steps: unknown[], call: Parameters<typeof scenarioTestContext>[0]["call"]) {
  return scenarioTestContext({ scenario: scenarioDefinitionSchema.parse({ params: { steps }, goal: { kind: "completion" } }), call });
}
const answer = (action: string, result: Record<string, unknown>) => ({ action, durationMs: 0, result, summary: action }) as never;

/** Counts the reads of a bot's `time` getter: every poll of the world age reads it, so a poll still running reads it again. */
function countTimeReads(bot: object): () => number {
  const read = Object.getOwnPropertyDescriptor(bot, "time")?.get;
  let reads = 0;
  Object.defineProperty(bot, "time", { configurable: true, get() { reads += 1; return read?.call(bot); } });
  return () => reads;
}

test("firstReady selects the first craftable family member", async () => {
  const asked: string[] = [];
  const context = setup([{ call: "view_item_family", input: {}, save: "family" },
    { firstReady: "$family.members", save: "item" }, { call: "craft_item", input: { item: "$item" } }], async (action, input) => {
    if (action === "view_item_family") return answer(action, { status: "succeeded", members: ["a", "b", "c"] });
    if (action === "view_crafting_requirements") {
      const item = (input.items as { item_name: string }[])[0]!.item_name;
      asked.push(item);
      return answer(action, { status: "succeeded", requirements: { plan: { status: item === "b" ? "ready" : "uncraftable" } } });
    }
    assert.equal(input.item, "b");
    return answer(action, { status: "succeeded" });
  });
  assert.equal((await run(context)).status, "succeeded");
  assert.deepEqual(asked, ["a", "b"]);
});

test("errorContains accepts only the requested refusal", async () => {
  const steps = [{ call: "place_sign", input: {}, expect: { status: "failed", errorContains: "CELL_TAKEN" } }];
  const yes = setup(steps, async (action) => answer(action, { status: "failed", error: "CELL_TAKEN" }));
  const no = setup(steps, async (action) => answer(action, { status: "failed", error: "NO_EDITOR" }));
  assert.equal((await run(yes)).status, "succeeded");
  assert.equal((await run(no)).status, "failed");
});

test("alternative outcomes accept a successful resume or the named refusal", async () => {
  const steps = [{ call: "place_sign", input: {}, expect: { anyOf: [{ status: "succeeded" }, { status: "failed", errorContains: "CELL_TAKEN" }] } }];
  const context = setup(steps, async (action) => answer(action, { status: "failed", error: "CELL_TAKEN" }));
  assert.equal((await run(context)).status, "succeeded");
});

test("signLines checks the observed front and back at the lane cell", async () => {
  const steps = [{ check: "signLines", at: { x: 1, y: -60, z: 2 }, front: ["Actor", "", "", ""], back: ["", "", "", ""] }];
  const context = setup(steps, async (action, input) => {
    assert.deepEqual(input, { x: 65, y: -60, z: 514 });
    return answer(action, { status: "succeeded", signs: [{ known: true, front: ["Actor", "", "", ""], back: ["", "", "", ""] }] });
  });
  assert.equal((await run({ ...context, arena: arenaFrame({ x: 64, z: 512 }) })).status, "succeeded");
});

test("signPresent refuses a read with no sign", async () => {
  const steps = [{ call: "read_signs", input: { x: 1, y: -60, z: 1 } }, { check: "signPresent" }];
  const context = setup(steps, async (action) => answer(action, { status: "succeeded", signs: [] }));
  assert.equal((await run(context)).status, "failed");
  const present = setup(steps, async (action) => answer(action, { status: "succeeded", signs: [{ known: true }] }));
  assert.equal((await run(present)).status, "succeeded");
});

test("signAbsent accepts only an empty successful cell reading", async () => {
  const steps = [{ call: "read_signs", input: {} }, { check: "signAbsent" }];
  const empty = setup(steps, async (action) => answer(action, { status: "succeeded", signs: [] }));
  const present = setup(steps, async (action) => answer(action, { status: "succeeded", signs: [{ known: true }] }));
  assert.equal((await run(empty)).status, "succeeded");
  assert.equal((await run(present)).status, "failed");
});

test("signState rejects text other than the blank or requested lines", async () => {
  const steps = [{ call: "read_signs", input: {} }, { check: "signState", frontAny: [["", "", "", ""], ["Actor", "hello", "", ""]] }];
  const context = setup(steps, async (action) => answer(action, { status: "succeeded", signs: [{ known: true, front: ["other", "", "", ""], back: ["", "", "", ""] }] }));
  assert.equal((await run(context)).status, "failed");
  const blank = setup(steps, async (action) => answer(action, { status: "succeeded", signs: [{ known: true, front: ["", "", "", ""], back: ["", "", "", ""] }] }));
  assert.equal((await run(blank)).status, "succeeded");
});

for (const ticksPerSecond of [20, 10]) test(`server ticks settle before the next read at ${ticksPerSecond} TPS`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond } });
  const startAge = harness.bot.time.age;
  const context = setup([{ waitServerTicks: 40 }, { call: "read_signs", input: {} }], async (action) => answer(action, { status: "succeeded" }));
  const outcome = await clock.settle(run({ ...context, bot: harness.bot }), 20_000);
  assert.equal(outcome.status, "succeeded");
  assert.ok(harness.bot.time.age - startAge >= 40, `server age moved ${harness.bot.time.age - startAge}, expected at least 40`);
});

test("a stopped server ends the server-tick step before the next read", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock });
  harness.server.stop();
  const calls: string[] = [];
  const context = setup([{ waitServerTicks: 40 }, { call: "read_signs", input: {} }], async (action) => {
    calls.push(action);
    return answer(action, { status: "succeeded" });
  });
  const startAge = harness.bot.time.age;
  const outcome = await clock.settle(run({ ...context, bot: harness.bot }), 40_000);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.detail, "Server clock stalled");
  assert.equal(harness.bot.time.age, startAge);
  assert.deepEqual(calls, []);
});

for (const ticksPerSecond of [20, 10]) test(`an unsent cancellation uses server time at ${ticksPerSecond} TPS and cannot pass`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond } });
  let cancelledAtAge = 0;
  const startAge = harness.bot.time.age;
  let cancel!: () => void;
  const cancelled = new Promise<void>((done) => { cancel = done; });
  const calls: string[] = [];
  const context = setup([{ cancel: "place_sign", input: { x: 1, y: -60, z: 2 } }, { call: "navigate", input: {} }], async (action) => {
    calls.push(action);
    if (action === "place_sign") { await cancelled; return answer(action, { status: "cancelled", error: "cancelled" }); }
    if (action === "cancel_foreground_action") { cancelledAtAge = harness.bot.time.age; cancel(); }
    return answer(action, { status: "succeeded" });
  });
  const outcome = await clock.settle(run({ ...context, bot: harness.bot }), 10_000);
  assert.equal(outcome.status, "failed");
  assert.deepEqual(calls, ["place_sign", "cancel_foreground_action"]);
  assert.ok(cancelledAtAge - startAge >= 40, `server age at fallback: ${cancelledAtAge}, start: ${startAge}`);
});

test("a stopped server ends the unsent cancellation with a bounded failure", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock });
  harness.server.stop();
  let finish!: () => void;
  const cancelled = new Promise<void>((done) => { finish = done; });
  const context = setup([{ cancel: "place_sign", input: { x: 1, y: -60, z: 1 } }], async (action) => {
    if (action === "place_sign") { await cancelled; return answer(action, { status: "cancelled", error: "cancelled" }); }
    finish();
    return answer(action, { status: "succeeded" });
  });
  const startAge = harness.bot.time.age;
  const outcome = await clock.settle(run({ ...context, bot: harness.bot }), 40_000);
  assert.equal(outcome.status, "failed");
  assert.equal(harness.bot.time.age, startAge);
  assert.match(outcome.detail ?? "", /Server clock stalled/u);
});

for (const ticksPerSecond of [20, 10]) test(`cancel follows the placement packet before the server-tick fallback at ${ticksPerSecond} TPS`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond } });
  let cancel!: () => void;
  let cancelledAtAge = Number.NaN;
  const cancelled = new Promise<void>((done) => { cancel = done; });
  const context = setup([{ cancel: "place_sign", input: { x: 1, y: -60, z: 1 } }], async (action) => {
    if (action === "place_sign") {
      harness.bot._client.write("block_place", { location: new Vec3(1, -61, 1), direction: 1, hand: 0 } as never);
      await cancelled;
      return answer(action, { status: "cancelled", error: "cancelled" });
    }
    cancelledAtAge = harness.bot.time.age;
    cancel();
    return answer(action, { status: "succeeded" });
  });
  const original = harness.bot._client.write;
  const added = listenersAddedSince(harness.bot);
  const reads = countTimeReads(harness.bot);
  const startAge = harness.bot.time.age;
  const outcome = await clock.settle(run({ ...context, bot: harness.bot }), 10_000);
  const readsAtEnd = reads();
  assert.ok(cancelledAtAge - startAge < 5, `cancel reached at server age ${cancelledAtAge}, start ${startAge}: the fallback ran`);
  assert.equal(outcome.status, "succeeded");
  assert.equal(harness.bot._client.write, original);
  assert.equal(added("physicsTick"), 0);
  await clock.advance(31_000);
  assert.equal(reads(), readsAtEnd, "the world-age poll read the age after its wait ended");
  assert.equal(added("physicsTick"), 0);
});

test("an unrelated placement packet does not qualify as the sign send", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock });
  let release!: () => void;
  const cancelled = new Promise<void>((done) => { release = done; });
  const context = setup([{ cancel: "place_sign", input: { x: 1, y: -60, z: 1 } }], async (action) => {
    if (action === "place_sign") {
      harness.bot._client.write("block_place", { location: new Vec3(99, -61, 99), direction: 1, hand: 0 } as never);
      await cancelled;
      return answer(action, { status: "cancelled", error: "cancelled" });
    }
    release();
    return answer(action, { status: "succeeded" });
  });
  const added = listenersAddedSince(harness.bot);
  assert.equal((await clock.settle(run({ ...context, bot: harness.bot }), 10_000)).status, "failed");
  assert.equal(added("physicsTick"), 0);
});

test("settlement and a throwing cancellation release the packet and tick observers", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();

  const early = createFakeBot({ clock });
  const earlyContext = setup([{ cancel: "place_sign", input: { x: 1, y: -60, z: 1 } }], async (action) => answer(action, { status: "succeeded" }));
  const earlyAdded = listenersAddedSince(early.bot);
  const earlyWrite = early.bot._client.write;
  const earlyReads = countTimeReads(early.bot);
  assert.equal((await clock.settle(run({ ...earlyContext, bot: early.bot }), 10_000)).status, "failed");
  const earlyReadsAtSettle = earlyReads();
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 1);
  assert.equal(earlyReads(), earlyReadsAtSettle, "the world-age poll read the age after the settled cancellation");
  assert.equal(early.bot._client.write, earlyWrite);
  assert.equal(earlyAdded("physicsTick"), 0);

  const throwing = createFakeBot({ clock });
  const throwingContext = setup([{ cancel: "place_sign", input: { x: 1, y: -60, z: 1 } }], async (action) => {
    if (action === "place_sign") {
      throwing.bot._client.write("block_place", { location: new Vec3(1, -61, 1), direction: 1, hand: 0 } as never);
      return await new Promise<never>(() => {});
    }
    throw new Error("cancel failed");
  });
  const added = listenersAddedSince(throwing.bot);
  const write = throwing.bot._client.write;
  const throwingReads = countTimeReads(throwing.bot);
  await assert.rejects(clock.settle(run({ ...throwingContext, bot: throwing.bot }), 10_000), /cancel failed/u);
  const throwingReadsAtSettle = throwingReads();
  await clock.advance(DRIVER_CLOCK_STOPPED_MS + 1);
  assert.equal(throwingReads(), throwingReadsAtSettle, "the world-age poll read the age after the rejected cancellation");
  assert.equal(throwing.bot._client.write, write);
  assert.equal(added("physicsTick"), 0);
});

/** The lane of the claim tests: arena-local cells move by (64, 0, 512). */
const LANE = arenaFrame({ x: 64, z: 512 });
/** Tom's house of `claim-of-another.yaml`, its sign at arena 1 -60 -1 (lane 65 -60 511). */
const CLAIM_STEP = { check: "claim", sign: { x: 1, y: -60, z: -1 }, owner: "Tom", kind: "structure", min: { x: -2, y: -61, z: 0 }, max: { x: 2, y: -57, z: 4 } };
type ClaimRow = { owner?: string; kind?: string; pending?: number; min?: number[]; max?: number[]; sign?: number[] };
/** One row of `signClaimsQuery` as query_bot_data answers it, in lane cells; the fields not given are the house's. */
function claimRow({ owner = "Tom", kind = "structure", pending = 0, min = [62, -61, 512], max = [66, -57, 516], sign = [65, -60, 511] }: ClaimRow = {}) {
  return [owner, kind, pending, "overworld", ...min, ...max, ...sign, JSON.stringify([owner, "keep out", "", ""])];
}
const rowsAnswer = (rows: unknown[][]) => answer("query_bot_data", { status: "succeeded", query: { columns: [], rows, returnedRows: rows.length, truncated: false } });

/** Run `steps` in the lane on a fake bot whose query_bot_data gives `rowsOf(n)` at its nth read (0 first); the reads counted. */
async function runClaimSteps(steps: unknown[], rowsOf: (read: number) => unknown[][], options: { ticksPerSecond?: number; stopped?: boolean } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond: options.ticksPerSecond ?? 20 } });
  if (options.stopped) harness.server.stop();
  let reads = 0;
  const context = setup(steps, async (action) => {
    assert.equal(action, "query_bot_data");
    return rowsAnswer(rowsOf(reads++));
  });
  const startAge = harness.bot.time.age;
  const outcome = await clock.settle(run({ ...context, arena: LANE, bot: harness.bot }), 120_000);
  return { outcome, reads, ticks: harness.bot.time.age - startAge };
}

/** A poll's wait: 20 server ticks plus `waitServerTicks`' time-packet margin of 20. */
const POLL_TICKS = 40;

for (const ticksPerSecond of [20, 10]) test(`claim waits for the watch's row, polling every 40 server ticks at ${ticksPerSecond} TPS`, async () => {
  const { outcome, reads, ticks } = await runClaimSteps([CLAIM_STEP], (read) => read < 3 ? [] : [claimRow()], { ticksPerSecond });
  assert.equal(outcome.status, "succeeded", outcome.detail ?? "");
  assert.equal(reads, 4);
  assert.equal(ticks, 3 * POLL_TICKS, `server age moved ${ticks} for three polls`);
});

for (const ticksPerSecond of [20, 10]) test(`claim misses after 400 server ticks, not before, at ${ticksPerSecond} TPS`, async () => {
  const { outcome, reads, ticks } = await runClaimSteps([CLAIM_STEP], () => [claimRow({ sign: [65, -60, 512] })], { ticksPerSecond });
  assert.equal(outcome.status, "failed");
  assert.match(outcome.detail ?? "", /^no claim of the sign at 65 -60 511 among 1 read after (\d+) server ticks$/u);
  const missedAt = Number(/after (\d+) server/u.exec(outcome.detail ?? "")![1]);
  assert.ok(missedAt >= 400 && missedAt < 400 + POLL_TICKS, `missed after ${missedAt} ticks`);
  assert.equal(reads, 400 / POLL_TICKS + 1, "one read at the start and one per poll up to 400 ticks");
  assert.equal(ticks, missedAt);
});

test("claim ends with the stall when the server stops", async () => {
  const { outcome, reads, ticks } = await runClaimSteps([CLAIM_STEP], () => [], { stopped: true });
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.detail, "no claim of the sign at 65 -60 511 among 0 read; the server clock stalled");
  assert.equal(reads, 1);
  assert.equal(ticks, 0);
});

const WRONG_CLAIMS: [string, ClaimRow, string][] = [
  ["owner", { owner: "Ann" }, 'owner "Ann", wants "Tom"'],
  ["kind", { kind: "area" }, "kind area, wants structure"],
  ["pending", { pending: 1 }, "pending"],
  ["box min", { min: [62, -61, 513] }, "box 62 -61 513 .. 66 -57 516, wants 62 -61 512 .. 66 -57 516"],
  ["box max", { max: [66, -56, 516] }, "box 62 -61 512 .. 66 -56 516, wants 62 -61 512 .. 66 -57 516"],
];
for (const [name, row, problem] of WRONG_CLAIMS) test(`claim names a wrong ${name}`, async () => {
  const { outcome, reads } = await runClaimSteps([CLAIM_STEP], () => [claimRow(row)]);
  assert.equal(outcome.status, "failed");
  assert.equal(outcome.detail, `The claim of the sign at 65 -60 511 is wrong: ${problem}`);
  assert.equal(reads, 1);
});

const NO_CLAIM_STEP = { check: "noClaim", sign: { x: 1, y: -60, z: -1 } };
const NO_CLAIM_CASES: [string, unknown[][], string | null][] = [
  ["the claim gone", [[65, -60, 511, null], [64, -60, 511, "Tom"]], null],
  ["the claim still there", [[65, -60, 511, "Tom"]], 'the sign at 65 -60 511 still claims for "Tom"'],
  ["the sign not remembered", [[64, -60, 511, null]], "the sign at 65 -60 511 is not remembered"],
];
for (const [name, rows, problem] of NO_CLAIM_CASES) test(`noClaim with ${name}`, async () => {
  const { outcome, reads } = await runClaimSteps([NO_CLAIM_STEP], () => rows);
  if (problem === null) {
    assert.equal(outcome.status, "succeeded", outcome.detail ?? "");
    assert.equal(reads, 1);
    return;
  }
  assert.equal(outcome.status, "failed");
  assert.match(outcome.detail ?? "", new RegExp(`^${problem} after 4[0-3]\\d server ticks$`, "u"));
  assert.equal(reads, 400 / POLL_TICKS + 1);
});

test("saved results feed a later call in the lane and confirmed is required", async () => {
  const calls: { action: string; input: Record<string, unknown> }[] = [];
  const context = scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({ params: { steps: [
      { call: "view_item_family", input: { family: "sign" }, save: "family" },
      { call: "place_sign", input: { x: 1, y: -60, z: 2, sign_item: "$family.members.0" } },
      { check: "confirmed" },
    ] }, goal: { kind: "completion" } }),
    arena: arenaFrame({ x: 64, z: 512 }),
    call: async (action, input) => {
      calls.push({ action, input });
      const result = action === "view_item_family" ? { status: "succeeded", members: ["fixture"] } : { status: "succeeded", sign: { confirmed: true } };
      return { action, durationMs: 0, result, summary: action } as never;
    },
  });
  assert.equal((await run(context)).status, "succeeded");
  assert.deepEqual(calls[1]?.input, { x: 65, y: -60, z: 514, sign_item: "fixture" });
});

test("an unconfirmed placement fails the confirmation check", async () => {
  const context = scenarioTestContext({
    scenario: scenarioDefinitionSchema.parse({ params: { steps: [
      { call: "place_sign", input: {} }, { check: "confirmed" },
    ] }, goal: { kind: "completion" } }),
    call: async (action) => ({ action, durationMs: 0, result: { status: "succeeded", sign: { confirmed: false } }, summary: action }) as never,
  });
  assert.equal((await run(context)).status, "failed");
});
