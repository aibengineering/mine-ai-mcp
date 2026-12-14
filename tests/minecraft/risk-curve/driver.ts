// Witness an injected cave choice and the next navigation on the real server.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { MinecraftRuntimeOptions } from "@aibengineering/mine-ai-mcp";
import { collectBlockResultSchema } from "../../../src/actions/collect-block/contract.ts";
import { armourPoints } from "../../../src/world/armour-points.ts";
import { gearExposure } from "../../../src/world/gear-exposure.ts";
import { arenaActionInput, type ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioRun } from "../scenario.ts";
import { serverRemoved } from "../drivers/lava-pool-region.ts";
import { waitServerTicks } from "../drivers/server-ticks.ts";

const drawSchema = z.number().min(0).lt(1);

/** Translate all scenario coordinates into the trial's lane. */
export function riskCurveFrame(arena: ArenaFrame, params: unknown) {
  const parsed = z.object({ input: z.record(z.string(), z.unknown()), checkpoint: arenaPoint(arena),
    caveCells: z.array(arenaPoint(arena)), openCells: z.array(arenaPoint(arena)),
    caveRegion: z.tuple([arenaPoint(arena), arenaPoint(arena)]), openRegion: z.tuple([arenaPoint(arena), arenaPoint(arena)]),
    draw: drawSchema, expected: z.enum(["cave", "open"]), armor: z.number(), exposure: z.number(), chance: z.number() }).parse(params);
  return { ...parsed, input: arenaActionInput(parsed.input, arena) };
}

/** Inject a single draw for the one collection invocation. */
export function scenarioRuntimeOptions(params: unknown): Pick<MinecraftRuntimeOptions, "collectionRandom"> {
  const { draw } = z.object({ draw: drawSchema }).parse(params);
  let used = false;
  return { collectionRandom: () => { assert.ok(!used, "extra draw"); used = true; return draw; } };
}

/** Check a body position against the translated working region. */
export function insideRegion(position: { x: number; y: number; z: number }, [min, max]: readonly (readonly number[])[]): boolean {
  return [position.x, position.y, position.z].every((value, i) => value >= min![i]! && value <= max![i]!);
}

/** Reject a result that broke no target or a target outside the expected region. */
export function assertSelectedCells(broken: readonly { x: number; y: number; z: number }[], cells: readonly (readonly number[])[]): void {
  const expected = new Set(cells.map(p => p.join(",")));
  assert.ok(broken.length > 0 && broken.every(p => expected.has([p.x, p.y, p.z].join(","))), `unexpected choice: ${JSON.stringify(broken)}`);
}

export const run: ScenarioRun = async context => {
  const frame = riskCurveFrame(context.arena, context.scenario.params);
  await waitServerTicks(context.bot, 40, { signal: context.signal, until: () => armourPoints(context.bot)?.armor === frame.armor });
  assert.equal(armourPoints(context.bot)?.armor, frame.armor);
  assert.equal(gearExposure(context.bot).exposure, frame.exposure);
  const before = context.bot.inventory.items().filter(item => item.name === "coal").reduce((n, item) => n + item.count, 0);
  let entered = false;
  const observe = () => { entered ||= insideRegion(context.bot.entity.position, frame.expected === "cave" ? frame.caveRegion : frame.openRegion); };
  context.bot.on("physicsTick", observe);
  let output;
  try { output = await context.call("collect_block", frame.input); observe(); }
  finally { context.bot.off("physicsTick", observe); }
  const result = collectBlockResultSchema.parse(output.result);
  assert.equal(result.status, "succeeded", output.summary);
  const broken = result.collected.brokenAt;
  assertSelectedCells(broken, frame.expected === "cave" ? frame.caveCells : frame.openCells);
  assert.ok(entered, "body did not reach selected region");
  assert.ok(await serverRemoved(context, broken.map(p => new Vec3(p.x, p.y, p.z))), "server did not confirm removal");
  assert.ok(context.bot.inventory.items().filter(item => item.name === "coal").reduce((n, item) => n + item.count, 0) > before, "coal inventory did not increase");
  const receipts = result.collected.caves?.runs;
  assert.equal(receipts?.length, 1);
  const receipt = receipts[0];
  assert.ok(receipt?.risk, "missing risk receipt");
  assert.equal(receipt.mode, "inherited");
  assert.equal(receipt.boldness, "cautious");
  assert.equal(receipt.effectiveCaution, frame.expected === "open" ? 1 : 0);
  assert.equal(receipt.weighed, frame.expected === "open");
  assert.equal(receipt.notWeighed, frame.expected === "open" ? null : "chance draw");
  assert.ok(receipt.openInReach && receipt.caveInReach, "both classes must be reachable");
  assert.ok((receipt.eligibleScans ?? 0) > 0);
  assert.equal((receipt.appliedScans ?? 0) > 0, frame.expected === "open");
  assert.ok(broken.every(p => p.cave === (frame.expected === "cave")));
  assert.equal(frame.expected === "cave" ? receipt.brokeCave : receipt.brokeOpen, broken.length);
  assert.equal(receipt.exposure, frame.exposure);
  assert.equal(receipt.risk.chance, frame.chance);
  assert.equal(receipt.risk.draw, frame.draw);
  assert.equal(receipt.risk.playSafe, frame.expected === "open");
  const [x, y, z] = frame.checkpoint;
  const next = await context.call("navigate", { x, y, z, range: 0, dig: false, scaffold: false });
  assert.equal(next.result.status, "succeeded", next.summary);
  assert.deepEqual([Math.floor(context.bot.entity.position.x), Math.floor(context.bot.entity.position.y), Math.floor(context.bot.entity.position.z)], frame.checkpoint);
  return { status: "succeeded", detail: `${frame.expected} choice confirmed and checkpoint reached` };
};
