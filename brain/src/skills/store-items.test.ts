// Tests of store_items: the walk home, the deposits into the home's chests, and the container it places when none has room (plan 2026-12-11-l6-storage-stock Task 2).
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { planTemplate } from "../building/plan.ts";
import { classicTemplate } from "../building/templates.ts";
import type { HomeRecord } from "../mind.ts";
import type { CarriedStack, ForegroundState, ForegroundTool, KnownContainer, Position } from "../runtime-client.ts";
import { runStep, type SkillResult } from "../skills.ts";
import { FakeRuntime, vanillaItemFamilies } from "../testing.ts";
import { houseBox } from "../building/house-site.ts";
import { contextFor } from "./skill-fixtures.test.ts";
import { CHEST_PLACE_TRIES } from "./store-items.ts";

const DOOR: Position = { x: 0, y: 64, z: 0 };
/** The small house at door (0, 64, 0) facing south: its interior runs x -1..1, z -1..-3 (the cell (0, -1) is the one in front of the door). */
function homeIn(dimension: string): HomeRecord {
  const template = classicTemplate(undefined, "small")!; // the default style's small house
  const { min, max } = houseBox(planTemplate(template, { door: DOOR, facing: "south" }).batches.flat());
  return { name: "your home", door: DOOR, facing: "south", dimension, min, max, house: { size: "small", style: template.classic!.style, door: DOOR, facing: "south", materials: {}, dimension } };
}
const HOME = homeIn("overworld");

/** The first three spots `chestSpots` gives in this house as each earlier one is tried (farthest from the door first, then none beside a tried one). */
const SPOTS: readonly Position[] = [{ x: -1, y: 64, z: -3 }, { x: 1, y: 64, z: -3 }, { x: 0, y: 64, z: -2 }];

const chestAt = (x: number, z: number, slots: Pick<KnownContainer, "slotCount" | "usedSlots"> = { slotCount: 27, usedSlots: 3 }): KnownContainer => ({ x, y: 64, z, blockName: "chest", ...slots });
const COBBLE = (count: number): CarriedStack => ({ name: "cobblestone", count });
const CHEST_STACK: CarriedStack = { name: "chest", count: 1, families: vanillaItemFamilies("chest") };
const STONE_PICKAXE: CarriedStack = { name: "stone_pickaxe", count: 1 };

/** Every deposit moves its items whole, as the game does, and a placed container stands in the world and leaves the inventory. */
function playTheGame(runtime: FakeRuntime): void {
  runtime.succeedEffects.use_container = (input) => {
    for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) runtime.addItem(item, -count);
  };
  runtime.succeedEffects.place_block = (input) => {
    runtime.addItem(String(input.block_name), -1);
    runtime.containers.push({ x: Number(input.x), y: Number(input.y), z: Number(input.z), blockName: String(input.block_name), slotCount: null, usedSlots: 0 });
  };
}

function homeRuntime(inventory: CarriedStack[], containers: KnownContainer[] = [chestAt(-1, -1)], chestItem: string | null = "chest"): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory, chestItem };
  runtime.containers = containers;
  playTheGame(runtime);
  return runtime;
}

/** The next calls of `tool` settle failed, one error each in turn: the old one-shot `failNext` re-armed from its own effect. */
function failInTurn(runtime: FakeRuntime, tool: ForegroundTool, errors: readonly string[], status: "failed" | "partial" = "failed", effect?: () => void): void {
  let index = 0;
  const arm = (): void => {
    const error = errors[index++];
    if (error !== undefined) runtime.failNext[tool] = { error, status, effect: () => { effect?.(); arm(); } };
  };
  arm();
}

async function store(runtime: FakeRuntime, items: unknown[], options: { home?: HomeRecord | null; signal?: AbortSignal } = {}): Promise<SkillResult> {
  const step = stepSchema.parse({ skill: "store_items", items });
  const home = options.home === undefined ? HOME : options.home;
  return runStep(step, contextFor(runtime, { self: "Ayla", home: () => home, ...(options.signal !== undefined && { signal: options.signal }) }));
}

