// Real Agent bedtime decisions through held answers, roof/climb and final dispatch reads.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { STOP_GIVE_UP_MS, WAIT_SLICE_MS, type ActOutcome } from "../body.ts";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import { sleepOutcomes } from "../../../src/actions/sleep/contract.ts";
import { scriptedMind } from "../testing.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { WorkInput, WorkDecision } from "../mind.ts";
import { shelterRuntime } from "../skills/dig-shelter.test.ts";
import { HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { newWork } from "./work.ts";
import { describeStep } from "../actions.ts";

/** An explicitly released transport/model hold, with no timer of its own. */
function gate() { let release!: () => void; const promise = new Promise<void>((resolve) => { release = resolve; }); return { promise, release }; }
const sleep: WorkDecision = { kind: "step", step: { skill: "sleep" }, thought: "" };
const carry: WorkDecision = { kind: "done", summary: "carry on" };

for (const tps of [20, 10]) for (const stage of ["answer", "safe", "climb", "baseline"] as const) for (const change of ["valid", "carry", "dawn", "bed", "skill", "stop", "order", "death", "last", "status", "unsafe", "reflex", "climb_failed", "asleep", "unusable", "newer", "stalled", "step ended while thinking", "next step started while thinking"] as const) {
  const stepChanged = change === "step ended while thinking" || change === "next step started while thinking";
  if (stepChanged && stage !== "answer") continue;
  if (change === "stalled" && stage !== "climb") continue;
  if ((change === "carry" || change === "unsafe") && stage !== "answer" || change === "status" && stage !== "baseline") continue;
  if (change === "reflex" && stage !== "answer" && stage !== "climb" || change === "climb_failed" && stage !== "climb") continue;
  if ((change === "asleep" || change === "unusable") && stage !== "answer" || change === "newer" && stage !== "baseline") continue;
  test(`${tps} tps bedtime ${stage}: ${change} preserves exact work ownership and the next action`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: 11_999 });
    const runtime = shelterRuntime(11_999);
    runtime.snapshot = { ...runtime.snapshot, lastDeath: null, footing: { onGround: true, inWater: false, inLava: false }, vehicle: null, inventory: [...runtime.snapshot.inventory, { name: "arbitrary", count: 1, families: ["bed"] }] };
    // The walled-pit refusal measured by sleep/bed-placement.test.ts, through the actual outcome formatter.
    runtime.failures.sleep = sleepOutcomes.placementFailed("No nearby supported 2-block flat ground found to place a bed (of 960 footprints within 4 blocks along each axis and 1 up or down: 960 blocked): go_to open flat ground, two dry clear cells side by side on full blocks, and call sleep again.");
    const answer = gate(), transport = gate();
    const inputs: WorkInput[] = [];
    let newerController: AbortController | undefined;
    let replacement: NonNullable<typeof work.running> | undefined;
    let replacementRun: ReturnType<typeof runner.runChosenStep> | undefined;
    let held = false, nextRan = false, reflexHeld = false, blocked = false;
    let oldSettlements = 0, stalledAge = 0;
    let stalledOutcome: ActOutcome | undefined;
    let captured: NonNullable<typeof work.running> | undefined;
    const submit = runtime.submit.bind(runtime);
    // Body.submit's measured no-action-id ACTION_BUSY contract (body.ts:187–213, live 2026-09-30).
    runtime.submit = async (...args) => { if (reflexHeld) { blocked = true; return { state: "refused", code: "ACTION_BUSY", error: "reflex holds body", activeActionId: null, unretrievedActionId: null }; } return submit(...args); };
    const mind = scriptedMind().mind;
    mind.next = async (input: WorkInput): Promise<WorkDecision> => {
      if (input.situation?.info.kind === "bedtime" && input.situation.deciding) { inputs.push(input); await answer.promise; if (change === "unusable") throw new Error("unusable answer"); return change === "carry" ? carry : sleep; }
      if (input.situation?.info.kind === "low_health") return { kind: "step", step: HOME.step, thought: "" };
      if (input.objective.text === "after" && !nextRan) { nextRan = true; return { kind: "step", step: HOME.step, thought: "" }; }
      return carry;
    };
    const h = setup(clock, { runtime, mind });
    const decisions = h.agent["situations"], runner = h.agent["runner"], body = h.agent["body"];
    const work = ordinary(h);
    work.planned = { kind: "step", step: { skill: "dig_shelter", minutes: 1 }, thought: "" };
    const status = runtime.status.bind(runtime), act = body.act.bind(body), runChosen = runner.runChosenStep.bind(runner);
    const wait = runtime.wait.bind(runtime);
    const checkStop = decisions["checkStop"].bind(decisions);
    decisions["checkStop"] = (stop) => {
      if (stage !== "safe" || held || stop.situation.situation?.info.kind !== "bedtime") return checkStop(stop);
      runtime.status = async () => { const fresh = await status(); held = true; await transport.promise; return fresh; };
      const checking = checkStop(stop); runtime.status = status; return checking;
    };
    const observe = (extra: Partial<BotSnapshot> = {}) => {
      runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null, sleeping: false }, ...extra };
      decisions.observe(runtime.snapshot);
    };
    const removeTime = server.onTimePacket(() => observe());
    body.act = async (...args) => {
      const result = await act(...args);
      if (change === "stalled" && held && args[0] === "raw_action") stalledOutcome = result;
      if (stage === "climb" && args[0] === "raw_action" && args[1].operation === "dig" && args[1].y === 63 && runtime.snapshot.position.y === 61) { held = true; await transport.promise; }
      return result;
    };
    runner.runChosenStep = async (...args) => {
      if (args[0] === work) return runChosen(...args).finally(async () => { oldSettlements++; if (change === "next step started while thinking") await transport.promise; });
      if (stage !== "baseline" || args[0].situation?.info.kind !== "bedtime") { const run = runChosen(...args); if (args[0].situation?.info.kind === "low_health") newerController = args[0].running?.controller; return run; }
      runtime.status = async () => { const fresh = await status(); held = true; await transport.promise; if (change === "status") throw new Error("status unavailable"); return fresh; };
      return runChosen(...args);
    };
    try {
      await h.start();
      await reaches(clock, () => runtime.snapshot.position.y === 61 && h.agent["memory"].shelter !== null);
      captured = work.running!;
      if (change === "stalled") {
        const age = server.age;
        await clock.advance(2_000);
        assert.equal(server.age - age, tps * 2, "server age advances at the configured rate before the handoff");
        runtime.durations.raw_action = WAIT_SLICE_MS;
        // Hold transport delivery through the shared server; no successful packet or action is fabricated.
        runtime.wait = (id) => new Promise((resolve, reject) => {
          held = true; server.stop(); stalledAge = server.age;
          server.answer(() => { void wait(id).then(resolve, reject); });
        });
      }
      const beforeExit = runtime.submitted.length;
      server.setDayTime(12_542);
      await reaches(clock, () => inputs.length === 1);
      assert.equal(captured.controller.signal.aborted, false);
      assert.equal(runtime.submitted.some(({ tool }) => tool === "sleep"), false, "thinking does not end shelter");
      assert.ok(inputs[0]!.situation!.view.options.some(({ label }) => label === "sleep"));
      assert.ok(inputs[0]!.situation!.view.facts.some((fact) => fact.includes("digs its own shelter")));
      if (stepChanged) {
        captured.requestShelterExit!(true);
        await reaches(clock, () => work.running === null);
        assert.equal(work.running, null, "the captured step ended while the model still thinks");
        if (change === "next step started while thinking") {
          runtime.durations.navigate = 100_000;
          replacementRun = runChosen(work, { kind: "step", step: HOME.step, thought: "" }, runtime.snapshot);
          await reaches(clock, () => runtime.submitted.some(({ tool }) => tool === "navigate" && work.running?.step.skill === "go_to"));
          replacement = work.running!;
          observe({ footing: { onGround: true, inWater: true, inLava: false } });
        }
      }
      if (stage !== "answer") { answer.release(); await reaches(clock, () => held); }
      if (change === "dawn") server.setDayTime(23_459);
      if (change === "last") { server.setDayTime(23_458); server.stop(); }
      if (change === "bed") observe({ inventory: [] });
      if (change === "skill") { h.agent["options"].persona.skills = ["go_to", "dig_shelter"]; observe(); }
      if (change === "stop") h.agent["stopAll"]();
      if (change === "order") h.stack.push(newWork({ text: "replacement", requester: null, purpose: null }));
      if (change === "death") { runtime.die("Zombie"); observe(); }
      if (change === "asleep") observe({ clock: { phase: "night", timeOfDay: server.timeOfDay, minutesUntilChange: null, sleeping: true } });
      if (change === "newer") { runtime.snapshot = { ...runtime.snapshot, health: 4 }; decisions.raise({ kind: "low_health", cause: "low health", raisedAt: clock.now(), health: 4 }, runtime.snapshot); await clock.settle(decisions.settled(), 20_000); assert.equal(h.stack.at(-1)?.situation?.info.kind, "low_health"); }
      if (change === "unsafe") observe({ footing: { onGround: true, inWater: true, inLava: false } });
      if (change === "reflex") reflexHeld = true;
      if (change === "climb_failed") runtime.failures.navigate = "[NO_PATH] blocked";
      answer.release();
      await flush();
      if (stepChanged) assert.deepEqual(h.situations().filter((event) => event.situation === "bedtime" && event.event === "ended" && event.detail === "no longer eligible").map((event) => event.detail), [], "ending the captured step does not invalidate bedtime");
      if (replacement !== undefined) {
        assert.equal(replacement.controller.signal.aborted, false, "the replacement waits for safe footing");
        assert.equal(runtime.submitted.some(({ tool }) => tool === "sleep"), false);
        observe({ footing: { onGround: true, inWater: false, inLava: false } });
        await reaches(clock, () => replacement!.controller.signal.aborted);
        const run = await clock.settle(replacementRun!, 20_000);
        assert.equal(run.result.status, "stopped", "the replacement returns before sleep runs");
        runtime.durations.navigate = 0;
      }
      if (change === "carry" || change === "unsafe" || change === "unusable") {
        assert.equal(runtime.submitted.slice(beforeExit).some(({ tool, input }) => tool === "raw_action" && input.operation === "dig" && input.y === 63), false);
        assert.equal(captured.controller.signal.aborted, false);
        if (change === "unsafe") observe({ footing: { onGround: true, inWater: false, inLava: false } });
        else server.setDayTime(23_459);
      }
      transport.release(); runtime.status = status;
      if (change === "stalled") {
        h.agent["stopAll"]();
        await clock.advance(STOP_GIVE_UP_MS + WAIT_SLICE_MS);
        await reaches(clock, () => work.running === null);
        assert.equal(server.age, stalledAge, "the world remains stopped while the cancel backstop fires");
        assert.equal(stalledOutcome?.status, "failed");
        assert.match(stalledOutcome?.error ?? "", /did not stop/u);
        runtime.wait = wait; server.resume(); await flush();
      }
      if (change === "reflex") { await reaches(clock, () => blocked); const cancelled = runtime.cancelled.length; h.agent["stopAll"](); await reaches(clock, () => work.running === null); assert.equal(runtime.cancelled.length, cancelled, "the reflex is never cancelled"); reflexHeld = false; }
      const valid = stepChanged || ["valid", "last", "unsafe", "climb_failed"].includes(change);
      if (change === "newer") { await reaches(clock, () => h.events.some((event) => event.kind === "step" && event.objective.startsWith("your health is low") && event.outcome === "done")); assert.equal(runtime.submitted.some(({ tool }) => tool === "sleep"), false, "newer work owns dispatch after the held baseline"); }
      if (stage === "safe" && !valid) { await clock.advance(15_000, 15_000); assert.equal(runtime.submitted.slice(beforeExit).some(({ tool, input }) => tool === "raw_action" && input.operation === "dig" && input.y === 63), false, "a stale safe-point read never requests exit"); }
      if (valid) await reaches(clock, () => h.events.some((event) => event.kind === "step" && event.step === "sleep"));
      else { server.setDayTime(23_459); await clock.advance(60_000, 15_000); await reaches(clock, () => work.running === null); }
      assert.equal(runtime.submitted.some(({ tool }) => tool === "sleep"), valid);
      if (valid) assert.ok(h.events.some((event) => event.kind === "step" && event.step === "sleep" && event.outcome === "failed" && event.detail.includes("go_to open flat ground")));
      if (change !== "death") assert.equal(captured.controller.signal.aborted, (change === "stop" || change === "reflex" || change === "stalled") && stage !== "baseline");
      const decided = h.situations().filter((event) => event.situation === "bedtime" && event.event === "decided");
      assert.equal(decided.length, stage !== "answer" || valid || ["carry", "reflex", "unusable"].includes(change) ? 1 : 0);
      if (decided.length) { assert.ok(decided[0]!.options?.includes("sleep")); assert.match(decided[0]!.running ?? "", /dig in/u); }
      const dig = h.events.find((event) => event.kind === "step" && event.input && event.step === describeStep({ skill: "dig_shelter", minutes: 1 }));
      if (dig?.kind === "step" && change !== "stop" && change !== "death" && change !== "reflex") assert.ok(dig.times?.some((span) => span.activity === "sheltering" && span.purpose === "sheltering" && span.ms > 0));
      if (change === "climb_failed") { assert.ok(dig?.kind === "step" && dig.outcome === "failed" && dig.detail.includes("go_to")); delete runtime.failures.navigate; }
      server.setDayTime(6_000); observe({ health: 20 });
      h.stack.push(newWork({ text: "after", requester: null, purpose: null }));
      await reaches(clock, () => h.events.some((event) => event.kind === "step" && event.objective === "after" && event.step === "go to 100 64 0" && event.outcome === "done"));
      assert.equal(h.situations().filter((event) => event.situation === "bedtime" && event.event === "raised").length, 1);
      assert.equal(h.situations().filter((event) => event.situation === "bedtime" && event.event === "ended").length, 1);
      if (change === "newer") assert.equal(newerController?.signal.aborted, false, "bedtime leaves the newer event untouched");
      assert.equal(captured.requestShelterExit, undefined, "the returned run discards its callback");
      if (change === "valid" && stage === "answer") {
        runtime.world.clear(); runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 } }; server.setDayTime(11_999);
        const second = newWork({ text: "shelter again", requester: null, purpose: null }, null, null, { kind: "step", step: { skill: "dig_shelter", minutes: 1 }, thought: "" });
        h.stack.push(second); await reaches(clock, () => runtime.snapshot.position.y === 61 && second.running !== null);
        await clock.advance(0); assert.ok(second.running?.requestShelterExit, "a later dig owns a fresh callback and keeps sheltering");
      }
    } finally {
      answer.release(); transport.release(); runtime.status = status; runtime.wait = wait; removeTime(); server.stop(); await h.stop();
      if (replacementRun !== undefined) await clock.settle(replacementRun, 20_000);
      const actions = runtime.submitted.length, events = h.events.length;
      await clock.advance(60_000 + STOP_GIVE_UP_MS + WAIT_SLICE_MS);
      assert.equal(oldSettlements, 1, "the captured run settles once, even past its old deadline");
      assert.equal(runtime.submitted.length, actions); assert.equal(h.events.length, events);
      assert.equal(captured?.requestShelterExit, undefined);
      assert.equal(getEventListeners(captured!.controller.signal, "abort").length, 0);
      assert.equal(clock.pendingGlobalTimers(), 0, "old waits and watches are cleared");
    }
  });
}

