// Combat a3 Task 1, integration: the real hostile reflex, driver, runner, settlement and on-foot evade, with navigation
// stubbed at its runtime boundary. A hurt bot with no food flees a zombie while a public navigate is held; a skeleton
// joins; the evade's route stops through its own settled stop, settles `reconsidered`, the held request stays held and the
// next hostile response is the cover hide: zero foreground navigates run between. Own file: nothing from other hostile tests.
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Vec3 } from "vec3";
import { createNavigateAction } from "../../actions/navigate/navigate.js";
import { createNavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createFakeBot, createFakeClock, flush, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { serverTickPace } from "../../world/server-tick-pace.js";
import { createCombatController } from "../control/combat/controller.js";
import { ReflexDriver } from "../control/driver.js";
import { CombatPerception } from "../perception/combat/observations.js";
import { replayCombatDecision } from "../policy/combat/replay.js";
import { FootingRecovery } from "../responses/footing.js";
import { swingReadiness } from "../weapons/swing-readiness.js";
import { attachHostileReflex } from "./hostile.js";
import { FoeMarks } from "../state/foe-marks.js";

const ZOMBIE = 7;
const SKELETON = 9;
const HURT = 5; // under critical_health, with no food: the first response is the hurt evade

async function fixture(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const installed = clock.install();
  const h = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 1_000 }, groundY: 63,
    position: new Vec3(0.5, 64, 0.5), carried: { diamond_sword: 1, cobblestone: 32 } }); // cap blocks: the hide's shell closes (P4-26 part 3); 32 as the occupied-shelter fixture of hostile.test.ts, over WALL_IN_BLOCKS so the ring closes too
  const { bot } = h;
  bot.food = 6; // below the regeneration hunger and no food carried: no recovery source, so no healing hide
  // The fake installs Mineflayer's window plugins (some thirty client listeners, `entity_status` among them) at its first
  // slot change, the hide shell's first placed block: installed here, the listener baselines of the tests below stay the
  // plugins' own and count only what the reflex adds.
  bot.updateHeldItem();
  const navigation = createNavigationRuntime(bot);
  const perception = new CombatPerception(bot, new FoeMarks());
  const footing = new FootingRecovery(bot, navigation.world);
  const pace = serverTickPace(bot), readiness = swingReadiness(bot);
  const runner = new ActionRunner({ clock, worldAge: () => bot.time.age });
  const driver = new ReflexDriver(bot, runner, { now: clock.now });
  const controller = createCombatController(bot, navigation, perception, footing, driver);
  const hostile = attachHostileReflex(bot, driver, navigation, controller, perception);
  const routes = { foreground: 0, evade: 0, evadeStops: [] as string[] };
  /** While `held`, an evade route that was stopped keeps settling (as a native step would) until its release. */
  const settling = { held: false, pending: Promise.resolve() };
  const phases: string[] = [];
  let lastPhase: string | null = null;
  const watchPhase = () => {
    const phase = hostile.activeResponse();
    if (phase !== lastPhase) { lastPhase = phase; phases.push(`${phase ?? "none"}@fg${routes.foreground}`); }
  };
  bot.on("physicsTick", watchPhase);
  // A route asked while a hostile response holds the body is that response's own; any other is the held request's.
  const routing = mock.method(navigation, "navigate", async ({ signal, stopSignal }) => {
    const response = hostile.activeResponse() === "evade";
    if (response) routes.evade++; else routes.foreground++;
    const stop = AbortSignal.any([signal!, ...(stopSignal ? [stopSignal] : [])]);
    if (!stop.aborted) await new Promise<void>((resolve) => stop.addEventListener("abort", () => resolve(), { once: true }));
    if (response) routes.evadeStops.push(String(stopSignal?.reason ?? signal!.reason));
    if (response && settling.held) await settling.pending;
    signal!.throwIfAborted();
    return stopSignal?.aborted ? { status: "stopped" as const, reason: String(stopSignal.reason), elapsedMs: 0 } : { status: "completed" as const, elapsedMs: 0 };
  });
  const outcomes: unknown[] = [];
  const decisions: string[] = [];
  const stopTransitions = driver.onTransition((event) => {
    if (event.kind === "outcome") outcomes.push(event.evidence);
    if (event.kind === "decision") decisions.push(JSON.stringify(event.evidence));
  });
  /** Advance the fake clock until the condition holds; the bound is game time and holds at 10 tps too. */
  async function until(description: string, condition: () => boolean, maxMs = 30_000): Promise<void> {
    for (let passed = 0; !condition() && passed < maxMs; passed += 50) await clock.advance(50);
    assert.ok(condition(), `${description}: not reached within ${maxMs} ms; ${JSON.stringify({ routes, phases, last: decisions.at(-1)?.slice(0, 400) })}`);
  }
  /** Hold the settling of the next stopped evade route; the returned function lets it finish. */
  const holdSettling = () => {
    let release!: () => void;
    settling.pending = new Promise<void>((resolve) => { release = resolve; });
    settling.held = true;
    return release;
  };
  return { ...h, navigation, runner, driver, controller, hostile, routes, phases, outcomes, decisions, until, clock, holdSettling,
    restoreNavigation: () => { routing.mock.restore(); },
    async [Symbol.asyncDispose]() {
      runner.cancelActive("fixture closes");
      await clock.settle(Promise.resolve(hostile[Symbol.asyncDispose]()), 10_000);
      await driver[Symbol.asyncDispose](); stopTransitions(); controller.releasePolicyObservation?.();
      routing.mock.restore(); bot.off("physicsTick", watchPhase);
      readiness[Symbol.dispose](); pace[Symbol.dispose](); footing[Symbol.dispose](); perception[Symbol.dispose]();
      await navigation[Symbol.asyncDispose](); installed[Symbol.dispose]();
    } };
}

