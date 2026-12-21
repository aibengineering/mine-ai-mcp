/** Run one Mine Labs driver with a prepared bot and the Minecraft runtime. */
import { monotonicNow } from "../../src/utils/monotonic-clock.ts";
import path from "node:path";
import { mkdtempDisposable } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { realpathSync } from "node:fs";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { runNodeClient, type ClientCompletion, type NodeClientSession } from "mine-labs/client";
import {
  createMinecraftRuntime,
  type Action,
  type ActionOutput,
  type ActionResult,
  type MinecraftRuntime,
  type MinecraftRuntimeOptions,
} from "@aibengineering/mine-ai-mcp";
import { createScenarioBot, prepareScenarioBot } from "./scenario-bot.ts";
import { openScenarioHighlighter } from "./scenario-highlighter.ts";
import type { ScenarioContext, ScenarioRun, ScenarioCall } from "./scenario.ts";
import { WITHOUT_RUNTIME_FLAG, parseClientHostArgs } from "./client-host-args.ts";
import { arenaFrame, decodeArena, type ArenaFrame } from "./arena/frame.ts";
import { clientBootedLine } from "./client-boot-marker.ts";
import type { SurvivalReceipt } from "../../src/survival/evidence/contract.ts";
import { hasTerminalAcknowledgement, hasTerminalParticipant, rejectTerminalEvidence } from "./terminal-rejection.ts";
import { observeScenarioTransport, reportScenarioCleanup, runObservedScenario, scenarioFailureDetail, type ScenarioTransport } from "./scenario-transport.ts";

interface ScenarioDriver {
  readonly run: ScenarioRun;
  readonly scenarioRuntimeOptions?: (params: unknown) => Pick<MinecraftRuntimeOptions, "collectionRandom">;
}

/** True when this file is the process's entry: run directly, or named by `process.argv[1]` (the ESM entry idiom). */
function isProcessEntry(): boolean {
  if (import.meta.main) return true;
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(path.resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // A missing entry path is not this file.
    return false;
  }
}

// Runs as the process's entry: `bun run` of this file, or a probe that sets `process.argv[1]` to this file before importing it.
// Imported by a test runner (argv[1] is the runner), it stays inert.
if (isProcessEntry()) {
  const { driverFile, withRuntime } = parseClientHostArgs(process.argv.slice(2));
  const driverLoading = loadDriver(driverFile).then(
    (driver) => ({ driver }),
    (cause: unknown) => ({ cause }),
  );
  void driverLoading.then(() => process.stdout.write(clientBootedLine()));
  await runNodeClient((session) => runScenario(withRuntime, session, driverLoading).catch(cause => { throw rejectUnusableTerminal(session, cause); }));
}

/** A mounted capture owns cutoff even for product failures; only a host with no usable participant rejects. */
function rejectUnusableTerminal(session: NodeClientSession, cause: unknown): unknown {
  const env = { ...process.env, ...session.env };
  if (env.MINE_AI_RAISED_STEP_TERMINAL !== "1" || session.signal.aborted) return cause;
  let failure = cause;
  try {
    if (!env.MINE_LABS_ARTIFACTS_DIR) throw new Error("terminal rejection requires MINE_LABS_ARTIFACTS_DIR");
    const identity = { artifacts: env.MINE_LABS_ARTIFACTS_DIR, scenario: session.scenario.name ?? "unnamed" };
    for (const probe of [hasTerminalAcknowledgement, hasTerminalParticipant]) {
      try { if (probe(identity)) return cause; }
      catch (error) { failure = new AggregateError([failure, error], `${String(failure)}; terminal ownership probe failed: ${String(error)}`, { cause: failure }); }
    }
    rejectTerminalEvidence({ ...identity, error: failure });
    return failure;
  } catch (secondary) {
    return new AggregateError([failure, secondary], `${failure instanceof Error ? failure.message : String(failure)}; terminal rejection publication failed: ${String(secondary)}`, { cause: failure });
  }
}