// A bedtime is no longer queued behind an open night question (plan 2026-12-13-l6fix-nightfall T1): the night case is the next test group's.
for (const kind of ["respawn"] as const) for (const change of ["fresh", "bed", "sleep", "dawn"] as const) test(`bedtime queued behind ${kind}: ${change} is refreshed or ended before another model call`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const first = gate(), inputs: WorkInput[] = [];
  const mind = scriptedMind().mind;
  mind.next = async (input) => { inputs.push(input); if (input.situation?.info.kind === kind) await first.promise; return carry; };
  const h = setup(clock, { mind }), decisions = h.agent["situations"];
  const work = ordinary(h), controller = new AbortController();
  work.running = { step: HOME.step, controller };
  const observe = (time: number, extra: Partial<BotSnapshot> = {}) => {
    h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "arbitrary", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: time, minutesUntilChange: null, sleeping: false }, ...extra };
    decisions.observe(h.runtime.snapshot);
  };
  try {
    h.runtime.world.set("0,66,0", "stone");
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "day", timeOfDay: 12_100, minutesUntilChange: null } };
    decisions.raise({ kind, cause: kind, raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => inputs.length === 1);
    observe(12_542); observe(12_542);
    assert.equal(inputs.length, 1, "the bedtime model call is serialized");
    assert.equal(controller.signal.aborted, false, "enqueue never stops ordinary work");
    if (change === "fresh") { h.stack.push(newWork({ text: "fresh work", requester: "Alice", purpose: null })); observe(13_000, { food: 5 }); }
    if (change === "bed") observe(13_000, { inventory: [] });
    if (change === "sleep") observe(13_000, { clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: null, sleeping: true } });
    if (change === "dawn") observe(23_459);
    first.release(); await clock.settle(decisions.settled(), 20_000);
    const records = h.situations().filter((event) => event.situation === "bedtime");
    assert.equal(inputs.length, change === "fresh" ? 2 : 1);
    assert.equal(records.filter((event) => event.event === "raised").length, 1);
    assert.equal(records.filter((event) => event.event === "ended").length, 1);
    if (change === "fresh") {
      const decided = records.find((event) => event.event === "decided")!;
      const raised = records.find((event) => event.event === "raised")!;
      assert.equal(decided.eventId, raised.eventId, "queue refresh keeps the event identity");
      assert.equal(decided.caution, undefined, "bedtime remains outside the ordinary night curve");
      assert.equal(decided.choiceForm, '{"done":"carry on"}');
      assert.ok(decided.offeredForms?.includes('{"skill":"sleep"}'));
      assert.equal(inputs[1]!.snapshot.clock?.timeOfDay, 13_000);
      assert.equal(decided.running, null); assert.deepEqual(decided.hidden, ["dig an emergency shelter here: sleep digs a shelter for your carried bed"]);
      assert.ok(decided.options?.includes('carry on with "fresh work" (Alice hears what you decide)'));
      assert.equal(decided.weigh?.[3], "food 5/20, you do not heal by yourself, you cannot sprint, no food carried");
      assert.equal(decided.weigh?.[4], "order from Alice");
      assert.equal(decided.setAside?.text, "fresh work"); assert.ok(decided.options?.includes("sleep"));
    }
  } finally { first.release(); decisions.stopFor(null); await h.stop(); }
});

