// A player standing in a cell of a build: the model is told they must step out, and the order's narration says so.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { stepSchema, type Step } from "../actions.ts";
import type { StepRecord } from "../mind.ts";
import { runStep, type SkillContext, type SkillResult, type UnfinishedHouse } from "../skills.ts";
import { loopVerdict } from "../step-loop-rules.ts";
import { billOfMaterials } from "../building/blueprint.ts";
import { planTemplate } from "../building/plan.ts";
import { templateFor } from "../building/templates.ts";
import type { NearbyPlayer, Position } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { builds, contextFor, refusedBuild } from "./skill-fixtures.test.ts";

// The wall fixture of build-wall.test.ts; the refused cell is the live one (wall12), which the audit names whatever the site.
const WALL: Step = { skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" };
const RESUMES = '{"skill":"build","structure":"wall","template":"stone-wall","x":10,"y":64,"z":3,"facing":"east","for":"Steve"} resumes it';
const STOPPED = "a stone wall stopped at part 2/5: [BUILD_INCOMPLETE] 1 cell still wrong: 1 were refused.";
const WAIT_FOR_TESTER = '{"skill":"wait","seconds":30,"for":"Tester"}';
const THEN = `no step moves a player: they must step out themselves; send ${WAIT_FOR_TESTER} until they have left it, then the same step again`;
const IN_CELL = `; Tester stands in a cell of it (6 69 -14): ${THEN}`;
const FACT = "Tester stands in a cell of a stone wall at 6 69 -14: it cannot be placed until they step out";

const CELL = { x: 6, y: 69, z: -14 };
const ENTITY_REFUSAL = { ...CELL, detail: "Placement cell (6, 69, -14) overlaps player Tester at (6.46, 69, -13.49): ask Tester to step out.", cause: "entity" };

const tester = (position: Position | null = { x: 6.46, y: 69, z: -13.49 }): NearbyPlayer => ({ username: "Tester", position });

const detailOf = (result: SkillResult) => (result.status === "stopped" ? "stopped" : result.detail);

type Fact = { readonly fact: string; readonly now: boolean | undefined };

interface Site {
  readonly runtime: FakeRuntime;
  readonly building: { unfinished: UnfinishedHouse | null };
  readonly facts: Fact[];
  readonly context: SkillContext;
  /** Only the facts that name a player in a cell: the build's own progress facts are left out. */
  readonly occupied: () => Fact[];
}

/** A build for Steve with `players` in the status; the progress facts it reports are kept. */
function siteWith(inventory: FakeRuntime["snapshot"]["inventory"], players: readonly NearbyPlayer[]): Site {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory, players };
  const building: { unfinished: UnfinishedHouse | null } = { unfinished: null };
  const facts: Fact[] = [];
  const context = contextFor(runtime, { building, requester: "Steve", progress: (fact: string, how?: { readonly now?: boolean }) => facts.push({ fact, now: how?.now }) });
  return { runtime, building, facts, context, occupied: () => facts.filter((entry) => entry.fact.includes("stands in a cell")) };
}

const wallSite = (players: readonly NearbyPlayer[] = [tester()]) => siteWith([{ name: "cobblestone", count: 41 }], players);

/** The second `build_structure` call of the next step (part 2) is refused with `cells`; `before` runs as it is sent. */
function refuseSecondCall(runtime: FakeRuntime, cells: Parameters<typeof refusedBuild>[0], before: () => void = () => {}): void {
  const submit = runtime.submit.bind(runtime);
  const sent = builds(runtime).length;
  runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(runtime).length === sent + 1) {
      before();
      runtime.failNext.build_structure = refusedBuild(cells);
      runtime.submit = submit;
    }
    return submit(tool, input, ...rest);
  };
}

