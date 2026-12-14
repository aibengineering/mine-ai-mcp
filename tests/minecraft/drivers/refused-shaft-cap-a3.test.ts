// Run the refused-shaft-cap driver on the fake bot: each failing check ends with its own message, the pass path arrives, at 20 and 10 tps.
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
import { run } from "./refused-shaft-cap-a3.ts";

const SCENE = "tests/minecraft/scenarios/combat/refused-shaft-cap-a3.yaml";
const CAP = { x: 0, y: -61, z: 0 };
const FINAL = { x: 0, y: -63, z: 0 };
const BOTTOM = { x: 0, y: -64, z: 0 };
/** A lane other than the scene's own origin: every coordinate the driver reads moves with it. */
const LANE = { x: 64, z: 1536 };
const CLAIM = { source: "hostile_reflex", kind: "claim" } as unknown as SurvivalReceipt;

type Cell = { readonly x: number; readonly y: number; readonly z: number };
const cellText = (cell: Cell) => `${cell.x} ${cell.y} ${cell.z}`;

/** `pass` is the flow the driver must complete; the others each break one check, with the message that check ends on. */
type Shape = "pass" | "no_observer" | "not_capped" | "no_refusal" | "wrong_cell" | "cap_missing" | "floor_filled" | "bottom_dug"
  | "restore_unconfirmed" | "clearance_unconfirmed" | "no_arrival" | "navigate_failed" | "final_never_opened" | "body_left_shaft"
  | "stall_at_claim" | "stall_after_adventure" | "death_at_summon" | "death_after_adventure";
const FAILURES: Record<Exclude<Shape, "pass">, RegExp> = {
  no_observer: /survival receipt observer missing/u,
  not_capped: /shelter not capped/u,
  no_refusal: /first cap refusal missing/u,
  wrong_cell: /first refusal is not the cap cell/u,
  cap_missing: /cap is not server-confirmed/u,
  floor_filled: /shaft floor cell is not air/u,
  bottom_dug: /cell below the shaft was dug/u,
  restore_unconfirmed: /Survival restoration unconfirmed/u,
  clearance_unconfirmed: /threat clearance not confirmed/u,
  no_arrival: /next navigation did not arrive alive/u,
  navigate_failed: /next navigation failed/u,
  final_never_opened: /final shaft cell never opened/u,
  body_left_shaft: /body left its shaft/u,
  stall_at_claim: /stalled/u,
  stall_after_adventure: /stalled/u,
  // The driver checks the death before the shooter, so a death during the summon ends on that check.
  death_at_summon: /actor died before the shooter was observed/u,
  death_after_adventure: /actor died while the cap was refused/u,
};
/** The server's answer to each driver query that a shape makes false (cells in world coordinates); every other query is answered true. */
function falseQueries(cap: Cell, final: Cell, bottom: Cell): Partial<Record<Shape, string>> {
  return {
    cap_missing: `unless block ${cellText(cap)} air`,
    floor_filled: `if block ${cellText(final)} air`,
    bottom_dug: `unless block ${cellText(bottom)} air`,
    restore_unconfirmed: "if entity @s[gamemode=survival]",
    clearance_unconfirmed: "unless entity @e[tag=a3s_",
  };
}

/** The hide outcome the server-side refusal leaves: capped (unless the shape says otherwise), with the refusal at the cap cell. */
function outcomeOf(shape: Shape, cap: Cell): SurvivalReceipt {
  const cell = shape === "wrong_cell" ? { ...cap, x: cap.x + 1 } : cap;
  const refusal = { cell, reason: "Server processed placement, but block at 0 -61 0 is still air" };
  const hide = { enclosed: false, capped: shape !== "not_capped", dug: 3, ...(shape === "no_refusal" ? {} : { firstPlacementRefusal: refusal }) };
  return { source: "hostile_reflex", kind: "outcome", evidence: { hide } } as unknown as SurvivalReceipt;
}