type Scene = Awaited<ReturnType<typeof fixture>>;

/** A public navigate to a reachable, unfinished goal is held by the zombie's hurt evade; the first evade route runs. */
async function holdNavigateUnderEvade(f: Scene) {
  const navigate = createNavigateAction(f.bot, f.navigation);
  const pending = f.runner.run(navigate, { x: 12, y: 64, z: 0, range: 1 });
  await f.until("the foreground navigate starts", () => f.routes.foreground === 1);
  const requestId = f.runner.request()!.id;
  f.combat.setHealth(HURT);
  f.entities.spawn({ id: ZOMBIE, name: "zombie", position: new Vec3(4.5, 64, 0.5) });
  await f.until("the first evade runs without a shooter", () => f.hostile.activeResponse() === "evade" && f.routes.evade >= 1);
  assert.match(f.decisions.at(-1) ?? "", /evade/);
  assert.equal(f.runner.request()?.id, requestId, "the evade interrupted this very request");
  return { pending, requestId };
}

/** The receipt of the one evade that settled `reconsidered`, as the driver published it. */
function reconsideredOutcome(f: Scene) {
  const found = f.outcomes.map((entry) => (entry as { outcome: { outcome?: string } }).outcome).find((receipt) => receipt?.outcome === "reconsidered");
  assert.ok(found, "an evade settled reconsidered");
  return found as unknown as {
    physical: { result: { hide: unknown; selection: { candidate: Capture; settled: Capture } } } };
}
interface Capture { boundary: string; selectedIds: number[]; selection: { purpose: unknown; inputs: { contacts: { id: number; distance: number }[] } } }

function joinShooter(f: Scene, z = 6.5): void {
  f.entities.spawn({ id: SKELETON, name: "skeleton", position: new Vec3(0.5, 64, z) });
  f.bot.entities[SKELETON]!.equipment[0] = itemOf(f.bot.registry, "bow");
}

