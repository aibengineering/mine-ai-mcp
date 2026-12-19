// The step runner: house claims through its persona-bound model callback, what a skill's context holds, and the evidence sealed for each journal entry.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { collectBlockResultSchema, type CollectCaves } from "#src/actions/collect-block/contract.ts";
import { describeStep, type Step } from "../actions.ts";
import type { AgentOptions } from "../agent.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BrainEvent } from "../brain-log.ts";
import { houseBox } from "../building/house-site.ts";
import { planTemplate, styleOrDefault } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import { TillFacts } from "../farming/site.ts";
import { refusedBuild } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, scriptedMind, SMALL_MEDIEVAL_HOUSE, testPersona, vanillaItemFamilies } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";
import { FailedSteps } from "./failed-steps.ts";
import { GameFacts } from "./game-facts.ts";
import { StepRunner } from "./step-runner.ts";
import { stepRunnerFor, TRADE_STEP_HOOKS } from "./agent-fixtures.test.ts";
import { newWork, type StepDecision } from "./work.ts";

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
    assert.deepEqual(input.persona, persona); // the runner's own copy (`stepRunnerFor` builds it with `testPersona`)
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

// The skill is the step's whatever its outcome (plan a8 T39: `workGoesOn` closes a step that went on by a later one of the same skill).
test("a step's record keeps what its result says of the job and the site, and a death, a stall or a stop keeps neither; every record keeps the skill", async () => {
  const runtime = new FakeRuntime();
  const { runner } = stepRunnerFor(runtime);
  const snapshot = await runtime.status();
  const decision = { kind: "step", thought: "", step: { skill: "build", structure: "house", size: "small" } } as const;
  const part = { status: "done", detail: "stages 1-1 are built", goesOn: "stage 1", site: "0,64,2" } as const;
  const kept = async (run: Partial<Parameters<StepRunner["recordStep"]>[2]>) => {
    const record = await runner.recordStep(newWork({ text: "build a house", requester: null, purpose: "building" }), decision,
      { label: "build house", result: part, started: monotonicNow(), actions: [], phases: [], after: null, stalled: null, died: null, ...run }, snapshot);
    return { goesOn: record?.goesOn, site: record?.site, skill: record?.skill };
  };
  const neither = { goesOn: undefined, site: undefined, skill: "build" }; // a death or a stop is interrupted, a stall failed: the skill stays
  assert.deepEqual(await kept({}), { goesOn: "stage 1", site: "0,64,2", skill: "build" });
  assert.deepEqual(await kept({ result: { status: "failed", detail: "missing 1 oak_sign", site: "0,64,2" } }), { goesOn: undefined, site: "0,64,2", skill: "build" });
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
  const context = runner["stepContext"](newWork({ text: "build a house", requester: null, purpose: "building" }), new AbortController(), gain, 0, [], undefined, () => undefined);
  assert.deepEqual(context.claims, []);
  // A claim read while the step runs (a chat line's decision) reaches the running skill: the context holds the agent's live list.
  const { x, y, z } = runtime.snapshot.position;
  runtime.claims = [{ owner: "Tom", kind: "structure", pending: false, dimension: runtime.snapshot.dimension, min: { x: x + 27, y, z: z - 3 }, max: { x: x + 33, y: y + 5, z: z + 3 }, sign: { x: x + 26, y: y + 1, z }, lines: ["Tom"] }];
  await memory.refreshClaims(await runtime.status());
  assert.deepEqual(context.claims, runtime.claims);
});

test("a failed step is recorded in the bed window it failed in", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const failedSteps = new FailedSteps();
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps, soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const chosen = decision({ skill: "collect_block", block: "oak_log", count: 1 });
  // The bed window needs the clock's phase too (situations.ts inOverworld).
  const byDay = { ...runtime.snapshot, clock: { phase: "day" as const, minutesUntilChange: null, timeOfDay: 6000, sleeping: false } };
  const atBedtime = { ...byDay, clock: { phase: "night" as const, minutesUntilChange: null, timeOfDay: 12_542, sleeping: false } };
  runtime.snapshot = byDay;
  for (let i = 0; i < 2; i++) {
    runtime.failNext.collect_block = { error: "no path to the log" };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  }
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  assert.equal(failedSteps.earlier(byDay)[0]?.count, 2);
  assert.equal(failedSteps.earlier(atBedtime)[0]?.count, 0);
  assert.equal(failedSteps.earlier(atBedtime)[0]?.changed, true);
});

