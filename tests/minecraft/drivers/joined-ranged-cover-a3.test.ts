// Run the joined-ranged-cover driver on the fake bot: each failing check ends with its own message, the pass path arrives, at 20 and 10 tps.
import assert from "node:assert/strict";
import test from "node:test";
import { loadScenario } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/listener-counts.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioCall } from "../scenario.ts";
import { run } from "./joined-ranged-cover-a3.ts";
import { shelterFeet } from "../../../src/survival/responses/shelter-cells.ts";
import { protectionShell } from "../../../src/survival/positioning/combat/planner.ts";

const SCENE = "tests/minecraft/scenarios/combat/joined-ranged-cover-a3.yaml";
const ZOMBIE_CLAIM = { source: "hostile_reflex", kind: "claim" } as unknown as SurvivalReceipt;

/** `pass` is the flow the driver must complete; the others each break one check, with the message that check ends on. */
type Shape = "pass" | "no_observer" | "no_claim" | "died_before_claim" | "stall_at_claim" | "zombie_unconfirmed"
  | "no_outcome" | "death_during_evade" | "stall_at_shooter" | "shooter_unconfirmed" | "outcome_without_result"
  | "not_reconsidered" | "no_hide_claim" | "second_claim_not_hide" | "stall_at_hide" | "died_waiting_hide"
  | "held_never_settles" | "held_succeeded" | "held_failed" | "held_without_error" | "held_hide_before_evade"
  | "held_end_before_hide" | "held_missing_evade" | "held_missing_response" | "held_missing_end"
  | "died_after_clearance" | "stall_at_clearance"
  | "clearance_unconfirmed" | "next_failed" | "next_not_arrived" | "shell_not_on_server" | "stall_at_shell" | "died_before_shell";
const FAILURES: Record<Exclude<Shape, "pass">, RegExp> = {
  no_observer: /survival receipt observer missing/u,
  no_claim: /no hostile claim within 600 ticks/u,
  died_before_claim: /actor died before the evade claim/u,
  stall_at_claim: /server clock stalled/u,
  zombie_unconfirmed: /zombie not confirmed/u,
  no_outcome: /no hostile outcome within 600 ticks/u,
  death_during_evade: /actor died during the evade/u,
  stall_at_shooter: /server clock stalled/u,
  shooter_unconfirmed: /shooter not confirmed/u,
  outcome_without_result: /evade outcome has no result/u,
  not_reconsidered: /evade outcome is not reconsidered/u,
  no_hide_claim: /no hide claim within 600 ticks/u,
  second_claim_not_hide: /second hostile claim is not the hide/u,
  stall_at_hide: /server clock stalled/u,
  died_waiting_hide: /actor died waiting for the hide/u,
  held_never_settles: /held navigate did not settle after threat clearance/u,
  held_succeeded: /held navigate was not returned/u,
  held_failed: /held navigate was not returned/u,
  held_without_error: /held navigate result has no error text/u,
  held_hide_before_evade: /held navigate receipts out of order/u,
  held_end_before_hide: /held navigate receipts out of order/u,
  held_missing_evade: /held navigate result lacks a receipt/u,
  held_missing_response: /held navigate result lacks a receipt/u,
  held_missing_end: /held navigate result lacks a receipt/u,
  died_after_clearance: /actor died after threat clearance/u,
  stall_at_clearance: /server clock stalled/u,
  clearance_unconfirmed: /threat clearance not confirmed/u,
  next_failed: /next navigation failed/u,
  next_not_arrived: /next navigation did not arrive alive/u,
  shell_not_on_server: /hide shell not closed on server/u,
  stall_at_shell: /server clock stalled/u,
  died_before_shell: /actor died before the hide's shell closed/u,
};
const FAILURE_SHAPES = Object.keys(FAILURES) as (keyof typeof FAILURES)[];
/** The server's answer to each driver query that a shape makes false; every other query is answered true. */
const FALSE_QUERY: Partial<Record<Shape, string>> = {
  zombie_unconfirmed: "if entity @e[type=minecraft:zombie,",
  shooter_unconfirmed: "if entity @e[type=minecraft:skeleton,",
  clearance_unconfirmed: "unless entity @e[tag=a3j_",
  // The server holds no block where the client sees the hide's shell: the shell query reads 0.
  shell_not_on_server: "if entity @s unless block",
};
/** The held navigate's receipts as the measured run (`<work dir>/run-data-red-jrc/proto3-20/runs/*\/client.log`, the 2026-12-06 prototype 3 run) wrote them, in that order. */
const HELD_RECEIPTS = {
  evade: "[HOSTILE_CONTACT] evade response for zombie#241 at -7,-60,512 (7 blocks) (hurt: health is below the engagement minimum). [HOSTILE_SETTLED] evade ended with reconsidered at health 7: A ranged contact joined: the evade stopped for a cover hide; the next hostile decision reads it again.",
  hideResponse: "[HOSTILE_CONTACT] hide response for zombie#241 at -6,-60,512 (11.5 blocks), skeleton#242 at 20,-60,518 (15.7 blocks) (cover: no recovery source, closing in against a shooter).",
  hideEnded: "[HOSTILE_SETTLED] hide ended with hidden at health 7: Hidden, but health is still 7: nothing carried can restore it: no food, and hunger 6 is below the regeneration bar.",
};