test("a player standing in a refused cell is named to the model and narrated at once", async () => {
  const site = wallSite();
  refuseSecondCall(site.runtime, [ENTITY_REFUSAL]);
  const result = await runStep(WALL, site.context);
  assert.deepEqual(site.occupied(), [{ fact: FACT, now: true }]);
  assert.equal(result.status, "failed");
  assert.equal(detailOf(result), `${STOPPED}${IN_CELL}; ${RESUMES}`);
});

test("the same refusal with the player gone, or its position not loaded, names nobody: the detail is the plain one", async () => {
  for (const players of [[], [tester(null)]]) {
    const site = wallSite(players);
    refuseSecondCall(site.runtime, [ENTITY_REFUSAL]);
    const result = await runStep(WALL, site.context);
    assert.deepEqual(site.occupied(), []);
    assert.equal(detailOf(result), `${STOPPED}; ${RESUMES}`);
  }
});

test("a house's refused cell with a player in it says the same words, naming the house", async () => {
  const door = { x: 0, y: 64, z: 2 };
  const template = templateFor("rustic-small")!;
  const bill = billOfMaterials(planTemplate(template, { door, facing: "south" }).cells).map(({ item, count }) => ({ name: item, count }));
  const site = siteWith([...bill, { name: "oak_sign", count: 1 }], []);
  let cell: Position | undefined;
  const submit = site.runtime.submit.bind(site.runtime);
  site.runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(site.runtime).length === 1) {
      const first = (input as { blocks: Position[] }).blocks[0]!;
      cell = { x: first.x, y: first.y, z: first.z };
      site.runtime.snapshot = { ...site.runtime.snapshot, players: [tester({ x: first.x + 0.5, y: first.y, z: first.z + 0.5 })] };
      site.runtime.failNext.build_structure = refusedBuild([{ ...cell, detail: "overlaps player Tester", cause: "entity" }]);
    }
    return submit(tool, input, ...rest);
  };
  const result = await runStep({ skill: "build", template: "rustic-small", structure: "house", ...door, facing: "south" }, site.context);
  const at = `${cell!.x} ${cell!.y} ${cell!.z}`;
  assert.deepEqual(site.occupied(), [{ fact: `Tester stands in a cell of a small rustic house at ${at}: it cannot be placed until they step out`, now: true }]);
  assert.match(detailOf(result), /^a small rustic house stopped at part 2\//u);
  assert.ok(detailOf(result).includes(`; Tester stands in a cell of it (${at}): ${THEN}; `), detailOf(result));
});

/** The wall's part 2 refused for Tester, who stands in the middle of its first cell; `cell` is that cell. */
async function refusedInAPlannedCell(): Promise<{ readonly site: Site; readonly cell: Position; readonly detail: string }> {
  const site = wallSite([]);
  let cell: Position | undefined;
  const submit = site.runtime.submit.bind(site.runtime);
  site.runtime.submit = async (tool, input, ...rest) => {
    if (tool === "build_structure" && builds(site.runtime).length === 1) {
      const { x, y, z } = (input as { blocks: Position[] }).blocks[0]!;
      cell = { x, y, z };
      site.runtime.snapshot = { ...site.runtime.snapshot, players: [tester({ x: x + 0.5, y, z: z + 0.5 })] };
      site.runtime.failNext.build_structure = refusedBuild([{ ...cell, detail: "overlaps player Tester", cause: "entity" }]);
      site.runtime.submit = submit;
    }
    return submit(tool, input, ...rest);
  };
  const result = await runStep(WALL, site.context);
  assert.equal(result.status, "failed", detailOf(result));
  return { site, cell: cell!, detail: detailOf(result) };
}

/** Runs the wait step the refusal's text names, moving the players to `players` once it is under way. */
async function runNamedWait(site: Site, detail: string, players: readonly NearbyPlayer[]): Promise<SkillResult> {
  const named = stepSchema.parse(JSON.parse(/\{"skill":"wait"[^}]*\}/u.exec(detail)?.[0] ?? "null"));
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const waiting = runStep(named, site.context);
  await flush();
  site.runtime.snapshot = { ...site.runtime.snapshot, players };
  return await clock.settle(waiting, 2_000);
}