const tools = (runtime: FakeRuntime) => runtime.submitted.map((call) => call.tool);
const detailOf = (result: SkillResult) => (result.status === "stopped" ? "" : result.detail);
const calls = (runtime: FakeRuntime, tool: ForegroundTool) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
const target = (x: number, z: number) => ({ x, y: 64, z });
const DEPOSIT = { operation: "deposit" };

test("a bot with no home, or whose home is in another dimension, is refused before any action", async () => {
  const text = "you have no home: build your own house or set_home first (drop_item buries instead)";
  for (const home of [null, homeIn("the_nether")]) {
    const runtime = homeRuntime([COBBLE(64)]);
    assert.deepEqual(await store(runtime, [{ item: "cobblestone" }], { home }), { status: "failed", detail: text });
    assert.deepEqual(runtime.submitted, [], "no walk, no deposit");
  }
});

test("the last pickaxe is kept and the rest goes into the home chest: one walk, one deposit of the stone only", async () => {
  const runtime = homeRuntime([STONE_PICKAXE, COBBLE(64)], [chestAt(1, -2)]);
  const result = await store(runtime, [{ item: "stone_pickaxe" }, { item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(tools(runtime), ["navigate", "use_container"]);
  assert.deepEqual(calls(runtime, "navigate"), [{ x: 0, y: 64, z: 0, range: 1 }]);
  assert.deepEqual(calls(runtime, "use_container"), [{ ...DEPOSIT, ...target(1, -2), items: [{ item_name: "cobblestone", count: 64 }] }]);
  assert.match(detailOf(result), /^stored 64 cobblestone in your home chest at 1 64 -2/u);
  assert.match(detailOf(result), /kept 1 stone_pickaxe/u);
});

/** The fake, recording what each `knownContainers` question asked. */
class AskedContainers extends FakeRuntime {
  readonly asked: { near: Position; within: number }[] = [];
  override async knownContainers(owner: string, near: Position, within: number, dimension: string): Promise<readonly KnownContainer[]> {
    this.asked.push({ near, within });
    return super.knownContainers(owner, near, within, dimension);
  }
}

test("a full chest and a chest outside the box are passed over: the deposit goes to the one inside with room", async () => {
  const runtime = new AskedContainers();
  runtime.snapshot = { ...runtime.snapshot, inventory: [COBBLE(64)] };
  runtime.containers = [chestAt(-1, -1, { slotCount: 27, usedSlots: 27 }), chestAt(1, -3), chestAt(0, 3)];
  playTheGame(runtime);
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(calls(runtime, "use_container").map((call) => [call.x, call.z]), [[1, -3]]);
  assert.deepEqual(runtime.asked, [{ near: DOOR, within: 16 }], "the home's chests are read around its door, 16 blocks");
  assert.deepEqual(runtime.containerQueries.map((query) => query.owner), ["Ayla"]);
});

test("a count never takes more than is carried, and a smaller one moves exactly that", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "dirt", count: 30 }]);
  await store(runtime, [{ item: "cobblestone", count: 100 }, { item: "dirt", count: 10 }]);
  assert.deepEqual(calls(runtime, "use_container")[0]?.items, [{ item_name: "cobblestone", count: 64 }, { item_name: "dirt", count: 10 }]);
});

test("with no chest inside, a carried container is placed at the first spot, whatever it is called, and filled", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }], []);
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(tools(runtime), ["navigate", "place_block", "use_container"]);
  assert.deepEqual(calls(runtime, "place_block"), [{ block_name: "barrel", ...SPOTS[0] }]);
  assert.deepEqual(calls(runtime, "use_container")[0], { ...DEPOSIT, ...SPOTS[0], items: [{ item_name: "cobblestone", count: 64 }] });
  assert.match(detailOf(result), /^stored 64 cobblestone in your home chest at -1 64 -3; placed it there/u);
});