// Plan 2026-12-13-l6fix-nightfall T1 (spec D1): the real queue and agent loop, one night question at a time.
for (const chosen of ["go_to", "sleep"] as const) test(`the bedtime offer waits for the night's choice and ${chosen === "sleep" ? "is never offered once a sleep is chosen" : "comes once the chosen step starts"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const first = gate(), inputs: WorkInput[] = [];
  const mind = scriptedMind().mind;
  mind.next = async (input) => {
    inputs.push(input);
    if (input.situation?.info.kind === "night") { await first.promise; return chosen === "sleep" ? sleep : { kind: "step", step: HOME.step, thought: "" }; }
    return carry;
  };
  const h = setup(clock, { mind }), decisions = h.agent["situations"];
  h.runtime.durations.sleep = 100_000;
  ordinary(h);
  const bedtimeRaised = () => h.situations().filter((event) => event.situation === "bedtime" && event.event === "raised").length;
  const observe = (time: number) => {
    h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "arbitrary", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: time, minutesUntilChange: null, sleeping: false } };
    decisions.observe(h.runtime.snapshot);
  };
  try {
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "day", timeOfDay: 12_100, minutesUntilChange: null, sleeping: false } };
    decisions.raise({ kind: "night", cause: "night", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => inputs.some((input) => input.situation?.info.kind === "night"));
    observe(12_600);
    await flush();
    assert.equal(bedtimeRaised(), 0, "no bedtime offer while the night question is asked");
    first.release();
    await clock.settle(decisions.settled(), 20_000);
    await h.start();
    await reaches(clock, () => h.stack.some((work) => work.situation?.info.kind === "night" && work.running !== null));
    observe(12_601);
    await flush();
    assert.equal(bedtimeRaised(), chosen === "sleep" ? 0 : 1, chosen === "sleep" ? "no bedtime offer while the chosen sleep waits or runs" : "the offer comes once the chosen step runs");
  } finally { first.release(); decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const tps of [20, 10]) for (const kind of ["night", "low_health"] as const) test(`${tps} tps ${kind}: a held answer never stops a replacement step`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: 13_000 });
  const answer = gate(), inputs: WorkInput[] = [];
  const mind = scriptedMind().mind;
  mind.next = async (input) => { inputs.push(input); await answer.promise; return sleep; };
  const h = setup(clock, { mind }), decisions = h.agent["situations"];
  const work = ordinary(h), captured = new AbortController(), replacement = new AbortController();
  work.running = { step: HOME.step, controller: captured };
  h.runtime.snapshot = { ...h.runtime.snapshot, health: kind === "low_health" ? 4 : 20, inventory: [{ name: "arbitrary", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: server.timeOfDay, minutesUntilChange: null, sleeping: false } };
  try {
    decisions.raise({ kind, cause: kind, raisedAt: clock.now(), ...(kind === "low_health" ? { health: 4 } : {}) }, h.runtime.snapshot);
    await reaches(clock, () => inputs.length === 1);
    work.running = null;
    work.running = { step: HOME.step, controller: replacement };
    answer.release();
    await clock.settle(decisions.settled(), 20_000);
    const age = server.age;
    await clock.advance(2_000);
    assert.equal(server.age - age, tps * 2);
    assert.equal(h.stack.at(-1)?.situation?.info.kind, kind);
    assert.equal(replacement.signal.aborted, false, "only bedtime may target the step now running");
    assert.equal(captured.signal.aborted, false, "an ended step needs no stop");
  } finally {
    answer.release(); decisions.stopFor(null); server.stop(); await h.stop();
    const events = h.events.length;
    await clock.advance(60_000);
    assert.equal(h.events.length, events);
    assert.equal(getEventListeners(replacement.signal, "abort").length, 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
});