/** A full-inventory failure of a mining step, recorded with a home at `home` read by the memory; the failure detail the model reads. */
async function fullInventoryDetail(home: HomeRecord | null, containers: FakeRuntime["containers"], dimension = "overworld", inventory = [{ name: "granite", count: 64 }]): Promise<string> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory };
  runtime.containers = containers;
  runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  if (home !== null) memory.setHome(home);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "mine stone", requester: null, purpose: null });
  const chosen = decision({ skill: "collect_block", block: "stone", count: 5 });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  return work.steps.at(-1)!.detail;
}

test("a full-inventory failure names the store clause from the home read when the home is in the bot's dimension, and none when it is in the Nether", async () => {
  const door = { x: 140, y: 64, z: 0 };
  const house = { size: "small" as const, style: "medieval", door, facing: "south" as const, materials: {} };
  const homeIn = (dimension: string): HomeRecord => ({ name: "your home", door, facing: "south", dimension, min: { x: 138, y: 63, z: -4 }, max: { x: 142, y: 68, z: 1 }, house: { ...house, dimension } });
  const chest = { x: 139, y: 64, z: -2, blockName: "chest", slotCount: 27, usedSlots: 3 };
  const storeFirst = /keep them at home first with one store_items step.*\(your home is 140 blocks away\)/u; // the whole text is asserted in inventory-room.test.ts
  assert.match(await fullInventoryDetail(homeIn("overworld"), [chest]), storeFirst);
  const noRoom = await fullInventoryDetail(homeIn("overworld"), [{ ...chest, usedSlots: 27 }]);
  assert.match(noRoom, /store_items keeps them at home once a chest is there or carried \(get_items chest\)$/u, "no chest with room: the drop stays the answer");
  const nether = await fullInventoryDetail(homeIn("the_nether"), [{ ...chest, dimension: "the_nether" }]);
  assert.doesNotMatch(nether, /store_items/u, "a home in the Nether: no store clause");
  assert.match(nether, /drop them all in one drop_item step/u);
  assert.doesNotMatch(await fullInventoryDetail(null, []), /store_items/u, "no home: today's text");
});

// A home 140 blocks from the bot, with a chest of room in its box (the kinds the chest holds decide the hint, owner 2026-12-12).
const HOME_AT_140: HomeRecord = {
  name: "your home", door: { x: 140, y: 64, z: 0 }, facing: "south", dimension: "overworld", min: { x: 138, y: 63, z: -4 }, max: { x: 142, y: 68, z: 1 },
  house: { size: "small", style: "medieval", door: { x: 140, y: 64, z: 0 }, facing: "south", materials: {}, dimension: "overworld" },
};
const CHEST_AT_HOME = { x: 139, y: 64, z: -2, blockName: "chest", slotCount: 27, usedSlots: 3 };

test("a full-inventory failure whose home chest holds a full stack of a carried kind says drop that kind, and keeps the store text for a stack short of full", async () => {
  const granite = [{ name: "granite", count: 64 }];
  const holding = (item: string, count: number) => [{ ...CHEST_AT_HOME, items: [{ item, count }] }];
  assert.match(await fullInventoryDetail(HOME_AT_140, holding("granite", 64), "overworld", granite), /drop them all in one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u, "a full stack held: no store clause");
  assert.doesNotMatch(await fullInventoryDetail(HOME_AT_140, holding("granite", 64), "overworld", granite), /store_items/u);
  assert.match(await fullInventoryDetail(HOME_AT_140, holding("granite", 63), "overworld", granite), /keep them at home first with one store_items step.*\(your home is 140 blocks away\)/u, "63 of 64: not held, storing still the answer");
  const withDirt = [{ name: "granite", count: 64 }, { name: "dirt", count: 5 }];
  assert.match(await fullInventoryDetail(HOME_AT_140, holding("granite", 64), "overworld", withDirt), /your inventory is full: nothing you are doing needs 64 granite \(1 slot\), 5 dirt \(1 slot\): keep dirt at home first with one store_items step, without counts \(\{"skill":"store_items","items":\[\{"item":"dirt"\}\]\}\) \(your home is 140 blocks away\); your home chests already hold granite, so drop it with one drop_item step, without counts \(\{"skill":"drop_item","items":\[\{"item":"granite"\}\]\}\)$/u, "a dirt stack the chests do not hold: store it, drop the granite");
});