type Harness = ReturnType<typeof createFakeBot>;
/** The way a shape's server answers reach the driver: a receipt the reflex sends, and the held navigate's settle. */
interface Hooks { readonly emit: (receipt: SurvivalReceipt) => void; readonly settleHeld: (result: ScenarioCall) => void }
type NavigateArgs = { readonly x: number; readonly z: number; readonly dig: boolean };

/** A navigate's settled call: its status, and the error text when the shape gives one. */
function settle(status: string, error?: string): ScenarioCall {
  const result = error === undefined ? { status } : { status, error };
  return { action: "navigate", durationMs: 0, summary: "navigate", result } as unknown as ScenarioCall;
}

/** The held navigate's settle for a shape: `cancelled` with the hide's receipts in order, or the order or receipt the shape breaks. */
function heldResult(shape: Shape): ScenarioCall {
  const { evade, hideResponse, hideEnded } = HELD_RECEIPTS;
  if (shape === "held_succeeded") return settle("succeeded");
  if (shape === "held_failed") return settle("failed");
  if (shape === "held_without_error") return settle("cancelled");
  if (shape === "held_hide_before_evade") return settle("cancelled", `${hideResponse} ${evade} ${hideEnded}`);
  if (shape === "held_end_before_hide") return settle("cancelled", `${evade} ${hideEnded} ${hideResponse}`);
  if (shape === "held_missing_evade") return settle("cancelled", `${hideResponse} ${hideEnded}`);
  if (shape === "held_missing_response") return settle("cancelled", `${evade} ${hideEnded}`);
  if (shape === "held_missing_end") return settle("cancelled", `${evade} ${hideResponse}`);
  return settle("cancelled", `runtime failure: ${evade} ${hideResponse} ${hideEnded}`);
}

/** The evade outcome the hostile reflex records: `reconsidered` when the shape keeps the handoff, another result when not, none when the shape drops it. */
function outcomeOf(shape: Shape): SurvivalReceipt {
  const outcome = shape === "not_reconsidered" ? "capability_limit" : "reconsidered";
  const evidence = shape === "outcome_without_result" ? {} : { response: "evade", cancelled: false, outcome: { outcome } };
  return { source: "hostile_reflex", kind: "outcome", evidence } as unknown as SurvivalReceipt;
}

/** The hide's claim the next decision sends after the outcome: `hide`, or `fight` for the shape that breaks it. */
function hideClaimOf(shape: Shape): SurvivalReceipt {
  const response = shape === "second_claim_not_hide" ? "fight" : "hide";
  return { source: "hostile_reflex", kind: "claim", evidence: { response, interrupted: null } } as unknown as SurvivalReceipt;
}

/** The clock the bot dies after the outcome in `died_waiting_hide`: later than the driver's first look at the outcome, before its hide wait ends. */
const DEATH_AFTER_OUTCOME_MS = 1_000;
/** The clock the bot dies after the hide's claim in `died_before_shell`: after the driver has its claim, before the shell wait ends. */
const DEATH_AFTER_CLAIM_MS = 1_000;

/** The hide's shell round the body, as the client sees it: the fake world holds every cell of it at the claim. A stand-in, not a measurement:
 * the real hide builds its shell over ticks, and no case here checks that timing. */
function closeShell(h: Harness): void {
  const feet = shelterFeet(h.bot);
  for (const cell of protectionShell(feet, [feet])) h.world.setCell(cell, "stone");
}