for (const rate of [20, 10]) test(`a shooter that joins a hurt evade hands the held request to the cover hide with no foreground resume (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  // Taken after the fixture's own phase watcher: that one is the test's and is removed with the fixture.
  const added = listenersAddedSince(f.bot), packets = listenersAddedSince(f.bot._client);
  const { pending, requestId } = await holdNavigateUnderEvade(f);
  const evadesBefore = f.routes.evade;
  joinShooter(f);
  await f.until("the evade settles and the hide is admitted", () => f.hostile.activeResponse() === "hide" || f.phases.includes("hide@fg1"));
  assert.match(f.routes.evadeStops[0] ?? "", /ranged contact joined/, "the evade's route stopped through its own settled stop");
  assert.equal(f.routes.evade, evadesBefore, "no second evade route began");
  assert.equal(f.routes.foreground, 1, "zero foreground navigates ran between the evade and the hide");
  assert.ok(f.phases.indexOf("evade@fg1") >= 0 && f.phases.indexOf("hide@fg1") > f.phases.indexOf("evade@fg1"), f.phases.join(" > "));
  assert.equal(f.phases.some((phase) => phase.startsWith("none@fg") && f.phases.indexOf(phase) > f.phases.indexOf("evade@fg1") && f.phases.indexOf(phase) < f.phases.indexOf("hide@fg1")), false,
    "the body was never idle between them");
  assert.equal(f.runner.request()?.id, requestId, "the request is still the held one");
  assert.match(f.decisions.join("\n"), /"reason":"cover"/);
  assert.match(JSON.stringify(f.outcomes), /"outcome":"reconsidered"/, "the evade settled as reconsidered, not exhausted or separated");
  assert.doesNotMatch(JSON.stringify(f.outcomes), /"outcome":"(capability_limit|safe_separation)"/);
  const settled = reconsideredOutcome(f);
  // Its captures replay to the hide the evade handed over, with the quarry the callback read.
  const { candidate, settled: recheck } = settled.physical.result.selection;
  for (const capture of [candidate, recheck]) {
    assert.equal(capture.boundary, "evade_reconsider");
    assert.deepEqual(capture.selectedIds, [ZOMBIE]);
    assert.deepEqual(capture.selection.purpose, { kind: "automatic", quarry: [] });
    assert.deepEqual(replayCombatDecision(JSON.parse(JSON.stringify(capture))), JSON.parse(JSON.stringify(settled.physical.result.hide)));
  }
  f.entities.remove(SKELETON);
  f.entities.remove(ZOMBIE);
  await f.until("the threats ended and the request ended or was returned", () => f.hostile.activeResponse() === null, 120_000);
  // Not free progress: the threat chain counted the handed-over evade, so the hide after it is the chain's second response
  // (the request stall counts a response by its kind in `finalizeHostileResponse`; a navigate is no `resumable_task`).
  const chains = f.outcomes.map((entry) => (entry as { outcome: { chain: { responses: number } | null } }).outcome.chain?.responses ?? 0);
  assert.ok(Math.max(...chains) >= 2, `chain responses seen: ${chains}`);
  pending.catch(() => undefined);
  f.runner.cancelActive("test ends the held navigate");
  await f.clock.settle(pending.catch(() => undefined), 10_000);
  f.restoreNavigation();
  const next = createNavigateAction(f.bot, f.navigation);
  const output = await f.clock.settle(f.runner.run(next, { x: 0, y: 64, z: 0, range: 1 }), 5_000);
  assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
  await flush();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death"]) assert.equal(added(event), 0, event);
  for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
});

// The callback reads the policy's quarry fresh at each read: a hunted species is no cover between critical and engage health.
for (const rate of [20, 10]) for (const hunted of [true, false])
test(`a skeleton that joins at health 10 ${hunted ? "while hunted keeps the evade fleeing" : "with no quarry hands over to the cover hide"} (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  await holdNavigateUnderEvade(f);
  if (hunted) f.controller.policy.declareQuarry(new AbortController().signal, "skeleton");
  f.combat.setHealth(10); // between critical_health 8 and engage_min_health 12
  joinShooter(f);
  if (hunted) {
    await f.clock.advance(3_000);
    assert.equal(f.hostile.activeResponse(), "evade", "the flight goes on");
    assert.deepEqual(f.routes.evadeStops, [], "no route was stopped for a handoff");
    assert.equal(f.phases.some((phase) => phase.startsWith("hide")), false);
  } else {
    await f.until("the evade hands over", () => f.phases.some((phase) => phase.startsWith("hide")), 60_000);
    assert.match(f.routes.evadeStops[0] ?? "", /ranged contact joined/);
  }
});

