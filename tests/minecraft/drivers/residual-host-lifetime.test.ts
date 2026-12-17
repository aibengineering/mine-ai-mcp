/** Execute the unchanged host, real runtime, client JSONL protocol and native producer around post-return capture. */
import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";
import * as fs from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import path from "node:path";
import { scenarioSchema, launchScenarioClient } from "mine-labs";
import * as clientApi from "mine-labs/client";
import * as runtimeApi from "../../../src/index.ts";
import { createTerminalEvidence } from "../../../node_modules/mine-labs/src/trial/terminal-evidence.ts";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { residualDigest, verifyResidual } from "./residual-verification.ts";

if (process.env.RESIDUAL_HOST_CONTROL === "1") {
  const clock = createFakeClock({ mode: "manual" }), harness = createFakeBot({ clock, username: "Actor", loadedColumns: [], server: { ticksPerSecond: Number(process.env.RESIDUAL_HOST_RATE), startAge: 0 } });
  harness.bot.setMaxListeners(40); let disposed = false;
  const actualCreate = runtimeApi.createMinecraftRuntime, actualRun = clientApi.runNodeClient;
  mock.module("@aibengineering/mine-ai-mcp", () => ({ ...runtimeApi, createMinecraftRuntime: async (...args: Parameters<typeof actualCreate>) => {
    const runtime = await actualCreate(...args), dispose = runtime[Symbol.asyncDispose].bind(runtime);
    runtime[Symbol.asyncDispose] = async () => { await dispose(); disposed = true; }; return runtime;
  } }));
  // Only connection/preparation are injected; all driver, runtime disposal and client/producer protocol code executes.
  mock.module(path.resolve(import.meta.dirname, "../scenario-bot.ts"), () => ({ createScenarioBot: () => harness.bot,
    prepareScenarioBot: async (_bot: unknown, session: clientApi.NodeClientSession) => { session.ready(); await session.arranged; }, closeScenarioBot() {} }));
  mock.module("mine-labs/client", () => ({ ...clientApi, runNodeClient: (run: Parameters<typeof actualRun>[0]) => actualRun(async session => {
    const finish = session.finish.bind(session); session.finish = completion => {
      assert.equal(disposed, true, "actual runtime disposal precedes completion"); finish(completion);
      const artifacts = process.env.MINE_LABS_ARTIFACTS_DIR!;
      if (process.env.RESIDUAL_HOST_FAULT === "sink") { fs.renameSync(path.join(artifacts, "residual.jsonl"), path.join(artifacts, "saved.jsonl")); fs.mkdirSync(path.join(artifacts, "residual.jsonl")); }
      harness.bot._client.emit("block_change", { location: { x: 2, y: 63, z: 0 }, type: 0 });
      harness.combat.hurtBot(1, null); if (process.env.RESIDUAL_HOST_FAULT === "death") harness.bot.emit("death");
      fs.writeFileSync(path.join(artifacts, "host-disposed.json"), JSON.stringify({ disposed, completion }));
    }; await run(session);
  }) }));
} else test("actual host disposal leaves raw capture alive until native request, including late death and sink failure", async () => {
  for (const rate of [20, 10]) for (const fault of ["none", "death", "sink"]) {
    await using root = await mkdtempDisposable("/dev/shm/residual-host-"); const artifacts = path.join(root.path, "artifacts"); fs.mkdirSync(artifacts);
    const stop = new AbortController(), completion = Promise.withResolvers<clientApi.ClientCompletion>();
    const judge = "export const judge = rows => { const exercised = rows.some(r => r.kind === 'packet' && r.data.value.location?.x === 2); return { exercised, condition: true, success: exercised && !rows.some(r => r.kind === 'death') }; };\n";
    const manifest = JSON.stringify({ version: 1, scenario: "residual-host", rate, sourceHead: "a".repeat(40), conditionEntry: "judge.mjs", files: { "judge.mjs": residualDigest(judge) } });
    fs.mkdirSync(path.join(artifacts, "residual-source")); fs.writeFileSync(path.join(artifacts, "residual-source/judge.mjs"), judge);
    const manifestFile = path.join(artifacts, "residual-manifest.json"); fs.writeFileSync(manifestFile, manifest);
    const scenario = scenarioSchema.parse({ name: "residual-host", players: [{ name: "Actor" }], client: { command: process.execPath,
      args: ["--preload", import.meta.filename, path.resolve(import.meta.dirname, "../client-host.ts"), path.join(import.meta.dirname, "residual-host-driver.fixture.ts")],
      env: { RESIDUAL_HOST_CONTROL: "1", RESIDUAL_HOST_RATE: String(rate), RESIDUAL_HOST_FAULT: fault, RESIDUAL_HOST_MANIFEST: residualDigest(manifest),
        MINE_AI_RAISED_STEP_TERMINAL: "1", MINE_AI_SCENARIO_EVIDENCE: "1" } }, goal: { kind: "completion" } });
    const producer = createTerminalEvidence({ scenario, runDir: root.path, signal: stop.signal })!; producer.measurementStarted = true;
    const returned = Promise.withResolvers<void>();
    const logs: string[] = [], failure = fs.watch(artifacts, (_event, name) => { if (name === "capture-failed") stop.abort(new Error("actual sink failure")); if (name === "host-disposed.json") returned.resolve(); });
    const { client, ...definition } = scenario;
    const child = launchScenarioClient({ client, scenario: definition, host: "127.0.0.1", port: 1, username: "Actor", version: "1.21.4", artifactsDirectory: artifacts,
      log: line => logs.push(line), onChat() {}, onCompletion: answer => completion.resolve(answer) });
    try {
      await child.ready; child.arranged(); await child.prepared; child.start(); const answer = await completion.promise; await returned.promise;
      assert.equal(answer.status, "succeeded", logs.join("\n"));
      if (fault !== "sink") { const prefix = fs.readFileSync(path.join(artifacts, "residual.jsonl"), "utf8"); assert.ok(prefix.includes('"name":"block_change"'), "raw packet after runtime disposal missing"); }
      const result = { scenario: scenario.name!, outcome: fault === "death" ? "fail" as const : "pass" as const, elapsedMs: 0, goal: { state: "passed" as const, detail: "host completed" }, goalText: "completion" };
      await producer.cutoff(result); await producer.attempt(() => child.stop("native cleanup"));
      if (fault === "sink") { await assert.rejects(producer.finalize(result)); assert.equal(fs.existsSync(path.join(artifacts, "trial-terminal-ack.json")), false); }
      else {
        await producer.finalize(result); const rows = fs.readFileSync(path.join(artifacts, "residual.jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
        const boundary = rows.findIndex(row => row.kind === "runtime-ended"), native = rows.findIndex(row => row.kind === "packet" && row.data.name === "block_change");
        assert.ok(boundary > 0 && native > boundary); assert.ok(rows.some(row => row.kind === "packet" && row.data.name === "damage_event"));
        assert.equal(rows.filter(row => row.kind === "death").length, fault === "death" ? 1 : 0); assert.equal(rows.at(-1).kind, "cutoff");
        const final = JSON.parse(fs.readFileSync(path.join(artifacts, "trial-terminal.json"), "utf8")); assert.equal(final.qualified, true); assert.equal(final.ack.lastAdmissiblePacket, rows.at(-1).packet);
        fs.writeFileSync(path.join(root.path, "results.json"), JSON.stringify(result));
        assert.deepEqual(await verifyResidual(root.path, manifestFile), { complete: true, runtimeBoundary: "ended", exercised: true,
          condition: true, success: fault === "none", deaths: fault === "death" ? 1 : 0 });
      }
      assert.equal(JSON.parse(fs.readFileSync(path.join(artifacts, "host-disposed.json"), "utf8")).disposed, true);
    } catch (error) { throw new Error(logs.join("\n"), { cause: error }); }
    finally { failure.close(); stop.abort(); await child.stop("control complete"); }
  }
});