const CHEST_HOME: HomeRecord = { name: "the small medieval house you built", door: { x: 0, y: 64, z: 2 }, facing: "north", dimension: "overworld", min: { x: -3, y: 63, z: -1 }, max: { x: 3, y: 70, z: 5 }, house: { size: "small", style: "medieval", facing: "north", door: { x: 0, y: 64, z: 2 }, materials: {}, dimension: "overworld" } };

/** The purposes of a get_items step's journal spans when it gains one barrel (a container) at the home door, the home box holding `containers`. */
async function barrelSpanPurposes(containers: FakeRuntime["containers"]): Promise<readonly (string | undefined)[]> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 2.5 }, chestItem: "chest", inventory: [] };
  runtime.containers = containers;
  // The gained barrel carries its family, as the game's inventory does; the fake's plain stacks carry none.
  runtime.succeedEffects.collect_block = () => { runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }] }; };
  runtime.succeedEffects.craft_item = () => { runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }] }; };
  const events: BrainEvent[] = [];
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {}, journal: (event: BrainEvent) => events.push(event) };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.setHome(CHEST_HOME);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "fetch a barrel", requester: null, purpose: null });
  const chosen = decision({ skill: "get_items", items: [{ item: "barrel", count: 1 }] });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  const journal = events.find((event) => event.kind === "step");
  assert.ok(journal?.kind === "step");
  assert.ok(journal.times !== undefined, "a step journal entry carries its spans");
  return journal.times.map((span) => span.purpose);
}

test("a barrel gained at home with the home box empty is caring time: its journal span says caring", async () => {
  assert.ok((await barrelSpanPurposes([])).includes("caring"));
});

test("the same barrel with a chest in the home box is not caring time", async () => {
  assert.equal((await barrelSpanPurposes([{ x: 0, y: 64, z: 4, blockName: "chest", slotCount: 27, usedSlots: 3 }])).includes("caring"), false);
});

const caveRun = { mode: "inherited", boldness: "steady", exposure: 1, effectiveCaution: 1,
  weighed: true, notWeighed: null, brokeCave: 1, brokeOpen: 0, brokeUnknown: 0, openInReach: true,
  caveInReach: true, passedOverCave: 0, passedOverNearest: null } satisfies CollectCaves["runs"][number];

/** Synthetic receipts exercise the journal math, not runtime gear measurement (4d1). */
function caveResult(runs: CollectCaves["runs"], partial = false) {
  return collectBlockResultSchema.parse({ status: partial ? "partial" : "succeeded",
    ...(partial && { error: "[COLLECTION_INCOMPLETE] Stopped after an observed gain." }),
    collected: { requested: 2, gained: 1, gainedByItem: { oak_log: 1 }, blocksBroken: 1, brokenAt: [],
      caves: { ...caveRun, sameNeed: null, runs } } });
}

function decision(step: Step): StepDecision { return { kind: "step", thought: "", step }; }