async function runScenario(withRuntime: boolean, session: NodeClientSession, driverLoading: Promise<{ driver: ScenarioDriver } | { cause: unknown }>): Promise<void> {
  // A host booted before its trial gets the lane's environment in init, over the one it was spawned with (the later
  // value wins); started the old way init carries none and the environment is the process's own.
  Object.assign(process.env, session.env);
  const loaded = await driverLoading;
  if ("cause" in loaded) throw loaded.cause;
  const { driver } = loaded;
  // Read before the bot exists: a malformed lane offset must fail the client, never run it at offset zero inside a lane.
  const arena = arenaFrame(decodeArena(process.env));
  session.signal.throwIfAborted();
  // The observer detaches before this private close signal reaches the bot creator (DM2, 2026-12-05).
  const closing = new AbortController();
  const bot = createScenarioBot({ ...session, signal: closing.signal });
  await runObservedScenario(bot, session, async transport => {
    await prepareScenarioBot(bot, session);
    return withRuntime ? await runWithRuntime(driver, bot, session, arena, transport) : await runWithoutRuntime(driver.run, bot, session, arena);
  }, () => closing.abort());
}

/** The runtime is disposed before this promise resolves and completion is reported. */
export async function runWithRuntime(driver: ScenarioDriver, bot: Bot, session: NodeClientSession, arena: ArenaFrame, observed?: ScenarioTransport): Promise<ClientCompletion> {
  const transport = observed ?? observeScenarioTransport(bot, session);
  try { return transport.finish(await runRuntimeDriver(driver, bot, session, arena, transport)); }
  catch (cause) {
    const detail = scenarioFailureDetail(cause);
    transport.assertConnected(detail);
    if (cause instanceof SuppressedError || cause instanceof AggregateError) throw new Error(detail, { cause });
    throw cause;
  }
  finally { if (!observed) transport.dispose(); }
}

/** Resource disposal finishes before delivery, so a disposal fault cannot erase the connection cause. */
async function runRuntimeDriver(driver: ScenarioDriver, bot: Bot, session: NodeClientSession, arena: ArenaFrame, transport: ScenarioTransport): Promise<ClientCompletion> {
  const retainEvidence = process.env.MINE_AI_SCENARIO_EVIDENCE === "1";
  const artifacts = retainEvidence ? process.env.MINE_LABS_ARTIFACTS_DIR : undefined;
  if (retainEvidence && !artifacts) throw new Error("Retaining scenario evidence requires MINE_LABS_ARTIFACTS_DIR.");

  // Dispose in reverse order: let the runtime flush its incidents, then remove
  // their temporary directory, including on failure or cancellation.
  const scratch = artifacts ? undefined : await mkdtempDisposable(path.join(tmpdir(), "mine-ai-scenario-"));
  await using _scratchCleanup = reportScenarioCleanup(scratch, session);
  const incidents = artifacts ? path.join(artifacts, session.username, "incidents") : scratch!.path;
  const overlay = await openScenarioHighlighter(bot, session);
  await using _overlayCleanup = reportScenarioCleanup(overlay, session);
  const observers = new Set<(receipt: SurvivalReceipt) => void>();
  const navigationObservers = new Set<Parameters<ScenarioContext["onNavigationEvent"] & {}>[0]>();
  let observerFailure: { error: unknown } | undefined;
  const collectionRandom = driver.scenarioRuntimeOptions?.(session.scenario.params).collectionRandom;
  const runtime = await createMinecraftRuntime(bot, { ...runtimeOptions(session, artifacts, incidents, transport), collectionRandom, highlighter: overlay?.highlighter,
    onSurvivalReceipt: (receipt) => { for (const observer of observers) { try { observer(receipt); } catch (error) { observerFailure ??= { error }; } } } });
  await using _runtimeCleanup = reportScenarioCleanup(runtime, session);
  const unsubscribeNavigation = runtime.navigation.onEvent(event => {
    const status = runtime.status().survival;
    for (const observer of navigationObservers) { try { observer(event, { requestId: status.request?.requestId ?? null, current: status.owner.current }); } catch (error) { observerFailure ??= { error }; } }
  });
  try {
    overlay?.follow(runtime.navigation);
    const context = scenarioContextOf(bot, session, arena, (action, input, options) => callScenarioAction(runtime, session, transport, action, input, options));
    const completion = await runTimedDriver((input) => driver.run({ ...input, onSurvivalReceipt: (observer) => {
      observers.add(observer); return () => { observers.delete(observer); };
    }, onNavigationEvent: (observer) => { navigationObservers.add(observer); return () => { navigationObservers.delete(observer); }; } }), context, session);
    return observerFailure === undefined ? completion : { status: "failed", detail: `scenario observer failed: ${String(observerFailure.error)}` };
  } finally { unsubscribeNavigation(); navigationObservers.clear(); observers.clear(); }
}

