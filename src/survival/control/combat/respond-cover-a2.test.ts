// Combat a2 T2: a hide is protective (held while the shooter is near, not ended on recovered health) when the decision
// had no recovery source OR the directive's reason is `cover`, which the decision also gives a source whose recovery is answered.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../../navigation/index.js";
import { combatTestContext, engagingCombat } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { SEALED_BOX } from "../../../test-support/shelter-shell.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { executeHostileResponse } from "./respond.js";
import { FoeMarks } from "../../state/foe-marks.js";

/** A closed shell, a zombie threat at 3 blocks and the given hunger: 20 carries a regeneration source, 4 does not. */
function hideScene(food: number, reason: "hurt" | "cover", ticksPerSecond: number) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), health: 6, food, cells: SEALED_BOX,
    server: { ticksPerSecond },
    entities: { 7: { name: "zombie", kind: "Hostile mobs", position: new Vec3(3, 64, 0.5) } } });
  const { bot } = harness;
  const navigation = createNavigationRuntime(bot);
  const base = combatTestContext(bot);
  const context = { ...base, attackerIds: new Set<number>(), perception: new CombatPerception(bot, new FoeMarks()),
    policy: { ...base.policy, recovery_timeout_ms: 10_000, hide: "when_exposed" as const } };
  const controller = engagingCombat(bot, async targetId => ({ kind: "unreachable", observation: "target is unreachable",
    targetId, attacks: 0, stylesUsed: [], weaponsUsed: [], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0 }));
  const request = { kind: "hide" as const, reason,
    threats: [{ id: 7, name: "zombie", position: { x: 3, y: 64, z: 0.5 }, distance: 3 }] };
  const run = () => executeHostileResponse(bot, navigation, controller, request, context, 6, new AbortController().signal);
  return { ...harness, context, run };
}

// The healing hide (`hurt` with a source) and the no-source hold are proved in `responses/hide-protective-p426.test.ts`, and
// the cover build and hold at both rates, with the stopped server's bound, in `responses/shelter-cover-p426.test.ts`; this
// file proves only that `cover` makes the hold protective for a bot that carries a recovery source, at both rates.
for (const ticksPerSecond of [20, 10]) for (const food of [20, 4]) {
  test(`a cover hide with ${food === 20 ? "a recovery source" : "no recovery source"} is protective at ${ticksPerSecond} tps`, async () => {
    const scene = hideScene(food, "cover", ticksPerSecond);
    const { bot, clock, server } = scene;
    using _timers = clock.install();
    using _perception = scene.context.perception;
    const start = server.gameTime;
    // Health is healed at 100 ticks (a source working) and the threat leaves at 200: a protective hold outlives the healing.
    const release = server.onTick(() => {
      if (server.gameTime - start >= 100) bot.health = 18;
      if (server.gameTime - start >= 200) { bot.entities[7]!.position.x = 100; release(); }
    });
    const result = await clock.settle(scene.run(), 40_000);
    assert.equal(result.response, "hide");
    if (result.response !== "hide") return;
    assert.equal(result.result.kind, "held");
    assert.equal(result.result.recovery?.kind === "held" && result.result.recovery.stop, "unavailable");
    assert.ok(server.gameTime - start >= 200, "held past the healing until the shooter left");
    assert.equal(result.followUp, null);
  });
}
