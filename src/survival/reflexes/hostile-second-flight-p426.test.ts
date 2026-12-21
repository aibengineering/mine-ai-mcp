// P4-26 part 2 T5 (D5 b), integration: the real hostile reflex, driver, settlement and evade, with navigation and the
// fight stubbed at their runtime boundary. A first flight the clock ends is answered `flight_ran_out`; the second flight
// is admitted once under its own scope, runs A -> B, is remembered as `second_flight_spent` at B, and the fresh contact
// at B is then defended, not fled from again. Own file: it imports nothing from `hostile.test.ts`.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../navigation/index.js";
import { MineflayerWorldView } from "../../navigation/mineflayer/world.js";
import { BodyAbort } from "../../session/abort.js";
import { engagingCombat } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, flush } from "../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import type { CombatOutcome } from "../control/combat/contract.js";
import { answeredEvadeKind, answeredResponses, responseScope, secondFlightScope } from "../control/combat/scopes/response.js";
import { ReflexDriver } from "../control/driver.js";
import { ActionRunner } from "../../session/action-runner.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { swingReadiness } from "../weapons/swing-readiness.js";
import { attachHostileReflex } from "./hostile.js";
import { FoeMarks } from "../state/foe-marks.js";

/** Cells the bot stands on: A is where the first flight ends, B where the second one does, C a later cell. */
const CELL_A = new Vec3(0, 64, 0);
const MOVE_TO_B = 8;
const ZOMBIE = 8;

/** The fight a contact defence starts: it waits for its own abort, as a real fight does until it ends. */
function dying(targetId: number): CombatOutcome {
  return { kind: "died", targetId, attacks: 1, stylesUsed: ["melee"], weaponsUsed: ["hand"], shieldRaisedSwings: 0,
    projectileGuards: 0, explosions: 0 };
}

