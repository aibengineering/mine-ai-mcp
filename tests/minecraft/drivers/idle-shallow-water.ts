// Observe the idle body before handing it to navigation in a shallow pool.
import assert from "node:assert/strict";
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Sample client body observations without acquiring the body or changing its controls. */
async function observeIdle(context: ScenarioContext, floorY: number, ticks: number) {
  let samples = 0, grounded = 0, minimumFeetHeight = Infinity, maximumFeetHeight = -Infinity, totalHeight = 0;
  const sample = () => {
    const body = context.client.body();
    const height = body.y - floorY;
    samples++;
    if (body.onGround) grounded++;
    minimumFeetHeight = Math.min(minimumFeetHeight, height);
    maximumFeetHeight = Math.max(maximumFeetHeight, height);
    totalHeight += height;
  };
  const age = context.bot.time.age;
  sample();
  context.bot.on("physicsTick", sample);
  try {
    const waited = await waitServerTicks(context.bot, ticks, { signal: context.signal });
    assert.equal(waited, "moved", `idle observation: ${waited}; check the server clock`);
    assert.ok(samples > 1, "idle observation requires body samples throughout the server-tick window");
    return { serverTicks: context.bot.time.age - age, samples, grounded, groundShare: grounded / samples,
      minimumFeetHeight, maximumFeetHeight, meanFeetHeight: totalHeight / samples };
  } finally { context.bot.off("physicsTick", sample); }
}

/** Watch an action-free shallow-water interval, then require the next navigate to arrive on land. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { standingAt, observeTicks, maximumFeetHeight, minimumGroundShare, input } = z.strictObject({
    standingAt: arenaPoint(context.arena), observeTicks: z.number().int().positive(),
    maximumFeetHeight: z.number().nonnegative(), minimumGroundShare: z.number().min(0).max(1),
    input: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int(),
      range: z.literal(0), dig: z.literal(false), scaffold: z.literal(false) }),
  }).parse(context.scenario.params);
  const standing = new Vec3(...standingAt);
  assert.equal(context.bot.blockAt(standing)?.name, "water", "fixture must provide one-block-deep still water");
  assert.equal(context.bot.blockAt(standing.offset(0, -1, 0))?.boundingBox, "block", "fixture must provide a solid floor");
  assert.equal(context.bot.blockAt(standing.offset(0, 1, 0))?.name, "air", "fixture must leave the standing eyes above water");
  const observed = await observeIdle(context, standing.y, observeTicks);
  context.log?.(`idle_shallow_water ${JSON.stringify(observed)}`);
  assert.ok(observed.maximumFeetHeight <= maximumFeetHeight,
    `idle feet height ${observed.maximumFeetHeight} exceeds ${maximumFeetHeight}; ${JSON.stringify(observed)}`);
  assert.ok(observed.groundShare >= minimumGroundShare,
    `idle ground share ${observed.groundShare} is below ${minimumGroundShare}; ${JSON.stringify(observed)}`);
  const target = arenaActionInput(input, context.arena) as typeof input;
  const next = await context.call("navigate", target);
  assert.equal(next.result.status, "succeeded", `next navigate: ${next.summary}`);
  const arrived = context.client.body();
  assert.ok(arrived.onGround && Math.floor(arrived.x) === target.x && Math.floor(arrived.y) === target.y && Math.floor(arrived.z) === target.z,
    `next navigate arrival ${JSON.stringify(arrived)} differs from ${JSON.stringify(target)}`);
  return { status: "succeeded", detail: `idle ${JSON.stringify(observed)}; next navigate arrived on land` };
}
