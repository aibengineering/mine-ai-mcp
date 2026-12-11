// The step runner: house claims through its persona-bound model callback, and what a skill's context holds.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep } from "../actions.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import { TillFacts } from "../farming/site.ts";
import type { BrainEvent } from "../brain-log.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { refusedBuild } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, scriptedMind,SMALL_MEDIEVAL_HOUSE, testPersona } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";
import { FailedSteps } from "./failed-steps.ts";
import { GameFacts } from "./game-facts.ts";
import { StepRunner } from "./step-runner.ts";
import { newWork } from "./work.ts";

/** A step runner over `runtime` with its own body and memory; a step's controller is the work's while it runs. `journal` collects the brain's events when given. */
function stepRunnerFor(runtime: FakeRuntime, persona = testPersona(), mind = scriptedMind().mind, journal?: (entry: BrainEvent) => void) {
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {}, ...(journal !== undefined && { journal }) };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const failedSteps = new FailedSteps();
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps, soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, relations: null, startStep: (work, controller) => { work.step = controller; }, endStep: (work, controller) => { if (work.step === controller) work.step = null; } });
  return { runner, body, memory, failedSteps };
}

const WALL = { kind: "step", thought: "", step: { skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" } } as const;
const TESTER = { username: "Tester", position: { x: 6.46, y: 69, z: -13.49 } };

/** The wall of build-occupied.test.ts sent `sends` times for an own objective, each send refused for the body in its cell. */
async function sendRefusedWall(players: FakeRuntime["snapshot"]["players"], sends: number) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 41 }], players };
  runtime.blockTags = { air: ["air"], ...runtime.blockTags };
  const { runner, failedSteps } = stepRunnerFor(runtime);
  const work = newWork({ text: "build a wall", requester: null, purpose: "building" });
  for (let send = 0; send < sends; send += 1) {
    runtime.failNext.build_structure = refusedBuild([{ x: 6, y: 69, z: -14, detail: "overlaps an entity", cause: "entity" }]);
    const snapshot = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, WALL, snapshot), 1_000);
    await clock.settle(runner.recordStep(work, WALL, run, snapshot), 1_000);
  }
  return { work, earlier: failedSteps.earlier(await runtime.status()) };
}

test("a build refused only for a player in its cell stays out of the failed-step memory; the objective keeps its records", async () => {
  const { work, earlier } = await sendRefusedWall([TESTER], 3);
  assert.deepEqual(earlier, []);
  assert.deepEqual(work.steps.map((record) => record.outcome), ["failed", "failed", "failed"]);
  for (const record of work.steps) assert.match(record.detail, /Tester stands in a cell of it/u);
  assert.equal(work.steps[1]!.detail, work.steps[2]!.detail);
});

test("a build refused for a mob in its cell is remembered, each failure counted", async () => {
  const { earlier } = await sendRefusedWall([], 2);
  assert.deepEqual(earlier.map(({ step, count }) => ({ step, count })), [{ step: describeStep(WALL.step), count: 2 }]);
});

test("a stalled step's record is the stall's, so it is remembered whatever reason the skill gave", async () => {
  const runtime = new FakeRuntime();
  const { runner, failedSteps } = stepRunnerFor(runtime);
  const snapshot = await runtime.status();
  await runner.recordStep(newWork({ text: "build a wall", requester: null, purpose: "building" }), WALL,
    { label: "build wall", result: { status: "failed", detail: "cancelled", reason: "player_in_cell" }, started: monotonicNow(), actions: [], phases: [], after: null, stalled: "nothing gained", died: null }, snapshot);
  assert.deepEqual(failedSteps.earlier(snapshot).map(({ detail }) => detail), ["nothing gained"]);
});

