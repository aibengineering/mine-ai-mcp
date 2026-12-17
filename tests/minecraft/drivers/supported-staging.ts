/** Supported-staging native fixture preparation; physical qualification remains separate. */
import { z } from "zod";
import { Vec3 } from "vec3";
import type { Bot } from "mineflayer";
import { isDryAir, isSafeSupport, observeMineflayerBlock, watchServerChange } from "../../../src/navigation/index.ts";
import { planCrystalStaircase, staircaseShortfall } from "../../../src/survival/positioning/combat/crystal-staircase.ts";
import { returnToStaging } from "../../../scenarios/src/dragon-first-entry.ts";
import { recordedLoadoutSchema, restoreRecordedLoadout } from "../../../scenarios/src/recorded-loadout.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioCall, ScenarioContext, ScenarioRun } from "../scenario.ts";
import { confirmsCollection, matchesStagingFooting, stagingFootingQuery, type StagingFooting } from "./supported-staging-condition.ts";
import { observeResidual } from "./residual-observation.ts";
import { installResidualInput } from "./residual-input.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Translate the fixture's recorded column and its separately declared crystal. */
export function supportedStagingCoordinates({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const point = arenaPoint(arena);
  return z.strictObject({
    column: point.refine(position => position.every(Number.isInteger)),
    crystal: point,
    rate: z.union([z.literal(20), z.literal(10)]),
    staircase: z.array(z.strictObject({ position: point, blockName: z.string().min(1) })).optional(),
    loadout: recordedLoadoutSchema.optional(),
  }).parse(scenario.params);
}

/** Read loaded client geometry before requiring the independent server answer. */
export function stagingFootingInput(bot: Bot, column: readonly [number, number, number], removed: 0 | 1 | 2): StagingFooting {
  const base = new Vec3(...column), feet = base.offset(0, 3 - removed, 0);
  const cells = [0, 1, 2].map(y => bot.blockAt(base.offset(0, y, 0)));
  const clearance = [bot.blockAt(feet), bot.blockAt(feet.offset(0, 1, 0))];
  return {
    live: bot.health > 0 && bot.game.dimension === "the_end",
    groundedAtColumn: bot.entity.onGround === true && bot.entity.position.floored().equals(feet),
    removed,
    column: cells.map(block => !block ? "unknown" : isDryAir(observeMineflayerBlock(block)) ? "air" :
      block.name === "end_stone" && isSafeSupport(observeMineflayerBlock(block)) ? "support" : "unknown"),
    clear: clearance.every(block => !!block && isDryAir(observeMineflayerBlock(block))),
  };
}

export function hasStagingFooting(bot: Bot, column: readonly [number, number, number], removed: 0 | 1 | 2): boolean {
  return matchesStagingFooting(stagingFootingInput(bot, column, removed));
}

export function assertStagingFooting(bot: Bot, column: readonly [number, number, number], removed: 0 | 1 | 2): void {
  if (!hasStagingFooting(bot, column, removed)) {
    throw new Error("Unsupported or unobserved staging footing");
  }
}

/** Capture the same original integer cell as the first-entry caller. */
export function captureStaging(bot: Bot, column: readonly [number, number, number]): Vec3 {
  assertStagingFooting(bot, column, 0);
  return bot.entity.position.floored();
}

/** Refuse an altered or obstructed frozen plan before spending the recorded stock. */
export function validateCrystalPlan(
  bot: Bot, crystal: readonly [number, number, number],
  expected: readonly { readonly position: readonly [number, number, number]; readonly blockName: string }[],
): void {
  const plan = planCrystalStaircase(bot, new Vec3(...crystal));
  const actual = plan.cells.map(cell => ({ position: [cell.position.x, cell.position.y, cell.position.z], blockName: cell.blockName }));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("Frozen staircase plan differs from loaded planner output");
  for (const cell of plan.cells) {
    const block = bot.blockAt(new Vec3(cell.position.x, cell.position.y, cell.position.z));
    if (!block) throw new Error("Staircase plan includes an unloaded cell");
    if (cell.blockName === "air" && !isDryAir(observeMineflayerBlock(block)))
      throw new Error("Frozen staircase clearance is obstructed");
  }
  const shortfall = staircaseShortfall(bot, plan);
  if (shortfall) throw new Error(shortfall);
}

type StagingProbe = (condition: string, id: string) => Promise<{ matched: boolean; position: Vec3 }>;

/** Require both loaded footing and the server's one-shot body and block answer. */
async function confirmStagingFooting(
  context: ScenarioContext, column: readonly [number, number, number], removed: 0 | 1 | 2, probe: StagingProbe,
): Promise<void> {
  const { bot, signal } = context;
  const wait = await waitServerTicks(bot, 40, { signal, until: () => hasStagingFooting(bot, column, removed) });
  if (wait !== "until") throw new Error(`Staging footing did not settle: ${wait}`);
  const [x, y, z] = column, feet = new Vec3(x, y + 3 - removed, z);
  const answer = await probe(stagingFootingQuery(column, removed), `footing${removed}`);
  signal?.throwIfAborted();
  if (!answer.matched || !answer.position.floored().equals(feet) || !hasStagingFooting(bot, column, removed))
    throw new Error("Server did not confirm the settled staging footing");
}

/** Observe both removals and retain the original first-entry staging cell. */
export async function prepareStaging(context: ScenarioContext, column: readonly [number, number, number], probe: StagingProbe,
  host: ScenarioContext = context): Promise<Vec3> {
  const original = captureStaging(context.bot, column);
  await confirmStagingFooting(context, column, 0, probe);
  for (const removed of [1, 2] as const) {
    await collectStagingCell(context, new Vec3(column[0], column[1] + 3 - removed, column[2]), probe, host);
    await confirmStagingFooting(context, column, removed, probe);
  }
  return original;
}

/** Arm the native block listener before collection and query the server after its answer. */
export async function collectStagingCell(
  context: ScenarioContext, cell: Vec3, probe: (condition: string, id: string) => Promise<{ matched: boolean }>,
  host: ScenarioContext = context,
): Promise<void> {
  const { bot, signal } = context;
  if (!signal) throw new Error("Staging collection requires a trial signal");
  signal.throwIfAborted();
  const watcher = watchServerChange(bot, cell);
  const stopWatching = () => watcher.dispose();
  signal.addEventListener("abort", stopWatching, { once: true });
  try {
    const output = await callForeground(context, host, signal, "collect_block",
      { block_name: "end_stone", x: cell.x, y: cell.y, z: cell.z });
    signal.throwIfAborted();
    if (!confirmsCollection(output.result, cell)) throw new Error(`Staging collection failed: ${output.summary}`);
    const answer = await watcher.next(signal, -1, state => state.stateId === bot.registry.blocksByName.air!.defaultState);
    if (typeof answer === "string") throw new Error(`Staging removal unconfirmed: ${answer}`);
    if (!(await probe(`block ${cell.x} ${cell.y} ${cell.z} minecraft:air`, `staging${cell.y}`)).matched)
      throw new Error("Server did not confirm the staging removal");
  } finally { signal.removeEventListener("abort", stopWatching); watcher.dispose(); }
}

/** Cancel a locally interrupted foreground request and wait for its host-owned call to settle. */
async function callForeground(
  recorded: ScenarioContext, host: ScenarioContext, signal: AbortSignal, action: string, input: Record<string, unknown>,
): Promise<ScenarioCall> {
  signal.throwIfAborted();
  let owner: { current: string | null; reserved: string | null } | undefined;
  let changed: (() => void) | undefined;
  const unsubscribe = host.onSurvivalReceipt?.(receipt => {
    if (receipt.source !== "body" || receipt.kind !== "claim") return;
    owner = receipt.status.owner;
    changed?.();
    changed = undefined;
  });
  let onAbort!: () => void;
  let failure: { error: unknown } | undefined;
  try {
    let finished = false;
    const pending = recorded.call(action, input);
    const settled = pending.then(value => { finished = true; return { value }; }, error => { finished = true; return { error }; });
    const interrupted = new Promise<"aborted">(resolve => {
      onAbort = () => resolve("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    const outcome = await Promise.race([
      settled,
      interrupted,
    ]);
    if (outcome !== "aborted") {
      if ("error" in outcome) throw outcome.error;
      signal.throwIfAborted();
      return outcome.value;
    }
    let cancellationError: unknown;
    if (!host.signal?.aborted) {
      try {
        while (!finished && !host.signal?.aborted && owner &&
          ((owner.current !== null && owner.current !== action) || owner.reserved !== null)) {
          await Promise.race([settled, new Promise<void>(resolve => { changed = resolve; })]);
          changed = undefined;
        }
        if (!finished && !host.signal?.aborted) {
          const cancel = await host.call("cancel_foreground_action", { reason: "supported staging capture stopped" });
          if (cancel.result.status !== "succeeded") throw new Error(`Foreground cancellation failed: ${cancel.summary}`);
        }
      } catch (error) { cancellationError = error; }
    }
    await pending.catch(() => undefined);
    if (cancellationError) throw new AggregateError([signal.reason, cancellationError], "Supported staging cancellation failed");
    signal.throwIfAborted();
    throw new Error("Supported staging stopped without an abort reason");
  } catch (error) { failure = { error }; throw error; }
  finally {
    signal.removeEventListener("abort", onAbort);
    try { unsubscribe?.(); }
    catch (cleanup) {
      if (failure) throw new AggregateError([failure.error, cleanup], String(failure.error), { cause: failure.error });
      throw cleanup;
    }
  }
}

/** Ordinary regressions use the same server probes; explicit proof inputs still require the complete frozen capture. */
function stagingObservation(context: ScenarioContext, rate: number, signal: AbortSignal, fail: (error: unknown) => void) {
  const artifacts = process.env.MINE_LABS_ARTIFACTS_DIR, manifestDigest = process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST;
  const proof = process.env.MINE_AI_RAISED_STEP_TERMINAL === "1" || manifestDigest !== undefined || process.env.MINE_AI_RESIDUAL_INPUT !== undefined;
  if (!proof) return { context, probe: (condition: string, id: string) => readResumeObservation(context, condition, id), runtimeEnded() {} };
  if (!artifacts || !manifestDigest || !context.scenario.name) throw new Error("Supported staging requires residual artifacts and manifest");
  installResidualInput(context, artifacts);
  return observeResidual(context, { artifacts, scenario: context.scenario.name, rate, manifestDigest, signal, fail });
}

/** Run the original caller and next crystal, retaining residual evidence only for an opted-in proof. */
export const run: ScenarioRun = async context => {
  if (!context.signal) throw new Error("Supported staging requires the host signal");
  context.signal.throwIfAborted();
  const { bot } = context, fixture = supportedStagingCoordinates(context);
  if (!fixture.staircase || !fixture.loadout) throw new Error("Supported staging requires the frozen plan and recorded loadout");
  const stop = new AbortController(), signal = AbortSignal.any([context.signal, stop.signal]);
  const death = () => stop.abort(new Error("Actor died during supported staging"));
  const end = (reason: string) => stop.abort(new Error(`Supported staging transport ended: ${reason}`));
  bot.on("death", death);
  bot.on("end", end);
  try {
    const scoped = { ...context, signal };
    const observer = stagingObservation(scoped, fixture.rate, signal, error => stop.abort(error));
    let failure: { error: unknown } | undefined;
    try {
      await restoreRecordedLoadout(bot, fixture.loadout, signal);
      validateCrystalPlan(bot, fixture.crystal, fixture.staircase);
      const original = await prepareStaging(observer.context, fixture.column, observer.probe, context);
      signal.throwIfAborted();
      validateCrystalPlan(bot, fixture.crystal, fixture.staircase);
      const navigation: ScenarioCall[] = [];
      await returnToStaging(async (action, input) => {
        const answer = await callForeground(observer.context, context, signal, action, input);
        navigation.push(answer);
        return answer;
      }, original, bot);
      const result = navigation[0];
      if (!result || result.result.status !== "succeeded")
        return { status: "failed", detail: `Staging return: ${JSON.stringify(result?.result)}` };
      signal.throwIfAborted();
      validateCrystalPlan(bot, fixture.crystal, fixture.staircase);
      const point = new Vec3(...fixture.crystal);
      const crystals = Object.values(bot.entities).filter(entity => entity.isValid && entity.name === "end_crystal" &&
        entity.position.distanceTo(point) < 0.1);
      if (crystals.length !== 1) throw new Error("The declared native crystal is not uniquely loaded");
      const next = await callForeground(observer.context, context, signal, "destroy_end_crystal",
        { entity_id: crystals[0]!.id, weapon: "melee", approach: "staircase" });
      signal.throwIfAborted();
      if (next.result.status !== "succeeded") return { status: "failed", detail: `Crystal action: ${JSON.stringify(next.result)}` };
      const grounded = await observer.probe("entity @s[nbt={OnGround:1b}]", "crystal-ground");
      if (!grounded.matched) throw new Error("The crystal action did not return a grounded actor");
      return { status: "succeeded" };
    } catch (error) { failure = { error }; throw error; }
    finally {
      try { observer.runtimeEnded(); }
      catch (cleanup) {
        if (failure) throw new AggregateError([failure.error, cleanup], String(failure.error), { cause: failure.error });
        throw cleanup;
      }
    }
  } finally { bot.off("death", death); bot.off("end", end); }
};
