/** Launch committed regressions through the actual host without private proof inputs. */
import assert from "node:assert/strict";
import test from "node:test";
import { mock } from "bun:test";
import path from "node:path";
import { mkdtempDisposable } from "node:fs/promises";
import { mkdirSync, readdirSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { launchScenarioClient, loadScenario, scenarioSchema, type Scenario } from "mine-labs";
import type { ClientCompletion, NodeClientSession } from "mine-labs/client";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";

/** Launches a scene's client through the control preload at `rate`, with its env plus `extraEnv` and no private env of the caller's. */
function launchControlled(scene: Scenario, artifacts: string, rate: number, extraEnv: Record<string, string>) {
  const { client, ...definition } = scene;
  const scenario = scenarioSchema.parse({ ...definition, client: { ...client, command: process.execPath, cwd: undefined,
    args: ["--preload", import.meta.filename, path.resolve("tests/minecraft", client.args[0]!),
      path.resolve("tests/minecraft", client.args[1]!)],
    env: { ...client.env, REGRESSION_LAUNCH_CONTROL: "1", REGRESSION_LAUNCH_RATE: String(rate), ...extraEnv } } });
  const previous = Object.entries(process.env).filter(([key]) => key.startsWith("MINE_AI_") || key.startsWith("MINE_LABS_"));
  const completion = Promise.withResolvers<ClientCompletion>(), logs: string[] = [];
  const child = (() => {
    try {
      for (const [key] of previous) delete process.env[key];
      return launchScenarioClient({ client: scenario.client, scenario: definition, host: "127.0.0.1", port: 1,
        username: "Actor", version: "1.21.4", artifactsDirectory: artifacts, log: line => logs.push(line),
        onChat() {}, onCompletion: completion.resolve });
    } finally { for (const [key, value] of previous) process.env[key] = value; }
  })();
  return { child, completion, logs };
}

if (process.env.REGRESSION_LAUNCH_CONTROL === "1") {
  const clock = createFakeClock({ mode: "manual" });
  const h = createFakeBot({ clock, groundY: null, server: { ticksPerSecond: Number(process.env.REGRESSION_LAUNCH_RATE) },
    cells: { "8,-60,0": "obsidian", "7,-61,0": "stone" } });
  h.bot.setMaxListeners(50);
  // The transport stops at the first fixture command; driver loading and preflight remain real.
  h.bot.chat = command => { throw new Error(`FIRST_DRIVER_ACTION ${command}`); };
  mock.module(path.resolve(import.meta.dirname, "../scenario-bot.ts"), () => ({
    createScenarioBot: () => h.bot,
    prepareScenarioBot: async (_bot: unknown, session: NodeClientSession) => { session.ready(); await session.arranged; },
    closeScenarioBot: () => h.server.stop(),
  }));
} else {
  // One test per launch: a launch loads the whole host module graph in a fresh process (~3.5 s with the checkout on
  // /mnt/c, ~0.3 s on WSL's disk), so ten launches in one test passed the 30 s hang limit there; each keeps that limit.
  const launches = ["bucket/raised-step-fall-rescue", "dragon/supported-staging"].flatMap(kind => [20, 10].flatMap(rate =>
    [false, true, ...(kind.startsWith("dragon") ? ["corrupt" as const] : [])].map(proof => ({ kind, rate, proof }))));
  for (const { kind, rate, proof } of launches) {
    test(`${kind} at ${rate} tps: ${proof === false ? "the catalog launch reaches the first action" : `the ${proof === "corrupt" ? "corrupt-manifest" : "proof"} launch refuses unusable inputs`}`, async () => {
      await using root = await mkdtempDisposable("/dev/shm/regression-launch-");
      const artifacts = path.join(root.path, "artifacts"); mkdirSync(artifacts);
      const corrupt = path.join(root.path, "manifest.json"); writeFileSync(corrupt, "{");
      const scene = await loadScenario(`tests/minecraft/scenarios/${kind}-${rate}.yaml`);
      const { child, completion, logs } = launchControlled(scene, artifacts, rate, {
        ...(proof ? { MINE_AI_RAISED_STEP_TERMINAL: "1" } : {}),
        ...(proof === "corrupt" ? { MINE_AI_RESIDUAL_INPUT: corrupt, MINE_AI_RESIDUAL_MANIFEST_DIGEST: createHash("sha256").update("{").digest("hex") } : {}) });
      try {
        await child.ready; child.arranged(); await child.prepared; child.start();
        const answer = await completion.promise;
        assert.equal(answer.status, "failed", logs.join("\n"));
        assert.match(answer.detail ?? "", proof ? proof === "corrupt" ? /JSON/u : kind.startsWith("bucket") ? /requires.*instrument/iu : /requires residual artifacts and manifest/u :
          kind.startsWith("bucket") ? /FIRST_DRIVER_ACTION \/spawnpoint/u : /FIRST_DRIVER_ACTION \/item replace/u, logs.join("\n"));
        const negative = path.join(artifacts, "trial-terminal-rejected.json");
        if (proof) {
          const record = JSON.parse(readFileSync(negative, "utf8"));
          assert.equal(record.runDir, root.path); assert.equal(record.scenario, scene.name);
          assert.ok(record.error.includes(answer.detail!.split("; duration")[0]!));
        } else assert.equal(existsSync(negative), false);
      } finally { await child.stop("launch control complete"); }
    });
  }

  /** Catalog scenes (`scenarios/`, recursive) whose client driver reads a private input, found from the files, never typed. */
  async function privateInputScenes(): Promise<string[]> {
    const root = "tests/minecraft/scenarios";
    const picked: string[] = [];
    for (const entry of readdirSync(root, { recursive: true }).map(String).filter(name => name.endsWith(".yaml")).sort()) {
      const file = path.join(root, entry), { client } = await loadScenario(file);
      // A client with a single argument has no driver file of its own to read.
      if (client.args[1] === undefined) continue;
      if (/MINE_AI_RESIDUAL_|MINE_LABS_ARTIFACTS_DIR/u.test(readFileSync(path.resolve("tests/minecraft", client.args[1]), "utf8"))) picked.push(file);
    }
    return picked;
  }

  // Found at collection, so each scene is its own test with its own limit; the scan reads every scene file and is no launch.
  const privateScenes = await privateInputScenes();
  test("some catalog scene has a driver that reads a private input", () => {
    assert.ok(privateScenes.length > 0, "no catalog scene reads a private input: the list is empty");
  });
  for (const file of privateScenes) {
    test(`${file} runs without its private inputs`, async () => {
      const scene = await loadScenario(file);
      const rate = Number(scene.setup?.find(line => line.startsWith("tick rate"))?.split(" ").at(-1) ?? 20);
      await using root = await mkdtempDisposable("/dev/shm/regression-launch-");
      const artifacts = path.join(root.path, "artifacts"); mkdirSync(artifacts);
      const { child, completion, logs } = launchControlled(scene, artifacts, rate, {});
      try {
        await child.ready; child.arranged(); await child.prepared; child.start();
        const answer = await completion.promise;
        assert.equal(answer.status, "failed", logs.join("\n"));
        assert.match(answer.detail ?? "", /FIRST_DRIVER_ACTION /u, `${file}: ${answer.detail}\n${logs.join("\n")}`);
        assert.doesNotMatch(answer.detail ?? "", /requires/u, file);
      } finally { await child.stop("launch control complete"); }
    });
  }
}
