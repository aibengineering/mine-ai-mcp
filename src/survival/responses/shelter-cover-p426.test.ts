// P4-26 part 2 T1a: a `cover` hide of a bot with no recovery source passes the real hide executor under the protective
// permission, while every healing hide keeps `permitsHide` (the call goes through `executeHostileResponse`, no reason
// is injected into construction).
import assert from "node:assert/strict";
import test from "node:test";
import { createNavigationRuntime } from "../../navigation/index.js";
import { combatTestContext, engagingCombat } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, itemOf } from "../../test-support/fake-bot/index.js";
import { decideCombatResponse } from "../policy/combat/decision.js";
import type { CombatPolicy } from "../policy/combat/contract.js";
import type { HideReason } from "../policy/combat/response.js";
import type { ResponseContext } from "../control/combat/context.js";
import { executeHostileResponse } from "../control/combat/respond.js";
import { observeCombatDecision } from "../control/combat/observation.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { hideInPlace } from "./hide.js";
import { FoeMarks } from "../state/foe-marks.js";

const SHOOTER_ID = 7;

/**
 * An open spot with dirt to build with, no food, and a skeleton drawing its bow at the bot from 12 blocks
 * (in contact by `bowDrawAimedAtBot`, not in reach): the scene of a cover decision. A test replaces `context.policy`
 * as the owner's setting changes it: after the decision, or while the first construction pass waits to land.
 */
function coverScene(hide: CombatPolicy["hide"], ticksPerSecond = 20) {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), health: 6, food: 4,
    carried: { dirt: 32 }, server: { ticksPerSecond } });
  const { bot, entities } = harness;
  const shooter = entities.spawn({ id: SHOOTER_ID, name: "skeleton", position: bot.entity.position.offset(0, 0, 12),
    metadata: { 8: 1 }, headYaw: 0, yaw: 0 });
  shooter.setEquipment(0, itemOf(bot.registry, "bow"));
  const navigation = createNavigationRuntime(bot);
  const base = combatTestContext(bot);
  const perception = new CombatPerception(bot, new FoeMarks());
  const attackerIds = new Set<number>();
  const context: { -readonly [K in keyof ResponseContext]: ResponseContext[K] } = { ...base, attackerIds, perception,
    policy: { ...base.policy, recovery_timeout_ms: 10_000, hide } };
  const controller = engagingCombat(bot, async targetId => ({ kind: "unreachable", observation: "target is unreachable",
    targetId, attacks: 0, stylesUsed: [], weaponsUsed: [], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0 }));
  const request = (reason: HideReason) => ({ kind: "hide" as const, reason,
    threats: [{ id: SHOOTER_ID, name: "skeleton", position: { x: shooter.position.x, y: 64, z: shooter.position.z }, distance: 12 }] });
  const run = (reason: HideReason) => executeHostileResponse(bot, navigation, controller, request(reason), context, 6,
    new AbortController().signal);
  return { ...harness, navigation, context, attackerIds, perception, shooter, controller, request, run };
}

for (const ticksPerSecond of [20, 10]) for (const hide of ["when_exposed", "when_recovery_possible"] as const) {
  test(`cover with no recovery source builds and holds under ${hide} at ${ticksPerSecond} tps`, async () => {
    const scene = coverScene(hide, ticksPerSecond);
    const { clock, server } = scene;
    using _timers = clock.install();
    using _perception = scene.perception;
    const start = server.gameTime;
    const result = await clock.settle(scene.run("cover"), 60_000);
    assert.equal(result.response, "hide");
    if (result.response !== "hide") return;
    assert.equal(result.result.kind, "held", JSON.stringify(result.result));
    // The shooter stays inside `evade_safe_range` (12 blocks), so the protective hold runs its whole budget.
    assert.equal(result.result.recovery?.kind === "held" && result.result.recovery.stop, "exhausted");
    assert.ok(server.gameTime - start >= 200, "the hold ran after the walls went up");
    assert.equal(result.followUp, null);
  });
}

for (const reason of ["hurt", "cornered"] as const) {
  test(`a ${reason} hide under when_recovery_possible with no recovery source keeps the healing refusal`, async () => {
    const scene = coverScene("when_recovery_possible");
    const { clock } = scene;
    using _timers = clock.install();
    using _perception = scene.perception;
    const result = await clock.settle(scene.run(reason), 60_000);
    assert.equal(result.response === "hide" && result.result.kind, "failed");
    if (result.response !== "hide" || result.result.kind !== "failed") return;
    assert.equal(result.result.error, "[COMBAT_CONSTRAINED] Hiding is no longer permitted.");
    assert.equal(result.result.refusal?.cause, "constrained");
  });
}