/** The driver on the bare bot, no runtime created (`--without-runtime`): `call` refuses, everything else is the same. */
async function runWithoutRuntime(driver: ScenarioRun, bot: Bot, session: NodeClientSession, arena: ArenaFrame): Promise<ClientCompletion> {
  const context = scenarioContextOf(bot, session, arena, async (action) => {
    throw new Error(`'${action}' cannot run: this scenario's client runs ${WITHOUT_RUNTIME_FLAG}`);
  });
  return await runTimedDriver(driver, context, session);
}

/** What a driver receives: the scenario, its lane, the bot and its client-side controls, and `call` for actions. */
function scenarioContextOf(bot: Bot, session: NodeClientSession, arena: ArenaFrame, call: ScenarioContext["call"]): ScenarioContext {
  let windowsOpened = 0;
  bot.on("windowOpen", () => {
    windowsOpened += 1;
  });
  return {
    scenario: session.scenario,
    username: session.username,
    arena,
    bot,
    signal: session.signal,
    log: (message) => session.log(message),
    progress: (reason) => session.progress(reason),
    waitForTicks: async (ticks) => {
      await bot.waitForTicks(ticks);
      session.signal.throwIfAborted();
    },
    physics: {
      pause: () => {
        bot.physicsEnabled = false;
      },
      resume: () => {
        bot.physicsEnabled = true;
      },
    },
    client: {
      setCell: async ([x, y, z], stateId) => bot.world.setBlockStateId(new Vec3(x, y, z), stateId),
      body: () => ({ ...bot.entity.position, onGround: bot.entity.onGround }),
      windowsOpened: () => windowsOpened,
    },
    call,
  };
}

/** Report prepared, wait for the start, then time the driver's run (preparation is outside the trial budget). */
async function runTimedDriver(driver: ScenarioRun, context: ScenarioContext, session: NodeClientSession): Promise<ClientCompletion> {
  session.signal.throwIfAborted();
  session.prepared();
  await session.start;
  session.signal.throwIfAborted();

  // Preparation is outside the trial budget; only the driver's run is timed.
  const startedAt = monotonicNow();
  try {
    const completion = await driver(context);
    const detail = [completion.detail, `duration ${monotonicNow() - startedAt} ms`].filter(Boolean).join("; ");
    return { ...completion, detail };
  } catch (cause) {
    session.signal.throwIfAborted();
    const failure = rejectUnusableTerminal(session, cause);
    const error = failure instanceof Error ? failure.message : String(failure);
    const detail = [error, `duration ${monotonicNow() - startedAt} ms`].filter(Boolean).join("; ");
    return { status: "failed", detail };
  }
}

