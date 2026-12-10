// The order check: the order shown again beside the result of the step that just ended done, with a question.
import type { Objective, StepRecord } from "./mind.ts";
import { cut } from "./prompt-budget.ts";

/** The question that ends the line. */
export const ORDER_CHECK_ASK = "If the steps so far did every part of it, answer done now; if a part is left, send the step for that part.";
/** Characters of the order the line repeats; the objective line of the same request holds it whole. */
export const ORDER_CHECK_ORDER_CHARS = 120;
/** Characters of the step's result the line repeats; the steps list of the same request holds it whole. */
export const ORDER_CHECK_DETAIL_CHARS = 160;

/**
 * The work request's last text after a step of an order ended done (live 2026-12-05: orders went on after their job was
 * built). It states that result and the order and asks; the model decides. "" for an own goal, a situation event, no
 * step yet, a step that failed or was interrupted, and one that goes on: there it would invite `done` on a part.
 */
export function orderCheckLine(objective: Objective, last: StepRecord | undefined, isEvent: boolean): string {
  if (objective.requester === null || isEvent || last?.outcome !== "done" || last.goesOn !== undefined) return "";
  return `The last step ended done: ${last.step}: ${cut(last.detail, ORDER_CHECK_DETAIL_CHARS)}. The order was: ${JSON.stringify(cut(objective.text, ORDER_CHECK_ORDER_CHARS))}. ${ORDER_CHECK_ASK}`;
}