for (const skill of ["collect_block", "get_items"] as const) {
  for (const boldness of ["cautious", "steady", "bold"] as const) {
    test(`${skill} inherits actual ${boldness} boldness again after step-only cave overrides`, async () => {
      const clock = createFakeClock({ mode: "mocked" });
      using _timers = clock.install();
      const runtime = new FakeRuntime();
      runtime.simulateInventory = true;
      const { runner } = stepRunnerFor(runtime, { boldness });
      const work = newWork({ text: "gather wood", requester: null, purpose: null });
      for (const caves of [undefined, "avoid", "accept", undefined] as const) {
        if (skill === "collect_block" && caves === "accept") runtime.succeedNext.collect_block = {
          result: caveResult([{ ...caveRun, mode: "numeric", boldness: undefined, caution: 0,
            effectiveCaution: 0, openInReach: false }]), effect: () => runtime.addItem("oak_log", 1),
        };
        const step: Step = skill === "collect_block" ? { skill, block: "oak_log", count: 1, caves }
          : { skill, items: [{ item: "oak_log", count: 1 }], caves };
        const run = await clock.settle(runner.runChosenStep(work, decision(step), await runtime.status()), 1_000);
        assert.equal(run.result.status, "done");
        if (skill === "collect_block" && caves === "accept") {
          assert.equal(run.caves?.accepted, true);
          assert.equal(run.caves.byChoice, 1);
          assert.equal(run.caves.forced, 0);
          assert.equal(run.caves.expectedSum, 1);
        }
      }
      assert.deepEqual(runtime.submitted.filter(({ tool }) => tool === "collect_block").map(({ input }) =>
        [input.cave_boldness, input.cave_caution]), [[boldness, undefined], [undefined, 1], [undefined, 0], [boldness, undefined]]);
      assert.equal(clock.pendingGlobalTimers(), 0);
    });
  }

  test(`${skill} journals interrupted receipts with their own weights; the next step starts empty`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const { runner, events, body } = stepRunnerFor(runtime);
    const work = newWork({ text: "gather wood", requester: null, purpose: null });
    const chosen = decision(skill === "collect_block" ? { skill, block: "oak_log", count: 2 }
      : { skill, items: [{ item: "oak_log", count: 2 }] });
    const result = caveResult([caveRun, { ...caveRun, exposure: 0.52, effectiveCaution: 0.68,
      brokeCave: 0, brokeOpen: 1, passedOverCave: 1 }], true);
    runtime.failNext.collect_block = { status: "partial", error: result.status === "partial" ? result.error : "",
      result, effect: () => work.step!.abort() };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    assert.equal(run.result.status, "stopped");
    assert.ok(run.caves, "interrupted receipt survives the step abort");
    assert.deepEqual([run.caves.byChoice, run.caves.avoided, run.caves.expectedCount], [1, 1, 2]);
    assert.ok(Math.abs(run.caves.expectedSum - 0.32) < 1e-10);
    assert.equal(Object.isFrozen(run.caves), true);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    const journal = events.find((event) => event.kind === "step");
    assert.ok(journal?.kind === "step");
    assert.equal(journal.outcome, "interrupted");
    assert.equal(journal.caves, run.caves);
    const next = decision({ skill: "collect_block", block: "oak_log", count: 1 });
    const fresh = await clock.settle(runner.runChosenStep(work, next, before), 1_000);
    assert.equal(fresh.result.status, "done");
    assert.equal(Object.hasOwn(fresh, "caves"), false);
    await clock.settle(runner.recordStep(work, next, fresh, before), 1_000);
    assert.equal(Object.hasOwn(events.filter((event) => event.kind === "step")[1]!, "caves"), false);
    assert.equal(body.onAction, null);
    assert.equal(work.running, null);
    await clock.advance(301_000);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(events.filter((event) => event.kind === "step").length, 2);
  });
}

test("nested collect calls accumulate separate receipts before the journal handoff", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.simulateInventory = true;
  const { runner } = stepRunnerFor(runtime);
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  runtime.succeedNext.collect_block = { result: caveResult([caveRun]), effect: () => {
    runtime.addItem("oak_log", 1);
    runtime.succeedNext.collect_block = { result: caveResult([{ ...caveRun, exposure: 0.52, effectiveCaution: 0.68 }]),
      effect: () => runtime.addItem("birch_log", 1) };
  } };
  const chosen = decision({ skill: "get_items", items: [{ item: "oak_log", count: 1 }, { item: "birch_log", count: 1 }] });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(run.result.status, "done");
  assert.equal(run.caves?.expectedCount, 2);
  assert.equal(run.caves.byChoice, 2);
  assert.ok(Math.abs(run.caves.expectedSum - 0.32) < 1e-10);
});

test("a sealed callback cannot change its journal or contaminate a following step", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  const { runner, events } = stepRunnerFor(runtime);
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  // Retain the callback given to the real skill, to model a retired caller delivering late.
  const stepContext = runner["stepContext"].bind(runner);
  let late: ((result: unknown) => void) | undefined;
  runner["stepContext"] = (...args) => {
    const context = stepContext(...args);
    late ??= context.onCollectEvidence;
    return context;
  };
  runtime.succeedNext.collect_block = { result: caveResult([caveRun]) };
  const chosen = decision({ skill: "collect_block", block: "oak_log", count: 1 });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.ok(late, "the real skill received an evidence callback");
  const saved = structuredClone(run.caves);
  late(caveResult([caveRun]));
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  runtime.succeedEffects.collect_block = () => late!(caveResult([caveRun]));
  const fresh = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.deepEqual(run.caves, saved);
  assert.deepEqual(events.find((event) => event.kind === "step")?.caves, saved);
  assert.equal(Object.hasOwn(fresh, "caves"), false);
});

