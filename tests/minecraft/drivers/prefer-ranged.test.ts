// The ranged-preference witness must distinguish a released own arrow from a selected combat style.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { arenaFrame, ZERO_ARENA, type ArenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { scenarioDefinitionSchema } from "mine-labs";
import { observeRangedLeg, fightOutcome, run, targetMatches, outsideContact, ownArrowOrigin } from "./prefer-ranged.ts";
import { loadScenario } from "mine-labs";
import { damageTypeId } from "../contract/checks/combat-scene.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { entityDimensions } from "../../../src/world/entity-dimensions.ts";

const frame = arenaFrame({ x: 64, z: 1536 });

/** Receipts are the runtime boundary, shaped by control/reflex-registration.ts and combat/settlement.ts. */
function receipt(evidence: object, source = "hostile_reflex", kind = "outcome"): SurvivalReceipt {
  return { kind, source, evidence, status: { owner: { current: kind === "claim" ? "hostile_reflex" : null } } } as SurvivalReceipt;
}

test("only complete current hostile fight outcomes count, never style selection or unrelated receipts", () => {
  const outcome = { response: "fight", outcome: "target_died", attacks: 1, combatStyles: ["melee"], killedTargetIds: [7] };
  assert.deepEqual(fightOutcome(receipt({ outcome })), outcome);
  for (const value of [receipt(outcome), receipt({ outcome }, "combat"), receipt({ outcome }, "hostile_reflex", "decision"),
    receipt({ outcome: { ...outcome, attacks: "one" } }), receipt({ outcome: { combatStyles: ["melee"] } }),
    receipt({ outcome: { ...outcome, response: "evade" } })]) assert.equal(fightOutcome(value), null);
});

/** Direct melee uses the shared player_attack packet; the adverse cases retain shooter cause but alter direct/type. */
function answerContactDamage(harness: ReturnType<typeof createFakeBot>, target: ReturnType<ReturnType<typeof createFakeBot>["entities"]["spawn"]>, arrows: boolean, ending: string) {
  const { bot, inventory } = harness;
  bot.entity.position.set(target.position.x - 1, 63, target.position.z);
  inventory.setQuickBarSlot(arrows ? 2 : 1);
  bot.emit("move", bot.entity.position);
  if (["arrow-damage", "missing-direct", "foreign-direct", "wrong-cause", "wrong-type", "wrong-victim"].includes(ending)) {
    const direct = bot.entities[8]!;
    bot._client.emit("damage_event", { entityId: ending === "wrong-victim" ? 999 : target.id,
      sourceTypeId: damageTypeId(bot.registry, ending === "wrong-type" ? "arrow" : "player_attack"),
      sourceCauseId: ending === "wrong-cause" ? 999 : bot.entity.id + 1, sourceDirectId: ending === "arrow-damage" ? direct.id + 1 : ending === "missing-direct" ? undefined : ending === "foreign-direct" ? 999 : bot.entity.id + 1 });
    bot.emit("entityHurt", target, bot.entity);
  } else harness.combat.hurt(target.id, bot.entity.id, 1);
}

/** A completed runtime receipt, or the one deliberately missing/corrupt identity under test. */
function completedFightReceipt(ending: string, arrows: boolean) {
  if (ending === "receipt-missing") return;
  const value = receipt({ outcome: { response: "fight", outcome: "target_died", attacks: 1,
    combatStyles: arrows ? ["bow", "melee"] : ["melee"], killedTargetIds: [7] } });
  if (ending === "receipt-corrupt") value.evidence = { outcome: { attacks: "one" } };
  if (ending === "receipt-foreign") value.evidence = { outcome: { response: "fight", outcome: "target_died", attacks: 1, combatStyles: ["melee"], killedTargetIds: [9] } };
  if (ending === "receipt-zero") value.evidence = { outcome: { response: "fight", outcome: "target_died", attacks: 0, combatStyles: ["melee"], killedTargetIds: [7] } };
  if (ending.startsWith("body-")) value.status.owner.current = "hostile_reflex";
  return value;
}

/** Move one observed body after valid admission, so the first-release guard must judge the new pose. */
function moveBeforeRelease(harness: ReturnType<typeof createFakeBot>, target: ReturnType<typeof harness.entities.spawn>, ending: string) {
  if (!ending.startsWith("release-")) return;
  const [, body, distance] = ending.split("-"), { bot } = harness;
  const gap = Number(distance) + entityDimensions(bot, target).width / 2;
  if (body === "actor") { bot.entity.position.x = target.position.x - gap; bot.emit("move", bot.entity.position); }
  else { target.position.x = bot.entity.position.x + gap; bot.emit("entityMoved", target); }
}

