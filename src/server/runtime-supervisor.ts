import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest, type ClientRequest, type ServerResponse } from "node:http";
import { z } from "zod";
import { writeIncidentArtifact, type IncidentReference, type IncidentRetention } from "../bot-data/incident-log.js";
import {
  INCIDENT_HISTORY_BYTES,
  INCIDENT_HISTORY_MS,
  IncidentRecorder,
  type SourceIdentity,
} from "../diagnostics/incident-recorder.js";
import {
  RUNTIME_HEARTBEAT_MS,
  RUNTIME_PENDING_REQUEST_WINDOWS,
  RUNTIME_UNRESPONSIVE_MS,
  runtimeMessageSchema,
  type RuntimeActivity,
} from "./runtime-liveness.js";
import type { OperatorNotices } from "./operator-notices.js";
import type { UnretrievedResult } from "../runner/async-actions.js";

const envelopeSchema = z.object({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.object({ name: z.string().optional() }).optional(),
});
interface PendingRequest {
  readonly response: ServerResponse;
  readonly upstream: ClientRequest;
  readonly id: string | number | null;
  readonly method: string | null;
  readonly tool: string | null;
  readonly path: string;
  readonly httpMethod: string;
}
interface RuntimeFailure {
  readonly actionId?: string;
  /** The settled result the dead runtime left unretrieved, when it reported one before dying. */
  readonly unretrievedActionId?: string;
  readonly code: "RUNTIME_UNRESPONSIVE" | "RUNTIME_EXITED";
  readonly observedAt: string;
  readonly message: string;
  readonly incident: IncidentReference;
  readonly activity: RuntimeActivity | null;
}
type RuntimeState =
  | { kind: "starting" }
  | { kind: "ready"; port: number }
  | { kind: "failing" }
  | { kind: "failed"; failure: RuntimeFailure };

export interface McpSupervisorOptions {
  readonly executable: string;
  readonly args: readonly string[];
  readonly host: string;
  readonly port: number;
  readonly instanceId: string;
  readonly source: SourceIdentity;
  readonly incidents: { directory: string; retention: IncidentRetention };
  /**
   * How long a silent event loop is tolerated, and how far back an incident
   * looks. Production omits it and gets RUNTIME_UNRESPONSIVE_MS and
   * INCIDENT_HISTORY_MS. Tests shorten both so that declaring a wedged runtime,
   * or letting its history age out, costs a fraction of a second instead of
   * the operator's real allowance; the watchdog logic itself is unchanged.
   */
  readonly liveness?: { readonly unresponsiveMs?: number; readonly incidentHistoryMs?: number };
  /**
   * Where a runtime failure is reported to the operator. Production omits it
   * and the report goes to stderr; a test passes its own to assert the report
   * names the incident health does, without printing it.
   */
  readonly notices?: Pick<OperatorNotices, "stderr">;
}