for (const missing of ["cancelled", "connection"] as const) {
  test(`a ${missing} collect without receipts stays unobserved in the journal`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const runtime = new FakeRuntime();
    const { runner, events } = stepRunnerFor(runtime);
    const work = newWork({ text: "gather wood", requester: null, purpose: null });
    if (missing === "cancelled") runtime.failNext.collect_block = { error: "cancelled without a receipt", effect: () => work.step!.abort() };
    if (missing === "connection") runtime.throwNext.collect_block = "connection lost";
    const chosen = decision({ skill: "collect_block", block: "oak_log", count: 1 });
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    assert.equal(run.result.status, missing === "cancelled" ? "stopped" : "failed");
    assert.equal(Object.hasOwn(run, "caves"), false);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    assert.equal(Object.hasOwn(events.find((event) => event.kind === "step")!, "caves"), false);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

/** A runner whose memory holds the small medieval house (door 0 64 0, facing north) as its home, with `inventory` carried; builds put each block into the fake world. */
function lightRunner(inventory: { name: string; count: number }[]) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -5.5 }, inventory };
  runtime.succeedEffects.build_structure = (input) => {
    for (const block of input.blocks as { x: number; y: number; z: number; block_name: string }[]) runtime.world.set(`${block.x},${block.y},${block.z}`, block.block_name);
  };
  const events: BrainEvent[] = [];
  const options: AgentOptions = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {}, journal: (event) => events.push(event) };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  const door = { x: 0, y: 64, z: 0 };
  memory.setHome({ name: "your home", door, facing: "north", dimension: "overworld", min: { x: -4, y: 62, z: -2 }, max: { x: 4, y: 69, z: 6 }, house: { size: "small", style: "medieval", door, facing: "north", materials: {} } });
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  return { runtime, runner, events, memory };
}

test("a light_zone step that placed a torch makes the home's light read again at the next goal call, not a minute later", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, memory } = lightRunner([{ name: "torch", count: 5 }]);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  assert.equal(memory.homeLight()?.interiorUncovered, 1, "the room is dark before the step");
  const work = newWork({ text: "light the home", requester: null, purpose: "caring" });
  const chosen = decision({ skill: "light_zone", zone: "interior" });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(run.result.status, "done");
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow() + 1);
  assert.equal(memory.homeLight()?.interiorUncovered, 0, "the torch placed 1 ms ago is read at once");
});