// The recorded candidate is the read that stopped the route of its own handoff, not one of an attempt that vanished.
for (const rate of [20, 10]) test(`a candidate that vanished during the settling stop is not the recorded candidate of the later handoff (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  await holdNavigateUnderEvade(f);
  const release = f.holdSettling();
  joinShooter(f, 6.5);
  await f.until("the first handoff stop begins", () => f.routes.evadeStops.length === 1);
  f.entities.remove(SKELETON);
  release();
  await f.until("the evade went on after the stale candidate", () => f.routes.evade >= 2 && f.hostile.activeResponse() === "evade");
  joinShooter(f, 7.5);
  await f.until("the second handoff hands over", () => f.phases.some((phase) => phase.startsWith("hide")), 60_000);
  const { candidate, settled } = reconsideredOutcome(f).physical.result.selection;
  const distance = (capture: Capture) => capture.selection.inputs.contacts.find((entry) => entry.id === SKELETON)?.distance;
  assert.equal(distance(candidate), 7, "the candidate is the second attempt's read (7 blocks), not the vanished first one (6)");
  assert.equal(distance(settled), 7);
});

// Other ways the body leaves the response while its stop settles: a permission revoked, the reflex closed, a higher reflex.
for (const rate of [20, 10]) for (const ending of ["policy", "close", "higher"] as const)
test(`a ${ending === "policy" ? "revoked evade permission" : ending === "close" ? "closed reflex" : "higher reflex taking the body"} during the handoff stop hands nothing over (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  const added = listenersAddedSince(f.bot), packets = listenersAddedSince(f.bot._client);
  const { pending } = await holdNavigateUnderEvade(f);
  const release = f.holdSettling();
  joinShooter(f);
  await f.until("the handoff stop begins", () => f.routes.evadeStops.length === 1);
  let change: PromiseLike<unknown> | undefined;
  let higher: ReturnType<ActionRunner["claim"]> | undefined;
  let releaseHigher!: () => void;
  const higherWaits = new Promise<void>((resolve) => { releaseHigher = resolve; });
  let higherEntered = false;
  if (ending === "policy") change = f.controller.policy.edit({ operation: "set", expected_revision: f.controller.policy.snapshot().revision,
    changes: { combat: { retreat: false } }, lifetime: { kind: "session" }, reason: "Revoke the evade permission during its handoff" });
  else if (ending === "close") change = f.hostile[Symbol.asyncDispose]();
  else {
    higher = f.runner.claim("recover_footing", "Land before hostile defence", async () => {
      higherEntered = true;
      await higherWaits;
      return { value: null, continuation: { kind: "return", reason: null } };
    });
    assert.equal(higher.kind, "claimed");
  }
  release();
  if (change) await f.clock.settle(Promise.resolve(change), 5_000);
  await f.clock.advance(1_000);
  if (higher?.kind === "claimed") {
    assert.equal(higherEntered, true, "the higher reflex entered");
    releaseHigher();
    await f.clock.settle(higher.outcome, 5_000);
  }
  assert.doesNotMatch(JSON.stringify(f.outcomes), /"outcome":"reconsidered"/, "the response that lost the body settled cancelled, never as a handover");
  assert.equal(f.driver.answered.snapshot().some((entry) => entry.response === "evade"), false, "no answer is stored for an attempt that did not complete");
  f.runner.cancelActive("test ends the held navigate");
  await f.clock.settle(pending.catch(() => undefined), 10_000);
  for (const id of [SKELETON, ZOMBIE]) if (f.bot.entities[id]) f.entities.remove(id);
  await f.clock.advance(5_000);
  f.restoreNavigation();
  const next = createNavigateAction(f.bot, f.navigation);
  const nextOutput = await f.clock.settle(f.runner.run(next, { x: 0, y: 64, z: 0, range: 1 }), 5_000);
  assert.equal(nextOutput.result.status, "succeeded", JSON.stringify(nextOutput.result));
  await flush();
  if (ending !== "close") for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death"]) assert.equal(added(event), 0, event);
  for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
});

// The order the scene cannot control: the threats are gone before the reconsidered evade's next decision, so the held request resumes.
for (const rate of [20, 10]) test(`a reconsidered evade whose threat is gone before the next decision resumes the held request (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  const added = listenersAddedSince(f.bot), packets = listenersAddedSince(f.bot._client);
  const { pending, requestId } = await holdNavigateUnderEvade(f);
  const evadesBefore = f.routes.evade;
  let removed = false;
  const stopRemoval = f.driver.onTransition((event) => {
    if (removed || event.kind !== "outcome") return;
    if ((event.evidence as { outcome?: { outcome?: string } }).outcome?.outcome !== "reconsidered") return;
    removed = true;
    f.entities.remove(ZOMBIE);
    f.entities.remove(SKELETON);
  });
  joinShooter(f);
  await f.until("the held request resumed", () => f.routes.foreground === 2);
  stopRemoval();
  assert.equal(f.phases.some((phase) => phase.startsWith("hide")), false, f.phases.join(" > "));
  assert.equal(f.runner.request()?.id, requestId, "the resumed request is the held one");
  assert.equal(f.routes.evade, evadesBefore, "no second evade route began");
  reconsideredOutcome(f);
  f.runner.cancelActive("test ends the held navigate");
  await f.clock.settle(pending.catch(() => undefined), 10_000);
  f.restoreNavigation();
  const next = createNavigateAction(f.bot, f.navigation);
  const output = await f.clock.settle(f.runner.run(next, { x: 0, y: 64, z: 0, range: 1 }), 5_000);
  assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
  await flush();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death"]) assert.equal(added(event), 0, event);
  for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
});

// The hide ends with no recovery: the held request returns (cancelled), its error naming the evade, the hide and the hide's end in order.
for (const rate of [20, 10]) test(`a reconsidered evade whose hide ends with no recovery returns the held request (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  const added = listenersAddedSince(f.bot), packets = listenersAddedSince(f.bot._client);
  const { pending } = await holdNavigateUnderEvade(f);
  let held: { status: string; error?: string } | undefined;
  pending.then((output) => { held = output.result; }, (cause: unknown) => { held = { status: String(cause) }; });
  joinShooter(f);
  await f.until("the evade settles and the hide is admitted", () => f.phases.some((phase) => phase.startsWith("hide")));
  f.entities.remove(SKELETON);
  f.entities.remove(ZOMBIE);
  await f.until("the held request ended", () => held !== undefined, 120_000);
  assert.equal(held!.status, "cancelled", JSON.stringify(held));
  const error = held!.error ?? "";
  // With a cap block the shell closes (P4-26 part 3), so the hide ends `hidden` with no recovery, not `capability_limit`.
  const at = ["evade ended with reconsidered", "hide response", "hide ended with hidden"].map((text) => error.indexOf(text));
  assert.ok(at.every((index) => index >= 0) && at[0]! < at[1]! && at[1]! < at[2]!, error);
  assert.equal(f.routes.foreground, 1, "the held request never resumed");
  f.restoreNavigation();
  const next = createNavigateAction(f.bot, f.navigation);
  const output = await f.clock.settle(f.runner.run(next, { x: 0, y: 64, z: 0, range: 1 }), 5_000);
  assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
  await flush();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death"]) assert.equal(added(event), 0, event);
  for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
});

