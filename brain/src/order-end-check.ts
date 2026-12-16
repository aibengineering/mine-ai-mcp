// The order end check: its prompt and the reading of its reply, a second model call that asks whether a finished step
// ended the order (plan 2026-12-10-order-completion-a4 T15; owner 2026-12-12: "Plan 1(b), bench it"). Pure.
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

export const ORDER_CHECK_RULES = 'You now check one order you were given, without taking any step: is every part of it done? You get the order, who gave it, and the steps you took for it, numbered, each with its result.\n- List the parts the order asks for: each thing to make, build, level, fetch, place or give, and each place to be at. "me" in the order is whoever gave it.\n- For each part, give the number of the step whose result shows that part done, or 0 when no result shows it. A step that only prepared a part (walking there, fetching or crafting what it needs) did not do it; making or fetching something for someone is not giving it to them: only a give step that succeeded gave it. Never count what no result says.\n- "finished" is true only when every part has a step.\nReply with only one JSON object: {"parts": [{"part": "<a part the order asks for>", "step": <the number of the step that did it, or 0>}], "finished": <true or false>}.';

export interface OrderCheckInput {
  readonly persona: Persona;
  readonly objective: Objective;
  readonly steps: readonly StepRecord[];
}

/** `goes on`: the model says a part is left. `contradicted`: it says finished, but a part has no step that ended done and does not go on. */
export type OrderCheckAnswer =
  | { readonly finished: true; readonly summary: string }
  | { readonly finished: false; readonly why: "goes on" | "contradicted" };

const orderCheckSchema = z.object({
  parts: z.array(z.object({ part: z.string(), step: z.coerce.number().int().min(0) })),
  finished: z.boolean(),
});

/** Whether the check is asked: an order's last step ended done and does not go on, outside a situation event. */
export function orderCheckRuns(objective: Objective, isEvent: boolean, last: StepRecord | undefined): boolean {
  return objective.requester !== null && !isEvent && last?.outcome === "done" && last.goesOn === undefined;
}

export function orderCheckSystemPrompt(personaText: string): string {
  return `${personaText}\n\n${ORDER_CHECK_RULES}`;
}

/** The steps the model is shown: line `n` of the prompt is entry `n - 1`. */
function stepsShown(steps: readonly StepRecord[]): readonly StepRecord[] {
  return steps.slice(-ORDER_CHECK_STEPS);
}

/** The numbered steps; every one stays at every level, so the numbers a reply gives do not move. */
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
 * Reads the check's reply against the steps it was shown: a "finished" holds only when it lists parts and each cites a
 * shown step that ended done and does not go on. A step with a `goesOn` says more of it is left, so it backs no part,
 * also after a later step (Lena#250: a house with "stages 3-3 of 4" built was called finished; plan a7 T30). A part an
 * order asks for by itself ("only the foundation") is then left to the work model's own `done`. A reply of another shape
 * throws a `ZodError` (the caller asks for a repair).
 */
export function readOrderCheck(json: unknown, steps: readonly StepRecord[]): OrderCheckAnswer {
  const reply = orderCheckSchema.parse(json);
  if (!reply.finished) return { finished: false, why: "goes on" };
  const shown = stepsShown(steps);
  const backs = (cited: StepRecord | undefined): boolean => cited?.outcome === "done" && cited.goesOn === undefined;
  const backed = reply.parts.length > 0 && reply.parts.every(({ step }) => backs(shown[step - 1]));
  if (!backed) return { finished: false, why: "contradicted" };
  const named = reply.parts.map(({ part }) => part.trim()).filter((part) => part !== "").join("; ");
  return { finished: true, summary: named === "" ? shown.at(-1)!.step : cut(named, ORDER_CHECK_SUMMARY_CHARS) };
}
