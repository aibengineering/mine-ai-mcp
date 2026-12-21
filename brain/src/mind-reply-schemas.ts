// The JSON shapes the goal, narrate, opening and gist replies are read as (moved out of `llm-mind.ts`, which must not grow:
// plan 2026-12-10-order-completion-a8 T37).
import { z } from "zod";

// "for" is the kind of work the objective is for (spec 2026-10-09-activity-draw); one we do not know is no purpose.
export const goalReplySchema = z.object({ objective: z.string().trim().min(1), for: z.string().optional() });
export const narrateReplySchema = z.object({ say: z.string().default("") });
export const openingReplySchema = z.object({
  open: z.boolean(),
  to: z.union([z.string(), z.array(z.string())]).default([]),
  topic: z.string().default(""),
  length: z.enum(["short", "medium", "long"]).default("short"),
  say: z.string().default(""),
  asks_of: z.unknown().optional(),
  asks_what: z.unknown().optional(),
});
export const gistReplySchema = z.object({ gist: z.string().default(""), partners: z.unknown().optional() });
