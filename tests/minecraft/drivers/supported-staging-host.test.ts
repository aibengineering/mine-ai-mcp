// Host and delivery controls for the supported staging scenarios.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import path from "node:path";
import { compileScenario, launchScenarioClient, loadScenario, scenarioDefinitionSchema, scenarioSchema } from "mine-labs";
import type { ClientCompletion } from "mine-labs/client";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { arenaFrame } from "../arena/frame.ts";
import * as staging from "./supported-staging.ts";
import { residualDigest, verifyResidual } from "./residual-verification.ts";

test("supported staging translates both the column and crystal into the actor's arena", () => {
  const scenario = scenarioDefinitionSchema.parse({
    players: [{ name: "Actor", pos: [12.5, 64, 0.5] }],
    params: { column: [12, 61, 0], crystal: [0.5, 67, 20.5], rate: 10 },
    goal: { kind: "completion" },
  });
  assert.deepEqual(staging.supportedStagingCoordinates({ scenario, arena: arenaFrame({ x: 64, z: -1536 }) }), {
    column: [76, 61, -1536], crystal: [64.5, 67, -1515.5], rate: 10,
  });
});

test("the fixture translates every declared staircase cell without changing its recorded loadout", () => {
  const scenario = scenarioDefinitionSchema.parse({
    players: [{ name: "Actor", pos: [12.5, 64, 0.5] }],
    params: { column: [12, 61, 0], crystal: [0.5, 64, 20.5], rate: 10,
      staircase: [{ position: [1, 60, 18], blockName: "end_stone" }], loadout: [[39, "end_stone", 9, 0]] },
    goal: { kind: "completion" },
  });
  assert.deepEqual(staging.supportedStagingCoordinates({ scenario, arena: arenaFrame({ x: 64, z: -1536 }) }), {
    column: [76, 61, -1536], crystal: [64.5, 64, -1515.5], rate: 10,
    staircase: [{ position: [65, 60, -1518], blockName: "end_stone" }], loadout: [[39, "end_stone", 9, 0]],
  });
});