test(`a refused spot is left and the next one tried, none beside a tried one: after ${CHEST_PLACE_TRIES - 1} refusals the spot is placed and filled, after ${CHEST_PLACE_TRIES} the step ends with the last error, no further try, no deposit`, async () => {
  const refusal = (tryNumber: number) => `[PLACE_TARGET_OCCUPIED] The target cell contains player, which this action will not remove (try ${tryNumber}).`;
  for (const refusals of [CHEST_PLACE_TRIES - 1, CHEST_PLACE_TRIES]) {
    const runtime = homeRuntime([COBBLE(64), CHEST_STACK], []);
    failInTurn(runtime, "place_block", Array.from({ length: refusals }, (_, index) => refusal(index + 1)));
    const result = await store(runtime, [{ item: "cobblestone" }]);
    assert.deepEqual(calls(runtime, "place_block").map((call) => [call.x, call.z]), SPOTS.map((spot) => [spot.x, spot.z]), `${refusals} refusals: spots 0, 1, 2 in order`);
    if (refusals < CHEST_PLACE_TRIES) {
      assert.equal(result.status, "done");
      assert.deepEqual(calls(runtime, "use_container").map((call) => [call.x, call.z]), [[SPOTS[2]!.x, SPOTS[2]!.z]]);
    } else {
      assert.equal(result.status, "failed");
      assert.match(detailOf(result), /\(try 3\)/u);
      assert.equal(calls(runtime, "use_container").length, 0);
    }
  }
});

test("no usable chest and no container: refused before any walk, with the chest item the game data names", async () => {
  for (const [containers, chestItem, text] of [
    [[], "chest", "no chest in your home has room and you carry none: get_items chest makes one"],
    [[chestAt(-1, -1, { slotCount: 27, usedSlots: 27 })], "chest", "no chest in your home has room and you carry none: get_items chest makes one"],
    [[chestAt(6, 0)], "chest", "no chest in your home has room and you carry none: get_items chest makes one"],
    [[], "barrel", "no chest in your home has room and you carry none: get_items barrel makes one"],
    [[], null, "no chest in your home has room and you carry none"],
  ] as const) {
    const runtime = homeRuntime([COBBLE(64)], [...containers], chestItem);
    assert.deepEqual(await store(runtime, [{ item: "cobblestone" }]), { status: "failed", detail: text });
    assert.deepEqual(runtime.submitted, [], "no walk, no place");
  }
});

// Red on the old code: it read the family container, so a carried hopper counted as a container to place (D3.6).
test("a carried hopper is no container: with only a hopper and no chest in the home, refused before any walk, with the chest text", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "hopper", count: 1, families: vanillaItemFamilies("hopper") }], []);
  assert.deepEqual(await store(runtime, [{ item: "cobblestone" }]), { status: "failed", detail: "no chest in your home has room and you carry none: get_items chest makes one" });
  assert.deepEqual(runtime.submitted, [], "no walk, no place");
});

// Red on the old code: the family container held the dropper and the dispenser, so either one counted as a container to place (D3.6).
test("a carried dropper or dispenser is no container either: with no chest in the home, refused before any walk", async () => {
  for (const name of ["dropper", "dispenser"]) {
    const runtime = homeRuntime([COBBLE(64), { name, count: 1, families: vanillaItemFamilies(name) }], []);
    assert.deepEqual(await store(runtime, [{ item: "cobblestone" }]), { status: "failed", detail: "no chest in your home has room and you carry none: get_items chest makes one" }, name);
    assert.deepEqual(runtime.submitted, [], "no walk, no place");
  }
});

// Red on the old code: the first container carried was the hopper, so the hopper was placed (D3.6: only a storage container is placed).
test("a hopper and a barrel carried, no chest in the home: the barrel is placed, never the hopper", async () => {
  const runtime = homeRuntime([COBBLE(64), { name: "hopper", count: 1, families: vanillaItemFamilies("hopper") }, { name: "barrel", count: 1, families: vanillaItemFamilies("barrel") }], []);
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "done");
  assert.deepEqual(calls(runtime, "place_block"), [{ block_name: "barrel", ...SPOTS[0] }]);
});

