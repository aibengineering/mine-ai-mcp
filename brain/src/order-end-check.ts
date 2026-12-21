// The order end check: its prompt and the reading of its reply, a second model call that asks the plain question "is every
// part of the order done?" after a finished step (plan 2026-12-10-order-completion-a4 T15; owner 2026-12-12: "Plan 1(b),
// bench it"; its asked wording is arm B8 of plan 2026-12-10-order-completion-a8, which moved the parts-listing arm B1 to
// `.agent/bench/order-parts-check.ts`). Pure.
import { z } from "zod";
import type { Objective, StepRecord } from "./mind.ts";
import type { Persona } from "./persona.ts";
import { cut, type PromptPart } from "./prompt-budget.ts";
import { describeStepLines } from "./prompt-parts.ts";

/** The steps shown; the brain keeps as many (`STEP_MEMORY`, `agent/step-runner.ts`). */
export const ORDER_CHECK_STEPS = 20;
/** Characters of an older step's detail at levels 0 and 1; the last two are whole. */
export const ORDER_CHECK_DETAIL_CHARS = [300, 160] as const;
export const ORDER_CHECK_SUMMARY_CHARS = 200;

export const ORDER_CHECK_RULES = 'You now check one order you were given, without taking any step: is every part of it done? You get the order, who gave it, and the steps you took for it, numbered, each with its result.\n- The parts of an order are each thing to make, build, level, fetch, place or give, and each place to be at. "me" in the order is whoever gave it.\n- A part is done only when a step\'s result shows it done. A step that only prepared a part (walking there, fetching or crafting what it needs) did not do it. Making or fetching something for someone is not giving it to them, and giving it to someone else than the one the order names is not either, also when that is whoever gave the order: only a step that gave it to the one named did it. Never count what no result says.\n- "finished" is true only when every part is done.\nReply with only one JSON object: {"finished": <true or false>}.';

export interface OrderCheckInput {
  readonly persona: Persona;
  readonly objective: Objective;
  readonly steps: readonly StepRecord[];
}

/** `summary`: the steps that ended done, named for the order's end note (`readOrderCheck`). */
export type OrderCheckAnswer = { readonly finished: true; readonly summary: string } | { readonly finished: false };

const orderCheckSchema = z.object({ finished: z.boolean() });

/**
 * Whether the check is asked: an order's last step ended done and does not go on, outside a situation event. After a step
 * whose result is not confirmed yet (a give still at the player's feet) the work call decides: the check once closed an
 * order on it and the items were lost (live 2026-12-19).
 */
export function orderCheckRuns(objective: Objective, isEvent: boolean, last: StepRecord | undefined): boolean {
  return objective.requester !== null && !isEvent && last?.outcome === "done" && last.goesOn === undefined && last.unconfirmed !== true;
}

export function orderCheckSystemPrompt(personaText: string): string {
  return `${personaText}\n\n${ORDER_CHECK_RULES}`;
}

/** The steps the model is shown: line `n` of the prompt is entry `n - 1`. */
function stepsShown(steps: readonly StepRecord[]): readonly StepRecord[] {
  return steps.slice(-ORDER_CHECK_STEPS);
}

const endedDoneWhole = (step: StepRecord): boolean => step.outcome === "done" && step.goesOn === undefined;

/** A later step that ended done whole closes an earlier one that went on when both ran the same skill; with no skill on either, the same label does. */
const closes = (later: StepRecord, earlier: StepRecord): boolean => endedDoneWhole(later) && (later.skill !== undefined && earlier.skill !== undefined ? later.skill === earlier.skill : later.step === earlier.step);

/**
 * Whether the work still goes on: among the steps shown to the check, one says more of it is left (`goesOn`) and no later
 * step of the same skill ended done without saying so (Lena#250: a house with "stages 3-3 of 4" built, then a fetch,
 * was called finished; plan a7 T30). A label holds coordinates and options the model words anew at each resume, so the
 * skill decides (T38: a wall that went on at "10 70 -14" and finished at "9 70 -14" held its order open for three more
 * walls; plan a8 T39); a step with no skill, or a later one with none, is closed by the same label. The check's "finished"
 * ends no order while this holds.
 */
export function workGoesOn(steps: readonly StepRecord[]): boolean {
  const shown = stepsShown(steps);
  return shown.some((step, index) => step.goesOn !== undefined && !shown.slice(index + 1).some((later) => closes(later, step)));
}

/** The numbered steps; every one stays at every level, only older details are cut. */
function orderCheckStepsText(shown: readonly StepRecord[], detailChars: number): string {
  if (shown.length === 0) return "Steps you took for it: none.";
  return ["Steps you took for it, oldest first:", ...describeStepLines(shown, detailChars)].join("\n");
}

/** The user message of the check: the order, the steps, the question. */
export function orderCheckParts(input: { readonly objective: Objective; readonly steps: readonly StepRecord[] }): PromptPart[] {
  const { requester, text } = input.objective;
  const shown = stepsShown(input.steps);
  const detailChars = (level: number): number => ORDER_CHECK_DETAIL_CHARS[level] ?? ORDER_CHECK_DETAIL_CHARS[1];
  return [
    { key: "order", maxLevel: 0, render: () => `Order (asked by ${requester}): ${JSON.stringify(text)}` },
    {
      key: "steps",
      maxLevel: ORDER_CHECK_DETAIL_CHARS.length - 1,
      render: (level) => orderCheckStepsText(shown, detailChars(level)),
      label: (level) => `steps: older details cut to ${detailChars(level)} characters`,
    },
    { key: "ask", maxLevel: 0, render: () => "Is every part of the order done?" },
  ];
}

/**
 * Reads the check's reply: the model's own yes or no. A "finished" is named by the shown steps that ended done without a
 * `goesOn`, newest first, each label once (the reply lists no parts to name); whether the work still goes on is
 * `workGoesOn`'s to say. A reply of another shape throws a `ZodError` (the caller asks for a repair).
 */
export function readOrderCheck(json: unknown, steps: readonly StepRecord[]): OrderCheckAnswer {
  if (!orderCheckSchema.parse(json).finished) return { finished: false };
  const labels = stepsShown(steps).filter(endedDoneWhole).map(({ step }) => step).reverse();
  return { finished: true, summary: cut([...new Set(labels)].join("; "), ORDER_CHECK_SUMMARY_CHARS) };
}
