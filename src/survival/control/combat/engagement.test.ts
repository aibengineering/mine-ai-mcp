import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { createNavigationRuntime } from "../../../navigation/index.js";
import { waitForPhysicsTicks } from "../../../utils/physics-ticks.js";
import { serverTickPace } from "../../../world/server-tick-pace.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { FoeMarks } from "../../state/foe-marks.js";
import { FootingRecovery } from "../../responses/footing.js";
import { survivalResources } from "../../state/resources.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import { swingReadiness } from "../../weapons/swing-readiness.js";
import { DEFAULT_COMBAT_POLICY } from "../../policy/combat/contract.js";
import type { CombatDecisionFacts } from "../../policy/combat/decision.js";
import { combatDecisionFacts } from "../../../test-support/combat.js";
import type { CombatOutcome } from "./contract.js";
import { contact } from "../../policy/combat/decision-fixture-a3.test.js";

import { runEngagement } from "./engagement.js";
import { runMobEngagement } from "./mob.js";
import { Vec3 } from "vec3";

const result = (kind: "cancelled" | "died", attacks: number): CombatOutcome => ({
  kind,
  targetId: 7,
  attacks,
  stylesUsed: ["melee"],
  weaponsUsed: ["iron_sword"],
  shieldRaisedSwings: 0,
  projectileGuards: 0,
  explosions: 0,
});

for (const aborted of [false, true]) {
  test(`a pending caller stop ${aborted ? "yields to owner cancellation" : "precedes goals and recovery"}`, async () => {
    const bot = createFakeBot({ health: 7 }).bot;
    const owner = new AbortController();
    if (aborted) owner.abort("real cancellation");
    const outcome = await runEngagement(owner.signal, {
      ...operations(bot),
      pursuitStopReason: () => "Pursuit ended; choose another target.",
      satisfied: () => true,
      fight: async () => { throw new Error("A pending stop starts no fight."); },
      recover: async () => { throw new Error("A pending stop starts no recovery."); },
    });
    assert.equal(outcome.kind, aborted ? "cancelled" : "unreachable");
    if (outcome.kind === "unreachable") assert.equal(outcome.observation, "Pursuit ended; choose another target.");
  });
}

test("a caller stop between fights preserves accumulated attack evidence", async () => {
  const bot = createFakeBot().bot;
  let stopped = false;
  const outcome = await runEngagement(new AbortController().signal, {
    ...operations(bot),
    pursuitStopReason: () => stopped ? "Pursuit ended; choose another target." : null,
    nextTick: async () => { throw new Error("A pending pursuit stop must not wait for stopped physics."); },
    fight: async () => {
      if (stopped) return result("died", 5);
      stopped = true;
      return { ...result("cancelled", 2), kind: "response_required", observation: "A different response is needed." };
    },
    recover: async () => { throw new Error("No recovery needed."); },
  });
  assert.equal(outcome.kind, "unreachable");
  assert.equal(outcome.attacks, 2);
});

test("a health stop recovers and continues the same target with accumulated evidence", async () => {
  const { bot, combat: scene } = createFakeBot({ health: 20 });
  const request = new AbortController();
  const transitions: string[] = [];
  const outcome = await runEngagement(request.signal, {
    ...operations(bot),
    fight: async () => {
      transitions.push("fight");
      if (transitions.length === 1) {
        scene.setHealth(11);

        assert.equal(request.signal.aborted, false);
        return {
          ...result("cancelled", 2),
          kind: "response_required",
          observation: "Health boundary selected recovery.",
        };
      }
      return result("died", 3);
    },
    recover: async () => {
      transitions.push("recover");
      bot.health = 18;
      return { kind: "recovered" };
    },
  });
  assert.deepEqual(transitions, ["fight", "recover", "fight"]);
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 5);
  assert.equal(bot.listenerCount("health"), 0);
});