test("the wait the refusal names ends when the player has left, and the same build then places the cell", async () => {
  const { site, cell, detail } = await refusedInAPlannedCell();
  // The wall runs along z: 3 blocks along x is clear of it.
  const waited = await runNamedWait(site, detail, [tester({ x: cell.x + 3.5, y: cell.y, z: cell.z + 0.5 })]);
  assert.equal(waited.status, "done", detailOf(waited));
  const sent = builds(site.runtime).length;
  const second = await runStep(WALL, site.context);
  assert.equal(second.status, "done", detailOf(second));
  const placed = builds(site.runtime).slice(sent).flatMap((call) => call.blocks);
  assert.ok(placed.some((block) => block.x === cell.x && block.y === cell.y && block.z === cell.z), JSON.stringify(cell));
});

test("a player who steps one block along the wall ends the wait, and the build sent again is refused naming the new cell", async () => {
  const { site, cell, detail } = await refusedInAPlannedCell();
  // The wall facing east runs south: one block along it is z + 1.
  const next = { x: cell.x, y: cell.y, z: cell.z + 1 };
  const there = tester({ x: next.x + 0.5, y: next.y, z: next.z + 0.5 });
  const waited = await runNamedWait(site, detail, [there]);
  assert.deepEqual(waited, { status: "done", detail: `waited 1 s: Tester moved 1.0 blocks (now at ${next.x} ${next.y} ${next.z})`, sendAgain: true });
  site.runtime.failNext.build_structure = refusedBuild([{ ...next, detail: "overlaps player Tester", cause: "entity" }]);
  const second = await runStep(WALL, site.context);
  assert.ok(detailOf(second).includes(`; Tester stands in a cell of it (${next.x} ${next.y} ${next.z}): ${THEN}`), detailOf(second));
});

test("every player in a refused cell is named, each with the first cell they stand in", async () => {
  const second: NearbyPlayer = { username: "Brea", position: { x: 6.5, y: 69, z: -9.5 } };
  const site = wallSite([tester(), second]);
  refuseSecondCall(site.runtime, [ENTITY_REFUSAL, { x: 6, y: 69, z: -10, detail: "overlaps player Brea", cause: "entity" }]);
  const result = await runStep(WALL, site.context);
  assert.deepEqual(site.occupied().map((entry) => entry.fact), [FACT, "Brea stands in a cell of a stone wall at 6 69 -10: it cannot be placed until they step out"]);
  assert.match(detailOf(result), /Tester stands in a cell of it \(6 69 -14\).*; Brea stands in a cell of it \(6 69 -10\)/u);
});

test("the body box that meets the cell names the player, one that does not does not", async () => {
  // The cell x 6 to 7: the box is the feet +/- 0.3, so 7.29 (6.99 to 7.59) meets it and 7.31 (7.01 to 7.61) does not.
  // Likewise below: 1.8 tall, feet at y 67.21 reach 69.01, at 67.19 only 68.99.
  const cases = [
    { position: { x: 7.29, y: 69, z: -13.49 }, named: true },
    { position: { x: 7.31, y: 69, z: -13.49 }, named: false },
    { position: { x: 6.46, y: 69, z: -12.71 }, named: true },
    { position: { x: 6.46, y: 69, z: -12.69 }, named: false },
    { position: { x: 6.46, y: 67.21, z: -13.49 }, named: true },
    { position: { x: 6.46, y: 67.19, z: -13.49 }, named: false },
    { position: { x: 6.46, y: 69.99, z: -13.49 }, named: true },
    { position: { x: 6.46, y: 70, z: -13.49 }, named: false },
  ];
  for (const { position, named } of cases) {
    const site = wallSite([tester(position)]);
    refuseSecondCall(site.runtime, [ENTITY_REFUSAL]);
    await runStep(WALL, site.context);
    assert.equal(site.occupied().length, named ? 1 : 0, JSON.stringify(position));
  }
});

