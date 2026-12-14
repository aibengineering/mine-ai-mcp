// The scenario daemon: listens on a unix socket, owns the server pool and the scheduler, samples the machine, exits when idle.
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Scenario } from "mine-labs";
import { BenchState } from "./bench-canary.ts";
import { ClientsAhead } from "./client-ahead.ts";
import { loadScenarioServerConfig, portBlockOf, type PortBlock, type ScenarioServerConfig } from "./config.ts";
import { sampleLine } from "./daemon-lines.ts";
import { daemonListens } from "./daemon-client.ts";
import { acquireDaemonOwnership, type DaemonOwnership } from "./daemon-ownership.ts";
import { serveSocket } from "./daemon-socket.ts";
import { GameruleDefaultsCache } from "./gamerule-defaults.ts";
import { LabsServerFactory } from "./labs-server.ts";
import { runLabsTrial } from "./labs-trial.ts";
import { MachineProbe, residentMbOfPid } from "./machine-load.ts";
import { realMirrorPorts, ScenarioMirror, type MirrorPorts } from "./mirror.ts";
import { ModulesTrees, pruneModules } from "./mirror-modules.ts";
import { PortPairs } from "./port-block.ts";
import { ServerPool, type ServerFactory } from "./pool.ts";
import type { RunIo } from "./run-io.ts";
import { sampleOnce, type SamplerDeps } from "./sampler.ts";
import { Scheduler } from "./scheduler.ts";
import { createDaemonTemplateBuilds, type TemplateBuilds } from "./scheduler-template-build.ts";
import type { ScenarioServer } from "./scenario-server.ts";
import { PidFile, killLeftoverServers, procFs } from "./server-pids.ts";
import { installShutdownSignals } from "./shutdown-signals.ts";
import { rootSlug } from "./source-root.ts";
import { handleSubmit, type RunningSubmission } from "./submission-handler.ts";
import type { TrialRunner } from "./trial.ts";
import { prepareWorldRamDir, ramWorldMbFor, type WorldRamDir } from "./world-ram-dir.ts";
import { LaneWorldTemplates } from "./world-template-use.ts";

export interface DaemonOptions {
  readonly socketPath: string;
  readonly generationRoot?: string;
  readonly config: ScenarioServerConfig;
  /** Servers' worlds, the pid file; `.tmp/scenario-server` of the checkout that started the daemon. */
  readonly stateDir: string;
  readonly portBlock: PortBlock;
  readonly log: (message: string) => void;
  readonly factory?: ServerFactory;
  readonly runTrial?: TrialRunner;
  readonly machine?: SamplerDeps["machine"];
  readonly residentMbOf?: SamplerDeps["residentMbOf"];
  readonly runIo?: RunIo;
  /** Boots the scenario clients ahead of their trials; by default only with the real trial runner (a test's runner never takes one). */
  readonly clientsAhead?: ClientsAhead;
  /** Starts each submission's clients from a snapshot of its worktree on ext4; by default only with the real trial runner (a test's runner runs no client, so it syncs nothing). */
  readonly mirror?: DaemonMirror;
  /** Builds a missing template world while nothing runs; by default only with the real server factory and `WORLD_TEMPLATE=1` (a test's fake factory starts no flat server to learn the key from). */
  readonly templateBuilds?: TemplateBuilds;
}

/** What the daemon asks of the scenario mirror: snapshots for its submissions, a prune at its start and end, and the end of the installs it started. */
export interface DaemonMirror extends Pick<ScenarioMirror, "acquire" | "prune"> {
  /** Resolves when no `node_modules` install of this daemon runs. */
  settled(): Promise<void>;
}

/** A tree of `node_modules` nobody linked and nobody used for this long is deleted (spec D4). */
const MODULES_UNUSED_MAX_AGE_MS = 7 * 86_400_000;

/**
 * The daemon's mirror: one `ModulesTrees` for the whole process (two in one process would share `<hash>.tmp-<pid>`), its snapshots under a directory
 * named by the socket, with the daemon's pid in it: a worker's daemon (`--socket`) prunes another's directory only once that pid is dead. `ports` replaces the real `run`, `mounts` and `now` (tests).
 */
