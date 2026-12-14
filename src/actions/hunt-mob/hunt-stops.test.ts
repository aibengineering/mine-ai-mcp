import assert from "node:assert/strict";
import test from "node:test";
import type { CombatOutcome } from "../../survival/index.js";
import { fightStop } from "./hunt-stops.js";

// A hunt engages "pursue" (`engage-target.ts`), so a contact-defence handover cannot reach it today: the case exists so
// the exhaustive switch stays closed if a hunt ever engages "hold".
test("a fight that handed over for health stops the hunt as defence required, with the observation", () => {
  const outcome: CombatOutcome = {
    kind: "handed_over", targetId: 7, attacks: 1, stylesUsed: [], weaponsUsed: [], shieldRaisedSwings: 0,
    projectileGuards: 0, explosions: 0, observation: "Health 7.0 is under critical_health 8: the reflex's evade takes over.",
  };
  assert.equal(fightStop("zombie", outcome),
    "[HUNT_DEFENCE_REQUIRED] Health 7.0 is under critical_health 8: the reflex's evade takes over.");
});
