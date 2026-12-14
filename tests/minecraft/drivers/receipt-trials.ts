// Reads of survival receipts shared by the no-food, reach and combat drivers: a trial's outcome and unknown data as an object.
import { z } from "zod";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";

/** Admission failures and physical completions have different evidence envelopes. */
export function trialOutcome(receipt: SurvivalReceipt): Record<string, unknown> {
  const evidence = objectOf(receipt.evidence);
  return evidence.outcome ? objectOf(evidence.outcome) : { response: evidence.response, outcome: evidence.kind, error: evidence.why };
}
/** Unknown data is missing evidence, never a fabricated successful response. */
export function objectOf(value: unknown): Record<string, unknown> { return z.record(z.string(), z.unknown()).catch({}).parse(value); }