/** Record and execute an action; the driver decides whether its result passes. */
async function callScenarioAction(
  runtime: MinecraftRuntime,
  session: NodeClientSession,
  transport: ScenarioTransport,
  actionName: string,
  input: Record<string, unknown>,
  options: { readonly signal?: AbortSignal } = {},
): Promise<ScenarioCall> {
  transport.assertConnected();
  const action = runtime.actions.find((candidate) => candidate.name === actionName);
  if (!action) throw new Error(`The Minecraft runtime registers no '${actionName}' action.`);
  const rationale = `Scenario '${session.scenario.name ?? "unnamed"}' requested it.`;
  session.log(`${actionName} ${JSON.stringify(input)}`);
  const requestId = runtime.recordActionRequest({
    actionName,
    rationale,
    requestedAt: new Date().toISOString(),
    request: input,
  });
  const output: ActionOutput<string, ActionResult> = await runtime.run(
    action, input, options.signal ? AbortSignal.any([session.signal, options.signal]) : session.signal, requestId,
  );
  const summary = summarise(action, output);
  runtime.recordActionResponse({
    requestId,
    respondedAt: new Date().toISOString(),
    durationMs: output.durationMs,
    status: output.result.status,
    response: { ...output, summary },
  });
  session.log(summary);
  transport.assertConnected(summary);
  return { ...output, summary, requestId };
}

function summarise(action: Action, output: ActionOutput<string, ActionResult>): string {
  const { result } = output;
  const runtimeFailure = "kind" in result && result.kind === "runtime_failure";
  const evidence = runtimeFailure ? `runtime failure: ${result.error}` : foldMarkdown(action.formatResult(result));
  const interruptions = output.interruptions?.length ? `; interrupted by ${output.interruptions.join(" | ")}` : "";
  return `${action.name} ${result.status} in ${output.durationMs} ms; ${evidence}${interruptions}`;
}

/** An action's Markdown report as one log line: bullets become clauses, emphasis is dropped. */
function foldMarkdown(markdown: string): string {
  return markdown
    .split("\n")
    .map((line) => line.trim().replace(/^[-*]\s+/u, "").replace(/\*\*|`/gu, ""))
    .filter((line) => line.length > 0)
    .join("; ");
}

/** Runtime behavior stays the same; only explicitly requested evidence survives the trial. */
function runtimeOptions(session: NodeClientSession, artifacts: string | undefined, incidents: string, transport: ScenarioTransport): MinecraftRuntimeOptions {
  const worldId = session.scenario.name ?? "scenario";
  return {
    incidents: { directory: incidents },
    // A scenario that damages the client's world on purpose (a ghost block) says so in its params.
    debugExecuteJavaScript: session.scenario.params?.debugExecuteJavaScript === true,
    botData: {
      // Repeated trials use in-memory SQLite. Persist the chronology only
      // when the host's evidence switch is enabled for an investigation.
      storage: artifacts ? { kind: "persistent", root: path.join(artifacts, "bot-data") } : { kind: "temporary" },
      identity: { worldId, scope: { kind: "bot", botId: session.username } },
    },
    onDisconnect: (reason) => { session.log(`runtime disconnected: ${reason}`); transport.note(reason); },
    // A scenario that shows the pinned watch shortens its ten minutes to seconds.
    ...(typeof session.scenario.params?.pinnedWindowMs === "number" && { pinned: { windowMs: session.scenario.params.pinnedWindowMs } }),
  };
}

/**
 * Load test behavior separately so scenarios can choose different logic while
 * sharing this host's bot setup, runtime lifetime and action recording.
 * Ordinary scenarios all select single-action.ts and vary their YAML action,
 * input and goals; only custom logic needs another driver module. Each module
 * exports run(context), which receives scenario data and recorded action calls.
 */
export async function loadDriver(file: string): Promise<ScenarioDriver> {
  const absolutePath = path.resolve(process.cwd(), file);
  const module = (await import(pathToFileURL(absolutePath).href)) as Record<string, unknown>;
  const { run } = module;
  if (typeof run !== "function") throw new Error(`scenario driver '${file}' must export run(context)`);
  if (module.scenarioRuntimeOptions !== undefined && typeof module.scenarioRuntimeOptions !== "function") throw new Error(`scenario driver '${file}' has invalid runtime options hook`);
  return { run: run as ScenarioRun, scenarioRuntimeOptions: module.scenarioRuntimeOptions as ScenarioDriver["scenarioRuntimeOptions"] };
}
