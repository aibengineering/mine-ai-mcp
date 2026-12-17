/** The stream records native inputs and survives driver return; fabricated/truncated evidence cannot qualify. */
import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { scenarioSchema } from "mine-labs";
import { createDeserializer, createSerializer, states } from "minecraft-protocol";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { observeResidual } from "./residual-observation.ts";
import { verifyResidual } from "./residual-verification.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const result = { scenario: "residual", outcome: "fail" as const, elapsedMs: 0, goal: { state: "failed" as const, detail: "old red" }, goalText: "completion" };
const certificate = { complete: true, runtimeBoundary: "ended", exercised: true, condition: true, success: false, deaths: 0 };
const judged = (answer: string) => `export function judge(rows) { const exercised=rows.some(r=>r.kind==='packet'&&r.data.name==='block_change'&&r.data.value.location.x===1); return ${answer}; }\n`;
const honest = judged("{ exercised, condition: true, success: exercised&&!rows.some(r=>r.kind==='death') }");
/** The recorder reads only a receipt's kind and request id. */
const receipt = (kind: string, requestId: number) => ({ kind, status: { request: { requestId } } }) as unknown as SurvivalReceipt;
const route: NavigationEvent = { kind: "run_started", runId: "run", atMs: 0 };
const broke = (x: number) => ({ location: { x, y: 63, z: 0 }, type: 0 });