test("once the player has left, the same step builds on: an entity cell is no reason to give the site up", async () => {
  const site = wallSite();
  refuseSecondCall(site.runtime, [ENTITY_REFUSAL]);
  await runStep(WALL, site.context);
  assert.equal(site.building.unfinished?.refused, undefined);
  site.runtime.snapshot = { ...site.runtime.snapshot, players: [] };
  const second = await runStep(WALL, site.context);
  assert.equal(second.status, "done", detailOf(second));
});

test("with the player still there the same step fails the same way, and the third identical failure ends the order", async () => {
  const site = wallSite();
  const records: StepRecord[] = [];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    site.runtime.failNext.build_structure = refusedBuild([ENTITY_REFUSAL]);
    const result = await runStep(WALL, site.context);
    records.push({ step: "build stone-wall", outcome: "failed", detail: detailOf(result) });
  }
  // The first send started the record, so its resume step still names the player it is for; the resumed ones read it from the record.
  assert.equal(records[0]!.detail.replace(',"for":"Steve"', ""), records[1]!.detail);
  assert.deepEqual(records.slice(1).map((record) => record.detail), [records[1]!.detail, records[1]!.detail, records[1]!.detail], "the record is unchanged, so is the failure");
  assert.match(records[1]!.detail, /Tester stands in a cell of it/u);
  const verdictAfter = (sends: number) => loopVerdict({ steps: records.slice(0, sends), carried: records.slice(0, sends).map(() => "cobblestone:41"), failing: { skill: "", count: 0 } }, records[sends - 1]!, "build", { maxSameStepInARow: 3, maxSkillFailuresInARow: 6 });
  assert.equal(verdictAfter(3), null);
  assert.match(verdictAfter(4) ?? "", /failed the same way 3 times/u);
});

test("a status that cannot be read in the failure path leaves the plain detail and the record", async () => {
  const site = wallSite();
  const status = site.runtime.status.bind(site.runtime);
  refuseSecondCall(site.runtime, [ENTITY_REFUSAL], () => { site.runtime.status = async () => { throw new Error("[RUNTIME_UNRESPONSIVE] no heartbeat"); }; });
  const result = await runStep(WALL, site.context);
  site.runtime.status = status;
  assert.deepEqual(site.occupied(), []);
  assert.equal(detailOf(result), `${STOPPED}; ${RESUMES}`);
  assert.deepEqual({ part: site.building.unfinished?.part, refused: site.building.unfinished?.refused }, { part: 1, refused: undefined });
});

test("an order stopped while the status is read ends stopped, with nothing told, and keeps the record", async () => {
  const site = wallSite();
  const controller = new AbortController();
  const status = site.runtime.status.bind(site.runtime);
  refuseSecondCall(site.runtime, [ENTITY_REFUSAL], () => { site.runtime.status = async () => { controller.abort(); return status(); }; });
  const result = await runStep(WALL, { ...site.context, signal: controller.signal });
  assert.deepEqual(result, { status: "stopped" });
  assert.deepEqual(site.occupied(), []);
  assert.equal(site.building.unfinished?.part, 1);
});

test("a site given up for a repeated policy refusal says nothing of the player: there is no step to send again", async () => {
  const site = wallSite();
  const policy = { x: 6, y: 69, z: -12, detail: "movement policy prohibits breaking this block", cause: "policy" };
  site.runtime.failNext.build_structure = refusedBuild([policy]);
  await runStep(WALL, site.context);
  site.facts.length = 0;
  site.runtime.failNext.build_structure = refusedBuild([policy, ENTITY_REFUSAL]);
  const result = await runStep(WALL, site.context);
  assert.match(detailOf(result), /build somewhere else/u);
  assert.doesNotMatch(detailOf(result), /stands in a cell/u);
  assert.deepEqual(site.occupied(), []);
});