test("a chest that takes only part: the rest goes to the next chest, else into a placed container, else it is named as still carried", async () => {
  const half = (runtime: FakeRuntime) => failInTurn(runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 64/128."], "partial", () => runtime.addItem("cobblestone", -64));
  const next = homeRuntime([COBBLE(128)], [chestAt(-1, -1), chestAt(1, -3)]);
  half(next);
  const second = await store(next, [{ item: "cobblestone" }]);
  assert.deepEqual(calls(next, "use_container").map((call) => [call.x, call.z, (call.items as { count: number }[])[0]?.count]), [[-1, -1, 128], [1, -3, 64]], "nearest the door first, then the rest");
  assert.match(detailOf(second), /^stored 128 cobblestone in your home chests at -1 64 -1, 1 64 -3/u);

  const placed = homeRuntime([COBBLE(128), CHEST_STACK], [chestAt(-1, -1)]);
  half(placed);
  const third = await store(placed, [{ item: "cobblestone" }]);
  assert.deepEqual(tools(placed), ["navigate", "use_container", "place_block", "use_container"]);
  assert.match(detailOf(third), /^stored 128 cobblestone in your home chests at -1 64 -1, -1 64 -3; placed it there/u);

  const alone = homeRuntime([COBBLE(128)], [chestAt(-1, -1)]);
  half(alone);
  const last = await store(alone, [{ item: "cobblestone" }]);
  assert.equal(last.status, "done");
  assert.match(detailOf(last), /^stored 64 cobblestone in your home chest at -1 64 -1/u);
  assert.match(detailOf(last), /; still carrying 64 cobblestone/u);
});

test("deposits failing at every chest with nothing moved end the step with the last chest's error", async () => {
  const runtime = homeRuntime([COBBLE(64)], [chestAt(-1, -1), chestAt(1, -3)]);
  failInTurn(runtime, "use_container", ["[CONTAINER_TRANSFER_FAILED] Could not deposit: chest A", "[CONTAINER_TRANSFER_FAILED] Could not deposit: chest B"]);
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /\[CONTAINER_TRANSFER_FAILED\] Could not deposit: chest B/u);
  assert.equal(calls(runtime, "use_container").length, 2);
});

test("a failing walk home ends the step with its error and deposits nothing", async () => {
  const runtime = homeRuntime([COBBLE(64)]);
  runtime.failNext.navigate = { error: "[NAVIGATION_STOPPED] Pathfinder stopped: no path to the door." };
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /\[NAVIGATION_STOPPED\] Pathfinder stopped: no path to the door\./u);
  assert.deepEqual(tools(runtime), ["navigate"]);
});

test("a floor with no free cell refuses the placing and says what to do, and a stored part is still named", async () => {
  const runtime = homeRuntime([COBBLE(64), CHEST_STACK], []);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) runtime.world.set(`${x},64,${z}`, "white_bed");
  const result = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(result.status, "failed");
  assert.match(detailOf(result), /no free cell in your home to put the chest on/u);
  assert.deepEqual(tools(runtime), ["navigate"], "no place_block was sent at a cell the world read shows taken");
});

test("a floor with no free cell says so in a field of the result, not only in its text; every other failure leaves the field out (review 2026-12-12 storage F1)", async () => {
  const noCell = homeRuntime([COBBLE(64), CHEST_STACK], []);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) noCell.world.set(`${x},64,${z}`, "white_bed");
  assert.deepEqual(await store(noCell, [{ item: "cobblestone" }]), { status: "failed", detail: "no free cell in your home to put the chest on: clear a floor cell (it and the cell above must be empty) or build a bigger house; still carrying 64 cobblestone", noFreeCell: true });
  // A refusal of the game at a free cell is another failure: the home has room for the chest, so nothing is kept.
  const refused = homeRuntime([COBBLE(64), CHEST_STACK], []);
  failInTurn(refused, "place_block", Array.from({ length: CHEST_PLACE_TRIES }, () => "[PLACE_BLOCK_REFUSED] the server refused"));
  const result = await store(refused, [{ item: "cobblestone" }]);
  assert.match(detailOf(result), /^could not place a chest in your home: /u);
  assert.equal("noFreeCell" in result, false);
  assert.equal("noFreeCell" in await store(homeRuntime([COBBLE(64)], []), [{ item: "cobblestone" }]), false, "no chest to place at all");
});