test("blocked recovery reports its capability rather than retrying a wounded fight", async () => {
  const bot = createFakeBot({ health: 7 }).bot;
  const outcome = await runEngagement(new AbortController().signal, {
    ...operations(bot),
    fight: async () => {
      throw new Error("A wounded fight must not start.");
    },
    recover: async () => ({ kind: "blocked", observation: "No food remains and hunger cannot regenerate health." }),
  });
  assert.equal(outcome.kind, "capability_blocked");
  if (outcome.kind !== "capability_blocked") throw new Error("Expected recovery limitation.");
  assert.equal(outcome.reason, "recovery");
  assert.match(outcome.observation, /No food/);
});

test("death during recovery remains death rather than a resource limitation", async () => {
  const bot = createFakeBot({ health: 7 }).bot;
  const outcome = await runEngagement(new AbortController().signal, {
    ...operations(bot),
    fight: async () => {
      throw new Error("A dead bot cannot resume fighting.");
    },
    recover: async () => {
      bot.health = 0;
      return { kind: "blocked", observation: "Shelter construction was interrupted." };
    },
  });
  assert.equal(outcome.kind, "bot_died");
});

test("caller cancellation never starts a recovery retry", async () => {
  const bot = createFakeBot({ health: 20 }).bot;
  const request = new AbortController();
  const outcome = await runEngagement(request.signal, {
    ...operations(bot),
    fight: async () => {
      request.abort("user cancelled");
      return result("cancelled", 1);
    },
    recover: async () => {
      throw new Error("Cancellation is terminal.");
    },
  });
  assert.equal(outcome.kind, "cancelled");
});

test("recovery uses the caller's policy health threshold", async () => {
  const bot = createFakeBot({ health: 15 }).bot;
  const transitions: string[] = [];
  const outcome = await runEngagement(new AbortController().signal, {
    ...operations(bot, 19),
    recover: async () => {
      transitions.push("recover");
      bot.health = 19;
      return { kind: "recovered" };
    },
    fight: async () => {
      transitions.push("fight");
      assert.equal(bot.health, 19);
      return result("died", 1);
    },
  });
  assert.deepEqual(transitions, ["recover", "fight"]);
  assert.equal(outcome.kind, "died");
});

for (const cleanupFails of [false, true]) {
  test(`cancelling recovery ${cleanupFails ? "preserves a cleanup failure" : "returns cancelled after release"}`, async () => {
    const bot = createFakeBot({ health: 7 }).bot;
    const request = new AbortController();
    const failure = new Error("Physical cleanup failed.");
    const pending = runEngagement(request.signal, {
      ...operations(bot),
      fight: async () => {
        throw new Error("Recovery must precede fighting.");
      },
      recover: async () => {
        request.abort("Combat policy changed.");
        if (cleanupFails) throw failure;
        request.signal.throwIfAborted();
        return { kind: "recovered" };
      },
    });
    if (cleanupFails) await assert.rejects(pending, failure);
    else assert.equal((await pending).kind, "cancelled");
  });
}

test("a pursuit of a target whose fight is answered returns unreachable at once", async () => {
  const bot = createFakeBot({ health: 20 }).bot;
  const request = new AbortController();
  let recovered = 0;
  const base = operations(bot);
  const outcome = await runEngagement(request.signal, {
    ...base,
    observe: () => ({ ...base.observe(), answeredFights: new Map([[7, 1]]) }),
    fight: async () => {
      throw new Error("An answered target must not be fought again.");
    },
    recover: async () => {
      // Bounded: the old code evades the same answered target forever without yielding.
      if (++recovered === 100) request.abort("evade loop");
      return { kind: "recovered" };
    },
  });
  if (outcome.kind !== "unreachable") throw new Error("Expected an unreachable outcome.");
  assert.equal(outcome.targetId, 7);
  assert.equal(
    outcome.observation,
    "[COMBAT_ANSWERED] The fight with #7 is answered for this scope after an earlier failed attempt; choose another target.",
  );
  assert.equal(recovered, 0, "the answered pursuit does not move");
});

test("a contact defence of an answered target keeps its evade", async () => {
  const bot = createFakeBot({ health: 20 }).bot;
  let recovered = 0;
  const base = operations(bot);
  const outcome = await runEngagement(new AbortController().signal, {
    ...base,
    purpose: { kind: "contact_defence", targetId: 7 },
    observe: () => ({ ...base.observe(), answeredFights: new Map([[7, 1]]) }),
    fight: async () => {
      throw new Error("An answered target must not be fought again.");
    },
    recover: async () => {
      recovered++;
      return { kind: "blocked", observation: "The withdrawal stopped." };
    },
  });
  assert.equal(recovered, 1, "the reflex's evade still runs once");
  assert.equal(outcome.kind, "capability_blocked");
});