/** Drive the scene's driver on a fake bot at one server rate and arena lane; the claim and outcome are the receipts the real host would send. */
async function drive(rate: number, shape: Shape, lane: { x: number; z: number } = { x: 0, z: 0 }) {
  const scenario = await loadScenario(SCENE);
  const clock = createFakeClock({ mode: "mocked" });
  const arena = arenaFrame(lane);
  const toWorld = (cell: Cell): Cell => { const [x, y, z] = arena.world([cell.x, cell.y, cell.z]); return { x, y, z }; };
  const cap = toWorld(CAP);
  const final = toWorld(FINAL);
  const bottom = toWorld(BOTTOM);
  const falseQuery = falseQueries(cap, final, bottom);
  const feetY = shape === "final_never_opened" ? -62 : -63;
  const h = createFakeBot({ clock, position: new Vec3(...arena.world([0.5, feetY, 0.5])), health: 4,
    groundY: shape === "final_never_opened" ? -63 : null, server: { ticksPerSecond: rate } });
  using _timers = clock.install();
  h.entities.spawn({ name: "skeleton", position: new Vec3(...arena.world([9.5, -60, 0.5])), equipment: [{ name: "bow" }] });
  const commands: string[] = [];
  let observer: ((receipt: SurvivalReceipt) => void) | undefined;
  let unsubscribes = 0;
  let query = "";
  const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/execute store success storage mine_ai:driver ")) query = command.slice(command.indexOf(" int 1 ") + " int 1 ".length);
    if (command.startsWith("/summon minecraft:skeleton")) {
      observer?.(CLAIM);
      if (shape === "death_at_summon") h.bot.emit("death");
      if (shape === "stall_at_claim") { h.server.stop(); return; }
    }
    if (command === "/gamemode adventure @s") {
      if (shape === "death_after_adventure") h.bot.emit("death");
      if (shape === "stall_after_adventure") { h.server.stop(); return; }
    }
    // The outcome arrives when Survival is restored, as the hide's recovery hold ends in the real scene.
    if (command === "/gamemode survival @s") {
      if (shape === "body_left_shaft") h.bot.entity.position.set(...arena.world([5.5, -63, 5.5]));
      observer?.(outcomeOf(shape, cap));
    }
    if (!command.startsWith("/tellraw @s ")) return;
    const message = JSON.parse(command.slice("/tellraw @s ".length));
    const head = Array.isArray(message) ? message[0] : message;
    const text = String(head.text);
    const failing = falseQuery[shape];
    let reply: string;
    if (text.startsWith("ack:")) reply = `${text}${failing !== undefined && query.startsWith(failing) ? "0" : "1"}`;
    else if (text.startsWith("resume_probe_")) reply = `${text}${shape === "no_arrival" ? "0" : "1"} 1 [${arena.world([6.5, -60, 6.5]).join(", ")}]`;
    else return;
    h.server.answer(() => h.bot.emit("messagestr", reply, "system", new ChatMessage("reply")));
  };
  const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } }) as ScenarioCall;
  const navigateArgs: Record<string, unknown>[] = [];
  const call = async (action: string, input: Record<string, unknown>): Promise<ScenarioCall> => {
    if (action === "view_status") return { ...result(action), survivalPolicy: { revision: "r7", effective: { combat: { hide: "when_exposed" } } } } as unknown as ScenarioCall;
    if (action === "navigate") {
      navigateArgs.push(input);
      return { ...result(action), result: { status: shape === "navigate_failed" ? "failed" : "succeeded" } } as ScenarioCall;
    }
    if (action === "set_survival_policy") return result(action);
    throw new Error(`unexpected call ${action}`);
  };
  const base = scenarioTestContext({ bot: h.bot, arena, scenario, call });
  const context = shape === "no_observer" ? base : { ...base, onSurvivalReceipt: (callback: (receipt: SurvivalReceipt) => void) => {
    observer = callback;
    return () => { unsubscribes++; observer = undefined; };
  } };
  const added = listenersAddedSince(h.bot);
  const settled = await clock.settle(run(context), (scenario.goal.timeout ?? 120) * 1000 * 20 / rate, 1000)
    .then(value => ({ value }), (error: unknown) => ({ error }));
  // A timer the driver left behind, or a command sent after it returned, would fire here.
  const pending = clock.pendingGlobalTimers();
  const sent = commands.length;
  await clock.advance(61_000, 1000);
  const after = { pendingChanged: clock.pendingGlobalTimers() !== pending, sentLater: commands.length - sent };
  return { settled, commands, navigateArgs, unsubscribes, addedDeath: added("death"), addedMessage: added("messagestr"), after };
}

