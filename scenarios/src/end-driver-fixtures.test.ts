/** Shared exported-run seam: replace only runtime actions and source recording, retaining driver waits. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { getEventListeners } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { scenarioDefinitionSchema } from "mine-labs";
import { installNativeDigClock } from "../../src/navigation/index.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../src/test-support/fake-bot/index.ts";
import { useNativeDigging } from "../../src/test-support/fake-bot/native-digging.ts";
import type { MineAiScenario } from "./scenario-client.ts";

/** Module replacements run in a child so they cannot affect unrelated driver tests. */
export function isolatedDriverTest(file: string, name: string, exercise: () => Promise<void>): void {
  test(name, async () => {
    if (process.env.FIRST_ENTRY_CANCEL_CHILD === "1") return await exercise();
    const result = spawnSync(process.execPath, ["test", "--timeout", "30000", file,
      "--test-name-pattern", `^${name}$`], {
      encoding: "utf8", env: { ...process.env, FIRST_ENTRY_CANCEL_CHILD: "1" },
      timeout: 30_000, // limit: five existing child groups took 4.87 s together, 2026-11-20.
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
  });
}

/** Preserve case-labelled failures while amortizing the existing isolated child startup. */
export function isolatedDriverCases<Case>(file: string, name: string, cases: readonly Case[], exercise: (sample: Case) => Promise<void>): void {
  isolatedDriverTest(file, name, async () => {
    const previousArtifacts = process.env.MINE_LABS_ARTIFACTS_DIR;
    for (const sample of cases) {
      try { await exercise(sample); }
      catch (cause) { throw new Error(`${name} ${JSON.stringify(sample)}`, { cause }); }
      finally {
        if (previousArtifacts === undefined) delete process.env.MINE_LABS_ARTIFACTS_DIR;
        else process.env.MINE_LABS_ARTIFACTS_DIR = previousArtifacts;
      }
    }
  });
}

/** World age, entity removal and health packets use the shared fake's measured contracts. */
export function trial(rate = 20, timePacketYet = true, dimension = "overworld", nativeDigging = false) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, dimension, server: { startAge: 1_000, ticksPerSecond: rate, timePacketYet } });
  if (nativeDigging) { useNativeDigging(harness); installNativeDigClock(harness.bot); }
  const added = listenersAddedSince(harness.bot);
  const clientAdded = listenersAddedSince(harness.bot._client);
  return { ...harness, assertClean: async (signal: AbortSignal) => {
    for (const event of harness.bot.eventNames()) assert.equal(added(String(event)), 0, String(event));
    for (const event of harness.bot._client.eventNames()) assert.equal(clientAdded(String(event)), 0, String(event));
    assert.equal(getEventListeners(signal, "abort").length, 0);
    assert.equal(clock.pendingTimers(), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
    await clock.advance(550_000, 1_000);
    assert.equal(clock.pendingTimers(), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  } };
}

const endActions = ["view_status", "set_survival_policy", "drop_item", "collect_block", "navigate",
  "destroy_end_crystal", "prepare_dragon_perch", "attack_dragon_perch", "shoot_dragon"];

/** Substitute the runtime's slow action boundary, using the real driver, clock, and entity observations. */
export async function endTrial(rate = 20, dimension = "the_end", source: Promise<void> = Promise.resolve()) {
  const { mock } = await import("bun:test");
  const h = trial(rate, true, dimension);
  const artifacts = await mkdtempDisposable("/dev/shm/end-driver-");
  const timers = h.clock.install();
  const previousArtifacts = process.env.MINE_LABS_ARTIFACTS_DIR;
  process.env.MINE_LABS_ARTIFACTS_DIR = artifacts.path;
  const controller = new AbortController();
  const progress: string[] = [], logs: string[] = [];
  let closed = 0;
  mock.module("./source-identity.ts", () => ({ recordSourceIdentity: () => source }));
  return { ...h, controller, progress, logs, artifacts: artifacts.path,
    async [Symbol.asyncDispose]() {
      timers[Symbol.dispose](); await artifacts.remove();
      if (previousArtifacts === undefined) delete process.env.MINE_LABS_ARTIFACTS_DIR;
      else process.env.MINE_LABS_ARTIFACTS_DIR = previousArtifacts;
    },
    spawnTower(x: number) { return h.entities.spawn({ name: "end_crystal", position: { x, y: 70, z: 0 } }); },
    spawnCloud() {
      const keys = h.bot.registry.entitiesByName.area_effect_cloud!.metadataKeys!;
      const metadata: unknown[] = [];
      metadata[keys.indexOf("particle")] = { type: "dragon_breath" }; metadata[keys.indexOf("radius")] = 7;
      return h.entities.spawn({ id: 433, name: "area_effect_cloud", position: { x: -27.3, y: 63, z: -20.4 }, metadata });
    },
    async assertClosed() { assert.equal(closed, 1); await h.assertClean(controller.signal); },
    start(run: MineAiScenario, phase: "crystals" | "perch" | "full", respond: (name: string, input: unknown, signal: AbortSignal) => unknown,
      isBusy = () => false, crystal_strategy = "mixed", params: Record<string, unknown> = {}) {
      mock.module("./runtime.ts", () => ({ openRuntime: async () => ({
        actions: endActions.map(name => ({ name })), status: () => ({ busy: isBusy() }),
        run: async ({ name }: { name: string }, input: unknown, signal: AbortSignal) => ({ action: name, durationMs: 0, ...await respond(name, input, signal) as object }),
        captureIncident: async () => ({}), flushIncidents: async () => {},
        [Symbol.asyncDispose]: async () => { closed++; },
      }) }));
      return run({ bot: h.bot, signal: controller.signal, log: line => logs.push(line), progress: reason => { progress.push(reason); },
        scenario: scenarioDefinitionSchema.parse({ players: [{ name: h.bot.username, pos: [0, 70, 0] }],
          params: { phase, call_gap_ticks: 0, crystal_strategy, ...params }, goal: { kind: "completion" } }),
        get navigation(): never { throw new Error("the action boundary owns navigation"); },
        get pathfinder(): never { throw new Error("the action boundary owns pathfinding"); },
      });
    },
  };
}