/** The evade's outcome, then the hide's claim a server tick later with its shell closed; the shape decides what the server does instead. */
function evadeOutcome(h: Harness, shape: Shape, hooks: Hooks): void {
  hooks.emit(outcomeOf(shape));
  if (shape === "stall_at_hide") h.server.stop();
  // A server tick would reach the driver's first look at the outcome; a timer a second on lands in the hide wait.
  else if (shape === "died_waiting_hide") setTimeout(() => h.bot.emit("death"), DEATH_AFTER_OUTCOME_MS);
  else if (shape !== "no_hide_claim") h.server.answer(() => {
    hooks.emit(hideClaimOf(shape));
    // The shell's wait: the server stops before the shell closes, or the bot dies while it is still open.
    if (shape === "stall_at_shell") h.server.stop();
    else if (shape === "died_before_shell") setTimeout(() => h.bot.emit("death"), DEATH_AFTER_CLAIM_MS);
    else closeShell(h);
  });
}

/** The server's answer to one of the driver's summons and kills: each shape breaks the step its message names. */
function serverAnswers(h: Harness, shape: Shape, command: string, hooks: Hooks): void {
  if (command.startsWith("/summon minecraft:zombie")) {
    if (shape !== "no_claim" && shape !== "died_before_claim") hooks.emit(ZOMBIE_CLAIM);
    if (shape === "died_before_claim") h.server.answer(() => h.bot.emit("death"));
    if (shape === "stall_at_claim") h.server.stop();
  } else if (command.startsWith("/summon minecraft:skeleton")) {
    if (shape === "stall_at_shooter") h.server.stop();
    else if (shape === "death_during_evade") h.server.answer(() => h.bot.emit("death"));
    else if (shape !== "no_outcome") h.server.answer(() => evadeOutcome(h, shape, hooks));
  } else if (command.startsWith("/kill @e[tag=a3j_")) {
    if (shape === "stall_at_clearance") h.server.stop();
    else {
      if (shape === "died_after_clearance") h.server.answer(() => h.bot.emit("death"));
      // The held navigate settles when the threat is cleared, unless the shape keeps it pending.
      if (shape !== "held_never_settles") hooks.settleHeld(heldResult(shape));
    }
  }
}

/** Drive the scene's driver on a fake bot at one server rate and arena lane; the claim and outcome are the receipts the real host would send. */
async function drive(rate: number, shape: Shape, lane = 0) {
  const scenario = await loadScenario(SCENE);
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, position: new Vec3(0.5, -63, 0.5), health: 7, food: 20, groundY: null,
    server: { ticksPerSecond: rate } });
  using _timers = clock.install();
  const commands: string[] = [];
  const navigateAt: [number, number][] = [];
  const navigateArgs: NavigateArgs[] = [];
  let observer: ((receipt: SurvivalReceipt) => void) | undefined;
  let unsubscribes = 0;
  let query = "";
  let navigations = 0;
  let resolveHeld: ((result: ScenarioCall) => void) | undefined;
  const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
  const say = (reply: string) => h.bot.emit("messagestr", reply, "system", new ChatMessage("reply"));
  const hooks: Hooks = { emit: receipt => observer?.(receipt), settleHeld: result => resolveHeld?.(result) };
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/execute store success storage mine_ai:driver ")) query = command.slice(command.indexOf(" int 1 ") + " int 1 ".length);
    if (command.startsWith("/effect give @s minecraft:hunger")) h.server.answer(() => { h.bot.food = 6; h.bot.emit("health"); });
    serverAnswers(h, shape, command, hooks);
    if (!command.startsWith("/tellraw @s ")) return;
    const message = JSON.parse(command.slice("/tellraw @s ".length));
    const head = Array.isArray(message) ? message[0] : message;
    const text = String(head.text);
    // The resume probe: a matched flag (0 or 1), the server tick, the position; next_not_arrived answers 0.
    if (text.startsWith("resume_probe_")) {
      const flag = shape === "next_not_arrived" ? "0" : "1";
      h.server.answer(() => say(`${text}${flag} 1 [0, -60, 0]`));
      return;
    }
    if (!text.startsWith("ack:")) return;
    const reply = `${text}${FALSE_QUERY[shape] !== undefined && query.startsWith(FALSE_QUERY[shape]) ? "0" : "1"}`;
    h.server.answer(() => say(reply));
  };
  const call = async (action: string, args?: unknown): Promise<ScenarioCall> => {
    if (action === "navigate") {
      navigations++;
      const target = args as NavigateArgs;
      navigateAt.push([target.x, target.z]);
      navigateArgs.push(target);
      // The first navigate is the held request: it settles when the threat is cleared, or when the driver cancels it.
      if (navigations === 1) return new Promise<ScenarioCall>(resolve => { resolveHeld = resolve; });
      return settle(shape === "next_failed" ? "failed" : "succeeded");
    }
    if (action === "cancel_foreground_action") {
      resolveHeld?.(settle("cancelled"));
      return settle("succeeded");
    }
    throw new Error(`unexpected call ${action} ${JSON.stringify(args)}`);
  };
  const base = scenarioTestContext({ bot: h.bot, arena: arenaFrame({ x: 0, z: lane }), scenario, call });
  const context = shape === "no_observer" ? base : { ...base, onSurvivalReceipt: (callback: (receipt: SurvivalReceipt) => void) => {
    observer = callback;
    return () => { unsubscribes++; observer = undefined; };
  } };
  const added = listenersAddedSince(h.bot);
  const settled = await clock.settle(run(context), (scenario.goal.timeout ?? 120) * 1000 * 20 / rate, 1000)
    .then(value => ({ value }), (error: unknown) => ({ error }));
  // A timer the driver left behind, or a command sent after it returned, would fire here.
  const pending = clock.pendingGlobalTimers(); const sent = commands.length;
  await clock.advance(61_000, 1000);
  const after = { pendingChanged: clock.pendingGlobalTimers() !== pending, sentLater: commands.length - sent };
  return { settled, commands, unsubscribes, addedDeath: added("death"), addedMessage: added("messagestr"), after, navigations, navigateAt, navigateArgs };
}

