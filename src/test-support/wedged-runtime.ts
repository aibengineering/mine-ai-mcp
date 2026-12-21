import { spawn } from "node:child_process";
import { writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { reportRuntimeLiveness } from "../server/runtime-liveness.js";
import { ExecutionScope } from "../execution/execution-scope.js";

/**
 * The fixture's own waits, scaled by the test to the supervisor's shortened
 * liveness windows: how long a background action lives before wedging (longer
 * than the incident history), how long a slow request takes (longer than the
 * liveness window), and how long a pause blocks this loop. The optional fields
 * shape the startup debt report: a recovered unretrieved result before the
 * first heartbeat, and a readiness message held back so a probe can observe
 * the starting state.
 */
const timing = JSON.parse(process.argv[2] ?? "") as {
  readonly wedgeAfterMs: number;
  readonly slowMs: number;
  readonly busyMs: number;
  readonly pauseMs: number;
  readonly startupDebt?: boolean;
  readonly readyDelayMs?: number;
};

if (timing.startupDebt) {
  // The shape a restarted host recovers: the previous runtime left a settled
  // result unretrieved. It is reported before the first heartbeat over the
  // same ordered IPC channel, so a probe can anchor on a processed heartbeat
  // and know the debt report is already in the supervisor's hands.
  process.send?.({ kind: "unretrieved", unretrieved: [{ actionId: "startup-debt-3", action: "fish_item" }] });
}
reportRuntimeLiveness();
process.once("disconnect", () => process.exit(0));
const server = createServer(async (request, response) => {
  if (request.url === "/background") {
    // The client has gone away and the entry transition will be older than the
    // incident ring when a callback blocks. Attribution must outlive both.
    const execution = new ExecutionScope({
      bot: "WatchdogTest",
      operation: "navigate",
      targetId: null,
      requestId: 812,
      actionId: "background-action-812",
    });
    void execution.run("route", async () => {
      await execution.run("brief_nested_phase", async () => {});
      response.end("accepted");
      await new Promise<void>((resolve) => setTimeout(resolve, timing.wedgeAfterMs));
      while (true) {}
    });
    return;
  }
  if (request.url === "/health") {
    response.end('{"ok":true}');
    return;
  }
  if (request.url === "/slow") {
    setTimeout(() => response.end("finished"), timing.slowMs);
    return;
  }
  if (request.url === "/busy") {
    // A read that blocks the event loop past one liveness window and then
    // answers: busy work, not a wedge. The supervisor must let it finish.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timing.busyMs);
    response.end("finished");
    return;
  }
  if (request.url === "/pause") {
    response.end("accepted");
    setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, timing.pauseMs), 100);
    return;
  }
  if (request.url === "/crash") {
    // A runtime that dies mid-flight leaves its stack behind. The write lands
    // before the exit so the supervisor has it when it records the verdict;
    // the delay also proves the capture outlives the request that triggered it.
    process.stderr.write("TypeError: fixture crashed on a live request\n    at crash (wedged-runtime.ts:60:17)\n");
    setTimeout(() => process.exit(23), 50);
    return;
  }
  if (request.url === "/orphan") {
    // A settled result no caller retrieved, reported over IPC the way the real
    // runtime reports it, then the runtime dies before anyone retrieves it.
    process.send?.({ kind: "unretrieved", unretrieved: [{ actionId: "orphan-action-9", action: "fish_item" }] });
    setTimeout(() => process.exit(9), 100);
    return; // Never answered: the pending request must fail with the runtime.
  }
  if (request.url === "/debt") {
    // A settled result no caller retrieved while the runtime stays healthy:
    // the readiness surfaces, not only a failure, must name it.
    process.send?.({ kind: "unretrieved", unretrieved: [{ actionId: "debt-action-3", action: "fish_item" }] });
    response.end("accepted");
    return;
  }
  if (request.url === "/late-stderr") {
    // The child's own exit must not race its stderr pipe. A survivor keeps the
    // write side open past the exit and delivers the incident's last words
    // afterwards; without the drain-first order those bytes never reach the
    // artifact. The early line is written synchronously so it is already in
    // the kernel pipe buffer when the exit fires.
    writeSync(2, "EARLY-stderr-before-exit\n");
    const holder = path.join(os.tmpdir(), `mine-ai-stderr-holder-${process.pid}.ts`);
    writeFileSync(
      holder,
      [
        'import { writeSync } from "node:fs";',
        "setTimeout(() => {",
        '  writeSync(2, "LATE-stderr-after-child-exit\\n");',
        "  process.exit(0);",
        "}, 300);",
        "",
      ].join("\n"),
    );
    // Detached: the supervisor's kill of this child must not reach the holder,
    // which only ends the pipe by closing its own descriptor.
    spawn(process.execPath, [holder], { stdio: ["ignore", "ignore", "inherit"], detached: true }).unref();
    response.end("accepted", () => process.exit(23));
    return;
  }
  if (request.url === "/sse-hang") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": ready\n\n");
  }
  using execution = new ExecutionScope({ bot: "WatchdogTest", operation: "fault_injection", targetId: null });
  await execution.run(request.url ?? "unknown", async () => {
    if (request.url === "/microtask") while (true) await Promise.resolve();
    while (true) {} // Deliberately bypasses cooperative checkpoints.
  });
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") {
    const ready = () => process.send?.({ kind: "ready", port: address.port });
    // A held-back readiness message lets a probe observe the starting state
    // long enough to assert what the supervisor already knows about it.
    if (timing.readyDelayMs) setTimeout(ready, timing.readyDelayMs);
    else ready();
  }
});
