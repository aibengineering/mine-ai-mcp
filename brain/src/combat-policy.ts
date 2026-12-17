// Combat policy replies and transport failure classification.
import { z } from "zod";
import { isTransientTransportError } from "./runtime-errors.ts";

export interface CombatEditOutcome { readonly ok: boolean; readonly revision: string | null; readonly error: string | null }

const replySchema = z.object({ result: z.object({ status: z.string(), error: z.string().nullish(), policy: z.object({ revision: z.string() }).nullish() }), survivalPolicy: z.object({ revision: z.string() }).nullish() });

export function parseCombatEdit(data: unknown): CombatEditOutcome {
  const reply = replySchema.parse(data);
  return { ok: reply.result.status === "succeeded", revision: reply.result.policy?.revision ?? reply.survivalPolicy?.revision ?? null, error: reply.result.error ?? null };
}

const TRANSIENT_STANCE_ERROR = /COMBAT_POLICY_TRANSIENT|\[POLICY_(?:REVISION_STALE|SETTLING)\]|\[BODY_RESTARTED\]|\[RUNTIME_(?:UNRESPONSIVE|EXITED)\]|session[ -]not[ -]found|\b404\b|fetch failed|ECONNREFUSED|ECONNRESET|ConnectionClosed|RequestTimeout|timed[ -]out/iu;

/** A failure the stance is sent again after: a named transport or settling failure. */
function isTransientStanceError(error: string): boolean {
  return TRANSIENT_STANCE_ERROR.test(error);
}

/** Only a refusal of the stance's own values is final; an unknown failure is sent again before the next step. */
export function stanceErrorKind(error: string): "transient" | "refused" {
  if (isTransientStanceError(error)) return "transient";
  return /\[(?:MCP_CALL_FAILED|POLICY_UNKNOWN_PATH|POLICY_EMPTY_CHANGE)\]/u.test(error) ? "refused" : "transient";
}

/** Preserve opaque structured transport codes while keeping the human-readable error. */
export function combatCallError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return isTransientTransportError(error) ? `[COMBAT_POLICY_TRANSIENT] ${message}` : message;
}