/** A zombie (id 7) in contact and in reach, a contact defence whose health the test sets, the hide open. */
function handoverOperations(bot: Bot, health: () => number) {
  const base = operations(bot);
  return {
    ...base,
    purpose: { kind: "contact_defence", targetId: 7 } as const,
    observe: (): CombatDecisionFacts => combatDecisionFacts({
      ...base.observe(), health: health(), contactHealthVersion: 1,
      contacts: [contact("zombie", 7, { defendsOnContact: true })],
    }),
  };
}

test("a contact defence under critical_health ends handed_over with no recovery of its own", async () => {
  const bot = createFakeBot({ health: 7 }).bot;
  let recovered = 0;
  const outcome = await runEngagement(new AbortController().signal, {
    ...handoverOperations(bot, () => 7),
    fight: async () => { throw new Error("A handed-over fight is not fought."); },
    // Bounded: the old code recovers, finds the same decision and loops without yielding.
    recover: async () => { if (++recovered > 1) throw new Error("The engagement looped on its own recovery."); return { kind: "recovered" }; },
  });
  assert.equal(outcome.kind, "handed_over");
  if (outcome.kind === "handed_over") {
    assert.match(outcome.observation, /under critical_health 8/);
    assert.match(outcome.observation, /hide takes over/);
  }
  assert.equal(recovered, 0, "the reflex's own response recovers, not the engagement");
});

test("a fight that ends response_required into a health handover ends handed_over, never looping", async () => {
  const bot = createFakeBot({ health: 20 }).bot;
  let health = 20;
  let fights = 0;
  const outcome = await runEngagement(new AbortController().signal, {
    ...handoverOperations(bot, () => health),
    fight: async () => {
      // Bounded: the old code asks for a fight again and again after the health fell.
      if (++fights > 1) throw new Error("The handover must end the engagement, not fight again.");
      health = 7;
      return { ...result("cancelled", 2), kind: "response_required", observation: "Health fell." };
    },
    recover: async () => { throw new Error("A handed-over fight starts no recovery."); },
  });
  assert.equal(fights, 1, "the fight ran once and the handover ended the engagement");
  assert.equal(outcome.kind, "handed_over");
  assert.equal(outcome.attacks, 2, "the blows of the fight before the handover are kept");
});

test("health exactly at critical_health keeps the contact defence fighting", async () => {
  const bot = createFakeBot({ health: 8 }).bot;
  const outcome = await runEngagement(new AbortController().signal, {
    ...handoverOperations(bot, () => 8),
    fight: async () => result("died", 1),
    recover: async () => { throw new Error("No recovery at critical_health."); },
  });
  assert.equal(outcome.kind, "died");
});

function operations(bot: Bot, minimumHealth = 12) {
  return {
    purpose: { kind: "pursuit", targetId: 7, minimumHealth } as const,
    ticks: () => 0,
    nextTick: async () => {},
    observe: (): CombatDecisionFacts => combatDecisionFacts({
      policy: DEFAULT_COMBAT_POLICY,
      health: bot.health,
      burning: false,
      hideAllowed: true,
      recoveryAvailable: true,
      weapon: true,
      rangedWeapon: false,
      shield: true,
      contacts: [],
      fireball: null,
      answeredFights: new Map(),
      answered: new Set(),
    }),
    record: () => {},
    deflect: async () => {
      throw new Error("No fireball in this fixture.");
    },
  };
}

test("the selected deflection executes before the quarry fight", async () => {
  const { bot } = createFakeBot({ health: 20 });
  const base = operations(bot);
  let fireball = true;
  const effects: string[] = [];
  const outcome = await runEngagement(new AbortController().signal, {
    ...base,
    observe: () => ({
      ...base.observe(),
      fireball: fireball ? { id: 99, name: "fireball", position: { x: 1, y: 65, z: 0 }, distance: 1 } : null,
    }),
    deflect: async (id) => {
      assert.equal(id, 99);
      effects.push("deflect");
      fireball = false;
    },
    fight: async () => {
      effects.push("fight");
      return result("died", 1);
    },
    recover: async () => {
      throw new Error("No recovery selected.");
    },
  });
  assert.equal(outcome.kind, "died");
  assert.deepEqual(effects, ["deflect", "fight"]);
});

