// A finite school and one UUID kill expose pickup walks that bypass combat terrain permissions.
import assert from "node:assert/strict";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import type { Vec3 } from "vec3";
import { huntMobResultSchema } from "../../../src/actions/hunt-mob/contract.ts";
import { policySnapshotSchema } from "../../../src/survival/policy/contract.ts";
import { droppedItemName } from "../../../src/world/item-pickup.ts";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import { createMeasureReader, type MeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioContext } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { DRIVER_CLOCK_STOPPED_MS, waitServerTicks } from "./server-ticks.ts";

/** Frame every cell once; the lane census checks this same reader. */
export function huntLootCoordinates(context: Pick<ScenarioContext, "scenario" | "arena">) {
  return z.strictObject({ wallMin: arenaPoint(context.arena), wallMax: arenaPoint(context.arena),
    poolMin: arenaPoint(context.arena), poolMax: arenaPoint(context.arena),
    responseWithinTicks: z.number().int().positive(), observeTicks: z.number().int().positive(),
    destination: z.record(z.string(), z.unknown()), cancelPickup: z.boolean().default(false),
  }).parse(context.scenario.params);
}
type Parameters = ReturnType<typeof huntLootCoordinates>;

/** Enumerate the initial glass ring, excluding the hollow pool. */
function wallCells(params: Parameters): number[][] {
  const cells: number[][] = [];
  for (let x = params.wallMin[0]; x <= params.wallMax[0]; x++)
    for (let y = params.wallMin[1]; y <= params.wallMax[1]; y++)
      for (let z = params.wallMin[2]; z <= params.wallMax[2]; z++)
        if (x === params.wallMin[0] || x === params.wallMax[0] || z === params.wallMin[2] || z === params.wallMax[2]) cells.push([x, y, z]);
  return cells;
}

/** Read the wall on the server, so a client dig prediction cannot satisfy the invariant. */
async function assertWall(reader: MeasureReader, cells: number[][], signal?: AbortSignal) {
  const answers = await reader.read(cells.map(cell => `if block ${cell.join(" ")} minecraft:glass`), signal);
  assert.deepEqual(answers.map(answer => answer.present), cells.map(() => true), "glass unchanged while dig=false (authoritative wall)");
}

/** Apply permissions through the public revision-checked policy action. */
async function denyTerrain(context: ScenarioContext) {
  const before = policySnapshotSchema.parse((await context.call("view_status", {})).survivalPolicy);
  const edited = await context.call("set_survival_policy", { operation: "set", expected_revision: before.revision,
    changes: { combat: { terrain: { dig: false, place: false } }, navigation: { scaffold_blocks: [] } },
    lifetime: { kind: "session" }, reason: "Preserve the glass while collecting the observed cod drop." });
  assert.equal(edited.result.status, "succeeded", edited.summary);
  const after = policySnapshotSchema.parse((await context.call("view_status", {})).survivalPolicy);
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual(after.effective.combat.terrain, { dig: false, place: false });
  assert.deepEqual(after.effective.navigation.scaffold_blocks, []);
  return after.revision;
}

/** Arm packet witnesses before the kill and keep them through final server verification. */
function watchPickup(context: ScenarioContext, params: Parameters, cells: number[][], cancelled: AbortController) {
  const changes: unknown[] = [], routes: string[] = [], active = new Set<string>();
  const keys = new Set(cells.map(cell => cell.join(",")));
  let crossed = false;
  const block = (oldBlock: ReturnType<ScenarioContext["bot"]["blockAt"]>, next: ReturnType<ScenarioContext["bot"]["blockAt"]>) => {
    if (oldBlock && next && keys.has(next.position.toArray().join(",")) && oldBlock.stateId !== next.stateId)
      changes.push({ cell: next.position, from: oldBlock.stateId, to: next.stateId });
  };
  const move = () => {
    const position = context.bot.entity.position;
    if (position.x >= params.wallMin[0] && position.x < params.wallMax[0] + 1 &&
      position.z >= params.wallMin[2] && position.z < params.wallMax[2] + 1) crossed = true;
  };
  const remove = context.onNavigationEvent?.((event, owner) => {
    if (event.kind === "search_started" && event.goal.startsWith("item:") && owner?.current === "collect_mob_drop") {
      routes.push(event.goal); active.add(event.runId);
      if (params.cancelPickup) cancelled.abort("Cancel the observed active pickup route.");
    }
    if (event.kind === "run_settled") active.delete(event.runId);
  });
  assert.ok(remove, "navigation witness must be available");
  context.bot.on("blockUpdate", block); context.bot.on("move", move);
  return { changes, routes, active, crossed: () => crossed,
    close: () => { remove(); context.bot.off("blockUpdate", block); context.bot.off("move", move); } };
}