/** Packet answers use the shared fake; arrow origin/ammunition evidence follows bow-draw-and-release.ts. */
function fixture(rate: number, arrows: boolean, ending = "ok", arena: ArenaFrame = frame) {
  const point = (x: number, y = 63, z = 0.5) => new Vec3(...arena.world([x, y, z]));
  const clock = createFakeClock({ mode: "mocked" });
  const screened = ending === "screened";
  const cells: Record<string, string> = {};
  if (screened) for (let x = -40; x <= 40; x++) for (let y = 63; y <= 68; y++) cells[point(x, y, 2).toArray().join(",")] = "stone";
  if (screened) cells[point(1, 64, 2).toArray().join(",")] = "air";
  const harness = createFakeBot({ clock, position: screened ? point(0.97, 63, 1.5) : point(0.5), groundY: 62, cells,
    entities: ending === "arrow-damage" ? { 8: { name: "arrow", position: point(8, 64.52) } } : undefined,
    carried: { bow: 1, arrow: arrows ? 32 : 0, stone_sword: 1 }, server: { ticksPerSecond: rate, startAge: 1000 } });
  const { bot, inventory, entities } = harness;
  let observer: (value: SurvivalReceipt) => void = () => {};
  let subscriptions = 0;
  const controller = new AbortController();
  const commands: string[] = [];
  const added = listenersAddedSince(bot), slotsAdded = listenersAddedSince(bot.inventory), packetsAdded = listenersAddedSince(bot._client);
  let zombie: ReturnType<typeof entities.spawn>;
  const swing = () => answerContactDamage(harness, zombie, arrows, ending);
  bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/summon")) {
      assert.equal(subscriptions, 1, "receipt watch was armed before summon");
      zombie = entities.spawn({ id: 7, name: "skeleton", position: new Vec3(...command.split(" ").slice(2, 5).map(Number) as [number, number, number]) });
      if (ending !== "no-claim") observer(receipt({ response: "fight" }, "hostile_reflex", "claim"));
      if (ending === "stopped") { harness.server.stop(); return; }
      if (ending === "first-wait") return;
      clock.after(50, () => {
        // Mineflayer health.js emits death; this consumer needs no respawn/teleport simulation.
        if (ending === "death") { bot.emit("death"); return; }
        if (ending === "abort") { controller.abort(new Error("driver cancelled")); return; }
        if (ending === "refused") { observer(receipt({ outcome: { response: "fight", outcome: "capability_limit", attacks: 0,
          combatStyles: [], killedTargetIds: [] } })); return; }
        if (arrows && ending !== "default") {
          if (ending === "style-only") { observer(receipt({ combatStyles: ["bow"] }, "combat", "decision")); return; }
          moveBeforeRelease(harness, zombie, ending);
          if (ending === "contact-first") swing();
          if (ending === "target-contact") {
            const before = zombie.position.clone(); zombie.position.set(bot.entity.position.x + 1, 63, bot.entity.position.z);
            bot.emit("entityMoved", zombie); zombie.position.set(before.x, before.y, before.z);
          }
          if (ending === "same-observation") zombie.position.set(bot.entity.position.x + 1, 63, bot.entity.position.z);
          if (ending === "unsupported") bot.entity.onGround = false;
          if (ending === "no-ground") harness.world.setCell(bot.entity.position.offset(0, -1, 0).floored(), "air");
          if (screened) { bot.entity.position.set(...point(1.5, 63, 1.5).toArray() as [number, number, number]); bot.emit("move", bot.entity.position); }
          entities.spawn({ name: "arrow", position: ending === "foreign" ? point(8, 64.52) : bot.entity.position.offset(0, 1.52, 0) });
          if (ending !== "unspent") inventory.toss(bot.registry.itemsByName.arrow!.id, 1);
        } else swing();
      });
    }
    if (command.startsWith("/tp @e") && !ending.startsWith("contact-")) clock.after(50, swing);
    if (command.startsWith("/kill") && zombie) {
      entities.remove(zombie.id);
      const value = completedFightReceipt(ending, arrows);
      if (value) observer(value);
    }
  };
  const context = { ...scenarioTestContext({ bot, arena,
    scenario: scenarioDefinitionSchema.parse({ name: "witness", players: [{ name: "Actor", pos: [0.5, 63, 0.5] }],
      goal: { kind: "completion", who: "Actor" }, params: {} }),
    call: async action => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" as const } }) }),
    signal: controller.signal,
    onSurvivalReceipt: (callback: typeof observer) => { observer = callback; subscriptions++; return () => {
      subscriptions--; observer = () => {}; if (ending === "cleanup-throws") throw new Error("cleanup failed");
    }; } };
  const clean = () => {
    for (const event of ["entitySpawn", "entityHurt", "move", "entityMoved", "forcedMove", "death", "messagestr", "time"]) assert.equal(added(event), 0, event);
    assert.equal(packetsAdded("damage_event"), 0);
    assert.equal(slotsAdded("updateSlot"), 0);
    assert.equal(subscriptions, 0);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
    assert.equal(clock.pendingTimers(), 0);
  };
  return { ...harness, context, commands, clean, controller, emitReceipt: (value: SurvivalReceipt) => observer(value), leg: { actor: arena.world(screened ? [0.97, 63, 1.5] : [0.5, 63, 0.5]),
    target: arena.world(screened ? [1.1, 63, 6.5] : [arrows ? 4.5 : 12.5, 63, 0.5]), arrows,
    prefer: ending !== "default", screened, insideSix: arrows } };
}

for (const rate of [20, 10]) {
  test(`first release retains the open contact/six bounds after actor or target movement (${rate} tps)`, async () => {
    for (const body of ["actor", "target"]) for (const distance of [2.999, 3, 3.001, 5.999, 6, 6.001]) {
      const f = fixture(rate, true, `release-${body}-${distance}`, arenaFrame(ZERO_ARENA));
      using _timers = f.clock.install();
      const answer = f.clock.settle(observeRangedLeg(f.context, f.leg, 80), 12_000);
      if (distance > 3 && distance < 6) {
        const result = await answer;
        assert.ok(result.shots[0]!.distance > 3 && result.shots[0]!.distance < 6);
      } else await assert.rejects(answer, /melee preceded/);
      f.clean();
    }
  });
  for (const [ending, error] of [["arrow-damage", /contact melee.*moved|ambiguous arrow/], ["style-only", /first attack.*moved/], ["unspent", /first attack.*moved/],
    ["missing-direct", /contact melee.*moved/], ["foreign-direct", /contact melee.*moved/], ["wrong-victim", /contact melee.*moved/], ["wrong-type", /contact melee.*moved/],
    ["wrong-cause", /contact melee.*moved/], ["no-claim", /must actually claim/],
    ["target-contact", /melee preceded/], ["same-observation", /melee preceded/], ["unsupported", /supported standing/],
    ["no-ground", /supported standing/], ["receipt-corrupt", /response release.*moved/], ["receipt-foreign", /receipt belongs/],
    ["receipt-zero", /receipt belongs/],
    ["receipt-missing", /response release.*moved/], ["body-missing", /response release.*moved/], ["cleanup-throws", /cleanup failed/],
    ["foreign", /ambiguous arrow/], ["contact-first", /melee preceded/], ["death", /actor died/],
    ["refused", /fight ended before/], ["stopped", /first attack.*stalled/], ["abort", /driver cancelled/]] as const) {
    test(`rejects ${ending} evidence and cleans once (${rate} tps)`, async () => {
      const f = fixture(rate, true, ending);
      using _timers = f.clock.install();
      let settlements = 0;
      await assert.rejects(f.clock.settle(observeRangedLeg(f.context, f.leg, 80).finally(() => { settlements++; }), 31_000), error);
      assert.equal(settlements, 1);
      if (ending === "stopped") assert.equal(f.bot.time.age, 1000);
      f.clean();
      await f.clock.advance(31_000, 1000);
      assert.equal(settlements, 1);
      f.clean();
    });
  }
}

test("scalar witness boundaries include equality and both adjacent sides", () => {
  for (const [distance, accepted] of [[0.499, true], [0.5, false], [0.501, false]] as const)
    assert.equal(targetMatches(new Vec3(distance, 0, 0), new Vec3(0, 0, 0)), accepted);
  for (const [distance, accepted] of [[2.999, false], [3, false], [3.001, true], [5.999, true], [6, false], [6.001, false]] as const) {
    assert.equal(outsideContact(distance, true), accepted);
    assert.equal(outsideContact(distance, false), distance > 3);
  }
  for (const [horizontal, below, accepted] of [[0.999, 0.1, true], [1, 0.1, false], [1.001, 0.1, false],
    [0, 0.049, false], [0, 0.05, true], [0, 0.051, true], [0, 0.149, true], [0, 0.15, true], [0, 0.151, false]] as const)
    assert.equal(ownArrowOrigin(horizontal, below), accepted, `${horizontal}/${below}`);
  for (const attacks of [-1, 0, 1, 0.5]) {
    const outcome = { response: "fight", outcome: "target_died", attacks, combatStyles: ["melee"], killedTargetIds: [7] };
    assert.equal(fightOutcome(receipt({ outcome })) !== null, Number.isInteger(attacks) && attacks >= 0);
  }
});

const yaml = await loadScenario(new URL("../scenarios/combat/prefer-ranged.yaml", import.meta.url).pathname);

/** Record the exact wait entry and, for a renewing stall, its last authoritative age packet. */
function blockRunWait(f: ReturnType<typeof fixture>, exit: string) {
  let point: { age: number; ms: number; lastAge: number; lastMs: number } | undefined, entered!: () => void;
  const entry = new Promise<void>(resolve => { entered = resolve; });
  return { entry, point: () => { assert.ok(point); return point; }, begin: () => {
    point = { age: f.bot.time.age, ms: f.clock.now(), lastAge: f.bot.time.age, lastMs: f.clock.now() }; entered();
    if (exit === "abort") f.controller.abort(new Error("run cancelled"));
    else if (exit === "stopped") f.server.stop();
    else if (exit === "renewed-stop") f.bot.once("time", () => {
      point!.lastAge = f.bot.time.age; point!.lastMs = f.clock.now(); f.server.stop();
    });
    else if (exit === "death") f.combat.setHealth(0);
    else if (exit === "refused") f.emitReceipt(receipt({ outcome: { response: "fight", outcome: "capability_limit", attacks: 0, combatStyles: [], killedTargetIds: [] } }));
  } };
}

/** Reply in the existing server-query protocol, with independently suppressible staging/arrival answers. */
function answerRunQuery(f: ReturnType<typeof fixture>, text: string, phase: string, exit: string, count: number, stop: () => void) {
  const shooter = text.startsWith("resume_shooter_");
  if (phase === "arrival" || (shooter && phase === (count === 1 ? "shooter-initial" : "shooter-admitted"))) { stop(); return false; }
  const position = (shooter ? f.bot.entities[7]!.position : f.bot.entity.position).toArray().map(n => `${n}d`).join(", ");
  const send = (answer: string) => f.bot.emit("messagestr", text + answer, "system", {} as never);
  if (shooter) { send(`[${position}]`); return false; }
  const answer = `${phase === "bad-arrival" && exit === "false" ? 0 : 1} ${f.bot.time.age} [${position}]`;
  send(phase === "bad-arrival" && exit === "malformed" ? "malformed" : answer);
  if (phase === "bad-arrival" && exit === "conflicting") send(`0 ${f.bot.time.age} [${position}]`);
  return true;
}

/** Script only the op's fixture commands and runtime receipts; motion, damage, inventory and age use shared controls.
 * Commands/queries mirror the physical scenario; readResumeObservation's server reply has a contract in resume-flight.
 */
function runFixture(rate: number, arena: ArenaFrame, phase = "ok", exit = "moving", index = 0) {
  const leg = (yaml.params as { legs: { actor: number[]; target: number[]; admitted?: number[]; arrows: boolean; prefer: boolean; screened: boolean }[] }).legs[index]!;
  const ending = phase === "first" || phase.startsWith("shooter-") || phase === "admission" ? "first-wait" : phase === "contact" ? "contact-wait" : phase === "release" ? "body-wait" : leg.screened ? "screened" : !leg.prefer ? "default" : "ok";
  const f = fixture(rate, leg.arrows, ending, arena), chat = f.bot.chat, calls: { action: string; input: Record<string, unknown> }[] = [];
  f.context.scenario = { ...yaml, params: { ...yaml.params, legs: [leg], responseWithinTicks: 40 } };
  const block = blockRunWait(f, exit), stop = block.begin;
  let arrived = false, shooterReplies = 0;
  f.bot.chat = command => {
    if (phase === "target" && command.startsWith("/summon")) { f.commands.push(command); stop(); return; }
    if (leg.admitted && command === `/tp @e[tag=ranged_probe,limit=1] ${arena.world(leg.admitted as [number, number, number]).join(" ")}`) {
      if (phase === "admission") { f.commands.push(command); stop(); return; }
      f.commands.push(command); f.bot.entities[7]!.position.set(...arena.world(leg.admitted as [number, number, number])); f.bot.emit("entityMoved", f.bot.entities[7]!); return;
    }
    if ((phase === "first" && command.startsWith("/summon")) || (phase === "contact" && command.startsWith("/tp @e")) ||
      (phase === "release" && command.startsWith("/kill @e[tag"))) {
      chat(command); stop(); return;
    }
    if (command.startsWith("/kill @e[type")) { f.commands.push(command); if (phase === "reset") stop(); return; }
    if (command.startsWith("/tp @s")) {
      f.commands.push(command);
      if (phase !== "ready") { f.bot.entity.position.set(...command.split(" ").slice(2).map(Number) as [number, number, number]); f.bot.emit("move", f.bot.entity.position); }
      else { f.bot.entity.position.x += 1; stop(); }
      return;
    }
    if (command.startsWith("/fill")) {
      f.commands.push(command);
      const [, x, y, z, X, Y, , material] = command.split(" ");
      for (let a = Number(x); a <= Number(X); a++) for (let b = Number(y); b <= Number(Y); b++) f.world.setCell(new Vec3(a, b, Number(z)), material!);
      return;
    }
    if (command.startsWith("/setblock")) {
      f.commands.push(command); const [, x, y, z, material] = command.split(" ");
      f.world.setCell(new Vec3(Number(x), Number(y), Number(z)), material!); return;
    }
    if (command.startsWith("/tellraw")) {
      f.commands.push(command);
      const value = JSON.parse(command.slice("/tellraw @s ".length)) as { text: string };
      if (value.text.startsWith("resume_shooter_")) shooterReplies++;
      arrived = answerRunQuery(f, value.text, phase, exit, shooterReplies, stop) || arrived; return;
    }
    chat(command);
  };
  f.context.call = async (action, input) => {
    calls.push({ action, input });
    if (action === "navigate") {
      assert.ok(f.commands.includes("/kill @e[tag=ranged_probe]"), "navigate follows the completed response");
      f.bot.entity.position.set(Number(input.x) + 0.5, Number(input.y), Number(input.z) + 0.5);
      if (phase === "navigate") return { action, durationMs: 0, summary: action, result: { status: exit as "failed" | "partial" | "cancelled", error: "injected next-action answer" } };
    }
    if (phase === "handoff" && action === "set_survival_policy") stop();
    return { action, durationMs: 0, summary: action, result: { status: "succeeded" }, survivalPolicy: new SurvivalPolicyState(f.bot).snapshot() };
  };
  return { ...f, calls, block, arrived: () => arrived };
}

/** Exercise the caller's actual phase: just before/at/after its age or last-packet stall deadline. */
async function assertBoundedRun(rate: number, phase: string, exit: string) {
  const f = runFixture(rate, frame, phase, exit, phase.startsWith("shooter-") || phase === "admission" ? 3 : 0);
  using _timers = f.clock.install();
  let settlements = 0, settledAt = -1, observed: { error?: unknown; value?: unknown } = {};
  const answer = run(f.context).then(value => { observed = { value }; }, error => { observed = { error }; })
    .finally(() => { settlements++; settledAt = f.clock.now(); });
  await f.clock.settle(f.block.entry, 5000, 25);
  const entry = f.block.point();
  if (phase.startsWith("shooter-")) assert.equal(f.bot.entities[7]!.position.x, frame.world([phase === "shooter-initial" ? 12.5 : 7.5, 63, 0.5])[0]);
  if (["moving", "stopped", "renewed-stop"].includes(exit)) {
    const ticks = phase.startsWith("shooter-") || phase === "arrival" ? 40 : 60;
    const lastPacket = (entry.age - 1000 + 20) / rate * 1000;
    const deadline = exit === "moving" ? (entry.age - 1000 + ticks) / rate * 1000 :
      exit === "renewed-stop" ? lastPacket + 30_000 : entry.ms + 30_000;
    await f.clock.advance(deadline - f.clock.now() - 1, 25);
    assert.equal(settlements, 0, `${phase}/${exit}: pending one ms before deadline`);
    assert.equal(f.bot.time.age, entry.age + (exit === "moving" ? ticks - 20 : exit === "renewed-stop" ? 20 : 0));
    await f.clock.advance(1, 1);
    assert.equal(settledAt, deadline, `${phase}/${exit}: exact observed boundary`);
    assert.equal(f.bot.time.age, entry.age + (exit === "moving" ? ticks : exit === "renewed-stop" ? 20 : 0));
    if (exit === "renewed-stop") assert.equal(entry.lastMs, lastPacket, "stall deadline renewed at the last age packet");
    await f.clock.advance(1, 1);
  } else await f.clock.settle(answer, 65_000, 25);
  assert.ok(observed.error instanceof Error, `${phase}/${exit}: must reject, never complete`);
  assert.equal(settlements, 1);
  assert.equal(f.calls.filter(call => call.action === "navigate").length, phase === "arrival" ? 1 : 0);
  f.clean(); await f.clock.advance(31_000, 1000); f.clean(); assert.equal(settlements, 1);
}

for (const rate of [20, 10]) {
  for (const arena of [arenaFrame(ZERO_ARENA), frame]) test(`all five local YAML legs release, navigate and arrive once in frame (${rate}, ${arena.offset.x})`, async () => {
    for (const index of [0, 1, 2, 3, 4]) {
      const leg = (yaml.params as { legs: { actor: [number, number, number]; target: [number, number, number] }[] }).legs[index]!;
      const f = runFixture(rate, arena, "ok", "moving", index);
      using _timers = f.clock.install();
      let settlements = 0;
      assert.equal((await f.clock.settle(run(f.context).finally(() => { settlements++; }), 15_000)).status, "succeeded");
      assert.ok(f.arrived());
      for (const command of [`/tp @s ${arena.world(leg.actor).join(" ")}`,
        `/fill ${arena.world([-40, 63, 2]).join(" ")} ${arena.world([40, 68, 2]).join(" ")} ${index === 2 ? "stone" : "air"}`,
        `/setblock ${arena.world([1, 64, 2]).join(" ")} air`]) assert.ok(f.commands.includes(command), command);
      assert.ok(f.commands.some(command => command.startsWith(`/summon minecraft:skeleton ${arena.world(leg.target).join(" ")}`)));
      if (index === 2) assert.ok(f.commands.includes(`/tp @e[tag=ranged_probe,limit=1] ${arena.world([2.5, 63, 1.5]).join(" ")}`));
      if (index >= 3) {
        assert.ok(f.commands.includes(`/tp @e[tag=ranged_probe,limit=1] ${arena.world([7.5, 63, 0.5]).join(" ")}`));
        assert.equal(f.commands.filter(command => command.startsWith("/tellraw") && command.includes("resume_shooter_")).length, 2);
      }
      const [x, y, z] = arena.world([-4, 63, 0]);
      const navigations = () => f.calls.filter(call => call.action === "navigate").map(call => call.input);
      assert.deepEqual(navigations(), [{ x, y, z, range: 0, dig: false, scaffold: false }]);
      assert.ok(f.commands.some(command => command.includes(`entity @s[x=${x},y=${y},z=${z},dx=0,dy=1,dz=0]`)));
      f.clean(); await f.clock.advance(31_000, 1000); f.clean();
      assert.equal(settlements, 1); assert.equal(navigations().length, 1);
    }
  });
  test(`every wait/reset has exact moving and renewed/stopped boundaries (${rate} tps)`, async () => {
    for (const phase of ["reset", "ready", "target", "first", "contact", "release", "handoff", "shooter-initial", "admission", "shooter-admitted", "arrival"])
      for (const exit of ["moving", "stopped", "renewed-stop", "abort", "death", "refused"]) {
        if (["reset", "handoff"].includes(phase) && exit !== "abort") continue;
        if (exit === "refused" && !["first", "contact"].includes(phase)) continue;
        await assertBoundedRun(rate, phase, exit);
      }
  });
  test(`non-success navigation and false/malformed/conflicting arrival cannot complete or start another leg (${rate} tps)`, async () => {
    for (const [phase, exits] of [["navigate", ["failed", "partial", "cancelled"]], ["bad-arrival", ["false", "malformed", "conflicting"]]] as const)
      for (const exit of exits) {
        const f = runFixture(rate, frame, phase, exit);
        f.context.scenario.params = { ...f.context.scenario.params, legs: [(yaml.params as { legs: object[] }).legs[0], (yaml.params as { legs: object[] }).legs[0]] };
        using _timers = f.clock.install();
        await assert.rejects(f.clock.settle(run(f.context), 12_000), /next navigate|resume probe/);
        assert.equal(f.calls.filter(call => call.action === "navigate").length, 1);
        assert.equal(f.commands.filter(command => command.startsWith("/tp @s")).length, 1);
        f.clean(); await f.clock.advance(31_000, 1000); f.clean();
      }
  });
}