export function createDaemonMirror(options: { readonly config: ScenarioServerConfig; readonly socketPath: string; readonly log: (message: string) => void; readonly ports?: Partial<Pick<MirrorPorts, "run" | "mounts" | "now">>; readonly slowSyncNoticeMs?: number }): DaemonMirror {
  const { config, log } = options;
  const trees = new ModulesTrees({ mirrorDir: config.mirrorDir, boundMs: config.modulesInstallBoundMs, log });
  const mirror = new ScenarioMirror(
    { mirrorDir: config.mirrorDir, daemonSlug: rootSlug(options.socketPath), enabled: config.mirror === 1, syncBoundMs: config.mirrorSyncBoundMs, slowSyncNoticeMs: options.slowSyncNoticeMs, log },
    {
      ...realMirrorPorts, ...options.ports,
      modulesFor: root => trees.modulesFor(root),
      pruneModules: linked => pruneModules(config.mirrorDir, linked, MODULES_UNUSED_MAX_AGE_MS),
    },
  );
  return { acquire: (cwd, signal, notify) => mirror.acquire(cwd, signal, notify), prune: () => mirror.prune(), settled: () => trees.settled() };
}

/** Before the daemon exits: a `node_modules` install in progress ends first (its bound is a few seconds), so the next daemon finds the tree; a failing prune is logged, never held against the stop. */
async function settleAndPruneMirror(mirror: DaemonMirror, log: (message: string) => void): Promise<void> {
  try {
    await mirror.settled();
    await mirror.prune();
  } catch (error) {
    log(`mirror prune at stop failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface Daemon {
  /** Resolves when the daemon has stopped every server and closed the socket. */
  readonly stopped: Promise<void>;
  stop(): Promise<void>;
}

const SHUTDOWN_DRAIN_POLL_MS = 50;

/** The pristine server a version's gamerule defaults are read from: one per version, replaced if it left the pool. */
function probeServers(pool: ServerPool, config: ScenarioServerConfig, now: () => number) {
  const probes = new Map<string, { readonly id: string; readonly ready: Promise<ScenarioServer> }>();
  return (version: string, example: Scenario): Promise<ScenarioServer> => {
    const known = probes.get(version);
    if (known && pool.get(known.id)) return known.ready;
    const managed = pool.startServer({ kind: "shared", key: `probe:${version}`, heapMb: config.sharedHeapMb, setup: [], scenario: example }, now());
    probes.set(version, { id: managed.id, ready: managed.ready });
    return managed.ready;
  };
}

/** The daemon's RAM dir for lane servers' roots (after the sweep of dead daemons' dirs), or null with the log line of why not; none for a test's own factory. */
async function worldsInRam(options: DaemonOptions): Promise<WorldRamDir | null> {
  const { config, log, socketPath } = options;
  if (options.factory) return null;
  if (config.worldRam !== 1) log("worlds on disk (WORLD_RAM=0)");
  else if (config.worldTemplate !== 1) log("worlds on disk (WORLD_TEMPLATE=0: no template world to copy)");
  else {
    const ram = await prepareWorldRamDir({ config, socketPath, log });
    if (ram) log(`worlds in RAM under ${ram.dir}`);
    return ram;
  }
  return null;
}

/**
 * The daemon's server factory and template builds (the real ones unless a test gave its own), after killing the java servers a dead daemon left; `ram` is the dir its stop removes,
 * `worldMbFor` the size the scheduler reserves in the ledger for a new lane server's RAM world (0 without a RAM dir).
 */
async function serverParts(options: DaemonOptions): Promise<{
  readonly factory: ServerFactory; readonly templateBuilds: TemplateBuilds | undefined; readonly ram: WorldRamDir | null; readonly worldMbFor: (version: string) => number;
}> {
  const { config, log, socketPath } = options;
  const serverRoot = join(options.stateDir, "servers");
  // Next to the socket, not in the checkout: a daemon started from another worktree still finds what a dead one left.
  const pidFile = new PidFile(`${socketPath}.pids`);
  await mkdir(serverRoot, { recursive: true });
  const leftovers = await killLeftoverServers(pidFile, procFs, pid => process.kill(pid, "SIGKILL"));
  if (leftovers.killed.length) log(`killed java servers left by a daemon that died: ${leftovers.killed.join(", ")}`);
  const ram = await worldsInRam(options);
  const ports = new PortPairs(options.portBlock);
  const templates = new LaneWorldTemplates({ config, log });
  const factory = options.factory ?? new LabsServerFactory({ serverRoot, ports, pidFile, config, log, templates, ramWorlds: ram ? { dir: ram.dir } : undefined });
  const templateBuilds = options.templateBuilds ?? (options.factory || config.worldTemplate !== 1 ? undefined : createDaemonTemplateBuilds({ config, log, templates, ports, pidFile }));
  templateBuilds?.pruneLeftovers();
  return { factory, templateBuilds, ram, worldMbFor: ramWorldMbFor(ram, templates) };
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon> {
  const ownership = await acquireDaemonOwnership(options.socketPath);
  try {
    if (await daemonListens(options.socketPath)) throw new Error(`another daemon already listens on ${options.socketPath}`);
    const daemon = await startOwnedDaemon(options, ownership);
    return {
      stopped: daemon.stopped.finally(() => ownership.release()),
      stop: () => daemon.stop().finally(() => ownership.release()),
    };
  } catch (error) {
    await ownership.release();
    throw error;
  }
}

/** Independent cleanup still finishes when an earlier resource or logger rejects; keep the first error. */
async function finishDaemonCleanup(steps: readonly (() => unknown)[]): Promise<void> {
  let failure: { error: unknown } | undefined;
  for (const step of steps) {
    try { await step(); } catch (error) { failure ??= { error }; }
  }
  if (failure) throw failure.error;
}

/** A post-bind failure has no returned handle, so roll it back before propagating its original error. */
async function finishDaemonStartup(options: DaemonOptions, sample: () => Promise<void>, daemon: Daemon): Promise<Daemon> {
  try {
    options.log(`daemon listening on ${options.socketPath}, ports ${options.portBlock.first}-${options.portBlock.last}`);
    void sample();
    return daemon;
  } catch (error) {
    await Promise.allSettled([daemon.stop(), daemon.stopped]);
    throw error;
  }
}

async function startOwnedDaemon(options: DaemonOptions, ownership: DaemonOwnership): Promise<Daemon> {
  const { config, log, socketPath } = options;
  const now = () => Math.round(monotonicNow());
  const { factory, templateBuilds, ram, worldMbFor } = await serverParts(options);
  const pool = new ServerPool(factory, config, log);
  const clientsAhead = options.clientsAhead ?? (options.runTrial ? undefined : new ClientsAhead({ config, log, now }));
  const scheduler = new Scheduler({ pool, config, now, log, runTrial: options.runTrial ?? runLabsTrial, runIo: options.runIo, clientsAhead, templateBuilds, worldMbFor });
  const mirror = options.mirror ?? (options.runTrial ? undefined : createDaemonMirror({ config, socketPath, log }));
  // Not awaited by the listen: a first prune over a large mirror must not delay the first submit.
  if (mirror) void mirror.prune().catch((error: unknown) => log(`mirror prune failed: ${error instanceof Error ? error.message : String(error)}`));
  const defaults = new GameruleDefaultsCache(probeServers(pool, config, now));
  const bench = new BenchState(config.waitReportMs);
  const submissions = new Set<RunningSubmission>();
  const stopped = Promise.withResolvers<void>();
  let lastActivityAt = now();
  let stopRequested = false;
  let stopping: Promise<void> | undefined;
  let sampling = false;
  /** No trial runs, none is queued and no submission is being prepared: the moment a template build may start. */
  const trialsIdle = (): boolean => scheduler.runningCount === 0 && scheduler.queuedCount === 0 && submissions.size === 0;
  /** A running build keeps the daemon alive: its server and its chunks are minutes of work nobody asked to lose. */
  const idle = (): boolean => trialsIdle() && !templateBuilds?.active;
  const samplerDeps: SamplerDeps = {
    pool, scheduler, config, now, log, machine: options.machine ?? new MachineProbe(), residentMbOf: options.residentMbOf ?? residentMbOfPid,
  };

  const sample = async (): Promise<void> => {
    if (sampling) return;
    sampling = true;
    try {
      await templateBuilds?.sampleResident(samplerDeps.residentMbOf);
      await sampleOnce(samplerDeps);
      const report = scheduler.sampleReport();
      if (report) log(sampleLine(report));
      if (report) await templateBuilds?.startIfDue({ idle: trialsIdle, ledgerMb: report.ledgerMb });
    } catch (error) {
      log(`sample failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      sampling = false;
    }
    if (!idle()) lastActivityAt = now();
    else if (stopRequested || now() - lastActivityAt >= config.daemonIdleMs) void stop();
  };

  const socket = await serveSocket(socketPath, {
    submit: (message, send) => {
      const running = handleSubmit({ scheduler, defaults, config, send, mirror, bench, stateDir: options.stateDir }, message);
      submissions.add(running);
      void running.finished.finally(() => submissions.delete(running));
      return running;
    },
    status: () => `${scheduler.runningCount} running, ${scheduler.queuedCount} queued, servers: ${pool.readings().map(reading => `${reading.id}:${reading.status}`).join(" ") || "none"}`,
    // A build is up to 180 s of work nobody waits for: a stop request ends it now, and no other starts.
    requestStop: () => { stopRequested = true; void templateBuilds?.stop(); },
    isStopping: () => stopRequested || stopping !== undefined,
    touch: () => { lastActivityAt = now(); },
    cleanupFailed: error => log(`socket cleanup failed: ${error instanceof Error ? error.message : String(error)}`),
  }, ownership, options.generationRoot);
  const timer = setInterval(() => { void sample(); }, config.sampleEveryMs);
  const stop = (): Promise<void> => stopping ??= finishDaemonCleanup([
    () => clearInterval(timer),
    () => scheduler.cancelAll("daemon stopping"),
    async () => {
      const drainUntil = now() + 2 * config.restoreBoundMs + 1_000;
      while (scheduler.runningCount > 0 && now() < drainUntil) await new Promise(done => setTimeout(done, SHUTDOWN_DRAIN_POLL_MS));
    },
    () => templateBuilds?.stop(),
    () => pool.stopAll(),
    () => ram?.remove().catch((error: unknown) => log(`removing the RAM worlds dir failed: ${error instanceof Error ? error.message : String(error)}`)),
    () => mirror && settleAndPruneMirror(mirror, log),
    () => socket.close(),
    () => log("daemon stopped"),
  ]).then(() => stopped.resolve(), (error: unknown) => { stopped.reject(error); throw error; });
  return finishDaemonStartup(options, sample, { stopped: stopped.promise, stop });
}

/** `bun daemon.ts [--socket <path>] [--port <base>]`, started by `submit`. */
async function runDaemonCli(args: readonly string[]): Promise<void> {
  const option = (name: string): string | undefined => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
  const config = loadScenarioServerConfig({ ...process.env, ...(option("--socket") ? { MINE_AI_SCENARIO_SOCKET_PATH: option("--socket") } : {}) });
  const base = option("--port");
  const daemon = await startDaemon({
    socketPath: config.socketPath, config, stateDir: resolve(".tmp/scenario-server"), portBlock: portBlockOf(base === undefined ? undefined : Number(base)),
    log: message => console.log(`${new Date().toISOString()} ${message}`),
  });
  installShutdownSignals(async () => { await daemon.stop(); });
  await daemon.stopped;
  process.exit(0);
}

if (import.meta.main) await runDaemonCli(process.argv.slice(2));
