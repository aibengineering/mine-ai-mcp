/** Parser inputs are hypothetical SNBT, not item collision answers for the fake. */
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
import { SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS } from "../../../../src/world/world-age.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { serverContractSubject } from "../subject.ts";
import { parseContactSnapshot, contactCommands, readContactReply, contactLifetime, assertContactControl, observeContactWindow, readContactTime, contactDimensions, assertObserverStationary, recordContactFailure } from "./block-offset-entity.ts";

const RAW = "[1536.1234567890123d, -5.85E1d, +4.0d]|[-3.0d, 0.0d, 1e-12d]|42";
test("full SNBT doubles retain shifted coordinates, signs and exponents", () => {
  assert.deepEqual(parseContactSnapshot(RAW), { position: [1536.1234567890123, -58.5, 4], motion: [-3, 0, 1e-12], time: 42 });
  assert.equal(parseContactSnapshot(RAW.replace("42", String(Number.MAX_SAFE_INTEGER))).time, Number.MAX_SAFE_INTEGER);
  for (const bad of ["", RAW + "junk", RAW.replace("42", "1.5"), RAW.replace("0.0d", "NaNd"), RAW.replace("+4.0d", "4d,5d"), RAW.replace("0.0d", ""), RAW.replace("42", "-1"), RAW.replace("1e-12d", "1e999d"), RAW.replace("42", String(Number.MAX_SAFE_INTEGER + 1))])
    assert.throws(() => parseContactSnapshot(bad), /snapshot/);
});

test("recorded stone/air control SNBT retains measured server precision", () => {
  // .tmp/a-final-calibration20/runs/2026-12-05T14-14-07-620Z-t00081-s16-block-offset-assay-calibration/results.json
  // SHA256 ac303e6640011cc392089dc76742fa68a43819ce34307931416de31db93e2dba
  assert.deepEqual(parseContactSnapshot("[3.875d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|2680"),
    { position: [3.875, -58.5, 516.5], motion: [0, 0, 0], time: 2680 });
  assert.deepEqual(parseContactSnapshot("[80.51805391098128d,-58.5d,516.5d]|[1.449640400319916d,0.0d,0.0d]|2761"),
    { position: [80.51805391098128, -58.5, 516.5], motion: [1.449640400319916, 0, 0], time: 2761 });
});

test("registry ray dimensions and observer uncertainty reject both sides of their bounds", () => {
  for (const [width, height, valid] of [[0, 0.25, false], [-0.1, 0.25, false], [0.25, 0, false], [0.25, -0.1, false], [0.25, 0.25, true], [0.25, 0.5 - 1e-7, true], [0.25, 0.5, false], [0.25, 0.5 + 1e-7, false], [Infinity, 0.25, false], [NaN, 0.25, false]] as const) {
    if (valid) assert.deepEqual(contactDimensions({ width, height }), { width, height });
    else assert.throws(() => contactDimensions({ width, height }), /dimensions/);
  }
  for (const missing of [undefined, { width: null, height: 0.25 }, { width: 0.25, height: null }]) assert.throws(() => contactDimensions(missing), /dimensions/);
  for (const displacement of [0, 1e-7 / 2, 1e-7, 1e-7 * 2]) {
    if (displacement <= 1e-7) assertObserverStationary([0, 0, 0], [displacement, 0, 0]);
    else assert.throws(() => assertObserverStationary([0, 0, 0], [displacement, 0, 0]), /observer/);
  }
});

test("numeric time replies require present nonnegative safe integers", async () => {
  for (const [present, value, valid] of [[1, 0, true], [1, Number.MAX_SAFE_INTEGER, true], [0, 0, false], [1, -1, false], [1, 0.5, false], [1, Number.MAX_SAFE_INTEGER + 1, false]] as const) {
    const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
    using _clock = h.clock.install();
    const subject = { bot: h.bot, now: h.clock.now, wait: (ms: number) => h.clock.sleep(ms) };
    const work = readContactTime(subject);
    h.bot.emit("messagestr", `combat-measure 1 ${present} ${value} `, "chat", {} as never);
    const settled = h.clock.settle(work, SERVER_CLOCK_STOPPED_MS + 8000);
    if (valid) assert.equal(await settled, value); else await assert.rejects(settled, /game time/);
  }
});