test("only what is not carried, or only the last tool, leaves nothing to store: failed with the reasons, no walk", async () => {
  const runtime = homeRuntime([STONE_PICKAXE]);
  const kept = await store(runtime, [{ item: "stone_pickaxe" }, { item: "dirt" }]);
  assert.equal(kept.status, "failed");
  assert.match(detailOf(kept), /^nothing stored; kept 1 stone_pickaxe: your only pickaxe; you carry no dirt/u);
  assert.deepEqual(runtime.submitted, []);
});

// Aborts: each point ends the step with nothing more sent.
function abortAt(runtime: FakeRuntime, tool: ForegroundTool, how: "success" | "failure"): AbortSignal {
  const controller = new AbortController();
  if (how === "success") {
    const before = runtime.succeedEffects[tool];
    runtime.succeedEffects[tool] = (input) => { before?.(input); controller.abort(); };
  } else {
    runtime.failNext[tool] = { error: "cancelled by caller", effect: () => controller.abort() };
  }
  return controller.signal;
}

test("an abort during the walk, during the placing, after the placing and during the deposit each stop the step with nothing more sent", async () => {
  const cases: { name: string; tool: ForegroundTool; how: "success" | "failure"; carried: CarriedStack[]; chests: KnownContainer[]; sent: ForegroundTool[] }[] = [
    { name: "walk", tool: "navigate", how: "success", carried: [COBBLE(64)], chests: [chestAt(-1, -1)], sent: ["navigate"] },
    { name: "place_block", tool: "place_block", how: "failure", carried: [COBBLE(64), CHEST_STACK], chests: [], sent: ["navigate", "place_block"] },
    { name: "after the placing", tool: "place_block", how: "success", carried: [COBBLE(64), CHEST_STACK], chests: [], sent: ["navigate", "place_block"] },
    { name: "deposit", tool: "use_container", how: "success", carried: [COBBLE(64)], chests: [chestAt(-1, -1)], sent: ["navigate", "use_container"] },
  ];
  for (const { name, tool, how, carried, chests, sent } of cases) {
    const runtime = homeRuntime(carried, chests);
    const result = await store(runtime, [{ item: "cobblestone" }], { signal: abortAt(runtime, tool, how) });
    assert.deepEqual(result, { status: "stopped" }, name);
    assert.deepEqual(tools(runtime), sent, name);
  }
});

test("a container placed and left empty by an abort is the next store's chest: it deposits there and places nothing", async () => {
  const runtime = homeRuntime([COBBLE(64), CHEST_STACK], []);
  const aborted = await store(runtime, [{ item: "cobblestone" }], { signal: abortAt(runtime, "place_block", "success") });
  assert.deepEqual(aborted, { status: "stopped" });
  assert.deepEqual(runtime.containers.map((known) => [known.x, known.z, known.slotCount]), [[SPOTS[0]!.x, SPOTS[0]!.z, null]], "the placed container stands in the world, never opened");
  const before = runtime.submitted.length;
  const again = await store(runtime, [{ item: "cobblestone" }]);
  assert.equal(again.status, "done");
  assert.deepEqual(runtime.submitted.slice(before).map((call) => call.tool), ["navigate", "use_container"]);
  assert.deepEqual(calls(runtime, "use_container").at(-1)?.x, SPOTS[0]!.x);
});

/** A survival reflex takes the body while `during` runs: the action ends `cancelled` with no abort of ours (the fake's cancel, `testing.ts`). */
class ReflexTakesTheBody extends FakeRuntime {
  constructor(private readonly during: ForegroundTool) {
    super();
    this.durations[during] = 1;
  }

  override async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Promise<ForegroundState> {
    const state = await super.submit(tool, input);
    if (tool === this.during && state.state === "pending") await this.cancel(state.actionId);
    return state;
  }

  /** The reflex lets go: later calls of the tool run to the end. */
  letGo(): void {
    this.durations[this.during] = 0;
  }
}

