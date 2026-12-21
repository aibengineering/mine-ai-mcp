// Real runtime pursuit through the alcove's bent lure, its held stare and their release paths.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMinecraftRuntime } from "../../../runtime/minecraft-runtime.js";
import { createMovements, createNavigationRuntime, SupportedPositionHold, type Navigate } from "../../../navigation/index.js";
import { observation, planningStart } from "../../../test-support/navigation.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../test-support/fake-bot/index.js";
import { createCombatController } from "../../index.js";
import type { CombatDecision } from "../../control/combat/contract.js";
import { EndermanFight } from "./enderman.js";
import { combatResourceRefusal } from "../../control/combat/preparation.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { CombatPosition } from "../../positioning/combat/position.js";
import { Answered } from "../../state/answered.js";
import { SurvivalPolicyState } from "../../state/survival-policy.js";
import { aimPoint } from "../../weapons/aim.js";
import { clearCombatRay } from "../../../world/entity-geometry.js";
import { projectedFooting } from "../../positioning/footing.js";
import { knockbackFrom } from "../../../test-support/fake-bot/fake-bot-combat-rules.js";
import { personalRespawnObservation } from "../../../actions/portal-entry/respawn-knowledge.js";
import { caveReader } from "../../../world/cave.js";
import { PHYSICS_TICK_WALL_MS } from "../../../utils/physics-ticks.js";
import { FoeMarks } from "../../state/foe-marks.js";
/**
 * How far the clock runs after the runtime closed (plan 2026-12-06-survival-test-speed T3, measured with planted faults
 * at this size and at the old 120 s): a runtime left open, or its resources left undisposed, turns the same 58 cases red
 * on the listener counts below, at any size; no decision or receipt came later within 120 s, and a timer the product left
 * uncleared (the 30 s removal bound at `life-saving-placements.ts:291`) turned no case red under this late advance alone.
 * So the late advance observes no deadline; the `pendingGlobalTimers() === 0` assert after close catches such a timer
 * (planted: 58 of 70 red). The size is one margin over the longest wall poll a leaked loop repeats, in wall ms at 20 and 10 tps alike:
 * the physics-tick wait bound (`PHYSICS_TICK_WALL_MS`, 1 s) and the status heartbeat (1 s, `bot-status.ts:46`).
 */