test("commands own one actor/sequence tag, copy raw lists, and never integer-scale coordinates", () => {
  const ray = { start: [1536.1234567890123, -58.5, -512.5], velocity: [-3, 0, 0], axis: 0, face: 1535 } as const;
  const a = contactCommands("Actor_2", [1536, 0, -512], 1, ray), b = contactCommands("Actor_2", [1536, 0, -512], 2, ray);
  assert.notEqual(a.tag, b.tag);
  assert.match(a.summon, /1536\.1234567890124 -58\.5 -512\.5/);
  assert.ok(a.summon.includes('Item:{id:"minecraft:stone",count:1}') && a.summon.includes("NoGravity:1b"));
  assert.ok(a.summon.includes("Motion:[0d,0d,0d]") && a.summon.includes("PickupDelay:32767s"));
  assert.match(a.move, /Motion:\[-3d,0d,0d\]/);
  assert.ok(a.selector.includes("limit=1"), "NBT commands require a single entity selector");
  assert.ok(a.snapshot(0).some(command => command.endsWith(" Pos")));
  assert.ok(a.snapshot(0).some(command => command.endsWith(" Motion")));
  assert.ok(a.snapshot(0).at(-1)!.includes(a.prefix(0)));
  assert.ok(a.cleanup.every(command => command.includes(a.tag)));
  assert.ok(!a.cleanup.some(command => command.includes(b.tag)));
  assert.match(contactCommands("Actor", [0, 0, 0], 1, { ...ray, start: [3, -58.5, 4] }).summon, /item 3\.0 -58\.5 4\.0 /, "absolute integer coordinates must not get command-parser centering");
  for (const sequence of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => contactCommands("Actor", [0, 0, 0], sequence, ray));
  assert.ok(contactCommands("Actor", [0, 0, 0], Number.MAX_SAFE_INTEGER, ray));
  for (const actor of ["", "Actor-2", "@s"]) assert.throws(() => contactCommands(actor, [0, 0, 0], 1, ray));
  for (const value of [Infinity, -Infinity, NaN]) {
    assert.throws(() => contactCommands("Actor", [value, 0, 0], 1, ray));
    assert.throws(() => contactCommands("Actor", [0, 0, 0], 1, { ...ray, start: [value, 0, 0] }));
    assert.throws(() => contactCommands("Actor", [0, 0, 0], 1, { ...ray, velocity: [0, 0, value] }));
    assert.throws(() => contactCommands("Actor", [0, 0, 0], 1, { ...ray, face: value }));
  }
});

for (const rate of [20, 10]) test(`time query keeps the progressing server budget and stops cleanly at ${rate} tps`, async () => {
  for (const stopped of [false, true]) {
    const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate } });
    using _clock = h.clock.install();
    const added = listenersAddedSince(h.bot), age = h.bot.time.age;
    const subject = { ...serverContractSubject(h.bot, arenaFrame(ZERO_ARENA)), now: h.clock.now, wait: (ms: number) => h.clock.sleep(ms) };
    // Numeric command parser inputs; no item response is synthesized. At10 tps31ticks exceed the legacy3s timer.
    if (stopped) h.server.stop();
    else h.clock.after(31 / rate * 1000, () => {
      h.bot.emit("messagestr", "contract-gametime 24031", "chat", {} as never);
      h.bot.emit("messagestr", "combat-measure 1 1 24031 ", "chat", {} as never);
    });
    const work = h.clock.settle(readContactTime(subject), SERVER_CLOCK_STOPPED_MS + 8000);
    if (stopped) { await assert.rejects(work, /stalled/); assert.equal(h.bot.time.age, age); }
    else { assert.equal(await work, 24031); assert.ok(h.server.gameTime - age >= 31); }
    assert.equal(added("messagestr"), 0);
    await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 8000);
    assert.equal(added("messagestr"), 0);
  }
});