for (const outcome of ["done", "stopped"] as const) {
  test(`a light_zone step that placed torches journals what it found (${outcome}), with the persona's light block as the default`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { runtime, runner, events } = lightRunner([{ name: "torch", count: 5 }]);
    const work = newWork({ text: "light the home", requester: null, purpose: "caring" });
    // The torch is the persona's own setting: the step names no block.
    const chosen = decision({ skill: "light_zone", zone: "interior" });
    if (outcome === "stopped") runtime.failNext.build_structure = { error: "cancelled", effect: () => { runtime.world.set("-1,64,1", "torch"); work.step!.abort(); } };
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    assert.equal(run.result.status, outcome);
    const found = { zone: "interior", block: "torch", placed: [{ x: -1, y: 64, z: 1 }], left: 0 };
    assert.deepEqual(run.result.status === "done" || run.result.status === "stopped" ? run.result.light : undefined, found);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    const journal = events.find((event) => event.kind === "step");
    assert.ok(journal?.kind === "step");
    assert.deepEqual(journal.light, found);
    assert.equal(journal.activity, "caring");
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

// Plan 2026-12-11-l5-death-trips-a2 Task 4 ("order test"): the trip memory is written when a death ends the trip step, before the step record and the respawn menu.
const TRIP_PILE = { dimension: "overworld", position: { x: 50, y: 64, z: 0 }, observedAt: "2026-12-12T10:00:00Z", minutesAgo: 1, cause: null, worldTicksAgo: null, carried: [{ item: "stone", count: 4 }] as { item: string; count: number }[] | null };
const TRIP_END = "[RECOVERY_TRY_REPEATED] You tried this pile";

/** A runner over a bot that respawned at the origin with `TRIP_PILE` to recover and a real trip memory. */
function tripRunner() {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0, y: 64, z: 0 }, dimension: "overworld", inventory: [], lastDeath: TRIP_PILE, recentDeaths: [TRIP_PILE] };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const failedSteps = new FailedSteps();
  const runner = new StepRunner({ options, body, memory: new AgentMemory(options, body), facts: new GameFacts(runtime, options.log), failedSteps, soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  // Settles when the trip's body action is sent (the step is then running); `submit` is the fake's, wrapped to tell it.
  let started!: () => void;
  const actionStarted = new Promise<void>((resolve) => { started = resolve; });
  const submit = runtime.submit.bind(runtime);
  runtime.submit = async (...args) => {
    if (args[0] === "pick_up_items") started();
    return await submit(...args);
  };
  return { runtime, runner, failedSteps, actionStarted, work: newWork({ text: "get my things back", requester: null, purpose: null }), chosen: decision({ skill: "recover_items" }) };
}

test("a death on a pile trip: the trip is on record before the step record, the respawn menu hides it and the next try is refused with no action", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, failedSteps, actionStarted, work, chosen } = tripRunner();
  runtime.durations.pick_up_items = 100_000;
  const before = await runtime.status();
  const running = runner.runChosenStep(work, chosen, before);
  await clock.settle(actionStarted, 1_000);
  // The bot dies on the way with an empty bag: its own death leaves no pile, so the one to recover is still `TRIP_PILE`.
  runtime.die("Zombie");
  const second = { ...runtime.snapshot.lastDeath!, carried: [] };
  runtime.snapshot = { ...runtime.snapshot, lastDeath: second, recentDeaths: [second, TRIP_PILE] };
  const run = await clock.settle(running, 2_000);
  assert.match(run.died ?? "", /^you died during this step/u);
  const respawned = await runtime.status();
  assert.equal(failedSteps.pileTried(TRIP_PILE, respawned), true, "a menu built before the step record is written");
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(failedSteps.pileTried(TRIP_PILE, respawned), true, "a menu built after the step record");
  const next = await clock.settle(runner.runChosenStep(work, chosen, respawned), 1_000);
  assert.equal(next.result.status, "failed");
  assert.match(next.result.status === "failed" ? next.result.detail : "", /^\[RECOVERY_TRY_REPEATED\] .* it ended "died" 1 min ago\./u);
  assert.equal(runtime.submitted.filter((call) => call.tool === "pick_up_items").length, 1, "the refused try sent no action");
  await clock.settle(runner.recordStep(work, chosen, next, respawned), 1_000);
  assert.equal(failedSteps.pileTried(TRIP_PILE, respawned), true, "the record of a refused try does not lift the earlier trip");
  // The next action from the refused state: the step after the refusal runs and ends, through the runner.
  const eat = decision({ skill: "eat", food: "bread" });
  const meal = await clock.settle(runner.runChosenStep(work, eat, respawned), 1_000);
  assert.deepEqual(meal.result, { status: "done", detail: "ate bread" });
  await clock.settle(runner.recordStep(work, eat, meal, respawned), 1_000);
  assert.equal(work.steps.at(-1)?.outcome, "done");
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const [name, error, refused] of [
  ["RECOVERY_SITE_UNREACHABLE", "[RECOVERY_SITE_UNREACHABLE] No route to the death site.", true],
  ["DEATH_ITEMS_NOT_SEEN", "[DEATH_ITEMS_NOT_SEEN] No dropped item is seen within 16 blocks of your death.", false],
] as const) test(`a pile trip that ends ${name} ${refused ? "is refused" : "is tried"} again from here with the same bag`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, work, chosen } = tripRunner();
  runtime.failNext.pick_up_items = { error };
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  const again = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(again.result.status === "failed" && again.result.detail.startsWith(TRIP_END), refused);
  assert.equal(runtime.submitted.filter((call) => call.tool === "pick_up_items").length, refused ? 1 : 2);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

// A trip cut off by the agent or broken by an error ends with no route and no death: nothing stays on record.
for (const cut of ["an abort of the running step", "an action that throws"] as const) test(`a pile trip ended by ${cut} is tried again from here with the same bag`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, failedSteps, actionStarted, work, chosen } = tripRunner();
  const before = await runtime.status();
  let attempts = 0;
  if (cut === "an action that throws") {
    const submit = runtime.submit.bind(runtime);
    runtime.submit = async (...args) => {
      if (args[0] === "pick_up_items") { attempts += 1; throw new Error("the connection broke"); }
      return await submit(...args);
    };
  } else runtime.durations.pick_up_items = 100_000;
  const running = runner.runChosenStep(work, chosen, before);
  if (cut === "an abort of the running step") {
    await clock.settle(actionStarted, 1_000);
    work.step!.abort();
  }
  const first = await clock.settle(running, 2_000);
  assert.notEqual(first.result.status, "done");
  assert.equal(failedSteps.pileTried(TRIP_PILE, before), false, "the trip is no longer on record");
  runtime.durations.pick_up_items = 0;
  const again = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.equal(again.result.status === "failed" && again.result.detail.startsWith(TRIP_END), false);
  if (cut === "an action that throws") assert.equal(attempts, 2);
  else assert.equal(runtime.submitted.filter((call) => call.tool === "pick_up_items").length, 2);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a light_zone step refused before any read journals no light record", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const { runtime, runner, events } = lightRunner([{ name: "cobblestone", count: 5 }]);
  const work = newWork({ text: "light the home", requester: null, purpose: "caring" });
  const chosen = decision({ skill: "light_zone", zone: "interior" });
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  assert.deepEqual(run.result, { status: "failed", detail: "you carry no torch" });
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(Object.hasOwn(events.find((event) => event.kind === "step")!, "light"), false);
});