/** Kill exactly one of the original four UUIDs and require its observable loot before hunting. */
async function seedLoot(context: ScenarioContext, reader: MeasureReader, params: Parameters) {
  const inPool = (position: Vec3) => position.x >= params.poolMin[0] && position.x < params.poolMax[0] + 1 &&
    position.y >= params.poolMin[1] && position.y < params.poolMax[1] + 1 &&
    position.z >= params.poolMin[2] && position.z < params.poolMax[2] + 1;
  const live = () => Object.values(context.bot.entities).filter(entity => entity.name === "cod" && entity.isValid && inPool(entity.position));
  assert.equal(live().length, 4, "fixture must start with four persistent cod");
  const oldest = live().sort((a, b) => a.id - b.id)[0]!;
  assert.ok(oldest.uuid, "fixture kill requires the oldest cod UUID");
  const [killed] = await reader.read([`run kill ${oldest.uuid}`], context.signal);
  assert.ok(killed?.present, "exactly one fixture UUID kill must succeed");
  const loot = () => Object.values(context.bot.entities).find(entity => droppedItemName(entity) === "cod" && inPool(entity.position));
  assert.equal(await waitServerTicks(context.bot, params.responseWithinTicks, { signal: context.signal,
    until: () => live().length === 3 && !!loot() }), "until", "fixture must expose three live cod and the one kill's cod loot");
  assert.equal(context.bot.inventory.count(context.bot.registry.itemsByName.cod!.id, null), 0);
  return { killed: oldest.uuid, remaining: live().map(entity => entity.uuid), loot: loot()!.id };
}

/** Validate policy and physical cleanup, then prove a dry next action can own the body. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = huntLootCoordinates(context), cells = wallCells(params);
  const reader = createMeasureReader(context, { responseWithinTicks: params.responseWithinTicks, stallMs: DRIVER_CLOCK_STOPPED_MS });
  const [started] = await reader.read(["run time query gametime"], context.signal);
  assert.ok(started?.present, "fixture start must have authoritative world age");
  const revision = await denyTerrain(context);
  await assertWall(reader, cells, context.signal);
  const cancelled = new AbortController(), witness = watchPickup(context, params, cells, cancelled);
  const signal = context.signal ? AbortSignal.any([context.signal, cancelled.signal]) : cancelled.signal;
  let pending: ReturnType<ScenarioContext["call"]> | undefined;
  try {
    const fixture = await seedLoot(context, reader, params), startedAge = context.bot.time.age;
    let done = false;
    pending = context.call("collect_mob_drop", { mob_name: "cod", drop_name: "cod", count: 1 }, { signal });
    const observed = pending.then(output => { done = true; return { output }; }, error => { done = true; return { error }; });
    assert.equal(await waitServerTicks(context.bot, params.observeTicks, { signal: context.signal, until: () => done }), "until", "finite hunt must settle");
    const outcome = await observed;
    context.log?.(`hunt_loot ${JSON.stringify({ revision, fixture, ticks: context.bot.time.age - startedAge,
      routes: witness.routes, changes: witness.changes, crossed: witness.crossed(), outcome: "output" in outcome ? outcome.output?.summary : String(outcome.error) })}`);
    assert.ok(witness.routes.some(goal => goal.startsWith(`item:entity:${fixture.loot}:`)), "actual requested-item pickup route must run");
    await assertWall(reader, cells, context.signal);
    await waitServerTicks(context.bot, 40, { signal: context.signal });
    await assertWall(reader, cells, context.signal);
    assert.deepEqual(witness.changes, [], "glass unchanged while dig=false (no break then replace)");
    assert.equal(witness.crossed(), false, "hunt must not cross the wall");
    assert.equal(witness.active.size, 0, "pickup navigation cleanup must finish");
    if (!params.cancelPickup) {
      assert.ok("output" in outcome && outcome.output, `hunt failed to return an action result: ${JSON.stringify(outcome)}`);
      const result = huntMobResultSchema.parse(outcome.output.result);
      assert.equal(result.status, "failed"); assert.equal(result.termination, "targets_unreachable");
      assert.equal(result.hunt.gained, 0); assert.ok(outcome.output.summary.includes("HUNT_APPROACH_STOPPED"));
    } else assert.equal(cancelled.signal.aborted, true);
    const destination = arenaActionInput(params.destination, context.arena);
    const next = await context.call("navigate", destination);
    assert.equal(next.result.status, "succeeded", next.summary);
    const arrived = await readResumeObservation(context,
      `entity @s[x=${destination.x},y=${destination.y},z=${destination.z},dx=0,dy=1,dz=0]`, "hunt_loot_next", params.responseWithinTicks);
    assert.equal(arrived.matched, true, "next dry walk must arrive on the server");
    context.log?.(`hunt_loot_timing ${JSON.stringify({ totalTicks: arrived.tick - started.raw })}`);
    return { status: "succeeded", detail: `wall preserved; ${witness.routes.length} pickup searches; next dry walk confirmed; ${arrived.tick - started.raw} ticks` };
  } finally {
    cancelled.abort();
    try { if (pending) await Promise.allSettled([pending]); } finally { witness.close(); }
  }
}
