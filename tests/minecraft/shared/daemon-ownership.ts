// Lifetime ownership of a daemon endpoint, held by a flock child until its parent's stdin pipe closes.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DAEMON_START_TIMEOUT_MS, daemonLockPath } from "./daemon-launch.ts";

export interface DaemonOwnership { release(): Promise<void> }
type OwnershipChild = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "once" | "removeListener" | "kill" | "exitCode" | "signalCode">;
export interface OwnershipPorts {
  readonly spawn: (lockPath: string) => OwnershipChild;
  readonly after: (ms: number, fire: () => void) => () => void;
}
const realPorts: OwnershipPorts = {
  spawn: lock => spawn("flock", ["-n", lock, "sh", "-c", 'printf "owned\\n"; cat >/dev/null']),
  after: (ms, fire) => { const timer = setTimeout(fire, ms); return () => clearTimeout(timer); },
};
const active = new WeakSet<DaemonOwnership>();
const endpoints = new WeakMap<DaemonOwnership, string>();

/** Refuses fabricated, released, dead-child or other-endpoint guards before any socket operation. */
export function assertDaemonOwnership(guard: DaemonOwnership, socketPath: string): void {
  if (!guard || !active.has(guard) || endpoints.get(guard) !== socketPath) throw new Error(`no active daemon ownership for ${socketPath}`);
}

/** Readiness is an acquired-lock answer, never a delay or the fact that spawn returned a pid. */
function awaitOwnership(child: OwnershipChild, socketPath: string, after: OwnershipPorts["after"]): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = "";
    const fail = (error: Error) => { clean(); reject(error); };
    const exited = () => fail(new Error(`another daemon owns ${socketPath}, or its ownership child exited before readiness`));
    const data = (chunk: Buffer) => {
      output += chunk.toString();
      if (output === "owned\n") { clean(); resolve(); }
    };
    // wall bound: flock readiness is OS-paced; reuse the existing 60 s daemon startup cap (T7b, 2026-11-27).
    const cancel = after(DAEMON_START_TIMEOUT_MS, () => fail(new Error(`daemon ownership readiness timed out for ${socketPath}`)));
    const clean = () => { cancel(); child.stdout.removeListener("data", data); child.removeListener("error", fail); child.removeListener("exit", exited); };
    child.stdout.on("data", data);
    child.once("error", fail);
    child.once("exit", exited);
  });
}

/** Acquires before startup; EOF releases even when the daemon process disappears without running cleanup. */
export async function acquireDaemonOwnership(socketPath: string, ports: OwnershipPorts = realPorts): Promise<DaemonOwnership> {
  await mkdir(dirname(socketPath), { recursive: true });
  const child = ports.spawn(daemonLockPath(socketPath));
  let release: Promise<void> | undefined;
  const pipeError = () => {};
  child.stdin.on("error", pipeError); // An early exit may close the pipe before release (T7b, 2026-11-27).
  const ended = new Promise<void>(resolve => {
    const finish = () => {
      active.delete(guard);
      child.removeListener("exit", finish);
      child.removeListener("error", finish);
      child.stdin.removeListener("error", pipeError);
      resolve();
    };
    child.once("exit", finish);
    child.once("error", finish);
  });
  const guard: DaemonOwnership = { release: () => release ??= (async () => {
    active.delete(guard);
    child.stdin.end();
    await ended;
  })() };
  try {
    await awaitOwnership(child, socketPath, ports.after);
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`daemon ownership child exited for ${socketPath}`);
    endpoints.set(guard, socketPath);
    active.add(guard);
    return guard;
  } catch (error) {
    child.stdin.end();
    child.kill("SIGKILL");
    await ended;
    throw error;
  }
}
