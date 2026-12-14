// Passive, request-scoped navigation evidence for the poured-column workstation scenario.
import type { ClientCompletion } from "mine-labs/client";
import type { NavigationEvent } from "../../../src/navigation/telemetry/index.ts";
import type { BlockPosition } from "../../../src/navigation/world/world.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { run as sequence } from "./action-sequence.ts";

type Owner = { requestId: number | null; current: string | null };
interface RecordEntry {
  ordinal: number; seq: number; age: number; owner?: Owner; event: NavigationEvent;
  body?: { position: BlockPosition; onGround: boolean };
}
interface CallWindow { ordinal: number; action: string; records: RecordEntry[] }

/** Copy world coordinates into the fixture's frame without retaining the mutable body or plan. */
function local(context: ScenarioContext, position: BlockPosition): BlockPosition {
  const [x, y, z] = context.arena.local([position.x, position.y, position.z]);
  return { x, y, z };
}

/** Capture only telemetry needed for search/plan/run joins, before a synchronous observer returns. */
function snapshot(context: ScenarioContext, call: CallWindow, event: NavigationEvent, owner: Owner | undefined): RecordEntry | undefined {
  switch (event.kind) {
    case "search_started": case "search_finished": case "route_committed":
    case "goal_arrived": case "calculation_failed": case "run_settled": break;
    default: return;
  }
  const copy = event.kind === "route_committed" ? { ...event, plan: { ...event.plan,
    start: local(context, event.plan.start), end: local(context, event.plan.end), steps: [] } } : event;
  return { ordinal: call.ordinal, seq: call.records.length + 1, age: context.bot.time.age,
    owner: owner && { ...owner }, event: structuredClone(copy),
    ...(event.kind === "search_started" || event.kind === "goal_arrived" ? {
      body: { position: local(context, context.bot.entity.position), onGround: context.bot.entity.onGround },
    } : {}) };
}

/** A physical column start: the upper endpoint includes the measured top of the body's bob. */
function inColumn(position: BlockPosition | undefined): boolean {
  return !!position && position.x >= 0 && position.x < 1 && position.z >= 0 && position.z < 1 &&
    position.y >= -60 && position.y <= -57;
}

/** Join the first search only; a later replan, foreign owner or completed calculation is never arrival. */
function evidence(call: CallWindow, output: ScenarioCall | undefined, seams: boolean) {
  const records = output?.requestId === undefined ? [] : call.records.filter(record =>
    record.owner?.requestId === output.requestId && record.owner?.current === call.action);
  const first = records.find(record => record.event.kind === "search_started");
  const event = first?.event;
  const searchId = event?.kind === "search_started" ? event.searchId : undefined;
  const runId = event?.runId;
  const run = records.filter(record => record.event.runId === runId);
  const finished = run.find(record => record.event.kind === "search_finished" && record.event.searchId === searchId)?.event;
  const plan = run.find(record => record.event.kind === "route_committed" &&
    record.event.planId.startsWith(`${searchId}:route:`))?.event;
  const start = plan?.kind === "route_committed" ? plan.plan.start : undefined;
  const planInColumn = !!start && start.x === 0 && start.z === 0 && [-60, -59, -58].includes(start.y);
  const reproduced = seams && event?.kind === "search_started" && event.reason === "initial" &&
    inColumn(first?.body?.position) && finished?.kind === "search_finished" &&
    (plan ? planInColumn : finished.result === "no_path");
  const arrived = !!reproduced && run.some(record => record.event.kind === "goal_arrived" && record.event.result === "completed");
  return { ordinal: call.ordinal, action: call.action, requestId: output?.requestId ?? null,
    status: output?.result.status ?? "threw", error: output && "error" in output.result ? output.result.error : undefined,
    runIds: [...new Set(records.map(record => record.event.runId))],
    searchIds: records.flatMap(record => record.event.kind === "search_started" ? [record.event.searchId] : []),
    firstRunId: runId ?? null, firstSearchId: searchId ?? null, reproduced: !!reproduced, arrived,
    verdict: reproduced ? arrived ? "arrived" : "routing observed; no arrival" : "unobserved" };
}

/** Delegate all action semantics and pacing, retaining the original error even when the witness is absent. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  let active: CallWindow | undefined;
  let ordinal = 0;
  const calls: ReturnType<typeof evidence>[] = [];
  const seams = !!context.log && !!context.onNavigationEvent;
  const unsubscribe = context.onNavigationEvent?.((event, owner) => {
    if (!active) return;
    const record = snapshot(context, active, event, owner);
    if (record) { active.records.push(record); context.log?.(`poured_column_witness ${JSON.stringify(record)}`); }
  });
  try {
    const completion = await sequence({ ...context, call: async (action, input) => {
      const call: CallWindow = { ordinal: ++ordinal, action, records: [] };
      let output: ScenarioCall | undefined;
      let thrown: unknown;
      active = call;
      try {
        context.log?.(`poured_column_request ${JSON.stringify({ ordinal, action, input })}`);
        output = await context.call(action, input);
        return output;
      } catch (error) { thrown = error; throw error; }
      finally {
        active = undefined;
        const result = evidence(call, output, seams);
        if (!output) result.error = String(thrown);
        calls.push(result);
        context.log?.(`poured_column_call ${JSON.stringify(result)}`);
      }
    } });
    const observed = calls.length > 0 && calls.every(call => call.reproduced && call.arrived);
    return { ...completion, status: completion.status === "succeeded" && !observed ? "failed" : completion.status,
      detail: `${completion.detail ?? ""}; column evidence: ${calls.map(call => call.verdict).join("; ") || "unobserved"}` };
  } finally { unsubscribe?.(); }
}
