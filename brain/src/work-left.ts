// The work reply and its "left" field (plan 2026-12-10-order-completion-a2 T9). Not wired in the work request: the T11
// bench's part-left harm gate failed for both arms, so llm-mind.ts went back; the module stays for the left-words bench.
import { z } from "zod";
import type { StepRecord } from "./mind.ts";

/** `left` is unknown so that a list or a number in it never costs a repair round. */
export const workReplySchema = z.object({ thought: z.string().default(""), step: z.unknown().optional(), done: z.string().optional(), give_up: z.string().optional(), left: z.unknown().optional() });

/** The word the reply format gives the model for an objective with nothing left to do. */
export const LEFT_NOTHING = "nothing";

/** How the work tier is told to reply. It says that a step beside "nothing" is not run, so the model is not surprised. */
export const WORK_REPLY_FORMAT = 'Reply with only one JSON object: {"thought": "<one short sentence>", "left": "<what of the objective is left, or nothing>", "step": {...}}, or {"thought": "<one short sentence>", "left": "nothing", "done": "<what you achieved>"}, or {"give_up": "<why>"}. "left": "nothing" ends the objective; a step beside it is not run.';

/** Ends the send-back of a done after a part ("...send the step again"): resent with "nothing", the step would not run. */
export const LEFT_WHEN_SENT_AGAIN = ', with "left" saying what remains';

/** That word only (case and a final dot set aside): no code guesses that a longer text means nothing (Rule #0). */
export function leftIsNothing(left: unknown): boolean {
  return typeof left === "string" && left.trim().replace(/[.!]+$/u, "").trim().toLowerCase() === LEFT_NOTHING;
}

/** What the asker is told when "nothing" ends the objective: never empty while a step has run. */
export function leftDoneSummary(reply: { readonly done?: string; readonly thought: string }, last: StepRecord | undefined): string {
  return reply.done || reply.thought || last?.step || "";
}