for (const response of ["fight", "deflect", "recover"] as const) {
  test(`a ${response} that returns in the same tick lets a timer run before the third response`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot } = createFakeBot({ clock });
    const base = operations(bot);
    const request = new AbortController();
    let ticks = 0, responses = 0, timerFired = false, timerBeforeThird = false;
    setTimeout(() => { timerFired = true; }, 0);
    const respond = () => {
      responses++;
      if (responses === 3) timerBeforeThird = timerFired;
      // The old resolved-promise loop must terminate even though it starves the timer (a10 T3a).
      if (responses === 10_000) request.abort("same-tick spin");
    };
    const pending = runEngagement(request.signal, {
      ...base,
      ticks: () => ticks,
      nextTick: async () => { await clock.sleep(50, request.signal); ticks++; },
      observe: () => ({ ...base.observe(), health: response === "recover" && responses < 3 ? 7 : 20,
        fireball: response === "deflect" && responses < 3
          ? { id: 99, name: "fireball", position: { x: 1, y: 65, z: 0 }, distance: 1 } : null }),
      fight: async () => {
        respond();
        return responses >= 3 ? result("died", 1)
          : { ...result("cancelled", 0), kind: "response_required", observation: "Reconsider the response." };
      },
      deflect: async () => { respond(); },
      recover: async () => { respond(); return { kind: "recovered" }; },
    });
    const outcome = await clock.settle(pending, 500);
    assert.equal(timerBeforeThird, true, "the zero-delay timer ran before the third response");
    assert.equal(outcome.kind, "died");
    assert.equal(clock.pendingTimers(), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

test("a response that took a tick does not wait", async () => {
  const { bot } = createFakeBot();
  let ticks = 0, fights = 0;
  const outcome = await runEngagement(new AbortController().signal, {
    ...operations(bot),
    ticks: () => ticks,
    nextTick: async () => { assert.fail("A response that already took a tick must not wait again."); },
    fight: async () => {
      ticks++;
      return ++fights === 2 ? result("died", 1)
        : { ...result("cancelled", 0), kind: "response_required", observation: "Reconsider after a tick." };
    },
    recover: async () => { assert.fail("No recovery selected."); },
  });
  assert.equal(outcome.kind, "died");
});

test("an abort during the next tick cancels once and removes the wait even with physics stopped", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock });
  const { bot } = harness;
  bot.physicsEnabled = false;
  harness.server.stop();
  const age = bot.time.age;
  const added = listenersAddedSince(bot);
  const request = new AbortController();
  let waiting = false, settlements = 0, fights = 0;
  const pending = runEngagement(request.signal, {
    ...operations(bot),
    nextTick: () => { waiting = true; return waitForPhysicsTicks(bot, 1, request.signal); },
    fight: async () => {
      if (++fights === 10_000) request.abort("same-tick spin");
      return { ...result("cancelled", 0), kind: "response_required", observation: "Reconsider now." };
    },
    recover: async () => { assert.fail("No recovery selected."); },
  });
  void pending.then(() => { settlements++; });
  await clock.advance(0);
  assert.equal(waiting, true, "cancellation happens with the next-tick wait armed");
  assert.equal(added("physicsTick"), 1);
  request.abort("a successor took the body");
  assert.equal((await clock.settle(pending, 50)).kind, "cancelled");
  await clock.advance(100);
  assert.equal(bot.time.age, age);
  assert.equal(settlements, 1);
  assert.equal(added("physicsTick"), 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const exit of ["normal", "abort", "throw"] as const) {
  test(`a mob engagement removes its tick listener after ${exit}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const { bot } = createFakeBot({ clock, carried: { diamond_sword: 1 },
      entities: { 7: { name: "cow", position: new Vec3(2, 64, 0) } } });
    await using navigation = createNavigationRuntime(bot);
    using perception = new CombatPerception(bot, new FoeMarks());
    using footingRecovery = new FootingRecovery(bot, navigation.world);
    using _pace = serverTickPace(bot);
    using _readiness = swingReadiness(bot);
    const added = listenersAddedSince(bot);
    const clientAdded = listenersAddedSince(bot._client);
    const request = new AbortController();
    const failure = new Error("fight setup failed");
    let positions = 0, settlements = 0;
    const pending = runMobEngagement({ bot, navigation, perception, footingRecovery,
      policy: new SurvivalPolicyState(bot), survival: survivalResources(), reportDecision: () => {} },
    7, "pursue", request.signal, {
      position: () => {
        positions++;
        assert.ok(added("physicsTick") > 0, "the engagement observes ticks during the fight");
        if (exit === "throw") throw failure;
        if (exit === "abort") request.abort("caller cancelled");
      },
      execution: () => {}, policyUse: () => {},
    });
    void pending.then(() => { settlements++; }, () => { settlements++; });
    if (exit === "normal") bot.entities[7]!.isValid = false;
    if (exit === "throw") await clock.settle(assert.rejects(pending, failure), 1_000);
    else assert.equal((await clock.settle(pending, 1_000)).kind, exit === "abort" ? "cancelled" : "target_lost");
    assert.equal(positions, 1, "the physical fight was entered");
    await clock.advance(100);
    assert.equal(settlements, 1);
    assert.equal(added("physicsTick"), 0);
    assert.equal(clientAdded("explosion"), 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  });
}

// The caller's own goal (`satisfied`) ends an engagement at its next decision turn (plan 2026-11-18-scenario-reds-part3-a3 T18g).
test("a caller goal met during a fight ends the engagement at the next turn, keeping the fight's attacks", async () => {
  const bot = createFakeBot({ health: 20 }).bot;
  let fights = 0;
  let satisfied = false;
  const outcome = await runEngagement(new AbortController().signal, {
    ...operations(bot),
    satisfied: () => satisfied,
    fight: async () => {
      fights++;
      satisfied = true;
      // A second fight (the old code's path) ends the test's loop with a kill instead of spinning on microtasks.
      return fights === 1
        ? { ...result("cancelled", 2), kind: "response_required", observation: "Boundary response." }
        : result("died", 1);
    },
    recover: async () => {
      throw new Error("No recovery is needed.");
    },
  });
  assert.equal(outcome.kind, "goal_met");
  assert.equal(outcome.attacks, 2);
  assert.equal(fights, 1);
});

// A goal already met at the first turn: abort, then death, then the goal decide (order of runEngagement).
for (const row of [
  { name: "ends the engagement before any fight", health: 20, aborted: false, kind: "goal_met" },
  { name: "loses to an aborted signal", health: 20, aborted: true, kind: "cancelled" },
  { name: "loses to a dead bot", health: 0, aborted: false, kind: "bot_died" },
] as const)
  test(`a caller goal already met at the first turn ${row.name}`, async () => {
    const bot = createFakeBot({ health: row.health }).bot;
    const request = new AbortController();
    if (row.aborted) request.abort("user cancelled");
    const outcome = await runEngagement(request.signal, {
      ...operations(bot),
      satisfied: () => true,
      fight: async () => {
        throw new Error("A met goal starts no fight.");
      },
      recover: async () => {
        throw new Error("A met goal starts no recovery.");
      },
    });
    assert.equal(outcome.kind, row.kind);
    assert.equal(outcome.attacks, 0);
  });

test("a caller goal that is never met leaves the engagement outcome unchanged", async () => {
  const bot = createFakeBot({ health: 20 }).bot;
  let fights = 0;
  const outcome = await runEngagement(new AbortController().signal, {
    ...operations(bot),
    satisfied: () => false,
    fight: async () => {
      fights++;
      return fights === 1
        ? { ...result("cancelled", 1), kind: "response_required", observation: "Boundary response." }
        : result("died", 2);
    },
    recover: async () => ({ kind: "recovered" }),
  });
  assert.equal(outcome.kind, "died");
  assert.equal(outcome.attacks, 3);
  assert.equal(fights, 2);
});
