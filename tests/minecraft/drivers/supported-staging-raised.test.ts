// Raised-staging frame, native-reply validation and request lifetime controls.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince, flush } from "../../../src/test-support/fake-bot/index.ts";
import { ActionRunner } from "../../../src/session/action-runner.ts";
import { stubAction, started, untilOwner } from "../../../src/session/action-runner-fixtures.test.ts";
import { liveBlockReader, standsOnDryGround } from "../../../src/navigation/index.ts";
import { arenaFrame, type ArenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "./supported-staging-raised.ts";

// check-reads: tests/minecraft/scenarios/dragon/supported-staging-raised.yaml
const loaded = await loadScenario(new URL("../scenarios/dragon/supported-staging-raised.yaml", import.meta.url).pathname);
const { client: _client, ...definition } = loaded;
const scenario = scenarioDefinitionSchema.parse(definition);
const phases = ["first action", "first query", "answer gap", "second action", "second query"] as const;
type Phase = typeof phases[number];
type Exit = "abort" | "death" | "end";
interface Options {
  phase?: Phase; exit?: Exit; late?: boolean; query?: string; status?: "failed" | "cancelled";
  cleanupThrows?: boolean; offset?: { x: number; z: number };
  replyOffset?: readonly [number, number, number];
}

/** Give each coordinate guard independent evidence: these wrong positions still have safe support and clearance. */
function replyPosition(h: ReturnType<typeof createFakeBot>, frame: ArenaFrame, index: number, options: Options) {
  const target = new Vec3(...frame.world(index === 1 ? [0.5, 2, 0.5] : [3.5, 1, 0.5]));
  if (options.query === "height") target.y++;
  if (options.query === "column") target.x++;
  if (options.replyOffset) {
    target.add(new Vec3(...options.replyOffset));
    const feet = target.floored();
    h.world.setCell(feet.offset(0, -1, 0), "stone");
    h.world.setCell(feet, "air");
    h.world.setCell(feet.offset(0, 1, 0), "air");
    assert.equal(standsOnDryGround(liveBlockReader(h.bot), feet), true, "geometry must not mask a coordinate guard");
  }
  return target.toArray();
}

/** Packet strings are the existing resume-query software seam; native evidence is the committed YAML. */
function fixture(rate: number, options: Options = {}) {
  const clock = createFakeClock({ mode: "mocked" }), frame = arenaFrame(options.offset ?? { x: 0, z: 0 });
  const h = createFakeBot({ clock, username: "Actor", groundY: 0,
    position: new Vec3(...frame.world([0.5, 1, 3.5])), server: { ticksPerSecond: rate, startAge: 1_000 } });
  h.world.setCell(new Vec3(...frame.world([0, 1, 0])), "stone");
  const controller = new AbortController(), added = listenersAddedSince(h.bot);
  const reason = new Error("trial aborted"), calls: Record<string, unknown>[] = [], commands: string[] = [];
  const cleanups = { messagestr: 0, death: 0, end: 0 };
  let queries = 0, requestsSettled = 0, pendingRequests = 0, injected = false;
  const stop = () => {
    injected = true;
    if (options.exit === "abort") controller.abort(reason);
    else if (options.exit === "death") h.bot.emit("death");
    else h.bot.emit("end", "connection ended");
  };
  const off = h.bot.off.bind(h.bot);
  h.bot.off = ((event, listener) => {
    const result = off(event, listener);
    if (event in cleanups) cleanups[event as keyof typeof cleanups]++;
    if (event === "messagestr" && queries === 1 && options.phase === "answer gap" && !injected) stop();
    if (options.cleanupThrows && (event === "death" || event === "end")) throw new Error("cleanup failed");
    return result;
  }) as typeof h.bot.off;
  h.bot.chat = command => {
    commands.push(command);
    if (!command.startsWith("/tellraw @s ")) return;
    const prefix = JSON.parse(command.slice("/tellraw @s ".length)).text as string;
    queries++;
    const phase = queries === 1 ? "first query" : "second query";
    if (options.phase === phase && options.exit) clock.after(0, stop);
    const variant = options.phase === phase ? options.query : undefined;
    if (variant === "stopped") h.server.stop();
    if (variant === "silent" || variant === "stopped") return;
    const target = replyPosition(h, frame, queries, options.phase === phase ? options : {});
    const answer = variant === "malformed" ? "broken" : `${variant === "ungrounded" ? 0 : 1} ${h.server.gameTime} [${target.join("d,")}d]`;
    // One real server tick of this shared fake supplies a late reply, at either configured rate.
    const unsubscribe = h.server.onTick(() => {
      unsubscribe();
      h.bot.emit("messagestr", prefix + answer, "system", {} as never);
      if (variant === "conflicting") h.bot.emit("messagestr", prefix + "0 0 [0d,0d,0d]", "system", {} as never);
    });
  };
  const context = { ...scenarioTestContext({ bot: h.bot, scenario, arena: frame, call: async (name, input, request) => {
    calls.push({ name, ...input });
    assert.ok(request?.signal, "both native requests carry the driver's scoped signal");
    const phase = calls.length === 1 ? "first action" : "second action";
    if (options.phase === phase && options.exit) {
      pendingRequests++;
      try {
        return await new Promise<ScenarioCall>(resolve => {
          const signal = request.signal!;
          const onAbort = () => {
            signal.removeEventListener("abort", onAbort);
            resolve({ action: name, durationMs: 0, summary: "host settled", result: options.late
              ? { status: "succeeded" } : { status: "cancelled", error: "request cancelled" } });
          };
          signal.addEventListener("abort", onAbort);
          clock.after(0, stop);
        });
      } finally { pendingRequests--; requestsSettled++; }
    }
    h.bot.entity.position.set(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
    return { action: name, durationMs: 0, summary: "navigation stopped", result: options.phase === phase && options.status
      ? { status: options.status, error: "navigation stopped" } : { status: "succeeded" } };
  } }), signal: controller.signal };
  return { ...h, clock, context, calls, commands, controller, reason, cleanups,
    injected: () => injected, queries: () => queries, requestsSettled: () => requestsSettled,
    clean: () => {
      for (const event of ["messagestr", "death", "end"]) assert.equal(added(event), 0, event);
      assert.equal(getEventListeners(controller.signal, "abort").length, 0);
      assert.equal(pendingRequests, 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
    } };
}

for (const rate of [20, 10]) for (const offset of [{ x: 0, z: 0 }, { x: 64, z: 1536 }])
  test(`actual helper frames both requests and native grounded replies at ${offset.x},${offset.z}, ${rate} tps`, async () => {
    const f = fixture(rate, { offset });
    using _timers = f.clock.install();
    try {
      assert.equal((await f.clock.settle(run(f.context), 10_000)).status, "succeeded");
      assert.deepEqual(f.calls, [
        { name: "navigate", x: offset.x, y: 2, z: offset.z, range: 1, build: true },
        { name: "navigate", x: offset.x + 3, y: 1, z: offset.z, range: 0, build: false },
      ]);
      const queries = f.commands.filter(command => command.includes("if entity"));
      assert.equal(queries.length, 2);
      assert.ok(queries.every(command => command.includes("if entity @s[nbt={OnGround:1b}] run time query gametime")));
      assert.ok(f.server.gameTime >= 1_002);
      f.clean();
      await f.clock.advance(40_000, 1_000);
      assert.equal(f.calls.length, 2); f.clean();
    } finally { f.server.stop(); }
  });

for (const rate of [20, 10]) for (const phase of phases) for (const exit of ["abort", "death", "end"] as const)
  for (const late of phase.endsWith("action") ? [false, true] : [true]) test(`${exit} at ${phase}, late success ${late}, ${rate} tps settles once`, async () => {
    const f = fixture(rate, { phase, exit, late });
    using _timers = f.clock.install();
    let settlements = 0;
    try {
      const pending = run(f.context).finally(() => { settlements++; });
      await assert.rejects(f.clock.settle(pending, 10_000), exit === "abort" ? /trial aborted/ : exit === "death" ? /died/i : /ended/i);
      assert.equal(settlements, 1); assert.ok(f.injected());
      assert.equal(f.calls.length, phase.startsWith("second") ? 2 : 1);
      assert.equal(f.queries(), phase === "first action" ? 0 : phase === "second query" ? 2 : 1);
      assert.equal(f.requestsSettled(), phase.endsWith("action") ? 1 : 0);
      assert.equal(f.cleanups.death, 1); assert.equal(f.cleanups.end, 1);
      f.clean();
      const counts = [f.calls.length, f.commands.length];
      await f.clock.advance(40_000, 1_000);
      assert.deepEqual([f.calls.length, f.commands.length], counts);
      assert.equal(settlements, 1); f.clean();
    } finally { f.server.stop(); }
  });

for (const rate of [20, 10]) for (const phase of ["first query", "second query"] as const)
  // Matched-false at the correct Pos is the protocol representation of the OnGround predicate failing.
  for (const query of ["malformed", "conflicting", "ungrounded", "height", "column", "silent", "stopped"])
    test(`${phase} rejects ${query} evidence at ${rate} tps without a later leg`, async () => {
      const f = fixture(rate, { phase, query });
      using _timers = f.clock.install();
      try {
        await assert.rejects(f.clock.settle(run(f.context), 35_000), query === "silent" ? /moved/ : query === "stopped" ? /stalled/ : query === "malformed" || query === "conflicting" ? /malformed or conflicting/ : /grounded.*destination/i);
        assert.equal(f.calls.length, phase === "first query" ? 1 : 2);
        assert.equal(f.queries(), phase === "first query" ? 1 : 2);
        if (query === "silent") assert.ok(f.bot.time.age >= 1_040);
        if (query === "stopped") assert.ok(f.server.gameTime < 1_040);
        f.clean();
        const counts = [f.calls.length, f.commands.length];
        await f.clock.advance(40_000, 1_000);
        assert.deepEqual([f.calls.length, f.commands.length], counts); f.clean();
      } finally { f.server.stop(); }
    });

for (const rate of [20, 10]) for (const phase of ["first query", "second query"] as const)
  for (const [axis, delta] of ["x", "y", "z"].flatMap(axis => [-1, 1].map(delta => [axis, delta] as const)))
    test(`${phase} rejects supported native ${axis} ${delta} at ${rate} tps`, async () => {
      const replyOffset: [number, number, number] = [axis === "x" ? delta : 0, axis === "y" ? delta / 4 : 0, axis === "z" ? delta : 0];
      const f = fixture(rate, { phase, replyOffset });
      using _timers = f.clock.install();
      try {
        await assert.rejects(f.clock.settle(run(f.context), 10_000), /grounded.*destination/i);
        assert.equal(f.calls.length, phase === "first query" ? 1 : 2);
        assert.equal(f.queries(), phase === "first query" ? 1 : 2); f.clean();
        const counts = [f.calls.length, f.commands.length];
        await f.clock.advance(40_000, 1_000);
        assert.deepEqual([f.calls.length, f.commands.length], counts); f.clean();
      } finally { f.server.stop(); }
    });

for (const rate of [20, 10]) for (const phase of ["first action", "second action"] as const)
  for (const status of ["failed", "cancelled"] as const) test(`${phase} ${status} at ${rate} tps cannot complete`, async () => {
    const f = fixture(rate, { phase, status });
    using _timers = f.clock.install();
    try {
      await assert.rejects(f.clock.settle(run(f.context), 10_000), /navigation stopped/);
      assert.equal(f.calls.length, phase === "first action" ? 1 : 2);
      assert.equal(f.queries(), phase === "first action" ? 0 : 1); f.clean();
      await f.clock.advance(40_000, 1_000); f.clean();
    } finally { f.server.stop(); }
  });

for (const rate of [20, 10]) test(`cleanup throws once without replacing the original action failure at ${rate} tps`, async () => {
  const f = fixture(rate, { phase: "first action", status: "failed", cleanupThrows: true });
  using _timers = f.clock.install();
  const original = new Error("original request failure");
  try {
    await assert.rejects(f.clock.settle(run({ ...f.context, call: async () => { throw original; } }), 10_000), error => error === original);
    assert.deepEqual(f.cleanups, { messagestr: 0, death: 1, end: 1 }); f.clean();
    await f.clock.advance(40_000, 1_000); f.clean();
  } finally { f.server.stop(); }
});

for (const rate of [20, 10]) test(`request cancel during reflex handoff leaves the reflex running at ${rate} tps`, async () => {
  const f = fixture(rate), runner = new ActionRunner({ clock: f.clock, worldAge: () => f.bot.time.age });
  using _timers = f.clock.install();
  const runs = { count: 0 }, release = Promise.withResolvers<void>();
  let reflexSignal: AbortSignal | undefined, calls = 0;
  const task = stubAction(async (_input, context) => {
    runs.count++;
    await new Promise<void>(resolve => context.signal!.addEventListener("abort", () => resolve(), { once: true }));
    context.signal!.throwIfAborted();
    return { status: "succeeded" };
  }, { kind: "resumable_task" });
  const context = { ...f.context, call: async (_name: string, _input: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
    calls++;
    const output = await runner.run(task, { block_name: "stone" }, options?.signal);
    return { ...output, summary: "request settled" };
  } };
  try {
    const work = run(context);
    await started(runs, 1);
    const hold = runner.claim("hostile_reflex", "first contact", async () => ({ value: null,
      continuation: { kind: "hold" as const, owner: "hostile_reflex", reason: "still exposed", backstopTicks: 600 } }));
    assert.equal(hold.kind, "claimed");
    if (hold.kind === "claimed") await hold.outcome;
    await flush();
    const claim = runner.claim("hostile_reflex", "contact", async signal => {
      reflexSignal = signal;
      await release.promise;
      return { value: null, continuation: { kind: "resume" as const } };
    });
    assert.equal(claim.kind, "claimed");
    await untilOwner(runner, "takeover");
    f.controller.abort(f.reason);
    await assert.rejects(f.clock.settle(work, 1_000), error => error === f.reason);
    assert.equal(reflexSignal?.aborted, false);
    assert.equal(runner.status().owner, "takeover");
    assert.equal(calls, 1);
    release.resolve(); if (claim.kind === "claimed") await claim.outcome;
    await flush();
    assert.equal((await runner.run(stubAction(async () => ({ status: "succeeded" })), { block_name: "stone" })).result.status, "succeeded");
    await f.clock.advance(40_000, 1_000);
    assert.equal(calls, 1); f.clean();
  } finally { release.resolve(); f.server.stop(); }
});