/** The driver left nothing behind: no death or messagestr listener, no command after it returned, no timer pending. */
function assertClean(d: { addedDeath: number; addedMessage: number; after: { sentLater: number; pendingChanged: boolean } }) {
  assert.equal(d.addedDeath, 0, "the driver left a death listener on the bot");
  assert.equal(d.addedMessage, 0, "the driver left a messagestr listener on the bot");
  assert.equal(d.after.sentLater, 0, "the driver sent a command after it returned");
  assert.equal(d.after.pendingChanged, false, "the driver left a timer pending");
}

for (const rate of [20, 10]) {
  for (const shape of FAILURE_SHAPES) {
    // The observer check sends no command at any rate: it runs once, at 20 tps.
    if (rate === 10 && shape === "no_observer") continue;
    test(`joined ranged cover driver ends the ${shape} shape with its own message at ${rate} tps`, async () => {
      const result = await drive(rate, shape);
      assert.ok("error" in result.settled, "the driver passed a shape it must reject");
      assert.match(String(result.settled.error), FAILURES[shape]);
      assertClean(result);
      if (shape === "no_observer") {
        assert.equal(result.commands.length, 0, "the driver sent commands before its observer check");
        assert.equal(result.unsubscribes, 0);
        return;
      }
      assert.equal(result.unsubscribes, 1, "the receipt observer was not stopped exactly once");
    });
  }

  test(`joined ranged cover driver hands the held navigate to the hide and arrives with a distinct navigate at ${rate} tps`, async () => {
    const result = await drive(rate, "pass");
    if ("error" in result.settled) throw result.settled.error;
    const value = result.settled.value as { status: string; detail: string };
    assert.equal(value.status, "succeeded");
    const detail = JSON.parse(value.detail) as { result: string; held: string; arrival: boolean };
    assert.equal(detail.result, "reconsidered", "the evade outcome is not reconsidered");
    assert.equal(detail.held, "cancelled", "the held navigate was not returned");
    assert.equal(detail.arrival, true, "the distinct navigate did not arrive");
    const { commands, navigateArgs } = result;
    assert.deepEqual(navigateArgs.map(args => args.dig), [false, true], "the held navigate digs, or the distinct navigate does not");
    assert.ok(commands.some(command => command.startsWith("/effect give @s minecraft:hunger")), "the hunger was not drained");
    assert.ok(commands.some(command => command.startsWith("/summon minecraft:skeleton")), "the shooter was not summoned");
    assert.equal(result.unsubscribes, 1, "the receipt observer was not stopped exactly once");
    assertClean(result);
  });

  test(`joined ranged cover driver keeps the zombie and both navigates on its arena lane at ${rate} tps`, async () => {
    const { settled, commands, navigateAt } = await drive(rate, "pass", 512);
    if ("error" in settled) throw settled.error;
    assert.ok(commands.some(command => command.startsWith("/summon minecraft:zombie -6.5 -60 512.5 ")), "the zombie was not summoned on the lane");
    assert.deepEqual(navigateAt, [[55, 512], [0, 512]], "a navigate left the lane");
  });
}