/** Public HTTP stays outside the bot's event loop, including pending MCP SSE replies. */
export async function startMcpSupervisor(options: McpSupervisorOptions) {
  // Docker binds all container interfaces; Compose restricts the published port to host loopback.
  if (!["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(options.host)) throw new Error("MCP must bind to loopback or 0.0.0.0 for container port forwarding.");
  const unresponsiveMs = options.liveness?.unresponsiveMs ?? RUNTIME_UNRESPONSIVE_MS;
  // An accepted request the child is still working is not evidence of a hang: a
  // multi-second read of the world starves the heartbeat just as a wedge does,
  // until it answers. The verdict is held for the pending cap, three windows, so
  // a wedged child still dies inside it and a busy one finishes first.
  const pendingRequestMs = unresponsiveMs * RUNTIME_PENDING_REQUEST_WINDOWS;
  const incidentHistoryMs = options.liveness?.incidentHistoryMs ?? INCIDENT_HISTORY_MS;
  const notices = options.notices ?? { stderr: (line: string) => console.error(line) };
  let state: RuntimeState = { kind: "starting" };
  let lastHeartbeat = performance.now();
  let observationResumedAt = lastHeartbeat;
  let lastWatchdogTick = lastHeartbeat;
  let watchdogDelayMs = 0;
  let stopping = false;
  let closing: Promise<void> | null = null;
  let child: ChildProcess | null = null;
  const pending = new Set<PendingRequest>();
  let activity: RuntimeActivity | null = null;
  let heartbeat: Extract<z.infer<typeof runtimeMessageSchema>, { kind: "heartbeat" }> | null = null;
  // The latest unretrieved set the runtime reported. Kept even as the runtime
  // keeps working, so the failure verdict can name the result it would orphan.
  let unretrieved: UnretrievedResult[] = [];
  // The runtime's stderr, piped instead of inherited so its crash stack is kept
  // for the incident even when the process is already gone. Bounded to the most
  // recent bytes; every chunk is also forwarded to this process's stderr, so the
  // host log keeps the live stream it used to inherit. The cap keeps whole
  // chunks, so a burst larger than the cap can start the retained suffix inside
  // a multi-byte character and the tail may open with replacement characters:
  // bounded memory is the point, exact character alignment of the cut is not.
  const stderrTail: Buffer[] = [];
  let stderrTailBytes = 0;
  const STDERR_TAIL_BYTES = 32 * 1024;
  let stderrBackpressured = false;
  let onHostLogDrain: (() => void) | null = null;
  const releaseStderrBackpressure = () => {
    if (!stderrBackpressured) return;
    stderrBackpressured = false;
    if (onHostLogDrain) process.stderr.off("drain", onHostLogDrain);
    onHostLogDrain = null;
    child?.stderr?.resume();
  };
  const recordStderr = (chunk: Buffer) => {
    // The incident ring first: the tail must not depend on the host log.
    stderrTail.push(chunk);
    stderrTailBytes += chunk.length;
    while (stderrTailBytes > STDERR_TAIL_BYTES && stderrTail.length > 1) stderrTailBytes -= stderrTail.shift()!.length;
    if (process.stderr.write(chunk)) return;
    // The host log is slower than the child's output: pause the child's pipe
    // instead of letting the forwarded stream grow without bound in this
    // process. The host log's drain — or a failure verdict, before it reads the
    // pipe — resumes it.
    if (!stderrBackpressured) {
      stderrBackpressured = true;
      child?.stderr?.pause();
      onHostLogDrain = () => releaseStderrBackpressure();
      process.stderr.once("drain", onHostLogDrain);
    }
  };
  const stderrText = () => (stderrTail.length === 0 ? "" : Buffer.concat(stderrTail).toString("utf8"));
  // A verdict must not snapshot stderr while the pipe is still live: a chunk
  // in flight when the failure fires is lost from the artifact, and the pipe
  // can keep delivering bytes after the child's own exit. The write side ends
  // with the child or its SIGKILL, so waiting for the pipe to end first gives
  // every verdict one order: the pipe ends, then the incident is written. The
  // wait is bounded by the liveness allowance — a descriptor held open by a
  // survivor of the runtime must never hold the verdict hostage.
  const drainStderr = async (): Promise<void> => {
    const stderr = child?.stderr;
    if (!stderr || stderr.destroyed || stderr.readableEnded) return;
    releaseStderrBackpressure();
    await new Promise<void>((resolve) => {
      const done = () => {
        stderr.off("end", done);
        stderr.off("close", done);
        stderr.off("error", done);
        resolve();
      };
      stderr.once("end", done);
      stderr.once("close", done);
      stderr.once("error", done);
      setTimeout(done, unresponsiveMs).unref();
    });
  };
  const recorder = new IncidentRecorder(
    { instanceId: options.instanceId, source: options.source },
    (capture) =>
      writeIncidentArtifact(
        options.incidents.directory,
        capture.trigger,
        capture.requestId,
        capture.contents,
        capture.precedingRequestId,
        options.incidents.retention,
      ),
    () => {},
    { durationMs: incidentHistoryMs, bytes: INCIDENT_HISTORY_BYTES },
  );

  const answerFailure = (response: ServerResponse, id: string | number | null, failure: RuntimeFailure) => {
    if (response.writableEnded || response.destroyed) return;
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: `[${failure.code}] ${failure.message}`, data: failure },
    });
    if (response.headersSent) {
      if (String(response.getHeader("content-type")).includes("text/event-stream"))
        response.end(`\n\nevent: message\ndata: ${body}\n\n`);
      else response.destroy(new Error(failure.message));
      // A completed JSON-RPC exchange uses HTTP 200 even when its result is an
      // error. HTTP 503 makes the SDK discard the structured MCP error as a
      // transport failure. Observational HTTP requests still receive 503.
    } else response.writeHead(id === null ? 503 : 200, { "content-type": "application/json" }).end(body);
  };
  const fail = async (code: RuntimeFailure["code"], message: string) => {
    if (stopping || state.kind === "failed" || state.kind === "failing") return;
    state = { kind: "failing" };
    const observedAt = new Date().toISOString();
    const requestId = activity?.active.find((scope) => scope.owner.requestId != null)?.owner.requestId ?? null;
    const precedingRequestId = requestId === null ? (activity?.precedingRequestId ?? null) : null;
    // Stop only the child we spawned. SIGKILL also covers an event loop that
    // cannot process SIGTERM; it never asks that loop to perform its own rescue.
    child?.kill("SIGKILL");
    // Drain before the incident: the pipe can still deliver buffered bytes
    // after the child's exit, and a snapshot taken while it runs would race the
    // close and lose or tear them. The kill above ends the write side, so the
    // wait below is bounded by the liveness allowance even if a survivor holds
    // the descriptor open.
    await drainStderr();
    recorder.record("runtime_failure", {
      code,
      message,
      pid: child?.pid,
      heartbeatAgeMs: performance.now() - lastHeartbeat,
      supervisorTickDelayMs: watchdogDelayMs,
      activity,
      activityAgeMs: activity === null ? null : Date.now() - activity.observedAt,
      pending: [...pending].map(({ id, method, tool, path, httpMethod }) => ({ id, method, tool, path, httpMethod })),
      // The orphaned result the caller is owed, and the runtime's last words on
      // stderr, so the incident attributes a death that named nothing itself.
      ...(unretrieved.length > 0 ? { unretrieved } : {}),
      ...(stderrTail.length > 0 ? { stderrTail: stderrText() } : {}),
    });
    const captured = await recorder.capture(
      code === "RUNTIME_UNRESPONSIVE" ? "runtime_unresponsive" : "runtime_exited",
      requestId,
      precedingRequestId,
    );
    const incident: IncidentReference =
      captured.kind === "completed"
        ? captured.reference
        : {
            incidentId: "supervisor-write-failed",
            trigger: code === "RUNTIME_UNRESPONSIVE" ? "runtime_unresponsive" : "runtime_exited",
            requestId,
            precedingRequestId,
            artifact: { kind: "failed", error: captured.kind === "failed" ? captured.error : "Capture was coalesced." },
          };
    const failure: RuntimeFailure = {
      ...(activity?.active.find((scope) => scope.owner.actionId)?.owner.actionId
        ? { actionId: activity.active.find((scope) => scope.owner.actionId)!.owner.actionId! } : {}),
      // The retrieval gate admits one successor only after the preceding result
      // is collected, so at most one record is ever outstanding; name it so the
      // caller can retrieve the orphan the dead runtime left behind.
      ...(unretrieved[0] ? { unretrievedActionId: unretrieved[0].actionId } : {}),
      code,
      observedAt,
      message: `${message} Failure observed at ${observedAt}; this runtime has been stopped and requires a restart.`,
      incident,
      activity,
    };
    state = { kind: "failed", failure };
    for (const entry of pending) {
      entry.upstream.destroy();
      answerFailure(entry.response, entry.id, failure);
    }
    notices.stderr(`[minecraft-supervisor] ${JSON.stringify(failure)}`);
  };

  const app = createMcpExpressApp({ host: options.host, allowedHosts: ["127.0.0.1", "localhost", "[::1]"] });
  app.use((request, response) => {
    if (request.method === "GET" && request.path === "/diagnostics/runtime") {
      // The unretrieved result the supervisor holds is part of readiness, not
      // only of a failure: a probe must see the debt while the runtime keeps
      // working. Singular like RuntimeFailure.unretrievedActionId — the
      // retrieval gate never lets more than one record go outstanding. Always
      // present, null when no result is owed.
      response.json({
        state: state.kind,
        heartbeatAgeMs: performance.now() - lastHeartbeat,
        unretrievedActionId: unretrieved[0]?.actionId ?? null,
        activity,
        heartbeat,
      });
      return;
    }
    const parsed = envelopeSchema.safeParse(request.body);
    const envelope = parsed.success ? parsed.data : null;
    if (state.kind !== "ready") {
      const failure = state.kind === "failed" ? state.failure : null;
      if (failure && request.path === "/mcp" && envelope?.id !== undefined) {
        answerFailure(response, envelope.id, failure);
        return;
      }
      response.status(503).json({
        ok: false,
        // The same singular unretrieved id the failure envelope carries, but
        // visible in every not-ready state: while the runtime starts or saves a
        // failure there is no envelope yet, and the debt must not hide until a
        // verdict lands. Null when no result is owed.
        runtime: { state: state.kind, failure, unretrievedActionId: unretrieved[0]?.actionId ?? null },
        minecraft: { connected: false },
        error: failure
          ? `[${failure.code}] ${failure.message}`
          : "Minecraft runtime is starting or saving its failure.",
      });
      return;
    }
    const body = request.body === undefined ? undefined : JSON.stringify(request.body);
    const headers = { ...request.headers };
    delete headers["transfer-encoding"];
    if (body !== undefined) headers["content-length"] = String(Buffer.byteLength(body));
    const upstream = httpRequest({
      hostname: "127.0.0.1",
      port: state.port,
      method: request.method,
      path: request.originalUrl,
      headers,
    });
    const entry: PendingRequest = {
      upstream,
      response,
      id: envelope?.id ?? null,
      method: envelope?.method ?? null,
      tool: envelope?.params?.name ?? null,
      path: request.path,
      httpMethod: request.method,
    };
    pending.add(entry);
    recorder.record("http_request", { id: entry.id, method: entry.method, tool: entry.tool, path: request.path });
    upstream.on("response", (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on("error", (error) => {
      if (!pending.has(entry)) return; // A cancelled HTTP request does not mean the runtime failed.
      if (state.kind === "failed") answerFailure(response, entry.id, state.failure);
      else if (state.kind !== "failing" && !stopping)
        void fail("RUNTIME_EXITED", `Runtime transport failed: ${error.message}`);
    });
    response.once("close", () => {
      pending.delete(entry);
      upstream.destroy();
    });
    upstream.end(body);
  });
  const server = createServer(app);
  // Actions and SSE have natural lifetimes; only lost event-loop liveness is timed.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  child = spawn(options.executable, [...options.args], {
    windowsHide: true,
    // stderr is piped, not inherited: a crash stack is kept for the incident
    // even when the process is already gone, and forwarded to this stream so
    // the host log keeps every line the child used to write directly to it.
    stdio: ["ignore", "inherit", "pipe", "ipc"],
  });
  child.stderr?.on("data", recordStderr);
  child.on("message", (raw: unknown) => {
    const parsed = runtimeMessageSchema.safeParse(raw);
    if (!parsed.success || state.kind === "failed" || state.kind === "failing") return;
    const event = parsed.data;
    if (event.kind === "heartbeat" || event.kind === "execution") activity = event.activity;
    if (event.kind === "unretrieved") unretrieved = event.unretrieved;
    recorder.record(event.kind, event);
    if (event.kind === "heartbeat") {
      lastHeartbeat = performance.now();
      heartbeat = event;
    }
    if (event.kind === "ready") state = { kind: "ready", port: event.port };
  });
  child.once("error", (error) => {
    void fail("RUNTIME_EXITED", error.message);
  });
  child.once("exit", (code, signal) => {
    // A transport error or the watchdog may have saved the verdict already; the
    // exit facts still attribute the death in the operator log. The D4 incident
    // was judged "socket hang up" and its exit code never surfaced.
    if (state.kind === "failed" || state.kind === "failing") {
      notices.stderr(`[minecraft-supervisor] Runtime exited after the failure verdict: code=${code}, signal=${signal}.`);
      return;
    }
    void fail("RUNTIME_EXITED", `Runtime exited: code=${code}, signal=${signal}.`);
  });
  const watchdog = setInterval(() => {
    const now = performance.now();
    watchdogDelayMs = Math.max(0, now - lastWatchdogTick - RUNTIME_HEARTBEAT_MS);
    lastWatchdogTick = now;
    // A watchdog that missed its own liveness window cannot attribute that
    // gap to the child. Resume observation before judging it; queued IPC and
    // a child recovering from the same scheduling pause get a full window.
    if (watchdogDelayMs >= unresponsiveMs) {
      observationResumedAt = now;
      recorder.record("supervisor_observation_resumed", {
        supervisorTickDelayMs: watchdogDelayMs,
        heartbeatAgeMs: now - lastHeartbeat,
      });
    }
    const age = now - Math.max(lastHeartbeat, observationResumedAt);
    if (age >= (pending.size === 0 ? unresponsiveMs : pendingRequestMs))
      void fail(
        "RUNTIME_UNRESPONSIVE",
        `Runtime event-loop heartbeat absent for ${Math.round(now - lastHeartbeat)} ms.`,
      );
  }, RUNTIME_HEARTBEAT_MS);
  const stop = async () => {
    stopping = true;
    clearInterval(watchdog);
    if (child?.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      const stopped = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
      child.kill("SIGTERM");
      // Normal disposal gets the same liveness allowance as execution. A
      // cleanup loop must not keep the owned child alive after service stop.
      const force = setTimeout(() => child?.kill("SIGKILL"), unresponsiveMs);
      try {
        await stopped;
      } finally {
        clearTimeout(force);
      }
    }
    for (const entry of pending) {
      entry.response.destroy();
      entry.upstream.destroy();
    }
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await recorder.flush();
  };
  const close = () => (closing ??= stop());
  return { server, child, close, [Symbol.asyncDispose]: close };
}