// A home at the bot's door, the house of home-light.test.ts (one grid point of light in its room): its light read is fresh from the first goal call.
function nearHome(): HomeRecord {
  const style = styleOrDefault("medieval");
  const door = { x: 0, y: 64, z: 0 };
  const { min, max } = houseBox(planTemplate(classicTemplate(style.id, "small")!, { door, facing: "north" }).batches.flat());
  return { name: "your home", door, facing: "north", dimension: "overworld", min, max, house: { size: "small", style: style.id, door, facing: "north", materials: {} } };
}

/** One step run with the home's light read taken at the bot's place (the room unlit); the detail the model reads. */
async function lightNeedDetail(home: HomeRecord, objective: string, step: Step, inventory: { name: string; count: number }[], full: boolean): Promise<string> {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, dimension: "overworld", position: { x: 0.5, y: 64, z: -4.5 }, inventory: inventory.map((stack) => ({ ...stack, families: vanillaItemFamilies(stack.name) })) };
  if (full) runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.setHome(home);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: objective, requester: null, purpose: null });
  const chosen = decision(step);
  const before = await runtime.status();
  const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
  await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
  assert.equal(work.steps.at(-1)?.outcome, "failed");
  return work.steps.at(-1)!.detail;
}

const LIVE_TORCHES = [{ name: "oak_log", count: 51 }, { name: "torch", count: 24 }, { name: "stick", count: 22 }];

test("a full inventory with an unlit home room names no torch: the light need keeps them (plan 2026-12-11-l6-light-at-home-a1 Task 11, the FULL_INVENTORY path)", async () => {
  const detail = await lightNeedDetail(nearHome(),"mine stone", { skill: "collect_block", block: "stone", count: 5 }, LIVE_TORCHES, true);
  assert.match(detail, /nothing you are doing needs 51 oak_log \(1 slot\), 22 stick \(1 slot\)/u);
  assert.doesNotMatch(detail, /torch/u);
});

test("the drop refusal of the named dirt names no torch while the light need stands (plan 2026-12-11-l6-light-at-home-a1 Task 11, the drop_item path)", async () => {
  const dirt = [{ name: "dirt", count: 242 }, ...LIVE_TORCHES];
  const detail = await lightNeedDetail(nearHome(),"Replace the dirt walls", { skill: "drop_item", items: [{ item: "dirt", count: 242 }] }, dirt, false);
  assert.match(detail, /kept all 242 dirt: your current work needs them/u);
  assert.doesNotMatch(detail, /torch/u);
});