test("the two exclusive End scenes differ only in name and actual/reset tick rate", async () => {
  const [fast, slow] = await Promise.all([20, 10].map(rate =>
    loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`)));
  const normalize = (scene: typeof fast, rate: number) => {
    assert.deepEqual(scene.tags, ["regression", "exclusive"]);
    assert.equal(scene.world.dimension, "the_end");
    assert.ok(scene.setup?.includes(`tick rate ${rate}`));
    assert.ok(scene.reset?.includes(`tick rate ${rate}`));
    assert.equal(scene.client.env.MINE_AI_RAISED_STEP_TERMINAL, undefined);
    const region = compileScenario(scene).region;
    assert.ok(region, "fixture geometry must be pinned");
    assert.ok(region.minX <= -15 && region.maxX >= 15 && region.minZ <= -6 && region.maxZ >= 36,
      `compiled pin omits fixture cells: ${JSON.stringify(region)}`);
    return { ...scene, name: "same-scene", params: { ...scene.params, rate: 0 },
      setup: scene.setup?.filter(line => !line.startsWith("tick rate ")),
      reset: scene.reset?.filter(line => !line.startsWith("tick rate ")) };
  };
  assert.deepEqual(normalize(fast, 20), normalize(slow, 10));
});

// One test per launch: a launch loads the whole host module graph in a fresh process (~3.5 s with the checkout on
// /mnt/c, ~0.3 s on WSL's disk), so ten launches in one test passed the 30 s hang limit there; each keeps that limit.
for (const rate of [20, 10]) for (const fault of ["none", "missing", "digest", "source", "json"] as const) {
  test(`the actual host at ${rate} tps ${fault === "none" ? "loads the declared driver and passes the frozen witness identity" : `refuses a ${fault === "missing" ? "missing manifest" : fault === "json" ? "malformed manifest" : fault === "digest" ? "manifest with a wrong digest" : "frozen source that changed"}`}`, async () => {
    await using root = await mkdtempDisposable("/dev/shm/staging-host-");
    const artifacts = path.join(root.path, "artifacts"), frozen = path.join(root.path, "residual-source");
    mkdirSync(artifacts); mkdirSync(frozen);
    const source = readFileSync(path.join(import.meta.dirname, "supported-staging-condition.ts"), "utf8");
    writeFileSync(path.join(frozen, "supported-staging-condition.ts"), source);
    const scene = await loadScenario(`tests/minecraft/scenarios/dragon/supported-staging-${rate}.yaml`);
    const manifest = JSON.stringify({ version: 1, scenario: scene.name, rate, sourceHead: "a".repeat(40),
      conditionEntry: "supported-staging-condition.ts", files: { "supported-staging-condition.ts": residualDigest(source) } });
    const manifestFile = path.join(root.path, "residual-manifest.json");
    writeFileSync(manifestFile, manifest);
    if (fault === "json") writeFileSync(manifestFile, "{");
    if (fault === "source") writeFileSync(path.join(frozen, "supported-staging-condition.ts"), "altered\n");
    const driver = path.resolve("tests/minecraft", scene.client.args[1]!);
    const scenario = scenarioSchema.parse({ ...scene, params: { ...scene.params, loadout: [[0, "end_stone", 1, 0]] },
      client: { ...scene.client, cwd: undefined, command: process.execPath,
        args: ["--preload", path.join(import.meta.dirname, "residual-host-lifetime.test.ts"),
          path.resolve("tests/minecraft/client-host.ts"), driver],
        env: { ...scene.client.env, MINE_AI_RAISED_STEP_TERMINAL: "1", RESIDUAL_HOST_CONTROL: "1", RESIDUAL_HOST_RATE: String(rate), RESIDUAL_HOST_FAULT: "none",
          MINE_AI_RESIDUAL_INPUT: fault === "missing" ? "" : manifestFile,
          MINE_AI_RESIDUAL_MANIFEST_DIGEST: fault === "digest" ? "0".repeat(64) :
            residualDigest(fault === "json" ? "{" : manifest) } } });
    const stop = new AbortController(), completion = Promise.withResolvers<ClientCompletion>();
    const producer = createTerminalEvidence({ scenario, runDir: root.path, signal: stop.signal })!;
    producer.measurementStarted = true;
    const { client, ...definition } = scenario;
    const logs: string[] = [];
    const child = launchScenarioClient({ client, scenario: definition, host: "127.0.0.1", port: 1, username: "Actor",
      version: "1.21.4", artifactsDirectory: artifacts, log: line => logs.push(line), onChat() {},
      onCompletion: result => completion.resolve(result) });
    try {
      await child.ready; child.arranged(); await child.prepared; child.start();
      const answer = await completion.promise;
      assert.equal(answer.status, "failed", logs.join("\n"));
      if (fault !== "none") {
        assert.match(answer.detail ?? "", fault === "missing" ? /absolute frozen manifest/u : fault === "json" ? /JSON/u : /digest/u);
        assert.equal(logs.some(line => line.includes("CALL ")), false);
        assert.throws(() => readFileSync(path.join(artifacts, "residual.jsonl")), /ENOENT/u);
        return;
      }
      assert.match(answer.detail ?? "", /Invalid recorded inventory slot 0/u);
      assert.equal(readFileSync(path.join(artifacts, "residual-manifest.json"), "utf8"), manifest);
      assert.equal(readFileSync(path.join(artifacts, "residual-source/supported-staging-condition.ts"), "utf8"), source);
      const result = { scenario: scene.name!, outcome: "fail" as const, elapsedMs: 0,
        goal: { state: "failed" as const, detail: "invalid loadout" }, goalText: "completion" };
      await producer.cutoff(result); await producer.attempt(() => child.stop("native cleanup")); await producer.finalize(result);
      writeFileSync(path.join(root.path, "results.json"), JSON.stringify(result));
      const rows = readFileSync(path.join(artifacts, "residual.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
      assert.equal(rows[0].data.manifestDigest, residualDigest(manifest));
      assert.deepEqual(await verifyResidual(root.path, manifestFile), { complete: true, runtimeBoundary: "ended",
        exercised: false, condition: false, success: false, deaths: 0 });
    } finally { stop.abort(); await child.stop("control complete"); }
  });
}