// Cancellation lifetimes through the real runner, with the stopped route still settling (as a native step would) when it comes.
for (const rate of [20, 10]) for (const ending of ["request", "body", "death"] as const)
test(`a ${ending} cancel while the handoff stop settles ${ending === "request" ? "forbids the request's resume and leaves the admitted response its hide" : "ends the response with no stale hide and no false answer"} (${rate} tps)`, async () => {
  await using f = await fixture(rate);
  const added = listenersAddedSince(f.bot), packets = listenersAddedSince(f.bot._client);
  const { pending, requestId } = await holdNavigateUnderEvade(f);
  const release = f.holdSettling();
  joinShooter(f);
  await f.until("the handoff stop begins", () => f.routes.evadeStops.length === 1);
  assert.match(f.routes.evadeStops[0]!, /ranged contact joined/);
  if (ending === "request") assert.equal(f.runner.cancelRequest(requestId, "Cancel only the navigate").kind, "cancellation_requested");
  else if (ending === "body") f.runner.cancelActive("Cancel the active body");
  else { f.runner.cancelActive("Died", { kind: "death" }); f.combat.setHealth(0); }
  release();
  await f.clock.advance(1_000);
  const output = await f.clock.settle(pending.catch((cause: unknown) => ({ result: { status: String(cause) } })), 10_000);
  assert.notEqual(output.result.status, "succeeded", "a cancelled navigate does not finish");
  assert.equal(f.routes.foreground, 1, "the cancelled request never resumed");
  if (ending === "request") {
    await f.until("the admitted response hands over to its hide", () => f.phases.some((phase) => phase.startsWith("hide")), 60_000);
    assert.match(JSON.stringify(f.outcomes), /"outcome":"reconsidered"/, "the admitted evade was not touched");
  } else {
    assert.doesNotMatch(JSON.stringify(f.outcomes), /"outcome":"reconsidered"/, "a cancelled response settles cancelled, never as a handover");
    assert.equal(f.driver.answered.snapshot().some((entry) => entry.response === "evade"), false, "no answer is stored for an attempt that did not complete");
  }
  if (ending === "death") f.combat.setHealth(20);
  for (const id of [SKELETON, ZOMBIE]) if (f.bot.entities[id]) f.entities.remove(id);
  await f.until("the reflex stands down", () => f.hostile.activeResponse() === null, 120_000);
  f.restoreNavigation();
  const next = createNavigateAction(f.bot, f.navigation);
  const nextOutput = await f.clock.settle(f.runner.run(next, { x: 0, y: 64, z: 0, range: 1 }), 5_000);
  assert.equal(nextOutput.result.status, "succeeded", JSON.stringify(nextOutput.result));
  await flush();
  for (const event of ["physicsTick", "health", "entityDead", "entityGone", "death"]) assert.equal(added(event), 0, event);
  for (const event of ["damage_event", "explosion", "entity_status"]) assert.equal(packets(event), 0, event);
});
