import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startMcpSupervisor } from "./runtime-supervisor.js";

/**
 * The supervisor's liveness windows, shortened from five and twenty seconds.
 * A child's first heartbeat arrives about 0.4 s after spawn even with every
 * case starting at once, so a 1.5 s window still separates a live runtime from
 * a wedged one by more than a second.
 */
const LIVENESS = { unresponsiveMs: 1_500, incidentHistoryMs: 1_000 };
/** How long the scheduling-pause case blocks this process: well past the window. */
const SUPERVISOR_PAUSE_MS = LIVENESS.unresponsiveMs + 1_500;
/** The fixture's waits, each outlasting the window it must outlast, as the originals did. */
const FIXTURE_TIMING = {
  wedgeAfterMs: LIVENESS.incidentHistoryMs + 250,
  slowMs: LIVENESS.unresponsiveMs + 1_000,
  // A blocked read longer than one window but inside the cap the supervisor
  // holds while a request is still pending.
  busyMs: LIVENESS.unresponsiveMs + 1_000,
  // The child resumes half a second after this process does.
  pauseMs: SUPERVISOR_PAUSE_MS + 500,
};

const executable = process.execPath;
const args = [
  ...process.execArgv,
  fileURLToPath(new URL("../test-support/wedged-runtime.ts", import.meta.url)),
  JSON.stringify(FIXTURE_TIMING),
];

/**
 * A supervisor over the wedged-runtime fixture, with its own incident
 * directory; disposing it closes the supervisor and removes the directory.
 * `failures` records the reports the supervisor would have written to stderr,
 * per supervisor, since the cases run concurrently.
 * `launch` replaces the child command, for the case where the runtime cannot
 * start at all.
 */
async function supervised(instanceId: string, launch?: (directory: string) => { executable: string; args: string[] }) {
  const directory = await mkdtemp(path.join(os.tmpdir(), `mcp-watchdog-${instanceId}-`));
  const child = launch?.(directory) ?? { executable, args };
  const failures: string[] = [];
  const supervisor = await startMcpSupervisor({
    ...child,
    host: "127.0.0.1",
    port: 0,
    instanceId,
    source: { kind: "unavailable", reason: "test fixture" },
    incidents: { directory, retention: { days: 1, maxBytes: 1024 * 1024 } },
    liveness: LIVENESS,
    notices: { stderr: (line) => failures.push(line) },
  });
  const address = supervisor.server.address();
  assert.ok(address && typeof address !== "string");
  return {
    supervisor,
    failures: failures as readonly string[],
    directory,
    url: `http://127.0.0.1:${address.port}`,
    async [Symbol.asyncDispose]() {
      await supervisor.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Every test acts only once the runtime is answering for itself. */
async function whenHealthy(url: string): Promise<void> {
  while (!(await fetch(`${url}/health`)).ok) await delay(20);
}

/**
 * Tests that each wait out a real, if shortened, liveness window or incident
 * history, and Bun runs node:test cases one at a time. Their runtimes are
 * independent processes, so every case starts when the first of them is
 * reached and each test awaits its own; the file costs the longest window
 * instead of the sum. A case must not block this process, which hosts every
 * supervisor's watchdog.
 */
function concurrentTests(cases: Record<string, () => Promise<void>>): void {
  let started: Map<string, Promise<void>> | undefined;
  for (const name of Object.keys(cases)) {
    test(name, { timeout: 60_000 }, () => {
      started ??= new Map(
        Object.entries(cases).map(([key, run]) => {
          const running = run();
          // Its own test reports a failure; until then it is not unhandled.
          running.catch(() => {});
          return [key, running];
        }),
      );
      return started.get(name)!;
    });
  }
}

// Blocks this whole process, and with it every supervisor's watchdog, so it
// runs alone before the concurrent cases start.
test(
  "a shared scheduling pause gets a fresh liveness window when the supervisor resumes",
  { timeout: 15_000 },
  async () => {
    await using run = await supervised("observer-stall");
    const { url } = run;
    await whenHealthy(url);
    await delay(350);
    assert.equal(await (await fetch(`${url}/pause`)).text(), "accepted");
    // Pause both loops, with the child resuming half a second later. The
    // supervisor cannot diagnose a child-only hang during its own blind gap.
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, SUPERVISOR_PAUSE_MS);
        resolve();
      }, 100),
    );
    await delay(1000);

    assert.equal((await fetch(`${url}/health`)).status, 200);
    const diagnostics = await (await fetch(`${url}/diagnostics/runtime`)).json();
    assert.ok(
      diagnostics.heartbeatAgeMs < 1000,
      "Fresh child heartbeats must resume after the supervisor can observe them.",
    );
  },
);

