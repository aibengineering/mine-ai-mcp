// The model chooses a standing stance through the existing serialized keeper, without taking the body.
import type { SkillContext, SkillResult } from "../skills.ts";
import { combatCallError, stanceErrorKind } from "../combat-policy.ts";
import { promptFact } from "../condition.ts";

/** Once a choice begins, finish and report it even if a new order aborts the surrounding step. */
export async function combatStance(context: SkillContext, name: string): Promise<SkillResult> {
  if (context.signal.aborted) return { status: "stopped" };
  if (!context.combatStance) return { status: "failed", detail: "combat stance not available" };
  const keeper = context.combatStance;
  try {
    const answer = await keeper.choose(name);
    return { status: answer.result === "unknown" || answer.result === "refused" ? "failed" : "done", detail: answer.detail };
  } catch (error) {
    // The keeper selects before saving/reading. A later rejection must not reach runStep's silent abort catch.
    const reason = combatCallError(error);
    if (stanceErrorKind(reason) === "transient") return { status: "done", detail: `combat stance ${keeper.chosen} chosen; it takes effect before the next step` };
    return { status: "failed", detail: `combat stance ${keeper.chosen} chosen, but its choice could not finish: ${promptFact(reason, 80)}; check status or choose it again` };
  }
}
