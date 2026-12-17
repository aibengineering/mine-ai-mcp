// The one rule for "on the menu": a picked step matches an offered form, and the journal names that form.
import { stepSchema } from "../actions.ts";

type RecordValue = Record<string, any>;
export const object = (v: any): v is RecordValue => v !== null && typeof v === "object" && !Array.isArray(v);
export const canonical = (v: any): string => JSON.stringify(v, (_key, value) => object(value)
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);

/** Pin explicit offered values while allowing parameters the production schema permits omitting. */
export function matchesOfferedForm(form: unknown, pick: unknown): boolean {
  if (object(form) && "skill" in form || object(pick) && "skill" in pick) {
    const offered = stepSchema.safeParse(form), selected = stepSchema.safeParse(pick);
    if (!offered.success || !selected.success) return false;
    const offeredValues = offered.data as Record<string, unknown>, selectedValues = selected.data as Record<string, unknown>;
    return Object.keys(form as object).every((key) => canonical(offeredValues[key]) === canonical(selectedValues[key]));
  }
  return canonical(form) === canonical(pick);
}

/** The offered form string the pick matches (the first one), else the pick's own JSON: the journal's choiceForm. */
export function chosenOfferedForm(offered: readonly string[], pick: unknown): string {
  const match = offered.find((text) => {
    try { return matchesOfferedForm(JSON.parse(text), pick); } catch { return false; }
  });
  return match ?? JSON.stringify(pick);
}
