// Starting the daemon from `submit`: one daemon per socket, enforced by a non-blocking flock held for the daemon's life.
import { monotonicNow } from "../../../src/utils/monotonic-clock.ts";
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { daemonListens } from "./daemon-client.ts";
import { forwardedEnv } from "./submit-args.ts";

export const DAEMON_START_TIMEOUT_MS = 60_000;
const START_POLL_MS = 200;

/** One lock per socket, named after it: the default socket's lock lives beside it, outside /tmp. */
export function daemonLockPath(socketPath: string): string {
  return `${socketPath}.lock`;
}

/** Direct entry: startDaemon acquires ownership for CLI and in-process callers alike. */
export function daemonCommand(daemonFile: string, socketPath: string | undefined, port: number | undefined, bun: string): string[] {
  return [bun, daemonFile, ...(socketPath ? ["--socket", socketPath] : []), ...(port !== undefined ? ["--port", String(port)] : [])];
}

/** The daemon's environment: the submitter's, minus the variables meant for its own clients (each submission brings those itself). */
export function daemonEnv(env: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> {
  const clientOnly = new Set(Object.keys(forwardedEnv(env)));
  return Object.fromEntries(Object.entries(env).filter(([name]) => !clientOnly.has(name)));
}

/** Connects to the daemon on `socketPath`, starting one (detached, logging to `<repo>/.tmp/scenario-server/daemon.log`) when none listens. */
export async function ensureDaemon(options: { readonly socketPath: string; readonly legacySocketPath?: string; readonly port: number | undefined; readonly daemonFile: string; readonly repoRoot: string }): Promise<void> {
  if (await daemonListens(options.socketPath)) return;
  const legacySocketPath = options.legacySocketPath ?? "/tmp/mine-ai-scenarios.sock";
  if (await daemonListens(legacySocketPath)) {
    throw new Error(`A legacy daemon is listening on ${legacySocketPath}; stop it before starting a new daemon.`);
  }
  const logDir = join(options.repoRoot, ".tmp", "scenario-server");
  mkdirSync(logDir, { recursive: true });
  // The flock child opens the lock beside the socket, so its folder must exist before it starts (a first start, fresh home).
  mkdirSync(dirname(options.socketPath), { recursive: true });
  const log = openSync(join(logDir, "daemon.log"), "a");
  const [program, ...args] = daemonCommand(options.daemonFile, options.socketPath, options.port, process.execPath);
  spawn(program!, args, { cwd: options.repoRoot, env: daemonEnv(process.env), detached: true, stdio: ["ignore", log, log] }).unref();
  const deadline = monotonicNow() + DAEMON_START_TIMEOUT_MS;
  while (monotonicNow() < deadline) {
    if (await daemonListens(options.socketPath)) return;
    await new Promise(resolve => setTimeout(resolve, START_POLL_MS));
  }
  throw new Error(`no daemon listens on ${options.socketPath} ${DAEMON_START_TIMEOUT_MS / 1000}s after it was started; see ${join(logDir, "daemon.log")}`);
}
