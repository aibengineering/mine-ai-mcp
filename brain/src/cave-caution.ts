// Cave policy transport: retain the persona trait until the runtime reads its current gear.
import type { Boldness } from "./persona.ts";

export type CavePolicy =
  | { readonly caveBoldness: Boldness; readonly caveCaution?: never }
  | { readonly caveCaution: number; readonly caveBoldness?: never };

/** Resolve a model choice without freezing the gear-dependent weight in the brain. */
export function resolveCavePolicy(boldness: Boldness, choice?: "avoid" | "accept"): CavePolicy {
  if (choice === undefined) return { caveBoldness: boldness };
  return { caveCaution: choice === "avoid" ? 1 : 0 };
}