for (const rate of [20, 10]) for (const outcome of ["complete", "malformed", "duplicate", "missing", "abort", "stopped", "send error"] as const) {
  test(`correlated reply ${outcome}, ${rate} tps: retires listener and succeeds next time`, async () => {
    const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate } });
    using _clock = h.clock.install();
    const added = listenersAddedSince(h.bot), startAge = h.bot.time.age, controller = new AbortController(), rawReplies: string[] = [];
    const subject = { bot: h.bot, now: h.clock.now, wait: (ms: number) => h.clock.sleep(ms) };
    // Transport events only. These literals exercise the parser; the fake gains no item answers.
    const emit = (message: string) => h.bot.emit("messagestr", message, "chat", {} as never);
    if (outcome === "stopped") h.server.stop();
    const work = readContactReply(subject, "private 1 ", () => {
      assert.equal(added("messagestr"), 1, "listener must be armed before send");
      emit("private 0 " + RAW); // A retired/mismatched sequence cannot answer.
      if (outcome === "send error") throw new Error("transport rejected");
      if (outcome === "abort") controller.abort(new Error("cancelled"));
      if (["complete", "malformed", "duplicate"].includes(outcome)) h.clock.after(20 / rate * 1000, () => {
        emit("private 1 " + (outcome === "malformed" ? "[missing]" : RAW));
        if (outcome === "duplicate") emit("private 1 " + RAW);
      });
    }, controller.signal, raw => rawReplies.push(raw));
    const result = h.clock.settle(work, SERVER_CLOCK_STOPPED_MS + 8000);
    if (outcome === "complete") {
      assert.equal((await result).time, 42);
      assert.equal(h.bot.time.age - startAge, 20);
    } else await assert.rejects(result, /snapshot|duplicate|reply missing|stalled|cancelled|transport rejected/);
    if (outcome === "missing") assert.ok(h.bot.time.age - startAge >= SERVER_ANSWER_TICKS);
    if (outcome === "stopped") assert.equal(h.bot.time.age, startAge);
    assert.deepEqual(rawReplies, outcome === "complete" ? [RAW] : outcome === "malformed" ? ["[missing]"] : outcome === "duplicate" ? [RAW, RAW] : []);
    assert.equal(added("messagestr"), 0);
    const age = h.bot.time.age;
    await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 8000);
    emit("private 1 " + RAW);
    assert.equal(added("messagestr"), 0);
    if (outcome === "stopped") assert.equal(h.bot.time.age, age);
    assert.equal((await readContactReply(subject, "private 2 ", () => { emit("private 1 " + RAW); emit("private 2 " + RAW); })).time, 42);
    assert.equal(added("messagestr"), 0);
  });
}

test("lifecycle preserves original errors, cleans once, and permits a successor", async () => {
  for (const failed of [false, true]) for (const cleanupFails of [false, true]) {
    let cleanups = 0;
    const original = new Error("acquisition failed"), cleanupError = new Error("cleanup failed");
    const run = contactLifetime(async () => { if (failed) throw original; return 42; }, async () => { cleanups++; if (cleanupFails) throw cleanupError; });
    if (failed || cleanupFails) await assert.rejects(run, error => error === (failed ? original : cleanupError));
    else assert.equal(await run, 42);
    assert.equal(cleanups, 1);
    assert.equal(await contactLifetime(async () => 43, async () => { cleanups++; }), 43);
    assert.equal(cleanups, 2);
  }
});

test("failed snapshot, after-state and cleanup retain the same incremental raw control record", async () => {
  for (const step of ["second snapshot", "after-state", "cleanup"] as const) {
    const record = { block: "stone", ray: { start: [3, -58.5, 516.5], axis: 0 }, snapshots: [] as string[] };
    const original = new Error(step);
    await assert.rejects(recordContactFailure(record, () => contactLifetime(async () => {
      record.snapshots.push(RAW, "[3.875d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|2680");
      if (step !== "cleanup") throw original;
    }, async () => { if (step === "cleanup") throw original; })), error => {
      assert.equal(error, original);
      const partial = (error as Error & { contactEvidence: typeof record }).contactEvidence;
      assert.equal(partial, record);
      assert.deepEqual(partial.snapshots, [RAW, "[3.875d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|2680"]);
      assert.equal(partial.block, "stone");
      assert.deepEqual(partial.ray.start, [3, -58.5, 516.5]);
      return true;
    });
  }
});