/** A tool call the fixture answers by wedging or killing its event loop in the named way. */
async function supervisorSavesFailure(fault: "hang" | "microtask" | "sse-hang" | "crash") {
  await using run = await supervised(fault);
  const { url } = run;
  await whenHealthy(url);

  const response = await fetch(`${url}/${fault}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 73, method: "tools/call", params: { name: fault } }),
  });
  const body = await response.text();
  assert.equal(response.status, 200, "MCP errors must remain protocol responses, not transport errors.");
  assert.match(body, fault === "crash" ? /RUNTIME_EXITED/ : /RUNTIME_UNRESPONSIVE/);
  assert.match(body, /"id":73/);

  const health = await fetch(`${url}/health`);
  assert.equal(health.status, 503);
  const status = await health.json();
  assert.equal(status.runtime.state, "failed");
  assert.ok(Number.isFinite(Date.parse(status.runtime.failure.observedAt)));
  assert.match(status.runtime.failure.message, /runtime has been stopped and requires a restart/);
  assert.equal(status.runtime.failure.incident.artifact.kind, "written");
  assert.equal(
    run.failures.filter((line) => line.includes(status.runtime.failure.incident.incidentId)).length,
    1,
    "The operator's log names the same incident health reports.",
  );
  const incident = await readFile(status.runtime.failure.incident.artifact.path, "utf8");
  assert.match(incident, /runtime_failure/);
  assert.match(incident, /"tool":"(?:hang|microtask|sse-hang|crash)"/);
  if (fault !== "crash") assert.match(incident, /fault_injection/);

  const subsequent = await fetch(`${url}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 74, method: "tools/list" }),
  });
  assert.equal(subsequent.status, 200);
  assert.match(await subsequent.text(), /"id":74/);
}

