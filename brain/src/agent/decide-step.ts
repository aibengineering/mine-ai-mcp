// The work tier's decision for the next step of one objective, and what an unusable reply costs the objective.
import { ModelUnavailable } from "../chat-model.ts";
import type { ObjectiveEnd, WorkDecision, WorkInput } from "../mind.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { AgentOptions } from "./agent-options.ts";
import type { AgentMemory } from "./agent-memory.ts";
import type { FailedSteps } from "./failed-steps.ts";
import { madeSoFar } from "./made-so-far.ts";
import { askOrderCheck, orderCheckDue } from "./order-end.ts";
import type { WorkCall } from "./work-call.ts";
import { stageWorkValidation, type Work } from "./work.ts";

/** Unusable model replies in a row before an objective is dropped. */
const MAX_BAD_REPLIES = 2;
/** Decisions in a row that a content check kept sending back (not a format failure: those are bad replies). */
const MAX_SENT_BACKS = 4;

/** What the decision reads from the agent it belongs to. `runSignal` is a getter: `Agent.run` replaces the signal at start. */
export interface DecideStepHost {
  readonly options: AgentOptions;
  readonly stack: readonly Work[];
  readonly memory: AgentMemory;
  readonly failedSteps: FailedSteps;
  settled(): Promise<void>;
  /** A night or bedtime question is open: its answer decides first, so no call is made. */
  questionOpen(): boolean;
  laterInput(work: Work, snapshot: BotSnapshot): Promise<WorkInput["situation"]>;
  /** Starts the work-tier call a night or bedtime question can stop. */
  beginCall(): WorkCall;
  runSignal(): AbortSignal;
  resetModelFailures(): void;
  finish(work: Work, outcome: "done" | "failed", detail: string, ended: ObjectiveEnd): void;
}

/**
 * The model's decision for the next step of `work`. Null when the call gave none: an unusable reply is counted
 * against the objective (two in a row, or too many send-backs, end it), or the agent is stopping, a night or bedtime
 * question is open (no call made), or one stopped the call (nothing counted). After an order's finished step the turn holds
 * the order check (`order-end.ts`) instead of the work call: its "finished" is a `done` decision, its "goes on" is null and
 * the loop turns to the work call on a fresh status (plan 2026-12-10-order-completion-a8 T37).
 */
export async function decideStep(host: DecideStepHost, work: Work, snapshot: BotSnapshot): Promise<WorkDecision | null> {
  const { persona, mind, log } = host.options;
  const { stack, memory } = host;
  if (host.questionOpen()) return null; // its answer decides first: the loop waits at `settled()` and asks again
  const validation = stageWorkValidation(work);
  const call = host.beginCall();
  try {
    const signal = AbortSignal.any([host.runSignal(), call.signal]);
    // After an order's finished step the check asks first: a turn holds the check or the work call, never both. "Goes on"
    // turns the loop, and the work call then decides on a fresh status (`agent.ts` `advance`); a night question or a stop
    // ends the check as it ends a work call (the catch below), and `advance` ends the order on its `done` as on the model's own.
    if (orderCheckDue(host, work)) return await askOrderCheck(host, work, signal);
    const paused = stack.slice(0, -1).map((below) => below.objective);
    const claims = await memory.refreshClaims(snapshot);
    const decision = await mind.next({ persona, objective: work.objective, snapshot, stay: memory.stay.view(), made: madeSoFar(work, monotonicNow()), combatStance: snapshot.combatStance, places: memory.knownPlaces(), areas: [...await memory.areasToShow(snapshot)], claims, steps: [...work.steps], paused, earlierFailures: host.failedSteps.earlier(snapshot), ownsTemporaryHouse: memory.houseToImprove() !== null, hasHome: memory.home !== null, refused: validation.refused, sentBackSteps: validation.sentBackSteps, situation: await host.laterInput(work, snapshot) }, signal);
    await host.settled();
    if (host.runSignal().aborted || stack.at(-1) !== work) return null;
    validation.commit();
    work.badReplies = 0;
    work.sentBacks = 0;
    host.resetModelFailures();
    return decision;
  } catch (error) {
    // Stopped while it thought (an order stopped or the agent shutting down): nothing it did is counted or told.
    await host.settled();
    if (host.runSignal().aborted || stack.at(-1) !== work) return null;
    // A night or bedtime question stopped this call: no bad reply, no send-back, nothing told; the work asks again.
    if (call.signal.aborted) return null;
    validation.commit();
    // The model server is away: no reply was given, so none is bad. The work loop waits and asks again.
    if (error instanceof ModelUnavailable) throw error;
    const sentBack = String(error).includes("[LLM_SENT_BACK]");
    if (sentBack) work.sentBacks += 1;
    else work.badReplies += 1;
    log(`work tier failed on ${JSON.stringify(work.objective.text)}: ${String(error)}`);
    if (work.badReplies >= MAX_BAD_REPLIES || work.sentBacks >= MAX_SENT_BACKS) {
      // What the last step ran into is the cause the players hear; without it the narration made one up (live
      // 2026-10-03: "how do I build a house exactly around you without stepping on your feet?" when the logs she
      // needed were all inside her own protected houses).
      const last = work.steps.at(-1);
      host.finish(work, "failed", last === undefined || (last.outcome === "done" && last.goesOn === undefined)
        ? "could not work out what to do next"
        : `could not work out what to do next after this: ${last.step} ${last.outcome}: ${last.detail}`, "bad-replies");
    }
    return null;
  } finally { call.end(); }
}