const LATE_ADVANCE_MS = PHYSICS_TICK_WALL_MS + 50;
const HOME = new Vec3(0.5, -60, 0.5);
const NORTH_POSE = new Vec3(0.3288763841, -60, -1.3000111648);
// A2 gate red t00302-s295: at these recorded poses each lure showed the eye for 5-8 looks; the quarry stayed neutral.
const RECORDED = { near: new Vec3(2.7236328125, -60, 3.265625), final: new Vec3(0.642578125, -60, 12.35595703125) };
/** Original YAML terrain and inventory. */
function alcove(rate: number) {
  const clock = createFakeClock({ mode: "mocked" });
  const cells: Record<string, string> = {};
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    if (x >= 0 && z === 0) cells[`${x},-58,${z}`] = "stone";
    else for (let y = -60; y <= -59; y++) cells[`${x},${y},${z}`] = "stone";
  }
  return createFakeBot({ clock, server: { ticksPerSecond: rate }, groundY: -61,
    position: HOME.clone(), cells, simulatePhysics: true,
    carried: { diamond_sword: 1, shield: 1, iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1 } });
}
type Alcove = ReturnType<typeof alcove>;
const atHome = (h: Alcove) => h.bot.entity.position.distanceTo(HOME) < 0.2;
/** Advance only until the observed state; never arrange a stimulus on a sleep. */
async function witness(h: Alcove, when: () => boolean, label: string) {
  for (let i = 0; i < 2_400 && !when(); i++) await h.clock.advance(50);
  assert.ok(when(), `${label}: ${h.bot.entity.position}, age ${h.bot.time.age}`);
}
const stageDefinitions = ["out", "return", "hold"] as const;
const exits = ["completion", "caller", "active", "impulse", "reflex", "death", "exhaustion", "stopped"] as const;
const holdOnlyExits = ["hidden", "contact", "recovery", "hostile-near", "hostile-final"] as const;
type Exit = (typeof exits)[number] | (typeof holdOnlyExits)[number];
/** A neutral quarry holds the bot at the opening (`hold`); a hostile one walks the committed bait out and back. */
const cases: { stage: (typeof stageDefinitions)[number]; exit: Exit }[] = [
  ...stageDefinitions.flatMap(stage => exits.map(exit => ({ stage, exit }))),
  ...holdOnlyExits.map(exit => ({ stage: "hold" as const, exit })),
];
/** One real `collect_mob_drop` request beside the alcove, with its decisions and receipts recorded. */
async function startHunt(h: Alcove, quarry: Vec3, neutral: boolean, asynchronous: boolean) {
  const decisions: CombatDecision[] = [];
  const receipts: { source: string; kind: string }[] = [];
  const runtime = await createMinecraftRuntime(h.bot, {
    botData: { storage: { kind: "temporary" }, identity: { worldId: "alcove-lifecycle", scope: { kind: "bot", botId: h.bot.username } } },
    onSurvivalReceipt: event => receipts.push(event),
    createCombatController: (...args) => {
      const combat = createCombatController(...args);
      combat.onDecision(event => decisions.push(event));
      return combat;
    },
  });
  const enderman = h.bot.registry.entitiesByName.enderman!;
  const creepy = enderman.metadataKeys!.indexOf("creepy");
  const target = h.entities.spawn({ name: "enderman", entityType: enderman.id, position: quarry.clone(),
    metadata: { [creepy]: !neutral }, drops: [{ name: "ender_pearl", count: 1 }] });
  const cancel = new AbortController();
  const action = runtime.actions.find(candidate => candidate.name === "collect_mob_drop")!;
  // Exercise the intended kit below the hunt's admission margin (T2 merge repair, 2026-11-28).
  const input = { mob_name: "enderman", drop_name: "ender_pearl", allow_below_margin: true };
  const admission = asynchronous ? runtime.asyncActions.submit(action, input, { submission_id: "alcove" }, 1) : null;
  if (admission) assert.equal(admission.state, "accepted");
  const running = admission?.state === "accepted"
    ? runtime.asyncActions.wait(admission.actionId, 120_000).then(result => { assert.equal(result.state, "settled"); return result.state === "settled" ? result.output : null; })
    : runtime.run(action, input, cancel.signal);
  let settlements = 0;
  void running.then(() => settlements++);
  return { runtime, decisions, receipts, target, creepy, cancel, running, settlements: () => settlements,
    actionId: admission?.state === "accepted" ? admission.actionId : null };
}
type Hunt = Awaited<ReturnType<typeof startHunt>>;
/** Each lure decision's stage, with `centered` on a finish. */
function lureStages(hunt: Hunt): string[] {
  return hunt.decisions.flatMap(event => {
    const evidence = event.kind === "response" ? event.evidence as { boundary?: string; stage?: string; centered?: boolean } : null;
    return evidence?.boundary === "enderman_roof_bait" ? [`${evidence.stage}${evidence.centered === undefined ? "" : `:${evidence.centered}`}`] : [];
  });
}
/** A held lure reports its return and one centered finish once the saved corridor has brought the body home. */
async function assertHeldLureReturned(h: Alcove, hunt: Hunt) {
  await witness(h, () => lureStages(hunt).includes("finished:true"), "held lure finishes under the roof");
  const stages = lureStages(hunt);
  const held = stages.indexOf("gaze_hold");
  assert.deepEqual(stages.slice(held, held + 3), ["gaze_hold", "return", "finished:true"], stages.join());
}
/** The client aims at the quarry's eye with nothing in between. What the server accepts as a stare is not modelled. */
function aimsAtEye(h: Alcove, target: Hunt["target"]): boolean {
  const eye = h.bot.entity.position.offset(0, 1.62, 0);
  const aim = aimPoint(h.bot, target);
  const { yaw, pitch } = h.bot.entity;
  const look = new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
  return look.dot(aim.minus(eye).normalize()) > 0.999 && clearCombatRay(h.bot.world, eye, aim);
}
/** The replay: from a recorded pose the gaze stays on the eye, then observed hostility brings the bot home. */
async function holdUntilHostile(h: Alcove, hunt: Hunt, pose: "near" | "final") {
  if (pose === "final") {
    await witness(h, () => hunt.decisions.some(event => event.kind === "phase" && event.phase === "lure"), "first lure");
    hunt.target.position.set(RECORDED.final.x, RECORDED.final.y, RECORDED.final.z);
  }
  // A chosen observation span, not a game rule: attempt two's turn-back reached 5 server ticks at most here, and the
  // real server turned hostile at most about 16 ticks into a first hold that it answered (10 tps, 2026-11-27).
  let since: number | null = null;
  let longest = 0;
  for (let i = 0; i < 2_400 && longest < 40; i++) {
    await h.clock.advance(50);
    since = aimsAtEye(h, hunt.target) ? since ?? h.server.gameTime : null;
    if (since !== null) longest = Math.max(longest, h.server.gameTime - since);
  }
  assert.ok(longest >= 40, `longest unbroken stare ${longest} server ticks; ${h.bot.entity.position}`);
  // The observed value only, set here: the transition from stare to anger is the real server's, proved in the scenario.
  Reflect.set(hunt.target.metadata, hunt.creepy, true);
  await witness(h, () => atHome(h), "hostility sends the bot back under the roof");
  await assertHeldLureReturned(h, hunt);
}
/** A returnable refuge under the roof that lists the held cell, then real damage: the fight's boundary selects recovery. */
async function selectRecovery(h: Alcove, hunt: Hunt) {
  let scene: EndermanFight["scene"] | null = null;
  // No public seam reaches the running fight's refuge, so its next maintenance turn hands the scene over.
  const maintain = EndermanFight.prototype.maintain;
  EndermanFight.prototype.maintain = function (this: EndermanFight) { scene = this.scene; return maintain.call(this); };
  try { await witness(h, () => scene !== null, "next maintenance turn of the held fight"); }
  finally { EndermanFight.prototype.maintain = maintain; }
  const cell = HOME.floored();
  scene!.position.plan = { protected: cell, corner: cell, entrance: cell.offset(1, 0, 0), fighting: h.bot.entity.position.floored(), placements: [] };
  h.combat.setHealth(8);
  await witness(h, () => hunt.decisions.some(event => {
    const evidence = event.kind === "response" ? event.evidence as { boundary?: string; decision?: { kind?: string } } : null;
    return evidence?.boundary === "fight" && evidence.decision?.kind === "recover";
  }), "the fight boundary selects recovery during the hold");
}
/**
 * A selected recovery pauses the quarry clocks, so it must end the hold itself. The walk back then leaves the refuge,
 * the shared decision ends this fight, and the shared recovery takes the body.
 */