for (const rate of [20, 10]) test(`observation uses 20 proven ticks despite stale age, aborts and stops at ${rate} tps`, async () => {
  for (const outcome of ["complete", "abort", "stopped"] as const) {
    const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate } });
    using _clock = h.clock.install();
    const controller = new AbortController(), added = listenersAddedSince(h.bot);
    const subject = { bot: h.bot, now: h.clock.now, wait: (ms: number) => h.clock.sleep(ms) };
    await h.clock.advance(19 / rate * 1000);
    const since = h.server.gameTime, cachedAge = h.bot.time.age;
    if (outcome === "abort") h.clock.after(25, () => controller.abort(new Error("cancelled")));
    if (outcome === "stopped") h.server.stop();
    const work = h.clock.settle(observeContactWindow(subject, controller.signal), SERVER_CLOCK_STOPPED_MS + 8000);
    if (outcome === "complete") { await work; assert.ok(h.server.gameTime - since >= 20); assert.equal(h.bot.time.age, cachedAge + 40); }
    else await assert.rejects(work, /cancelled|stalled/);
    assert.equal(added("messagestr"), 0);
    if (outcome === "stopped") assert.equal(h.server.gameTime, since);
    await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 8000);
    assert.equal(added("messagestr"), 0);
  }
});

test("hypothetical controls distinguish faces, far-bound passage and drift on both signs/axes", () => {
  for (const [axis, sign] of [[0, -1], [0, 1], [2, -1], [2, 1]] as const) {
    const ray = { start: [0.5, -58.5, 0.5], velocity: [0, 0, 0], axis, face: sign > 0 ? 0 : 1 };
    ray.start[axis] = sign > 0 ? -1 : 2; ray.velocity[axis] = 3 * sign;
    const contact = [0.5, -58.5, 0.5]; contact[axis] = ray.face - sign * 0.125;
    const reading = { ray, before: true, after: true, start: { position: [...ray.start] }, first: { position: [...contact] }, second: { position: [...contact] } };
    assertContactControl(reading as never, "stone", 0.25);
    for (const delta of [0, 1e-7 / 2, 1e-7, 1e-7 * 2]) {
      const changed = { ...reading, ray: { ...ray, start: [...ray.start] }, start: { position: [...ray.start] } };
      changed.ray.start[axis] = 0;
      changed.start.position[axis] = delta;
      if (delta <= 1e-7) assertContactControl(changed as never, "stone", 0.25);
      else assert.throws(() => assertContactControl(changed as never, "stone", 0.25), /start/);
    }
    for (const field of ["before", "after"] as const) {
      assert.throws(() => assertContactControl({ ...reading, [field]: false } as never, "stone", 0.25), /state/);
    }
    for (const delta of [1e-7 / 2, 1e-7 * 2]) {
      reading.second.position[axis] = contact[axis]! + delta;
      if (delta < 1e-7) assertContactControl(reading as never, "stone", 0.25);
      else assert.throws(() => assertContactControl(reading as never, "stone", 0.25), /contact/);
    }
    reading.first.position[axis] = reading.second.position[axis] = sign > 0 ? 2 : -1;
    assertContactControl(reading as never, "air", 0.25);
    assert.throws(() => assertContactControl(reading as never, "stone", 0.25), /contact/);
    const passages = (["first", "second"] as const).flatMap(sample => [-1e-7, 0, 1e-7].map(extra => ({ sample, extra })));
    for (const { sample, extra } of passages) {
      const changed = { ...reading, [sample]: { position: [...reading[sample].position] } };
      changed[sample].position[axis] = ray.face + sign * (1.125 + extra);
      if (extra > 0) assertContactControl(changed as never, "air", 0.25);
      else assert.throws(() => assertContactControl(changed as never, "air", 0.25), /far bound/);
    }
    reading.second.position[1] += 2e-7;
    assert.throws(() => assertContactControl(reading as never, "air", 0.25), /drift/);
  }
});