concurrentTests({
  "retains active request and restored phase after the client and entry event are gone": async () => {
    await using run = await supervised("attribution");
    const { url } = run;
    await whenHealthy(url);
    assert.equal(await (await fetch(`${url}/background`)).text(), "accepted");
    await delay(350);
    const diagnostics = await (await fetch(`${url}/diagnostics/runtime`)).json();
    assert.equal(diagnostics.activity.active[0].owner.requestId, 812);
    assert.ok(diagnostics.heartbeat.memory.rss > 0);

    // Outlast the fixture's wedge, whose history has by then aged out; the
    // health probe below waits on the wedged runtime until the supervisor
    // declares the failure itself.
    await delay(FIXTURE_TIMING.wedgeAfterMs + 500);

    assert.equal((await fetch(`${url}/health`)).status, 503);
    const status = await (await fetch(`${url}/health`)).json();
    const reference = status.runtime.failure.incident;
    assert.equal(status.runtime.failure.actionId, "background-action-812");
    assert.equal(status.runtime.failure.activity.active[0].owner.requestId, 812);
    assert.equal(reference.requestId, 812);
    const records = (await readFile(reference.artifact.path, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(records[0].requestId, 812);
    assert.ok(!records.some((row) => row.kind === "execution"), "The original transitions have aged out.");
    const failure = records.find((row) => row.kind === "runtime_failure");
    assert.equal(failure.activity.active.length, 1);
    assert.equal(failure.activity.active[0].owner.operation, "navigate");
    assert.equal(failure.activity.active[0].activePhase, "route", "Nested return must restore the outer phase.");
    assert.ok(
      failure.pending.every(
        (entry: { tool: string | null; path: string }) => entry.tool === null && entry.path === "/health",
      ),
    );
  },
  "supervisor returns a saved failure when the runtime hangs": () => supervisorSavesFailure("hang"),
  "supervisor returns a saved failure when the runtime microtasks": () => supervisorSavesFailure("microtask"),
  "supervisor returns a saved failure when the runtime sse-hangs": () => supervisorSavesFailure("sse-hang"),
  "supervisor returns a saved failure when the runtime crashes": () => supervisorSavesFailure("crash"),
  "a long operation with a live event loop is not timed out": async () => {
    await using run = await supervised("healthy");
    const { supervisor, url } = run;
    await whenHealthy(url);

    const cancellation = new AbortController();
    const cancelled = fetch(`${url}/slow`, { signal: cancellation.signal });
    await delay(50);
    cancellation.abort();
    await assert.rejects(cancelled);

    assert.equal((await fetch(`${url}/health`)).status, 200, "Client cancellation must not kill a healthy runtime.");
    assert.equal(await (await fetch(`${url}/slow`)).text(), "finished");
    assert.equal((await fetch(`${url}/health`)).status, 200);
    await supervisor.close();
    assert.ok(supervisor.child.exitCode !== null || supervisor.child.signalCode !== null, "close must reap its runtime.");
  },
  "a read blocked past the unresponsive window answers when it is still the child's work": async () => {
    await using run = await supervised("busy");
    const { url } = run;
    await whenHealthy(url);

    // The child blocks its event loop for longer than one liveness window while
    // this request is pending, then answers. Judging only heartbeats would kill
    // honest work in the middle of the read, as three playthrough deaths already did.
    const response = await fetch(`${url}/busy`);
    assert.equal(await response.text(), "finished", "A read inside the pending cap is work, not a hang.");

    const diagnostics = await (await fetch(`${url}/diagnostics/runtime`)).json();
    assert.equal(diagnostics.state, "ready");
    assert.equal((await fetch(`${url}/health`)).status, 200);
    assert.deepEqual(await readdir(run.directory), [], "Surviving work must not write an incident.");
  },
  "a runtime that dies leaving a settled result unretrieved names it in the failure": async () => {
    await using run = await supervised("orphan-result");
    const { url } = run;
    await whenHealthy(url);

    // The fish-validation run lost exactly this shape: an admitted action
    // settled, the runtime died before its result was retrieved, and the
    // RUNTIME_EXITED answer named nothing the caller could act on.
    const response = await fetch(`${url}/orphan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "fish_item" } }),
    });
    const body = (await response.json()) as { error?: { data?: { unretrievedActionId?: string } } };
    assert.equal(
      body.error?.data?.unretrievedActionId,
      "orphan-action-9",
      "The pending request must be told which result the dead runtime left behind.",
    );

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 503);
    const status = (await health.json()) as { runtime: { failure: { unretrievedActionId?: string } } };
    assert.equal(status.runtime.failure.unretrievedActionId, "orphan-action-9");
  },
  "a runtime that crashes leaves its last stderr in the incident": async () => {
    await using run = await supervised("stderr-attribution");
    const { url } = run;
    await whenHealthy(url);

    const response = await fetch(`${url}/crash`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 76, method: "tools/call", params: { name: "crash" } }),
    });
    await response.text();

    const health = await fetch(`${url}/health`);
    assert.equal(health.status, 503);
    const status = (await health.json()) as { runtime: { failure: { incident: { artifact: { path: string } } } } };
    const incident = await readFile(status.runtime.failure.incident.artifact.path, "utf8");
    assert.match(
      incident,
      /TypeError: fixture crashed on a live request/,
      "The child's crash stack must survive its exit so the next failure is attributable.",
    );
  },
  "stderr that arrives after the child's own exit still reaches the incident": async () => {
    await using run = await supervised("stderr-after-exit");
    const { url } = run;
    await whenHealthy(url);

    // A survivor of the runtime holds the stderr pipe open past its exit and
    // delivers the last words afterwards. A verdict that snapshots the pipe
    // while the child dies loses them; the incident must contain both lines.
    const response = await fetch(`${url}/late-stderr`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 79, method: "tools/call", params: { name: "late-stderr" } }),
    });
    await response.text().catch(() => "");

    type FailedHealth = { runtime: { state: string; failure: { incident: { artifact: { path: string } } } } };
    let failed: FailedHealth | undefined;
    const deadline = Date.now() + 10_000;
    while (!failed && Date.now() < deadline) {
      await delay(20);
      const health = await fetch(`${url}/health`);
      if (health.status !== 503) continue;
      const body = (await health.json()) as FailedHealth;
      if (body.runtime.state === "failed") failed = body;
    }
    assert.ok(failed, "The late-stderr exit must reach a failure verdict.");

    const incident = await readFile(failed.runtime.failure.incident.artifact.path, "utf8");
    assert.match(incident, /EARLY-stderr-before-exit/);
    assert.match(
      incident,
      /LATE-stderr-after-child-exit/,
      "The verdict must wait for the stderr pipe to end, so bytes delivered after the child's exit are not lost.",
    );
  },
  "the readiness surface names an unretrieved result while the runtime is healthy": async () => {
    await using run = await supervised("healthy-debt");
    const { url } = run;
    await whenHealthy(url);

    // The failure envelope names an orphaned result; the readiness surfaces must
    // too, while the runtime keeps working: a probe that only reads health must
    // see the debt before any verdict exists.
    assert.equal(await (await fetch(`${url}/debt`)).text(), "accepted");

    type DiagnosticsBody = { state?: string; unretrievedActionId?: string };
    let diagnostics: DiagnosticsBody | undefined;
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      await delay(20);
      const body = (await (await fetch(`${url}/diagnostics/runtime`)).json()) as DiagnosticsBody;
      if (body.unretrievedActionId !== undefined) {
        diagnostics = body;
        break;
      }
    }
    assert.ok(diagnostics, "/diagnostics/runtime must name the unretrieved result the supervisor holds.");
    assert.equal(diagnostics.state, "ready");
    assert.equal(
      diagnostics.unretrievedActionId,
      "debt-action-3",
      "/diagnostics/runtime must carry the unretrieved result the supervisor holds, not only the failure envelope.",
    );
    assert.equal((await fetch(`${url}/health`)).status, 200, "Naming the debt must not disturb a healthy runtime.");
  },
  "a runtime that starts with a recovered unretrieved result names it before readiness": async () => {
    // The shape a restarted host recovers: the debt is reported before the
    // first heartbeat, and readiness is held back so the starting 503 can be
    // observed while the supervisor already knows about the debt.
    await using run = await supervised("startup-debt", () => ({
      executable,
      args: [
        ...process.execArgv,
        fileURLToPath(new URL("../test-support/wedged-runtime.ts", import.meta.url)),
        JSON.stringify({ ...FIXTURE_TIMING, startupDebt: true, readyDelayMs: 2_000 }),
      ],
    }));
    const { url } = run;

    type StartingHealth = { runtime?: { state?: string; unretrievedActionId?: string } };
    let seen: StartingHealth | undefined;
    const deadline = Date.now() + 1_500;
    while (Date.now() < deadline) {
      const body = (await (await fetch(`${url}/health`)).json()) as StartingHealth;
      if (body.runtime?.unretrievedActionId === "startup-debt-3") {
        seen = body;
        break;
      }
      await delay(20);
    }
    assert.ok(
      seen,
      "The starting 503 must carry the unretrieved result, not only the failure envelope that follows it.",
    );
    assert.equal(seen.runtime?.unretrievedActionId, "startup-debt-3");
    assert.equal(seen.runtime?.state, "starting");
  },
});

test("a runtime launch failure stays observable and can be closed", { timeout: 5000 }, async () => {
  await using run = await supervised("launch-failure", (directory) => ({
    executable: path.join(directory, "missing-runtime-executable"),
    args: [],
  }));
  const { supervisor, url } = run;

  let body: string;
  do {
    await delay(20);
    body = await (await fetch(`${url}/health`)).text();
  } while (!body.includes('"state":"failed"'));
  assert.match(body, /RUNTIME_EXITED/);

  await Promise.all([supervisor.close(), supervisor.close()]);
});
