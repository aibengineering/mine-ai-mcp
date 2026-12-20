// Combat a3 Task 3, integration: the real hostile reflex, driver, settlement and evade with navigation stubbed at its
// runtime boundary. A hurt bot with no cover permitted and a shooter out of reach: its first flight runs out of server
// ticks (`flight_ran_out`), the second flight is admitted once from A, runs A -> B, is remembered at B and stands down
// there (no third flight, the entry on the receipt). A stopped server ends the first flight by wall
// (`flight_wall_expired`): no second flight. Own file: it imports nothing from the other hostile tests.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { MineflayerWorldView } from "../../navigation/mineflayer/world.js";
import { BodyAbort } from "../../session/abort.js";
import { ActionRunner } from "../../session/action-runner.js";
import { engagingCombat } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, flush, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import { answeredEvadeKind, answeredResponses, responseScope, secondFlightScope } from "../control/combat/scopes/response.js";
import { ReflexDriver } from "../control/driver.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { swingReadiness } from "../weapons/swing-readiness.js";
import { attachHostileReflex } from "./hostile.js";
import { FoeMarks } from "../state/foe-marks.js";

/** A is where the first flight ends, B where the second one does. */
const CELL_A = new Vec3(0, 64, 0);
const MOVE_TO_B = 8;
const SKELETON = 7;
const HURT = 6; // under critical_health 8: the cover is not permitted here, so a flight is the answer

async function scene(ticksPerSecond: number, options: { readonly moveOnSecond?: boolean } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({ clock, server: { ticksPerSecond, startAge: 1_000 }, username: "SpentRangedBot", position: CELL_A.clone(),
    groundY: null, carried: { diamond_sword: 1 }, health: HURT,
    entities: { [SKELETON]: { name: "skeleton", kind: "Hostile mobs", position: new Vec3(5.5, 64, 0) } } });
  const { bot } = h;
  // Ranged by what it holds (`isRangedAttacker`), not by its species.
  bot.entities[SKELETON]!.equipment[0] = itemOf(bot.registry, "bow");
  const addedListeners = listenersAddedSince(bot);
  const pace = serverTickPace(bot), readiness = swingReadiness(bot);
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const perception = new CombatPerception(bot, new FoeMarks());
  const routes = { count: 0, starts: [] as string[] };
  const navigation = {
    world: new MineflayerWorldView(bot), onEvent: () => () => {}, active: false, cancel: () => undefined,
    // A flight nothing outruns: the route runs until the evade's own clock stops it.
    navigate: async ({ signal, stopSignal }: { signal?: AbortSignal; stopSignal?: AbortSignal }) => {
      routes.count++;
      routes.starts.push(bot.entity.position.floored().toString());
      if (routes.count === 2 && options.moveOnSecond) {
        bot.entity.position.x += MOVE_TO_B;
        bot.entities[SKELETON]!.position.x += MOVE_TO_B;
      }
      const stop = AbortSignal.any([signal!, stopSignal!]);
      if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "stopped" as const, reason: "the clock ended the route", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const controller = engagingCombat(bot, async () => { throw new Error("no fight is expected against a shooter out of reach"); });
  const hostile = attachHostileReflex(bot, driver, navigation, controller, perception);
  const reasons: string[] = [];
  const decisions: unknown[] = [];
  const stopTransitions = driver.onTransition((event) => {
    if (event.kind !== "decision") return;
    decisions.push(event.evidence);
    const reason = (event.evidence as { decision?: { reason?: string } }).decision?.reason;
    if (reason) reasons.push(reason);
  });
  await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "No cover is permitted: the flight is the answer" });
  const policy = () => controller.policy.effective;
  /** Advance the fake clock until the condition holds; the bound is game time and holds at 10 tps too. */
  async function until(description: string, condition: () => boolean, maxMs = 90_000): Promise<void> {
    for (let passed = 0; !condition() && passed < maxMs; passed += 50) await clock.advance(50);
    assert.ok(condition(), `${description}: not reached within ${maxMs} ms of clock; ${JSON.stringify({ routes, active: hostile.activeResponse(),
      reasons, at: bot.entity.position.floored().toString(), last: JSON.stringify(decisions.at(-1)) })}`);
  }
  const answeredAt = (capability: "combat.evade" | "combat.evade_second") => driver.answered.find(capability,
    (capability === "combat.evade" ? responseScope(bot, policy, "evade") : secondFlightScope(bot, policy)).scope);
  return { ...h, driver, runner, controller, hostile, routes, reasons, decisions, until, answeredAt, policy, clock, addedListeners,
    async [Symbol.asyncDispose]() {
      runner.cancelActive("fixture closes");
      await clock.settle(Promise.resolve(hostile[Symbol.asyncDispose]()), 10_000);
      await driver[Symbol.asyncDispose]();
      stopTransitions(); controller.releasePolicyObservation?.();
      readiness[Symbol.dispose](); pace[Symbol.dispose](); perception[Symbol.dispose]();
      installed[Symbol.dispose]();
    } };
}

