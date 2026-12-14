// Prove real cave choices, gear exposure and a return to dry ground after each collect.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { z } from "zod";
import { collectBlockResultSchema } from "../../../src/actions/collect-block/contract.ts";
import { armourPoints } from "../../../src/world/armour-points.ts";
import { arenaActionInput, type ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { serverRemoved } from "./lava-pool-region.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Every parameter coordinate is translated once before actions or server witnesses use it. */
export function collectionFrame(arena: ArenaFrame, params: unknown) {
  const parsed = z.strictObject({
    control: z.record(z.string(), z.unknown()), cautious: z.record(z.string(), z.unknown()),
    checkpoint: arenaPoint(arena), caveCells: z.array(arenaPoint(arena)), openCells: z.array(arenaPoint(arena)),
    substitute: z.strictObject({ asked: z.string(), took: z.string(), count: z.number().int().positive() }).optional(),
  }).parse(params);
  return { ...parsed, control: arenaActionInput(parsed.control, arena), cautious: arenaActionInput(parsed.cautious, arena) };
}

type CollectionFrame = ReturnType<typeof collectionFrame>;
const pointKey = (p: readonly number[]) => p.join(",");

/** Verify a physical collect and navigate back to the declared checkpoint. */
async function collectAndReturnToCheckpoint(context: ScenarioContext, frame: CollectionFrame, input: Record<string, unknown>, kind: "cave" | "open" | "gear") {
  const cave = new Set(frame.caveCells.map(pointKey)), open = new Set(frame.openCells.map(pointKey));
  const output = await context.call("collect_block", input);
  const result = collectBlockResultSchema.parse(output.result);
  assert.equal(result.status, "succeeded", output.summary);
  const broken = result.collected.brokenAt;
  assert.ok(broken.length > 0, `${kind}: no blocks broken`);
  const cells = broken.map(({ x, y, z }) => [x, y, z] as const);
  assert.ok(cells.every(cell => (kind === "cave" ? cave : open).has(pointKey(cell))), `${kind}: unexpected broken cells ${JSON.stringify(cells)}`);
  assert.ok(await serverRemoved(context, cells.map(cell => new Vec3(...cell))), `${kind}: server did not confirm breaks`);
  if (kind !== "cave") {
    assert.ok(broken.every(cell => cell.cave === false), "open breaks must be classified");
    assert.ok(result.collected.caves && result.collected.caves.passedOverCave > 0, "cave targets must have been passed over");
    if (kind === "gear") assert.ok(Math.abs(result.collected.caves.exposure - 0.53) <= 0.01, `full iron exposure: ${result.collected.caves.exposure}`);
    if (frame.substitute) {
      assert.equal(result.collected.caves.sameNeed?.asked, frame.substitute.asked);
      assert.deepEqual(result.collected.caves.sameNeed?.took, [frame.substitute.took]);
      assert.equal(result.collected.gainedByItem[frame.substitute.took], frame.substitute.count);
    }
  }
  const [x, y, z] = frame.checkpoint;
  const next = await context.call("navigate", { x, y, z, range: 0, dig: false, scaffold: false });
  assert.equal(next.result.status, "succeeded", next.summary);
  assert.equal(Math.floor(context.bot.entity.position.x), x);
  assert.equal(Math.floor(context.bot.entity.position.y), y);
  assert.equal(Math.floor(context.bot.entity.position.z), z);
}

export const run: ScenarioRun = async context => {
  const frame = collectionFrame(context.arena, context.scenario.params);
  await collectAndReturnToCheckpoint(context, frame, frame.control, "cave");
  await collectAndReturnToCheckpoint(context, frame, frame.cautious, "open");
  if (frame.substitute) return { status: "succeeded", detail: "Substitute and control witnessed; returned to checkpoint after each collect." };
  for (const item of ["iron_helmet", "iron_chestplate", "iron_leggings", "iron_boots", "iron_sword", "shield"])
    context.bot.chat(`/give @s minecraft:${item} 1`);
  await waitServerTicks(context.bot, 40, { signal: context.signal });
  const equipped = await context.call("equip", { best: true });
  assert.equal(equipped.result.status, "succeeded", equipped.summary);
  await waitServerTicks(context.bot, 40, { signal: context.signal, until: () => armourPoints(context.bot)?.armor === 15 });
  assert.equal(armourPoints(context.bot)?.armor, 15, "server armour attributes must reflect the full iron set");
  await collectAndReturnToCheckpoint(context, frame, frame.cautious, "gear");
  return { status: "succeeded", detail: "Control, caution and gear witnessed; returned to checkpoint after each collect." };
};