async function assertRecoveryEndsHold(h: Alcove, hunt: Hunt) {
  const age = h.bot.time.age;
  await selectRecovery(h, hunt);
  await witness(h, () => lureStages(hunt).includes("return"), "the selected recovery ends the hold");
  await witness(h, () => hunt.decisions.some(event => event.kind === "phase" && event.phase === "recover"), "a recovery gets the body");
  assert.ok(h.bot.time.age - age <= 60, `the recovery has the body long before the 300-tick window: ${h.bot.time.age - age} ticks`);
}
/** The stimulus itself must end the hold: along the saved corridor, and long before the 300-tick window does. */
async function assertHoldReleased(h: Alcove, hunt: Hunt, exit: "hidden" | "contact") {
  const routes = () => hunt.decisions.filter(event => event.kind === "phase" && event.phase === "approach").length;
  const before = routes();
  const age = h.bot.time.age;
  // The client sees the quarry move: Mineflayer updates this position in place on its movement packet.
  if (exit === "hidden") hunt.target.position.set(-5.5, -60, 0.5);
  else h.entities.spawn({ name: "zombie", position: h.bot.entity.position.offset(1.2, 0, 0) });
  await witness(h, () => atHome(h), `${exit} sends the held bot back under the roof`);
  assert.ok(h.bot.time.age - age <= 60, `${exit} ends the hold itself, not the 300-tick window: ${h.bot.time.age - age} ticks`);
  assert.equal(routes(), before, "the saved corridor leads home, not a new route from the exposed cell");
  await assertHeldLureReturned(h, hunt);
}
/** Knockback toward one removed support cell, so the impulse takes the body for footing recovery. */
async function takeOverWithImpulse(h: Alcove, hunt: Hunt) {
  const from = hunt.target.position;
  const landing = projectedFooting(h.bot.entity.position, knockbackFrom(from, h.bot.entity.position), -60);
  const gap = new Vec3(Math.floor(landing.x), -61, Math.floor(landing.z));
  h.world.setCell(gap, "air");
  const attacker = h.entities.spawn({ name: "zombie", position: from });
  h.combat.hurtBot(1, attacker.id);
  h.combat.kill(attacker.id);
  await witness(h, () => hunt.decisions.some(event => event.kind === "phase" && event.phase === "recover_footing"), "footing takeover");
  await witness(h, () => atHome(h), "shelter regained after recovery");
  h.world.setCell(gap, "stone");
}
/** The fire reflex takes the body; the request is cancelled while it holds, and the reflex still completes. */
async function cancelUnderReflex(h: Alcove, hunt: Hunt) {
  h.world.setCell(h.bot.entity.position.floored().offset(2, 0, 0), "water");
  h.combat.burn.igniteFor(100);
  h.combat.setHealth(2);
  await witness(h, () => hunt.runtime.status().survival.owner.current === "fire_reflex", "survival body claim");
  hunt.runtime.asyncActions.cancel(hunt.actionId!, "cancel while survival holds");
  assert.equal(hunt.runtime.status().survival.owner.current, "fire_reflex");
  assert.equal(hunt.runtime.status().activeAction?.action, "fire_reflex");
  h.combat.burn.extinguish();
  h.combat.setHealth(20);
  await witness(h, () => hunt.receipts.some(event => event.source === "fire_reflex" && event.kind === "outcome"), "unaborted reflex completes");
}
/** Apply one way of ending the lure at the witnessed stage. */
async function stimulate(h: Alcove, hunt: Hunt, stage: string, exit: Exit) {
  if (exit === "hostile-near" || exit === "hostile-final") await holdUntilHostile(h, hunt, exit === "hostile-near" ? "near" : "final");
  if (exit === "hidden" || exit === "contact") await assertHoldReleased(h, hunt, exit);
  if (exit === "recovery") await assertRecoveryEndsHold(h, hunt);
  if (exit === "caller" || holdOnlyExits.some(only => only === exit)) hunt.cancel.abort();
  if (exit === "active") hunt.runtime.asyncActions.cancel(hunt.actionId!, "test cancellation");
  if (exit === "completion") h.combat.kill(hunt.target.id);
  if (exit === "death") h.combat.hurtBot(100, null);
  if (exit === "stopped") h.server.stop();
  // Server-side reach correction leaves the last client pose stationary: attack-out-of-reach contract.
  if (exit === "exhaustion" && stage !== "hold") h.server.setServerPosition(hunt.target.id, new Vec3(30, -60, 30));
  if (exit === "exhaustion" && stage === "hold") {
    await witness(h, () => hunt.decisions.some(event => event.kind === "engagement" && event.state === "ended" &&
      /No hostility observed .* 300 server ticks/.test(event.observation ?? "")), "provocation window ends the hold");
    assert.ok(h.bot.entity.position.x < 2, `the window ends under the roof, not at the opening: ${h.bot.entity.position}`);
  }
  if (exit === "impulse") { await takeOverWithImpulse(h, hunt); hunt.cancel.abort(); }
  if (exit === "reflex") await cancelUnderReflex(h, hunt);
}
/** One settlement, released body and a real next `navigate` from wherever the ending left the bot. */
async function assertEndedAndReleased(h: Alcove, hunt: Hunt, stage: string, exit: Exit, age: number) {
  const output = await h.clock.settle(hunt.running, 120_000);
  assert.ok(output);
  const interrupted = output.result.status === "cancelled" || ("termination" in output.result && output.result.termination === "interrupted");
  if (["caller", "active", "reflex", "death", "impulse"].includes(exit) || holdOnlyExits.some(only => only === exit))
    assert.ok(interrupted, JSON.stringify(output.result));
  if (exit === "completion") assert.equal(output.result.status, "succeeded", JSON.stringify(output.result));
  if (exit === "exhaustion" && stage !== "hold") {
    assert.equal(output.result.status, "partial", JSON.stringify(output.result));
    assert.ok(h.bot.time.age - age >= 280, "unchanged 300-tick no-damage window");
  }
  if (exit === "stopped") {
    // A hunt that never struck answers `failed`; the stopped server's wall backstop still walks the held bot home.
    assert.equal(output.result.status, stage === "hold" ? "failed" : "partial");
    assert.equal(h.bot.time.age, age);
    if (stage === "hold") assert.ok(atHome(h), `a stopped server leaves the held bot under the roof: ${h.bot.entity.position}`);
    h.server.resume();
  }
  if (exit === "death") await witness(h, () => h.bot.health === 20 && h.bot.physicsEnabled, "normal respawn");
  assert.equal(hunt.settlements(), 1);
  assert.equal(h.bot.usingHeldItem, false);
  assert.ok(Object.values(h.bot.controlState).every(value => !value));
  const ended = hunt.decisions.filter((event): event is Extract<CombatDecision, { kind: "engagement" }> => event.kind === "engagement" && event.state === "ended");
  assert.equal(ended.length, hunt.decisions.filter(event => event.kind === "engagement" && event.state === "started").length, "one release per engagement");
  assert.equal(new Set(ended.map(event => event.execution.progress.engagementId)).size, ended.length);
  const navigate = hunt.runtime.actions.find(action => action.name === "navigate")!;
  const next = await h.clock.settle(hunt.runtime.run(navigate, { x: 5, y: -60, z: 0, range: 1, dig: false, scaffold: false }), 30_000);
  assert.equal(next.result.status, "succeeded", JSON.stringify(next.result));
  assert.ok(h.bot.entity.position.distanceTo(new Vec3(5, -60, 0)) <= 1.5);
}
for (const rate of [20, 10]) for (const { stage, exit } of cases) {
  test(`bent alcove ${exit} during ${stage} at ${rate} tps releases for navigation`, async () => {
    const h = alcove(rate);
    using _timers = h.clock.install();
    h.bot.setMaxListeners(40);
    createMovements(h.bot); // Connection-owned break-plan cache predates runtime listener accounting.
    personalRespawnObservation(h.bot);
    caveReader(h.bot); // Bot-lifetime column revisions precede runtime accounting (P4-19 T8b, 2026-11-27).
    const added = [h.bot, h.bot._client, h.bot.inventory].map(emitter => ({ emitter, delta: listenersAddedSince(emitter) }));
    const replay = exit === "hostile-near" || exit === "hostile-final";
    const hunt = await startHunt(h, replay ? RECORDED.near : NORTH_POSE, stage === "hold", exit === "active" || exit === "reflex");
    try {
      // The replay measures the stare from the start, so it waits for no hold report first.
      if (!replay) await witness(h, () => stage === "hold" ? lureStages(hunt).includes("gaze_hold")
        : lureStages(hunt).includes("out") && h.bot.entity.position.x > 2 && h.bot.entity.position.z < 0, "outward x-to-z bend or gaze opening");
      if (stage === "return") await witness(h, () => lureStages(hunt).includes("return"), "return stage after bend");
      const age = h.bot.time.age;
      await stimulate(h, hunt, stage, exit);
      await assertEndedAndReleased(h, hunt, stage, exit, age);
    } finally {
      hunt.cancel.abort();
      if (hunt.actionId) hunt.runtime.asyncActions.cancel(hunt.actionId, "test cleanup");
      await h.clock.settle(hunt.runtime.close(), 120_000);
    }
    assert.equal(h.clock.pendingGlobalTimers(), 0, "no deadline outlives the close");
    const events = hunt.decisions.length + hunt.receipts.length;
    await h.clock.advance(LATE_ADVANCE_MS);
    assert.equal(hunt.decisions.length + hunt.receipts.length, events, "no late effect beyond old deadlines");
    for (const { emitter, delta } of added) for (const event of emitter.eventNames()) assert.equal(delta(String(event)), 0, String(event));
  });
}
for (const reader of ["plan", "preflight", "goal"] as const)
for (const terrain of ["open", "sealed", "unsupported", "missing"] as const) test(`gaze detour ${reader} with zero blocks: ${terrain}`, async () => {
  const h = alcove(20);
  using _timers = h.clock.install();
  const navigation = createNavigationRuntime(h.bot);
  using perception = new CombatPerception(h.bot, new FoeMarks());
  const policy = new SurvivalPolicyState(h.bot);
  const answered = new Answered();
  const target = h.entities.spawn({ name: "enderman", position: NORTH_POSE.clone() });
  const opening = { kind: "provoke", targetEye: aimPoint(h.bot, target), eyeHeight: 1.62 } as const;
  const position = new CombatPosition(h.bot, navigation, target, new Set(), perception, () => policy.combat, answered);
  if (terrain === "sealed") h.world.setCell(new Vec3(1, -60, 0), "stone");
  if (terrain === "unsupported") h.world.setCell(new Vec3(1, -61, 0), "air");
  if (terrain === "missing") for (let x = 0; x <= 1; x++) h.world.setCell(new Vec3(x, -58, 0), "air");
  try {
    if (reader === "plan") return assert.equal(position.planRoof(opening).kind, terrain === "open" ? "ready" : "materials_missing");
    if (reader === "preflight") return assert.equal(combatResourceRefusal(h.bot, navigation, target, policy.combat, perception, answered) === null, terrain === "open");
    h.world.setCell(new Vec3(1, -60, 0), "stone");
    let inspected = false;
    const navigate: Navigate = options => {
      h.world.setCell(new Vec3(1, -60, 0), terrain === "sealed" ? "stone" : "air");
      const goal = options.goal.resolve(observation(0, -60, 0));
      assert.equal(goal.kind, "active");
      if (goal.kind === "active") assert.equal(goal.isSatisfied(planningStart(new Vec3(0, -60, 0)).node, navigation.world), terrain === "open");
      inspected = true;
      return navigation.navigate({ ...options, stopSignal: AbortSignal.abort("goal inspected") });
    };
    const seeking = new CombatPosition(h.bot, { ...navigation, navigate }, target, new Set(), perception,
      () => ({ ...policy.combat, terrain: { ...policy.combat.terrain, place: false } }), answered);
    const footing = new SupportedPositionHold(h.bot, navigation.world);
    try { await h.clock.settle(seeking.approachRoof(() => opening, new AbortController().signal, footing, new AbortController().signal), 30_000); }
    finally { footing.release(); }
    assert.equal(inspected, true);
  } finally { answered.clear(); await navigation.close(); }
});