test("a direct hide caller that passes no reason keeps healing admission", async () => {
  const scene = coverScene("when_recovery_possible");
  const { bot, clock, context } = scene;
  using _timers = clock.install();
  using _perception = scene.perception;
  const result = await clock.settle(hideInPlace(bot, { navigation: scene.navigation, signal: new AbortController().signal,
    threatContext: context, recoverTo: 18, maximumMs: 10_000 }), 60_000);
  assert.equal(result.kind, "failed");
  assert.equal(result.kind === "failed" && result.refusal?.cause, "constrained");
});

test("refused cover, then the next decision evades: the policy forbids hiding after the decision", async () => {
  const scene = coverScene("when_recovery_possible");
  const { bot, clock, context } = scene;
  using _timers = clock.install();
  using _perception = scene.perception;
  const before = decideCombatResponse(observeCombatDecision(bot, context), { kind: "automatic" });
  assert.deepEqual([before.kind, "reason" in before ? before.reason : null], ["hide", "cover"],
    "the same scene and policy select cover before the setting changes");
  // The owner's setting changes between the decision and the first construction pass.
  context.policy = { ...context.policy, hide: "never" };
  const result = await clock.settle(scene.run("cover"), 60_000);
  assert.equal(result.response === "hide" && result.result.kind, "failed");
  if (result.response !== "hide" || result.result.kind !== "failed") return;
  assert.equal(result.result.error, "[COMBAT_CONSTRAINED] Hiding is no longer permitted.");
  assert.equal(result.result.refusal?.cause, "constrained");
  const facts = observeCombatDecision(bot, context);
  assert.equal(facts.protectiveHideAllowed, false);
  const next = decideCombatResponse(facts, { kind: "automatic" });
  assert.equal(next.kind, "evade", JSON.stringify(next));
});

for (const ticksPerSecond of [20, 10]) {
  test(`cover is re-checked each pass: the policy forbids hiding while the body lands, at ${ticksPerSecond} tps`, async () => {
    const scene = coverScene("when_recovery_possible", ticksPerSecond);
    const { bot, clock, context, server } = scene;
    using _timers = clock.install();
    using _perception = scene.perception;
    // The first pass is admitted under `when_recovery_possible`, then waits one tick because the body is airborne.
    bot.entity.onGround = false;
    const release = server.onTick(() => {
      context.policy = { ...context.policy, hide: "never" };
      bot.entity.onGround = true;
      release();
    });
    try {
      const result = await clock.settle(scene.run("cover"), 60_000);
      assert.equal(context.policy.hide, "never", "the setting changed during the first pass");
      assert.equal(result.response === "hide" && result.result.kind, "failed");
      if (result.response !== "hide" || result.result.kind !== "failed") return;
      assert.equal(result.result.error, "[COMBAT_CONSTRAINED] Hiding is no longer permitted.");
      assert.equal(result.result.refusal?.cause, "constrained");
      assert.equal(result.result.walled, 0, "the second pass stopped before a wall went up");
    } finally { release(); }
  });
}

for (const hide of ["when_exposed", "when_recovery_possible"] as const) {
  test(`an occupied cover shell keeps T8's one bounded follow-up under ${hide}`, async () => {
    const scene = coverScene(hide);
    const { clock, context, controller } = scene;
    using _timers = clock.install();
    using _perception = scene.perception;
    scene.shooter.position = scene.bot.entity.position.offset(0.55, 0, 0);
    scene.attackerIds.add(SHOOTER_ID);
    context.policy = { ...context.policy, retreat: false };
    const result = await clock.settle(executeHostileResponse(scene.bot, scene.navigation, controller,
      { ...scene.request("cover"), recovery: { recoverTo: 18, maximumMs: 90_000 } }, context, 6, new AbortController().signal), 150_000);
    assert.equal(result.response === "hide" && result.result.kind, "failed");
    if (result.response !== "hide" || result.result.kind !== "failed") return;
    assert.equal(result.result.refusal?.cause, "occupied");
    assert.equal(result.followUp?.response, "fight");
  });
}