for (const throws of [false, true]) test(`a house claim uses the persona's sign model${throws ? "; its failure keeps the owner line" : ""}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: [...SMALL_MEDIEVAL_HOUSE, { name: "oak_sign", count: 1 }] };
  runtime.blockTags = { ...runtime.blockTags, air: ["air", "replaceable"] };
  // Script the later server read: FakeRuntime's synthetic place_sign result does not update its text (T12).
  runtime.succeedEffects.place_sign = (input) => {
    runtime.signs = [{ position: { x: Number(input.x), y: Number(input.y), z: Number(input.z) }, block: "oak_sign", known: true,
      front: ["Ayla", "", "", ""], back: ["", "", "", ""] }];
  };
  runtime.blockTags = { ...runtime.blockTags, oak_sign: ["standing_signs"] };
  const persona = testPersona();
  const mind = scriptedMind().mind;
  let calls = 0;
  mind.signLines = async (input, signal) => {
    assert.equal(input.persona, persona);
    assert.equal(input.occasion, "claim");
    assert.equal(input.owner, "Ayla");
    assert.equal(signal.aborted, false);
    calls += 1;
    if (throws) throw new Error("model unavailable");
    return ["Welcome home"];
  };
  const { runner, body } = stepRunnerFor(runtime, persona, mind);
  const work = newWork({ text: "build a house", requester: null, purpose: "building" });
  const run = await clock.settle(runner.runChosenStep(work, { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } }, await runtime.status()), 1_000);
  assert.equal(run.result.status, "done");
  assert.equal(calls, 1);
  assert.deepEqual(runtime.submitted.find(({ tool }) => tool === "place_sign")?.input.lines, throws ? ["Ayla"] : ["Ayla", "Welcome home"]);
  assert.equal(work.step, null);
  assert.equal(body.onAction, null);
});

test("a step's record keeps what its result says of the job and the site, and a death, a stall or a stop keeps neither", async () => {
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime);
  const snapshot = await runtime.status();
  const decision = { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } } as const;
  const part = { status: "done", detail: "stages 1-1 are built", goesOn: "stage 1", site: "0,64,2" } as const;
  const kept = async (run: Partial<Parameters<StepRunner["recordStep"]>[2]>) => {
    const record = await runner.recordStep(newWork({ text: "build a house", requester: null, purpose: "building" }), decision,
      { label: "build house", result: part, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null, ...run }, snapshot);
    return { goesOn: record?.goesOn, site: record?.site };
  };
  const neither = { goesOn: undefined, site: undefined };
  assert.deepEqual(await kept({}), { goesOn: "stage 1", site: "0,64,2" });
  assert.deepEqual(await kept({ result: { status: "failed", detail: "missing 1 oak_sign", site: "0,64,2" } }), { goesOn: undefined, site: "0,64,2" });
  assert.deepEqual(await kept({ died: "you died" }), neither);
  assert.deepEqual(await kept({ result: { status: "failed", detail: "cancelled", site: "0,64,2" }, stalled: "nothing gained" }), neither);
  assert.deepEqual(await kept({ result: { status: "stopped" } }), neither);
});

test("the step journal keeps the goesOn of a done result; a death, a stall or a failure journals none", async () => {
  const entries: BrainEvent[] = [];
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime, testPersona(), scriptedMind().mind, (entry) => entries.push(entry));
  const snapshot = await runtime.status();
  const decision = { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } } as const;
  const part = { status: "done", detail: "stages 1-1 are built", goesOn: "stage 1", site: "0,64,2" } as const;
  const recorded = async (run: Partial<Parameters<StepRunner["recordStep"]>[2]>) => {
    entries.length = 0;
    const record = await runner.recordStep(newWork({ text: "build a house", requester: null, purpose: "building" }), decision,
      { label: "build house", result: part, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null, ...run }, snapshot);
    const entry = entries.find((event) => event.kind === "step");
    assert.ok(entry?.kind === "step", "one step entry is journaled");
    return { record, entry };
  };
  // A done result that goes on: the journal keeps its goesOn, as the returned record does.
  const done = await recorded({});
  assert.equal(done.entry.goesOn, "stage 1");
  // A stall does not turn a done result failed, so the journal keeps the same goesOn as the record.
  const stalled = await recorded({ stalled: "nothing gained" });
  assert.equal(stalled.record?.outcome, "done");
  assert.equal(stalled.entry.goesOn, "stage 1");
  assert.equal(stalled.entry.goesOn, stalled.record?.goesOn);
  // A done result without goesOn journals no goesOn key at all.
  const plain = await recorded({ result: { status: "done", detail: "built" } });
  assert.equal("goesOn" in plain.entry, false);
  // A death, a failure after a stall, and a stop journal no goesOn key.
  assert.equal("goesOn" in (await recorded({ died: "you died" })).entry, false);
  assert.equal("goesOn" in (await recorded({ result: { status: "failed", detail: "cancelled" }, stalled: "nothing gained" })).entry, false);
  assert.equal(plain.entry.purpose, "building");
  assert.equal(plain.entry.outcome, "done");
});

test("a skill's context carries claims", async () => {
  const runtime = new FakeRuntime();
  const { runner, memory } = stepRunnerFor(runtime);
  const gain = { stop: () => {}, stalled: () => null, heading: () => {}, alive: () => {} };
  // No skill reads claims yet (T6a will): the context is read where the runner builds it.
  const context = runner["stepContext"](newWork({ text: "build a house", requester: null, purpose: "building" }), new AbortController(), gain, 0, []);
  assert.deepEqual(context.claims, []);
  // A claim read while the step runs (a chat line's decision) reaches the running skill: the context holds the agent's live list.
  const { x, y, z } = runtime.snapshot.position;
  runtime.claims = [{ owner: "Tom", kind: "structure", pending: false, dimension: runtime.snapshot.dimension, min: { x: x + 27, y, z: z - 3 }, max: { x: x + 33, y: y + 5, z: z + 3 }, sign: { x: x + 26, y: y + 1, z }, lines: ["Tom"] }];
  await memory.refreshClaims(await runtime.status());
  assert.deepEqual(context.claims, runtime.claims);
});
