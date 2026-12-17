// Native raised-staging return and the grounded next navigation.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { z } from "zod";
import { returnToStaging } from "../../../scenarios/src/dragon-first-entry.ts";
import { liveBlockReader, standsOnDryGround } from "../../../src/navigation/index.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";

/** Own only this driver's cancellation; a reflex retains its separate request lifetime. */
function raisedStagingScope(context: ScenarioContext) {
  const stop = new AbortController();
  const abort = () => stop.abort(context.signal!.reason);
  const death = () => stop.abort(new Error("Raised staging actor died"));
  const end = () => stop.abort(new Error("Raised staging connection ended"));
  const dispose = [() => context.signal?.removeEventListener("abort", abort),
    () => context.bot.off("death", death), () => context.bot.off("end", end)];
  context.signal?.addEventListener("abort", abort, { once: true });
  context.bot.on("death", death);
  context.bot.on("end", end);
  if (context.signal?.aborted) abort();
  return { signal: stop.signal, close: () => {
    let failure: unknown;
    for (const release of dispose) {
      try { release(); } catch (error) { failure ??= error; }
    }
    if (failure !== undefined) throw failure;
  } };
}

/** A successful action must be followed by the server's own grounded Pos, in the requested column. */
async function confirmRaisedDestination(context: ScenarioContext, destination: Vec3, id: string) {
  context.signal?.throwIfAborted();
  const observed = await readResumeObservation(context, "entity @s[nbt={OnGround:1b}]", id);
  context.signal?.throwIfAborted();
  const feet = observed.position.floored();
  assert.ok(observed.matched && observed.position.y === destination.y && feet.x === destination.x && feet.z === destination.z &&
    standsOnDryGround(liveBlockReader(context.bot), feet), `Native grounded destination ${id} differs: ${JSON.stringify(observed)}`);
}

/** Exercise the real staging selector, then leave its new footing through a second real request. */
export async function run(context: ScenarioContext) {
  const scope = raisedStagingScope(context);
  const scoped = { ...context, signal: scope.signal };
  let failed = false;
  try {
    scope.signal.throwIfAborted();
    const point = arenaPoint(context.arena);
    const params = z.strictObject({ staging: point, raised: point, next: point }).parse(context.scenario.params);
    const call = async (name: string, input: Record<string, unknown>) => {
      scope.signal.throwIfAborted();
      const answer = await context.call(name, input, { signal: scope.signal });
      scope.signal.throwIfAborted();
      if (answer.result.status !== "succeeded") throw new Error(`Raised staging ${name}: ${answer.summary}`);
      return answer;
    };
    await returnToStaging(call, new Vec3(...params.staging), context.bot);
    scope.signal.throwIfAborted();
    await confirmRaisedDestination(scoped, new Vec3(...params.raised), "raised_staging");
    scope.signal.throwIfAborted();
    const [x, y, targetZ] = params.next;
    await call("navigate", { x, y, z: targetZ, range: 0, build: false });
    scope.signal.throwIfAborted();
    await confirmRaisedDestination(scoped, new Vec3(...params.next), "raised_next");
    scope.signal.throwIfAborted();
    return { status: "succeeded" as const, detail: "Native grounded raised staging and next navigation confirmed" };
  } catch (error) { failed = true; throw error; }
  finally {
    try { scope.close(); } catch (error) { if (!failed) throw error; }
  }
}