type Scene = Awaited<ReturnType<typeof scene>>;

/** The first flight, run until its clock ended it and its answer is retained at A. */
async function firstFlightSpent(f: Scene, kind: string): Promise<void> {
  await f.until("the first flight runs", () => f.hostile.activeResponse() === "evade" && f.routes.count === 1);
  assert.match(f.reasons.at(-1) ?? "", /evade response.*hurt: health is below the engagement minimum/);
  await f.until("the first flight is answered", () => f.answeredAt("combat.evade") !== null);
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, kind);
}

for (const rate of [20, 10]) test(`a spent ranged flight gets one second flight A->B, then stands down at B with its entry (${rate} tps)`, async () => {
  await using f = await scene(rate, { moveOnSecond: true });
  await firstFlightSpent(f, "flight_ran_out");
  assert.equal(answeredEvadeKind(f.bot, f.policy, f.driver), "flight_ran_out");
  assert.equal(answeredResponses(f.bot, f.policy, f.driver).has("evade_second"), false, "the second flight is still open at A");

  await f.until("the second flight is admitted and runs", () => f.routes.count === 2);
  assert.match(f.reasons.at(-1) ?? "", /second_flight: the first flight ran out of time; one more before contact defence/);
  assert.equal(f.routes.starts[1], CELL_A.toString(), "the second flight starts at A, where the first ended");
  assert.equal(f.bot.entity.position.floored().x, MOVE_TO_B, "it moved A -> B");
  assert.equal(f.answeredAt("combat.evade"), null, "the first-flight scope is absent at B");

  await f.until("the second flight is remembered", () => f.answeredAt("combat.evade_second") !== null);
  const second = f.answeredAt("combat.evade_second")!;
  assert.equal(second.failure.kind, "second_flight_spent");
  await f.until("the stand-down at B names the second entry", () =>
    JSON.stringify(f.decisions.at(-1)).includes(`"evade_second","entry":${second.id}`));
  assert.equal(f.hostile.activeResponse(), null, "stood down: no response runs");
  assert.doesNotMatch(JSON.stringify(f.decisions.at(-1)), /"response":"evade","entry"/, "B has no ordinary first-flight entry");
  assert.match(JSON.stringify(f.decisions.at(-1)), /"a3DecisionVersion":2/, "the selection receipt carries the a3 version");
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, 2, "no third flight under unchanged premises");
});

// Under a stopped server the reflex runner's own no-progress limit ends the first flight before the evade's wall does
// (measured: `reflex_limit`); that answer keeps its old meaning and earns no second flight either.
for (const rate of [20, 10]) test(`a first flight a stopped server ended gets no second flight (${rate} tps)`, async () => {
  await using f = await scene(rate);
  f.server.stop();
  await f.until("the first flight runs", () => f.hostile.activeResponse() === "evade" && f.routes.count === 1);
  await f.until("the first flight is answered", () => f.answeredAt("combat.evade") !== null);
  assert.ok(f.bot.time.age <= 1_000 + 1, `the world age stood still at ${f.bot.time.age}`);
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, "reflex_limit");
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, 1, "no game budget was spent, so no second flight");
  assert.equal(f.answeredAt("combat.evade_second"), null);
  assert.equal(f.hostile.activeResponse(), null);
  assert.match(JSON.stringify(f.decisions.at(-1)), /COMBAT_CONSTRAINED/);
});

