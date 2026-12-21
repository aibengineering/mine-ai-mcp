// Which hurts raise a `hit` situation, what it says, and which earlier `hit` works a newer one replaces (spec D7).
import { same } from "../conversation/state.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { HurtBy } from "../runtime-client.ts";
import type { SituationInfo } from "./situations.ts";
import type { Work } from "./work.ts";

/** The situation a hurt raises: the attacker, how it hit, the hostiles beside it and its relation line. */
export function hitSituation(hurt: HurtBy, relation: string | null): SituationInfo {
  return { kind: "hit", cause: `${hurt.attacker} hit you`, raisedAt: monotonicNow(), hit: { attacker: hurt.attacker, direct: hurt.direct, kind: hurt.kind ?? null, near: hurt.near ?? [], relation } };
}

function isHitFrom(info: SituationInfo, attacker: string): boolean {
  return info.hit !== undefined && same(info.hit.attacker, attacker);
}

/** The player the running step is fighting (`fight_player`), null when it fights nobody: that fight answers their hits itself. */
function fightTarget(stack: readonly Work[]): string | null {
  const step = stack.at(-1)?.running?.step;
  return step?.skill === "fight_player" ? step.player : null;
}

/**
 * The hurts that raise now: a player's, one per attacker; no thorns hit, none from the one the running fight targets,
 * nor from an attacker whose hit is already queued or being decided (`deciding`). The work stack does not count.
 */
export function hitsToRaise(hurts: readonly HurtBy[], stack: readonly Work[], deciding: readonly SituationInfo[]): HurtBy[] {
  const picked: HurtBy[] = [];
  const fighting = fightTarget(stack);
  for (const hurt of hurts) {
    if (hurt.kind === "thorns" || (fighting !== null && same(fighting, hurt.attacker))) continue;
    if (deciding.some((info) => isHitFrom(info, hurt.attacker)) || picked.some((other) => same(other.attacker, hurt.attacker))) continue;
    picked.push(hurt);
  }
  return picked;
}

/** The works of earlier hits by the same attacker, which a newer hit's answer replaces. */
export function replacedHits(stack: readonly Work[], newer: Work): Work[] {
  const attacker = newer.situation?.info.hit?.attacker;
  if (attacker === undefined) return [];
  return stack.filter((work) => work !== newer && work.situation !== null && isHitFrom(work.situation.info, attacker));
}