/** Real files/producer; manual packet/reply injection is a defensive software seam, never native gameplay proof. */
async function fixture(rate = 20) {
  const directory = await mkdtempDisposable("/dev/shm/residual-observation-");
  const artifacts = path.join(directory.path, "artifacts"); fs.mkdirSync(artifacts);
  const clock = createFakeClock({ mode: "mocked" }), harness = createFakeBot({ clock, username: "Actor", server: { ticksPerSecond: rate, startAge: 0 } });
  const stop = new AbortController(), added = listenersAddedSince(harness.bot), clientAdded = listenersAddedSince(harness.bot._client);
  const scenario = scenarioSchema.parse({ name: "residual", client: { command: "unused", env: { MINE_AI_RAISED_STEP_TERMINAL: "1" } }, goal: { kind: "completion" } });
  let requestId = 6;
  const hooks = {
    receipt: (_receipt: SurvivalReceipt) => {}, navigation: (_event: NavigationEvent, _owner: { requestId: number; current: null }) => {},
    call: async (action: string): Promise<ScenarioCall> => ({ action, result: { status: "succeeded" }, durationMs: 0, summary: "done", requestId: ++requestId }),
  };
  const context: ScenarioContext = { scenario, bot: harness.bot, arena: arenaFrame({ x: 0, z: 0 }), signal: stop.signal, progress() {}, waitForTicks: async () => {},
    physics: { pause() {}, resume() {} }, client: { setCell: async () => {}, body: () => ({ ...harness.bot.entity.position, onGround: true }), windowsOpened: () => 0 },
    onSurvivalReceipt: observer => { hooks.receipt = observer; return () => { hooks.receipt = () => {}; }; },
    onNavigationEvent: observer => { hooks.navigation = observer; return () => { hooks.navigation = () => {}; }; },
    call: action => hooks.call(action) };
  const snapshot = path.join(artifacts, "residual-source"); fs.mkdirSync(snapshot);
  const manifestFile = path.join(artifacts, "residual-manifest.json");
  /** Freeze `source` as the condition and return the digest the stream must name. */
  const freeze = (source: string) => {
    fs.rmSync(path.join(snapshot, "judge.mjs"), { force: true }); fs.writeFileSync(path.join(snapshot, "judge.mjs"), source);
    const raw = JSON.stringify({ version: 1, scenario: "residual", rate, sourceHead: "a".repeat(40), conditionEntry: "judge.mjs", files: { "judge.mjs": sha(source) } });
    fs.writeFileSync(manifestFile, raw); return sha(raw);
  };
  const producer = createTerminalEvidence({ scenario, runDir: directory.path, signal: stop.signal })!; producer.measurementStarted = true;
  const errors: unknown[] = [];
  const options = { artifacts, scenario: "residual", rate, manifestDigest: freeze(honest), signal: stop.signal, fail: (error: unknown) => errors.push(error) };
  const file = (name: string) => path.join(artifacts, name);
  return { directory, artifacts, clock, harness, stop, context, options, producer, errors, added, clientAdded, manifestFile, hooks, freeze, file,
    rows: () => fs.readFileSync(file("residual.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line)),
    verify: () => verifyResidual(directory.path, manifestFile),
    /** The producer's cutoff, finalization and results; the recorder is never closed by hand. */
    async finish(observer: ReturnType<typeof observeResidual>, native: Parameters<typeof producer.cutoff>[0] = result) {
      await producer.cutoff(native); await observer.terminal.acknowledged;
      await producer.attempt(() => {}); await producer.finalize(native); fs.writeFileSync(path.join(directory.path, "results.json"), JSON.stringify(native));
    },
    async [Symbol.asyncDispose]() { stop.abort(); harness.server.stop(); await directory[Symbol.asyncDispose](); } };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

test("late raw sink failure releases the producer with its disposal cause at both rates", async () => {
  for (const rate of [20, 10]) for (const fault of ["runtime-ended", "raw-cleanup", "terminal-cleanup"]) {
  await using f = await fixture(rate);
  const cleanup = new Error("raw cleanup after sink failed");
  const observer = observeResidual(fault === "runtime-ended" ? f.context : { ...f.context, onNavigationEvent: () => () => { throw cleanup; } }, f.options);
  // Runtime return leaves raw capture mounted; a later packet discovers the broken sink.
  if (fault === "runtime-ended") observer.runtimeEnded();
  if (fault === "terminal-cleanup") observer.terminal.reject(new Error("WATCH"));
  else { fs.renameSync(f.file("residual.jsonl"), f.file("saved")); fs.mkdirSync(f.file("residual.jsonl")); f.harness.bot._client.emit("block_change", broke(1)); }
  try {
    await f.producer.cutoff(result);
    await assert.rejects(f.producer.finalize(result), fault === "runtime-ended" ? /EISDIR/u : /(?:EISDIR|WATCH).*raw cleanup after sink failed/u);
    await assert.rejects(observer.terminal.acknowledged);
    assert.equal(f.stop.signal.aborted, false); assert.equal(f.errors.length, 1);
    assert.equal(f.added("physicsTick"), 0); assert.equal(f.clientAdded("packet"), 0);
    await f.clock.advance(180_000); assert.equal(f.clock.pendingGlobalTimers(), 0);
  } finally { f.stop.abort(); observer.close(); }
  }
});

test("local proof logs are synchronous ordered rows at both rates with or without a host logger", async () => {
  for (const rate of [20, 10]) for (const hasLogger of [true, false]) {
    await using f = await fixture(rate);
    const forwarded: string[] = [];
    const context = { ...f.context, log: hasLogger ? (line: string) => {
      assert.equal(f.rows().at(-1).data.message, line, "append precedes original logger"); forwarded.push(line);
    } : undefined };
    const observer = observeResidual(context, f.options);
    try {
      f.harness.bot._client.emit("packet", { entityId: 45 }, { name: "entity_look" });
      await f.clock.advance(20_000 / rate);
      const before = f.rows().at(-1);
      observer.context.log!("proof");
      const local = f.rows().at(-1);
      assert.equal(local.kind, "message");
      assert.deepEqual(local.data, { message: "proof", kind: "local", source: "driver" });
      assert.deepEqual([local.packet, local.frame, local.age], [before.packet, before.frame, f.harness.bot.time.age]);
      assert.deepEqual(forwarded, hasLogger ? ["proof"] : []);
      f.harness.bot.emit("messagestr", "native-chat", "system", {} as never);
      assert.deepEqual(f.rows().at(-1).data, { message: "native-chat", kind: "system" });
      observer.runtimeEnded(); await f.finish(observer);
      assert.ok(f.rows().find(row => row.data.message === "proof"));
    } finally { observer.close(); }
  }
});

test("local proof after abort, runtime end or cutoff is refused without a late row or host send", async () => {
  for (const boundary of ["abort", "runtime", "cutoff"] as const) {
    await using f = await fixture(); const sent: string[] = [];
    const observer = observeResidual({ ...f.context, log: line => { sent.push(line); } }, f.options);
    try {
      if (boundary === "abort") f.stop.abort(new Error("local log aborted"));
      if (boundary === "runtime") observer.runtimeEnded();
      if (boundary === "cutoff") { observer.runtimeEnded(); await f.finish(observer); }
      const before = f.rows().length;
      assert.throws(() => observer.context.log!("late"));
      assert.equal(f.rows().length, before); assert.deepEqual(sent, []);
      observer.close(); observer.close();
      for (const event of ["messagestr", "physicsTick", "death", "end", "blockUpdate"]) assert.equal(f.added(event), 0);
      assert.equal(f.clientAdded("packet"), 0);
    } finally { observer.close(); }
  }
});

test("local logger and sink faults keep the first failure and dispose subscriptions once", async () => {
  for (const fault of ["logger", "sink"] as const) {
    await using f = await fixture(); let unsubscribed = 0;
    const error = new Error(`local ${fault} failed`);
    const context = { ...f.context, log: () => { if (fault === "logger") throw error; },
      onNavigationEvent: () => () => { unsubscribed++; } };
    const io = { ...fs, appendFileSync: (...args: Parameters<typeof fs.appendFileSync>) => {
      if (fault === "sink" && String(args[1]).includes('"source":"driver"')) throw error;
      return fs.appendFileSync(...args);
    } };
    const observer = observeResidual(context, f.options, io);
    try {
      assert.throws(() => observer.context.log!("fault"), caught => caught === error);
      assert.equal(f.errors[0], error); assert.equal(f.errors.length, 1);
      observer.close(); observer.close(); assert.equal(unsubscribed, 1);
      assert.throws(() => observer.context.log!("late"));
      for (const event of ["messagestr", "physicsTick", "death", "end", "blockUpdate"]) assert.equal(f.added(event), 0);
      assert.equal(f.clientAdded("packet"), 0);
    } finally { observer.close(); }
  }
});

/** Re-sign an edited stream, so that only the guard under test can refuse it. */
function reseal(f: Fixture, edit: (rows: any[]) => void) {
  const rows = f.rows(); edit(rows); rows.forEach((row, index) => { row.seq = index + 1; });
  const cutoff = rows.pop(), prefix = rows.map(row => JSON.stringify(row) + "\n").join("");
  const { digest: _old, ...data } = cutoff.data; data.prefixDigest = sha(prefix); cutoff.data = { ...data, digest: sha(JSON.stringify(data)) };
  fs.writeFileSync(f.file("residual.jsonl"), prefix + JSON.stringify(cutoff) + "\n");
  for (const name of ["trial-terminal-ack.json", "trial-terminal.json"]) {
    const stored = JSON.parse(fs.readFileSync(f.file(name), "utf8")); (stored.ack ?? stored).cutoffDigest = cutoff.data.digest; fs.writeFileSync(f.file(name), JSON.stringify(stored));
  }
}

test("native packets remain distinct from prediction through terminal cutoff at both rates", async () => {
  for (const rate of [20, 10]) {
  await using f = await fixture(rate); const observer = observeResidual(f.context, f.options);
  f.harness.bot.emit("blockUpdate", null, f.harness.world.blockAt(f.harness.bot.entity.position)!);
  assert.equal(f.rows().filter(row => row.kind === "packet").length, 0);
  const serializer = createSerializer({ state: states.PLAY, isServer: true, version: "1.21.4", customPackets: {} });
  const parser = createDeserializer({ state: states.PLAY, isServer: false, version: "1.21.4", customPackets: {} });
  const decoded = parser.parsePacketBuffer(serializer.createPacketBuffer({ name: "bundle_delimiter", params: {} })).data;
  serializer.destroy(); parser.destroy();
  assert.equal(decoded.name, "bundle_delimiter");
  assert.equal(decoded.params, undefined, "the real1.21.4 protocol decodes a void packet");
  // minecraft-protocol/client.js:84,90-92 emits the decoded params, including void, on the raw packet event.
  for (const data of [decoded.params, decoded.params, null, 0, false])
    f.harness.bot._client.emit("packet", data, { name: decoded.name });
  assert.deepEqual(f.errors, [], "legitimate primitive packet data must not stop capture");
  assert.equal(f.rows().filter(row => row.kind === "packet" && row.data.name === "bundle_delimiter").length, 5);
  await observer.context.call("navigate", { target: [1, 64, 0] });
  observer.runtimeEnded(); observer.runtimeEnded();
  // minecraft-protocol client.js:84 emits packet before named dispatch; fake's named dispatch is a separate measured seam.
  const packet = broke(1);
  f.harness.bot._client.emit("packet", packet, { name: "block_change" }); f.harness.bot._client.emit("block_change", packet);
  f.harness.combat.hurtBot(1, null); f.harness.bot.emit("death");
  await f.clock.advance(20_000 / rate); assert.equal(f.harness.bot.time.age, 20);
  await f.finish(observer); const rows = f.rows(), boundary = rows.findIndex(row => row.kind === "runtime-ended");
  assert.ok(rows.findIndex(row => row.kind === "death") > boundary); assert.ok(rows.some(row => row.kind === "packet" && row.data.name === "damage_event"));
  assert.equal(rows.filter(row => row.kind === "packet" && row.data.name === "block_change").length, 1);
  assert.equal(rows.filter(row => row.kind === "runtime-ended").length, 1);
  assert.deepEqual(await f.verify(), { ...certificate, deaths: 1 });
  for (const name of ["physicsTick", "death", "blockUpdate", "messagestr", "end"]) assert.equal(f.added(name), 0, name);
  for (const name of ["packet", "block_change", "multi_block_change", "damage_event", "update_health"]) assert.equal(f.clientAdded(name), 0, name);
  f.stop.abort(new Error("client stop after ack")); assert.deepEqual(f.errors, [], "an abort after the ack is no capture failure");
  await f.clock.advance(60_000); assert.equal(f.clock.pendingGlobalTimers(), 0);
  }
});

test("a cutoff while the driver still runs is sealed at both rates, and can never count as success", async () => {
  const cases = [
    { rate: 20, outcome: "timeout", target: 9, ids: [7], refused: null },
    { rate: 10, outcome: "timeout", target: 9, ids: [7], refused: null },
    { rate: 20, outcome: "pass", target: 9, ids: [7], refused: /passing trial sealed with a live runtime/u },
    { rate: 20, outcome: "timeout", target: 1, ids: [7], refused: /success claimed with a live runtime/u },
    { rate: 20, outcome: "timeout", target: 9, ids: [7, 99], refused: /unjoined native request id/u },
  ] as const;
  for (const { rate, outcome, target, ids, refused } of cases) {
    await using f = await fixture(rate); const observer = observeResidual(f.context, f.options);
    const answer = Promise.withResolvers<ScenarioCall>(); f.hooks.call = () => answer.promise;
    const pending = observer.context.call("destroy_end_crystal", {});
    for (const requestId of ids) f.hooks.navigation(route, { requestId, current: null });
    f.harness.bot._client.emit("block_change", broke(target));
    await f.finish(observer, { ...result, outcome });
    const late: ScenarioCall = { action: "destroy_end_crystal", result: { status: "succeeded" }, durationMs: 0, summary: "late", requestId: 7 };
    answer.resolve(late); assert.equal(await pending, late, "the driver still gets its answer after the cutoff");
    await assert.rejects(observer.context.call("navigate", {}), /residual capture closed/u);
    observer.runtimeEnded(); assert.deepEqual(f.errors, []); assert.equal(f.added("physicsTick"), 0);
    if (refused) await assert.rejects(f.verify(), refused);
    else assert.deepEqual(await f.verify(), { ...certificate, runtimeBoundary: "live-at-cutoff", exercised: false });
  }
});

test("correlated queries refuse stale, conflicting, unanswered and cancelled replies; death and a reflex claim are only recorded", async () => {
  const cases: readonly { fault: string; offset?: number; refused?: RegExp }[] = [
    { fault: "reply" }, { fault: "reply", offset: 19 }, { fault: "reply", offset: -1, refused: /stale residual query/u },
    { fault: "reply", offset: 20, refused: /stale residual query/u }, { fault: "conflict", refused: /malformed or conflicting/u },
    { fault: "silent", refused: /resume probe one: moved/u }, { fault: "stopped", refused: /resume probe one: stalled/u },
    { fault: "abort", refused: /query cancelled/u }, { fault: "death" }, { fault: "reflex" },
  ];
  for (const rate of [20, 10]) for (const { fault, offset = 0, refused } of cases) {
    await using f = await fixture(rate); using _timers = f.clock.install(); const observer = observeResidual(f.context, f.options);
    await f.clock.advance(2_000); assert.ok(f.harness.bot.time.age >= 20);
    if (fault === "stopped") f.harness.server.stop();
    f.harness.bot.chat = message => {
      assert.ok(f.rows().some(row => row.kind === "query")); assert.ok(f.harness.bot.listenerCount("messagestr") >= 2);
      if (!message.startsWith("/tellraw") || fault === "silent" || fault === "stopped") return;
      if (fault === "abort") { f.stop.abort(new Error("query cancelled")); return; }
      if (fault === "death") f.harness.bot.emit("death");
      if (fault === "reflex") f.hooks.receipt(receipt("claim", 7));
      f.harness.bot.emit("messagestr", `resume_probe_Actor_one 1 ${f.harness.bot.time.age + offset} [0.5d,64d,0.5d]`, "system", {} as never);
      if (fault === "conflict") f.harness.bot.emit("messagestr", "resume_probe_Actor_one 0 0 [0d,64d,0d]", "system", {} as never);
    };
    const query = f.clock.settle(observer.probe("entity @s", "one"), 40_000);
    if (refused) await assert.rejects(query, refused, `${fault} ${offset} at ${rate}`);
    else {
      assert.equal((await query).matched, true);
      const kinds = f.rows().map(row => row.kind), between = kinds.slice(kinds.indexOf("query") + 1, kinds.indexOf("answer"));
      if (fault === "death") assert.ok(between.includes("death"));
      if (fault === "reflex") { assert.ok(between.includes("receipt")); assert.equal(f.rows().at(-1).epoch, 1); }
      await assert.rejects(observer.probe("entity @s", "one"), /duplicate residual query/u);
    }
    observer.close(); assert.equal(fs.existsSync(f.file("trial-terminal-ack.json")), false);
    assert.equal(f.added("messagestr"), 0); await f.clock.advance(60_000); assert.equal(f.clock.pendingGlobalTimers(), 0);
  }
});

test("receipts and routes join their request through survival handback into the next action", async () => {
  for (const owner of [7, 99]) {
    await using f = await fixture(); const observer = observeResidual(f.context, f.options), answer = f.hooks.call;
    f.hooks.call = async action => {
      f.hooks.receipt(receipt("claim", owner)); f.hooks.navigation(route, { requestId: owner, current: null }); f.hooks.receipt(receipt("outcome", owner));
      return await answer(action);
    };
    await observer.context.call("destroy_end_crystal", {}); f.hooks.call = answer;
    await observer.context.call("navigate", {}); f.harness.bot._client.emit("block_change", broke(1));
    observer.runtimeEnded(); await f.finish(observer);
    if (owner === 99) { await assert.rejects(f.verify(), /unjoined native request id/u); continue; }
    assert.deepEqual(await f.verify(), { ...certificate, success: true });
    assert.deepEqual(f.rows().filter(row => row.kind === "response").map(row => [row.data.result.requestId, row.epoch]), [[7, 1], [8, 1]]);
  }
});

test("the first abort, transport, sink, connection, capture, cleanup or flush error is what the terminal reports, without an ack", async () => {
  const primary = new Error("PRIMARY"), cleanup = new Error("second close failure");
  const cases = { abort: /PRIMARY/u, transport: /residual transport ended: lost/u, sink: /EISDIR/u, replaced: /native connection replaced/u,
    detach: /residual listener lost: packet/u, cleanup: /residual cleanup failed/u, flush: /PRIMARY/u };
  for (const [fault, expected] of Object.entries(cases)) {
    await using f = await fixture();
    const context = fault === "cleanup" ? { ...f.context, onNavigationEvent: () => () => { throw cleanup; } } : f.context;
    const io = { ...fs, fsyncSync: (_fd: number) => { throw primary; }, closeSync: (fd: number) => { fs.closeSync(fd); throw cleanup; } };
    const observer = observeResidual(context, f.options, fault === "flush" ? io : fs);
    if (fault === "abort") f.stop.abort(primary);
    if (fault === "transport") f.harness.bot.emit("end", "lost");
    if (fault === "sink") { fs.renameSync(f.file("residual.jsonl"), f.file("saved")); fs.mkdirSync(f.file("residual.jsonl")); f.harness.bot.emit("physicsTick"); }
    if (fault === "detach") f.harness.bot._client.removeAllListeners("packet");
    if (fault === "replaced") Reflect.set(f.harness.bot, "_client", {});
    if (fault === "cleanup") assert.throws(() => observer.runtimeEnded(), expected);
    else if (["detach", "replaced", "flush"].includes(fault)) {
      observer.runtimeEnded();
      fs.writeFileSync(f.file("trial-terminal-request.json"), JSON.stringify({ version: 1, token: "original", runDir: f.directory.path, scenario: "residual" }));
      assert.throws(() => observer.terminal.check(), expected);
    }
    await assert.rejects(observer.terminal.acknowledged, expected, fault);
    assert.throws(() => observer.terminal.check(), expected, fault); observer.close();
    assert.equal(f.errors.length, 1, fault); assert.equal(f.added("physicsTick"), 0); assert.equal(fs.existsSync(f.file("trial-terminal-ack.json")), false);
    await f.clock.advance(60_000); assert.equal(f.clock.pendingGlobalTimers(), 0);
  }
});

test("offline verifier names the guard that refuses each shortened, edited, unjoined or incomplete record", async () => {
  await using f = await fixture(); const observer = observeResidual(f.context, f.options);
  await observer.context.call("navigate", {}); f.harness.bot._client.emit("block_change", broke(1));
  observer.runtimeEnded(); await f.finish(observer);
  const kept = ["residual.jsonl", "trial-terminal-ack.json", "trial-terminal.json", "../results.json"].map(name => [f.file(name), fs.readFileSync(f.file(name), "utf8")] as const);
  const stream = kept[0]![1], edit = (name: string, change: (text: string) => string) => () => fs.writeFileSync(f.file(name), change(fs.readFileSync(f.file(name), "utf8")));
  const insert = (offset: 0 | 1, kind: string, data: unknown) => () => reseal(f, rows => {
    const at = rows.findIndex(row => row.kind === "runtime-ended") + offset; rows.splice(at, 0, { ...rows[at - 1], kind, data });
  });
  const corruptions: readonly [() => void, RegExp | { code: string }][] = [
    [edit("residual.jsonl", text => text.slice(0, -1)), /incomplete JSONL tail/u],
    [edit("residual.jsonl", text => text.slice(text.indexOf("\n") + 1)), /row sequence/u],
    [edit("residual.jsonl", text => text + stream), /row sequence/u],
    [edit("residual.jsonl", text => text.replace('"packet":1', '"packet":99')), /row counters/u],
    [edit("residual.jsonl", text => text.replace('"x":1', '"x":2')), /cutoff prefix digest/u],
    [edit("residual.jsonl", text => text.replace(/"digest":"[a-f0-9]{64}"\}/u, `"digest":"${"0".repeat(64)}"}`)), /cutoff digest/u],
    [insert(0, "navigation", { owner: { requestId: 99 } }), /unjoined native request id/u],
    [insert(1, "response", { id: 1, result: { requestId: 8 } }), /runtime event after boundary/u],
    [() => reseal(f, rows => rows.splice(rows.findIndex(row => row.kind === "response") + 1, 0, structuredClone(rows.find(row => row.kind === "response")))), /response has no unique request/u],
    [() => reseal(f, rows => rows.splice(1, 0, { ...rows[0], kind: "query", data: { id: "lost" } })), /query without answer/u],
    [() => reseal(f, rows => { rows[0].data.manifestDigest = "b".repeat(64); }), /manifest digest/u],
    [edit("trial-terminal.json", text => text.replace('"qualified":true', '"qualified":false')), { code: "ERR_ASSERTION" }],
    [edit("../results.json", text => text.replace('"outcome":"fail"', '"outcome":"pass"')), /results outcome/u],
    [edit("../results.json", text => text.replace("{", '{"transportFailure":"lost",')), /results transport failure/u],
  ];
  for (const [corrupt, expected] of corruptions) {
    corrupt(); await assert.rejects(f.verify(), expected, String(expected));
    for (const [file, text] of kept) fs.writeFileSync(file, text);
  }
  assert.deepEqual(await f.verify(), { ...certificate, success: true });
  const judge = f.file("residual-source/judge.mjs"), outside = f.file("outside.mjs");
  fs.writeFileSync(judge, honest + "// changed"); await assert.rejects(f.verify(), /source digest/u);
  fs.writeFileSync(outside, honest); fs.unlinkSync(judge); fs.symlinkSync(outside, judge); await assert.rejects(f.verify(), /source symlink/u);
  const frozen: readonly [string, RegExp][] = [
    [`import "vec3";\n${honest}`, /external dependency/u], [`import "./other.mjs";\n${honest}`, /unfrozen dependency/u],
    [`eval("1");\n${honest}`, /dynamic source dependency/u], [judged("{ exercised: false, condition: true, success: true }"), /success without exercise/u],
    [`const name="node:fs"; export function unused(){ return import /*comment*/ (name); }\n${honest}`, /dynamic source dependency/u],
    [`const name="node:fs"; export function unused(){ return (require) /*comment*/ (name); }\n${honest}`, /dynamic source dependency/u],
    [judged("{ exercised, condition: false, success: true }"), /success without exercise/u],
  ];
  for (const [source, expected] of frozen) {
    const manifestDigest = f.freeze(source); reseal(f, rows => { rows[0].data.manifestDigest = manifestDigest; });
    await assert.rejects(f.verify(), expected, String(expected));
  }
  const manifestDigest = f.freeze(judged("{ exercised: true, condition: true, success: true }"));
  reseal(f, rows => { rows[0].data.manifestDigest = manifestDigest; rows.splice(1, 0, { ...rows[0], kind: "death", data: {} }); });
  await assert.rejects(f.verify(), /success claimed with a death/u);
});

test("frozen verifier CLI distinguishes complete old product red from incomplete acquisition", async () => {
  await using f = await fixture(); const observer = observeResidual(f.context, f.options);
  f.harness.bot._client.emit("block_change", broke(9)); observer.runtimeEnded(); await f.finish(observer);
  const verify = async () => { const child = Bun.spawn([process.execPath, path.join(import.meta.dirname, "residual-observation.ts"), "--verify", f.directory.path, f.manifestFile], { stdout: "pipe", stderr: "pipe" });
    const [code, out, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]); return { code, out, error }; };
  const complete = await verify(); assert.equal(complete.code, 0, complete.error); assert.deepEqual(JSON.parse(complete.out), { ...certificate, exercised: false });
  fs.unlinkSync(f.file("trial-terminal.json")); const incomplete = await verify(); assert.equal(incomplete.code, 2); assert.equal(incomplete.out, "");
});