// `flight_wall_expired` is what settlement stores when the evade's wall backstop ended the flight (T3p, its own tests
// run the evade clock with a stopped server); here the reflex reads that retained kind at the same premises.
// The genuine ticks-ended case is the A->B test above.
for (const rate of [20, 10]) test(`a retained flight_wall_expired admits no second flight (${rate} tps)`, async () => {
  await using f = await scene(rate);
  f.driver.answered.remember(responseScope(f.bot, f.policy, "evade"), { kind: "flight_wall_expired", why: "seeded: the wall ended it" });
  await f.until("the reflex stands down", () => /COMBAT_CONSTRAINED/.test(JSON.stringify(f.decisions.at(-1))));
  await f.clock.advance(5_000);
  assert.equal(f.routes.count, 0, "no flight of any kind");
  assert.equal(f.hostile.activeResponse(), null);
});

for (const rate of [20, 10]) test(`a second flight cancelled at A stores no answer; it is permitted again from A and the first answer is kept (${rate} tps)`, async () => {
  await using f = await scene(rate);
  await firstFlightSpent(f, "flight_ran_out");
  await f.until("the second flight runs", () => f.routes.count === 2);
  await f.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Test cancels the second flight."));
  assert.equal(f.answeredAt("combat.evade_second"), null, "a cancel stores no second flight answer");
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, "flight_ran_out", "the first flight's answer is kept");
  await f.until("the second flight runs again from A", () => f.routes.count === 3);
  assert.equal(f.routes.starts[2], CELL_A.toString());
  assert.match(f.reasons.at(-1) ?? "", /second_flight/);
});

for (const rate of [20, 10]) test(`a death during the second flight stores neither answer and the new life starts an ordinary first flight (${rate} tps)`, async () => {
  await using f = await scene(rate);
  await firstFlightSpent(f, "flight_ran_out");
  await f.until("the second flight runs", () => f.routes.count === 2);
  f.combat.setHealth(0);
  await f.clock.advance(150);
  assert.equal(f.answeredAt("combat.evade_second"), null);
  assert.equal(f.answeredAt("combat.evade"), null, "death ends the answered store");
  // The fake restarts physics 1.5 s after a respawn position; wait for that answer so teardown finds a settled bot.
  await f.clock.settle(new Promise<void>((resolve) => f.bot.once("physicsTick", resolve)), 2_000);
  // The respawned bot (20 health, bare hands) is a new life: its flight is an ordinary first one, never a second flight.
  assert.equal(f.routes.count, 3, "the new life's first flight is the only one started after the death");
  assert.match(f.reasons.at(-1) ?? "", /outmatched: killing 1 skeleton/);
  assert.equal(f.reasons.filter((reason) => /second_flight/.test(reason)).length, 1, "the one second flight was the pre-death one");
});

for (const rate of [20, 10]) test(`closing the reflex after the stand-down leaves nothing and fires nothing later (${rate} tps)`, async () => {
  const f = await scene(rate, { moveOnSecond: true });
  await firstFlightSpent(f, "flight_ran_out");
  await f.until("the second flight ran and its answer is kept", () => f.answeredAt("combat.evade_second") !== null);
  await f[Symbol.asyncDispose]();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death", "time"]) assert.equal(f.addedListeners(event), 0, event);
  const routes = f.routes.count, decisions = f.decisions.length;
  await f.clock.advance(100_000, 1_000);
  assert.equal(f.routes.count, routes, "no flight after the close");
  assert.equal(f.decisions.length, decisions, "no decision after the close");
  await flush();
});