test("controls: with no fresh light read (home 140 blocks away) the torches are listed as junk, as before", async () => {
  const detail = await lightNeedDetail(HOME_AT_140,"mine stone", { skill: "collect_block", block: "stone", count: 5 }, LIVE_TORCHES, true);
  assert.match(detail, /24 torch \(1 slot\)/u);
});

// Review 2026-12-12 storage F1: a home whose floor has no free cell for the carried chest, its own chest full.
test("after a store_items ended with no free cell, the next full inventory gives the drop advice with the reason, and the drop runs and frees the slot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const door = { x: 0, y: 64, z: 0 };
  const { min, max } = houseBox(planTemplate(classicTemplate(undefined, "small")!, { door, facing: "south" }).batches.flat());
  const home: HomeRecord = { name: "your home", door, facing: "south", dimension: "overworld", min, max, house: { size: "small", style: styleOrDefault(undefined).id, door, facing: "south", materials: {}, dimension: "overworld" } };
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, chestItem: "chest", inventory: [{ name: "granite", count: 64 }, { name: "chest", count: 1, families: vanillaItemFamilies("chest") }] };
  runtime.containers = [{ x: -1, y: 64, z: -1, blockName: "chest", slotCount: 27, usedSlots: 27 }];
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) runtime.world.set(`${x},64,${z}`, "white_bed");
  const options = { runtime, persona: testPersona(), mind: scriptedMind().mind, otherAgents: { names: () => [] }, log: () => {} };
  const body = new Body(runtime, () => {}, INSTANT_TYPING);
  const memory = new AgentMemory(options, body);
  memory.setHome(home);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  const runner = new StepRunner({ options, body, memory, facts: new GameFacts(runtime, options.log), failedSteps: new FailedSteps(), soil: new TillFacts(), lastHeard: new Map(), progress: () => {}, journalState: () => {}, runSignal: () => new AbortController().signal, neededWork: (work) => work, ...TRADE_STEP_HOOKS });
  const work = newWork({ text: "mine stone", requester: null, purpose: null });
  const play = async (step: Step) => {
    const chosen = decision(step);
    const before = await runtime.status();
    const run = await clock.settle(runner.runChosenStep(work, chosen, before), 1_000);
    await clock.settle(runner.recordStep(work, chosen, run, before), 1_000);
    return { run, record: work.steps.at(-1)! };
  };
  const full = async () => {
    runtime.failNext.collect_block = { error: "[INVENTORY_FULL] no free inventory slot" };
    return (await play({ skill: "collect_block", block: "stone", count: 5 })).record.detail;
  };
  assert.match(await full(), /keep them at home first with one store_items step/u, "the first full inventory offers store_items: the carried chest is room");
  const stored = await play({ skill: "store_items", items: [{ item: "granite" }] });
  assert.equal(stored.record.outcome, "failed");
  assert.match(stored.record.detail, /^no free cell in your home to put the chest on/u);
  const detail = await full();
  assert.match(detail, /drop them all in one drop_item step.*; your home has no free cell for the chest you carry: empty a chest there/u, "its sentence is asserted whole in inventory-room.test.ts");
  assert.doesNotMatch(detail, /store_items/u);
  // The next action from the kept refusal: the drop runs, buries the granite and frees the slot.
  runtime.dropOutcomes.push({ status: "succeeded", error: null, dropped: [{ item: "granite", dropped: 64 }], effect: () => runtime.addItem("granite", -64) });
  runtime.submitted.length = 0;
  const dropped = await play({ skill: "drop_item", items: [{ item: "granite" }] });
  assert.equal(dropped.record.outcome, "done", dropped.record.detail);
  assert.deepEqual(runtime.submitted.map((call) => call.tool), ["drop_item"], "no walk home, no deposit");
  assert.equal((await runtime.status()).inventory.some((stack) => stack.name === "granite"), false);
  // Thirty minutes on, the home is offered again.
  await clock.advance(30 * 60_000, 60_000);
  await memory.refreshHome(runtime, runtime.snapshot, monotonicNow());
  runtime.addItem("granite", 64);
  assert.match(await full(), /keep them at home first with one store_items step/u, "after 30 minutes the carried chest is room again");
});