async function scene(ticksPerSecond: number, options: { readonly moveOnSecond?: boolean } = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({ clock, server: { ticksPerSecond, startAge: 1_000 }, username: "FlightBot", position: CELL_A.clone(),
    groundY: null, carried: { diamond_sword: 1 }, health: 11,
    entities: { [ZOMBIE]: { name: "zombie", kind: "Hostile mobs", position: new Vec3(1, 64, 0) } } });
  const { bot } = h;
  // The flight's own swings at a zombie in reach would kill it; this one outlasts the whole test, as a pursuer must for a second flight.
  h.combat.updateEntityHealth(ZOMBIE, 100_000);
  const listenersAtRest = { physicsTick: bot.listenerCount("physicsTick"), death: bot.listenerCount("death") };
  const pace = serverTickPace(bot), readiness = swingReadiness(bot);
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const perception = new CombatPerception(bot, new FoeMarks());
  const routes = { count: 0, starts: [] as string[] };
  const fights = { count: 0 };
  const navigation = {
    world: new MineflayerWorldView(bot), onEvent: () => () => {}, active: false, cancel: () => undefined,
    // A flight that nothing outruns: the route runs until the evade's clock stops it, as `evade-clock-end-a3.test.ts` does.
    navigate: async ({ signal, stopSignal }: { signal?: AbortSignal; stopSignal?: AbortSignal }) => {
      routes.count++;
      routes.starts.push(bot.entity.position.floored().toString());
      if (routes.count === 2 && options.moveOnSecond) {
        bot.entity.position.x += MOVE_TO_B;
        bot.entities[ZOMBIE]!.position.x += MOVE_TO_B;
      }
      const stop = AbortSignal.any([signal!, stopSignal!]);
      if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
      return { status: "stopped" as const, reason: "the clock ended the route", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  const controller = engagingCombat(bot, async (targetId, signal) => {
    fights.count++;
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    return dying(targetId);
  });
  const hostile = attachHostileReflex(bot, driver, navigation, controller, perception);
  const reasons: string[] = [];
  const stopTransitions = driver.onTransition((event) => {
    const decision = (event.kind === "decision" ? (event.evidence as { decision?: { reason?: string } }).decision : undefined);
    if (decision?.reason) reasons.push(decision.reason);
  });
  await controller.policy.edit({ operation: "set", expected_revision: controller.policy.snapshot().revision,
    changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Exercise the flight order without a shelter" });
  const policy = () => controller.policy.effective;
  /** Advance the fake clock in steps until the condition holds, with a bound in game time that holds at 10 tps too. */
  async function until(description: string, condition: () => boolean, maxMs = 90_000): Promise<void> {
    for (let passed = 0; !condition() && passed < maxMs; passed += 50) await clock.advance(50);
    assert.ok(condition(), `${description}: not reached within ${maxMs} ms of clock; ${JSON.stringify({ routes, fights,
      active: hostile.activeResponse(), reasons, snapshot: driver.snapshot().map((s) => ({ name: s.name, decision: s.decision, response: s.response })), at: bot.entity.position.floored().toString() })}`);
  }
  const answeredAt = (capability: "combat.evade" | "combat.evade_second") => driver.answered.find(capability,
    (capability === "combat.evade" ? responseScope(bot, policy, "evade") : secondFlightScope(bot, policy)).scope);
  return { ...h, driver, runner, controller, hostile, routes, fights, reasons, until, answeredAt, policy, clock, listenersAtRest,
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

/** The first flight, run until the clock ended it and its answer is retained at A. */
async function firstFlightSpent(f: Scene): Promise<void> {
  await f.until("the first flight runs", () => f.hostile.activeResponse() === "evade" && f.routes.count === 1);
  assert.match(f.reasons.at(-1) ?? "", /evade response.*outmatched: killing 1 zombie/);
  await f.until("the first flight is answered", () => f.answeredAt("combat.evade") !== null);
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, "flight_ran_out");
}

for (const rate of [20, 10]) test(`a flight the clock ended gets one second flight A->B, then the contact at B is defended (${rate} tps)`, async () => {
  await using f = await scene(rate, { moveOnSecond: true });
  await firstFlightSpent(f);
  assert.equal(answeredEvadeKind(f.bot, f.policy, f.driver), "flight_ran_out");
  assert.equal(answeredResponses(f.bot, f.policy, f.driver).has("evade_second"), false, "the second flight is still open at A");

  await f.until("the second flight is admitted and runs", () => f.routes.count === 2);
  assert.match(f.reasons.at(-1) ?? "", /second_flight: the first flight ran out of time; one more before contact defence/);
  assert.equal(f.routes.starts[1], CELL_A.toString(), "the second flight starts at A, where the first ended");
  const b = f.bot.entity.position.floored();
  assert.equal(b.x, MOVE_TO_B, "it moved A -> B");
  assert.equal(f.answeredAt("combat.evade"), null, "the first-flight scope is absent at B: the regression old code flees from");

  await f.until("the second flight is remembered", () => f.answeredAt("combat.evade_second") !== null);
  assert.equal(f.answeredAt("combat.evade_second")?.failure.kind, "second_flight_spent");
  await f.until("contact defence at B", () => f.hostile.activeResponse() === "fight");
  assert.equal(f.fights.count, 1);
  assert.equal(f.routes.count, 2, "no third flight under unchanged premises");
  await f.clock.advance(2_000);
  assert.equal(f.routes.count, 2, "still no third flight");
  assert.deepEqual(f.bot.entity.position.floored(), b, "the actors did not move between the second flight and the defence");
});

test("a second flight cancelled at A leaves no answer; the second flight is permitted again from A", async () => {
  await using f = await scene(20);
  await firstFlightSpent(f);
  await f.until("the second flight runs", () => f.routes.count === 2);
  await f.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Test cancels the second flight."));
  assert.equal(f.answeredAt("combat.evade_second"), null, "a cancel stores no second flight answer");
  assert.equal(f.answeredAt("combat.evade")?.failure.kind, "flight_ran_out", "the first flight's answer is kept");
  await f.until("the second flight runs again from A", () => f.routes.count === 3);
  assert.equal(f.routes.starts[2], CELL_A.toString());
  assert.match(f.reasons.at(-1) ?? "", /second_flight/);
});

test("a second flight cancelled after it reached B leaves no answer; B's ordinary first flight follows", async () => {
  await using f = await scene(20, { moveOnSecond: true });
  await firstFlightSpent(f);
  await f.until("the second flight runs and reaches B", () => f.routes.count === 2);
  await f.driver.cancel("hostile_reflex", new BodyAbort({ kind: "cancelled", by: "runtime" }, "Test cancels the second flight at B."));
  assert.equal(f.answeredAt("combat.evade_second"), null);
  await f.until("an evade runs at B", () => f.routes.count === 3);
  assert.equal(f.bot.entity.position.floored().x, MOVE_TO_B);
  assert.doesNotMatch(f.reasons.at(-1) ?? "", /second_flight/, "B has no first-flight answer: its ordinary flight, not a second one");
  assert.match(f.reasons.at(-1) ?? "", /outmatched: killing 1 zombie/);
});

test("a death during the second flight stores neither answer and ends the retained first one", async () => {
  await using f = await scene(20);
  await firstFlightSpent(f);
  await f.until("the second flight runs", () => f.routes.count === 2);
  f.combat.setHealth(0);
  await f.clock.advance(150);
  assert.equal(f.answeredAt("combat.evade_second"), null);
  assert.equal(f.answeredAt("combat.evade"), null, "death ends the answered store");
  // The fake restarts physics 1.5 s after a respawn position; wait for that answer so teardown finds a settled bot.
  await f.clock.settle(new Promise<void>((resolve) => f.bot.once("physicsTick", resolve)), 2_000);
});

test("a spent second flight at A means contact defence, with no first-flight answer needed", async () => {
  await using f = await scene(20);
  f.driver.answered.remember(secondFlightScope(f.bot, f.policy), { kind: "second_flight_spent", why: "seeded" });
  await f.until("contact defence", () => f.hostile.activeResponse() === "fight");
  assert.equal(f.routes.count, 0, "no flight of any kind");
});

test("a spent second flight does not follow the bot: a later cell opens the ordinary first flight there", async () => {
  await using f = await scene(20);
  f.driver.answered.remember(secondFlightScope(f.bot, f.policy), { kind: "second_flight_spent", why: "seeded" });
  f.bot.entity.position.x += 20;
  f.bot.entities[ZOMBIE]!.position.x += 20;
  await f.until("an ordinary flight at the new cell", () => f.hostile.activeResponse() === "evade");
  assert.match(f.reasons.at(-1) ?? "", /outmatched: killing 1 zombie/);
  assert.equal(f.fights.count, 0);
});

test("closing the reflex after a second flight leaves the listeners an idle bot has", async () => {
  const f = await scene(20, { moveOnSecond: true });
  await firstFlightSpent(f);
  await f.until("the second flight ran and its answer is kept", () => f.answeredAt("combat.evade_second") !== null);
  await f[Symbol.asyncDispose]();
  assert.equal(f.bot.listenerCount("physicsTick"), f.listenersAtRest.physicsTick);
  assert.equal(f.bot.listenerCount("death"), f.listenersAtRest.death);
  await flush();
});