test("a reflex cancelling the walk, the placing or a deposit ends the step with the cancel, sends nothing after it, and a later store works (T13)", async () => {
  const cases: { during: ForegroundTool; carried: CarriedStack[]; chests: KnownContainer[]; sent: ForegroundTool[] }[] = [
    { during: "navigate", carried: [COBBLE(64)], chests: [chestAt(-1, -1)], sent: ["navigate"] },
    { during: "place_block", carried: [COBBLE(64), CHEST_STACK], chests: [], sent: ["navigate", "place_block"] },
    { during: "use_container", carried: [COBBLE(64)], chests: [chestAt(-1, -1), chestAt(1, -3)], sent: ["navigate", "use_container"] },
  ];
  for (const { during, carried, chests, sent } of cases) {
    const runtime = new ReflexTakesTheBody(during);
    runtime.snapshot = { ...runtime.snapshot, inventory: carried, chestItem: "chest" };
    runtime.containers = chests;
    playTheGame(runtime);
    const result = await store(runtime, [{ item: "cobblestone" }]);
    assert.equal(result.status, "failed", during);
    assert.match(detailOf(result), /cancelled by caller/u, during);
    assert.deepEqual(tools(runtime), sent, `${during}: nothing is sent after the cancel`);
    runtime.letGo();
    const later = await store(runtime, [{ item: "cobblestone" }]);
    assert.equal(later.status, "done", `${during}: the next store from this state finishes`);
  }
});

test("a placing that fails after some items went in, a chest placed and left empty, a full inventory and a floor with no cell are each said as they are", async () => {
  const half = (runtime: FakeRuntime) => failInTurn(runtime, "use_container", ["[CONTAINER_BATCH_INCOMPLETE] Observed item transfers: cobblestone 64/128."], "partial", () => runtime.addItem("cobblestone", -64));
  const refused = "[PLACE_TARGET_OCCUPIED] The target cell contains white_bed, which this action will not remove.";
  const stored = homeRuntime([COBBLE(128), CHEST_STACK], [chestAt(-1, -1)]);
  half(stored);
  failInTurn(stored, "place_block", [refused, refused, refused]);
  const lateRefusal = await store(stored, [{ item: "cobblestone" }]);
  assert.equal(lateRefusal.status, "failed");
  assert.match(detailOf(lateRefusal), new RegExp(`^could not place a chest in your home: ${refused.replace(/[.[\]()]/gu, "\\$&")}; stored 64 cobblestone in your home chest at -1 64 -1 first; still carrying 64 cobblestone`, "u"));

  const empty = homeRuntime([COBBLE(64), CHEST_STACK], []);
  failInTurn(empty, "use_container", ["[CONTAINER_TRANSFER_FAILED] Could not deposit: the chest is out of reach"]);
  const standing = await store(empty, [{ item: "cobblestone" }]);
  assert.equal(standing.status, "failed");
  assert.match(detailOf(standing), /^\[CONTAINER_TRANSFER_FAILED\] Could not deposit: the chest is out of reach; the chest you placed stands empty at -1 64 -3; still carrying 64 cobblestone/u);

  const full = homeRuntime(Array.from({ length: 36 }, (_, index) => ({ name: `item_${index}`, count: 5 })));
  const stillFull = await store(full, [{ item: "item_0", count: 2 }]);
  assert.equal(stillFull.status, "done");
  assert.match(detailOf(stillFull), /; the inventory is still full(;|$)/u);

  const crowded = homeRuntime([COBBLE(128), CHEST_STACK], [chestAt(-1, -1)]);
  half(crowded);
  for (let x = -1; x <= 1; x += 1) for (let z = -3; z <= -1; z += 1) crowded.world.set(`${x},64,${z}`, "white_bed");
  const noCell = await store(crowded, [{ item: "cobblestone" }]);
  assert.equal(noCell.status, "failed");
  assert.match(detailOf(noCell), /^no free cell in your home to put the chest on: .*; stored 64 cobblestone in your home chest at -1 64 -1 first; still carrying 64 cobblestone/u);
});