for (const rate of [20, 10]) {
  for (const shape of ["no_observer", "not_capped", "no_refusal", "wrong_cell", "cap_missing", "floor_filled", "bottom_dug",
    "restore_unconfirmed", "clearance_unconfirmed", "no_arrival", "navigate_failed", "final_never_opened", "body_left_shaft",
    "stall_at_claim", "stall_after_adventure", "death_at_summon", "death_after_adventure"] as const) {
    test(`refused shaft cap driver ends the ${shape} shape with its own message at ${rate} tps`, async () => {
      const { settled, commands, unsubscribes, addedDeath, addedMessage, after } = await drive(rate, shape);
      assert.ok("error" in settled, "the driver passed a shape it must reject");
      assert.match(String(settled.error), FAILURES[shape]);
      assert.equal(addedDeath, 0, "the driver left a death listener on the bot");
      assert.equal(addedMessage, 0, "the driver left a messagestr listener on the bot");
      assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
      assert.equal(after.pendingChanged, false, "the driver left a timer pending");
      if (shape === "no_observer") {
        assert.equal(commands.length, 0, "the driver sent commands before its observer check");
        assert.equal(unsubscribes, 0);
        return;
      }
      assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
      assert.ok(commands.some(command => command.startsWith("/kill @e[tag=a3s_")), "the shooter was not cleared");
      // Survival is restored after Adventure on every shape that reached Adventure.
      const adventure = commands.indexOf("/gamemode adventure @s");
      if (adventure >= 0) assert.ok(commands.indexOf("/gamemode survival @s") > adventure, "Survival was not restored after Adventure");
    });
  }

  test(`refused shaft cap driver places the cap again from the shaft and arrives at ${rate} tps`, async () => {
    const { settled, commands, unsubscribes, addedDeath, addedMessage, after } = await drive(rate, "pass");
    if ("error" in settled) throw settled.error;
    const value = settled.value as { status: string; detail: string };
    assert.equal(value.status, "succeeded");
    const detail = JSON.parse(value.detail) as { refusal: { cell: typeof CAP }; arrival: boolean };
    assert.deepEqual(detail.refusal.cell, CAP, "the first refusal is not the cap cell");
    assert.equal(detail.arrival, true, "the next navigation did not arrive");
    const adventure = commands.indexOf("/gamemode adventure @s");
    const survival = commands.indexOf("/gamemode survival @s");
    assert.ok(adventure >= 0 && survival >= 0 && adventure < survival, "Adventure was not sent before Survival was restored");
    assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
    assert.equal(addedDeath, 0, "the driver left a death listener on the bot");
    assert.equal(addedMessage, 0, "the driver left a messagestr listener on the bot");
    assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
    assert.equal(after.pendingChanged, false, "the driver left a timer pending");
  });

  test(`refused shaft cap driver keeps its summon, shaft queries and next navigate on its arena lane at ${rate} tps`, async () => {
    const { settled, commands, navigateArgs } = await drive(rate, "pass", LANE);
    if ("error" in settled) throw settled.error;
    const detail = JSON.parse((settled.value as { detail: string }).detail) as { refusal: { cell: Cell } };
    assert.deepEqual(detail.refusal.cell, { x: 64, y: -61, z: 1536 }, "the first refusal is not the framed cap cell");
    assert.ok(commands.some(command => command.startsWith("/summon minecraft:skeleton 73.5 -60 1536.5 ")), "the shooter was not summoned on the lane");
    for (const query of ["unless block 64 -61 1536 air", "if block 64 -63 1536 air", "unless block 64 -64 1536 air"]) {
      assert.ok(commands.some(command => command.includes(` int 1 ${query}`)), `no lane query: ${query}`);
    }
    assert.deepEqual(navigateArgs.map(args => [args.x, args.y, args.z]), [[70, -60, 1542]], "the next navigate left the lane");
    assert.ok(commands.some(command => command.includes("if entity @s[x=70,y=-60,z=1542,distance=..2] run time query gametime")),
      "the arrival probe left the lane");
  });
}
