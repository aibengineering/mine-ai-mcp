// Run the spent-ranged-flight driver on the fake bot, both arms at 20 and 10 tps: the pass path arrives, each failing check
// ends with its own result, and the observer, listeners and timers are released. The judge functions are read on literal receipts.
import assert from "node:assert/strict";
import test from "node:test";
import { loadScenario } from "mine-labs";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { listenersAddedSince } from "../../../src/test-support/fake-bot/listener-counts.ts";
import { protectionShell } from "../../../src/survival/positioning/combat/planner.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioCall } from "../scenario.ts";
import { chainProof, claimsOf, run } from "./spent-ranged-flight-a3.ts";

type Arm = "cover" | "fallback";
const SCENE = (arm: Arm) => `tests/minecraft/scenarios/combat/spent-ranged-flight-a3-${arm}.yaml`;
const FIRST = "[HOSTILE_CONTACT] evade response for skeleton#7 at 8,-60,0 (8.2 blocks) (hurt: health is below the engagement minimum).";
const SECOND = "[HOSTILE_CONTACT] evade response for skeleton#7 at -41,-60,0 (14.9 blocks) (second_flight: the first flight ran out of time; one more before contact defence).";
const COVER = "[HOSTILE_CONTACT] hide response for skeleton#7 at -32,-60,0 (14.9 blocks) (cover: no recovery source, closing in against a shooter).";

const receipt = (kind: string, evidence: unknown): SurvivalReceipt => ({ source: "hostile_reflex", kind, evidence }) as unknown as SurvivalReceipt;
const decision = (response: string, reason: string) => receipt("decision", { decision: { kind: "respond", response, reason } });
const claim = (response: string) => receipt("claim", { response });
const flightEnd = (endedBy: string, clockEnd?: string) => receipt("outcome", { outcome: { response: "evade", outcome: "capability_limit",
  physical: { response: "evade", result: { kind: "exhausted", endedBy, ...(clockEnd ? { clockEnd } : {}) } } } });
const standDown = receipt("decision", { decision: { kind: "stand_down", candidates: [] } });
/** Receipts in order; the body moves to a new cell at every outcome (a flight that really went from A to B). */
const events = (...receipts: SurvivalReceipt[]) => {
  let cell = 0;
  return receipts.map((value, index) => ({ ordinal: index + 1, receipt: value, age: index, cell: `c${value.kind === "outcome" ? ++cell : cell}` }));
};

test("the fallback chain is green on a spent first and second flight and a stand-down, red on any missing link", () => {
  const first = [decision("evade", FIRST), claim("evade"), flightEnd("clock", "ticks")];
  const second = [decision("evade", SECOND), claim("evade"), flightEnd("clock", "ticks")];
  assert.equal(chainProof(events(...first, ...second, standDown), "fallback"), "green");
  assert.equal(chainProof(events(...first, ...second, decision("evade", FIRST)), "fallback"), "red", "a third flight at once");
  assert.equal(chainProof(events(...first, ...second), "fallback"), "red", "no decision after the second flight");
  assert.equal(chainProof(events(...first, standDown), "fallback"), "red", "no second flight");
  assert.equal(chainProof(events(decision("evade", FIRST), claim("evade"), flightEnd("clock", "wall"), ...second, standDown), "fallback"), "red", "a wall backstop is no spent flight");
  assert.equal(chainProof(events(decision("evade", FIRST), claim("evade"), receipt("outcome", { outcome: { response: "evade", outcome: "safe_separation",
    physical: { response: "evade", result: { kind: "separated" } } } }), ...second, standDown), "fallback"), "red", "a separated first flight");
  assert.equal(chainProof(events(...first, decision("evade", "[HOSTILE_CONTACT] evade (hurt)"), claim("evade"), flightEnd("clock", "ticks"), standDown), "fallback"), "red", "a repeated first flight is no second flight");
});

/** Receipts with the cell the body stood in when each arrived: the answered scope is keyed by that cell. */
const located = (...rows: readonly (readonly [string, SurvivalReceipt])[]) =>
  rows.map(([cell, value], index) => ({ ordinal: index + 1, receipt: value, age: index, cell }));

test("a flight in another cell is that cell's first flight; a flight in the cell where a second flight settled is a third", () => {
  const first = [["A", decision("evade", FIRST)], ["A", claim("evade")], ["B", flightEnd("clock", "ticks")]] as const;
  const second = [["B", decision("evade", SECOND)], ["B", claim("evade")], ["C", flightEnd("clock", "ticks")]] as const;
  // The second flight settled in C and the body coasted into D: D's own first flight, its second flight, then the stand-down.
  const fresh = [["D", decision("evade", FIRST)], ["D", claim("evade")], ["E", flightEnd("clock", "ticks")],
    ["E", decision("evade", SECOND)], ["E", claim("evade")], ["F", flightEnd("clock", "ticks")], ["F", standDown]] as const;
  assert.equal(chainProof(located(...first, ...second, ...fresh), "fallback"), "green");
  assert.equal(chainProof(located(...first, ...second, ...fresh.slice(0, 3)), "fallback"), "red", "no stand-down yet: no witness");
  // The first flight coasted into D before the next decision: D's own first flight, its second flight and the stand-down.
  assert.equal(chainProof(located(...first, ...fresh), "fallback"), "green");
  assert.equal(chainProof(located(...first, ...fresh.slice(0, 3)), "fallback"), "red", "a spent first flight only");
  // The same fresh flight claimed in C, the cell where the second flight settled: a third flight even with a stand-down after.
  const third = fresh.map(([cell, value]) => [cell === "D" ? "C" : cell, value] as const);
  assert.equal(chainProof(located(...first, ...second, ...third), "fallback"), "red");
  // A second-flight claim right after a spent second flight is a third flight in any cell.
  const again = [["D", decision("evade", SECOND)], ["D", claim("evade")], ["E", flightEnd("clock", "ticks")], ["E", standDown]] as const;
  assert.equal(chainProof(located(...first, ...second, ...again), "fallback"), "red", "a second flight after a spent second flight");
  // A flight that ends in the cell it started in went nowhere: it is no spent flight (the plan's real A to B movement).
  const still = [["A", decision("evade", SECOND)], ["A", claim("evade")], ["A", flightEnd("clock", "ticks")], ["A", standDown]] as const;
  assert.equal(chainProof(located(...first, ...still), "fallback"), "red", "a second flight with no movement");
});

test("the cover chain needs the cover hide after the spent flight and a closed shell", () => {
  const spent = [decision("evade", FIRST), claim("evade"), flightEnd("route_completed")];
  assert.equal(chainProof(events(...spent, decision("hide", COVER), claim("hide")), "cover", true), "green");
  assert.equal(chainProof(events(...spent, decision("hide", COVER), claim("hide")), "cover", false), "red", "no shell");
  assert.equal(chainProof(events(...spent, decision("hide", COVER.replace("(cover:", "(cornered:")), claim("hide")), "cover", true), "red", "a cornered hide is not the cover");
  assert.equal(chainProof(events(...spent, decision("evade", SECOND), claim("evade")), "cover", true), "red", "a second flight in the cover arm");
  assert.equal(chainProof(events(decision("hide", COVER), claim("hide")), "cover", true), "red", "a hide with no first flight");
});

test("a claim takes its response from the claim receipt and its reason from the decision before it", () => {
  assert.deepEqual(claimsOf(events(decision("evade", FIRST), claim("evade"), flightEnd("clock", "ticks"), decision("hide", COVER), claim("hide"))),
    [{ response: "evade", reason: FIRST }, { response: "hide", reason: COVER }]);
});

/** `pass` is the flow the driver must complete; the others each break one check, with the proof or message that ends on. */
type Shape = "pass" | "never_claimed" | "no_second_flight" | "no_shell" | "shell_not_on_server" | "busy_forever" | "successor_hangs" | "cancel_rejects" | "death" | "no_observer" | "stall";

/** Settle the driver's run, then let a minute pass: what it left pending or sent after it returned. */
async function settleAndWatch(clock: ReturnType<typeof createFakeClock>, running: Promise<unknown>, ms: number, commands: readonly string[]) {
  const settled = await clock.settle(running, ms, 1000).then(value => ({ value }), (error: unknown) => ({ error }));
  const pending = clock.pendingGlobalTimers();
  const sent = commands.length;
  await clock.advance(61_000, 1000);
  return { settled, after: { pendingChanged: clock.pendingGlobalTimers() !== pending, sentLater: commands.length - sent } };
}

/** Drive one arm's driver on a fake bot at one server rate, with the receipts the real host would send. */
async function drive(arm: Arm, rate: number, shape: Shape, offset = { x: 0, z: 0 }) {
  const scenario = await loadScenario(SCENE(arm));
  const clock = createFakeClock({ mode: "mocked" });
  const arena = arenaFrame(offset);
  const h = createFakeBot({ clock, position: new Vec3(0.5 + offset.x, -60, 0.5 + offset.z), health: arm === "cover" ? 14 : 4, food: 4,
    groundY: -61, server: { ticksPerSecond: rate } });
  using _timers = clock.install();
  const commands: string[] = [];
  let observer: ((value: SurvivalReceipt) => void) | undefined;
  let unsubscribes = 0;
  let busyAnswers = 0;
  let cancels = 0;
  let lastQuery = "";
  const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
  const send = (...receipts: SurvivalReceipt[]) => { for (const value of receipts) observer?.(value); };
  const closeShell = () => {
    const feet = h.bot.entity.position.floored();
    for (const cell of protectionShell(feet, [feet])) h.world.setCell(cell, "stone");
  };
  // Each flight carries the body one block west: its outcome arrives in another cell than its claim.
  const flight = (...started: SurvivalReceipt[]) => { send(...started); h.bot.entity.position.translate(-1, 0, 0); send(flightEnd("clock", "ticks")); };
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/execute store success")) lastQuery = command;
    if (command.startsWith("/summon minecraft:skeleton") && shape !== "never_claimed") {
      flight(decision("evade", FIRST), claim("evade"));
      if (shape === "death") h.bot.emit("death");
      if (arm === "cover") {
        // The fixture's damage lands after the first claim; the cover hide follows the spent flight.
        send(decision("hide", COVER), claim("hide"));
        if (shape !== "no_shell") closeShell();
      } else if (shape !== "no_second_flight") { flight(decision("evade", SECOND), claim("evade")); send(standDown); }
    }
    if (shape === "stall" && command.startsWith("/summon")) { h.server.stop(); return; }
    if (!command.startsWith("/tellraw @s ")) return;
    const message = JSON.parse(command.slice("/tellraw @s ".length));
    const text = String((Array.isArray(message) ? message[0] : message).text);
    if (!text.startsWith("ack:")) return;
    // The server holds no block where the client sees the shell: the shell query reads 0.
    const answer = shape === "shell_not_on_server" && lastQuery.includes("unless block") ? 0 : 1;
    h.server.answer(() => h.bot.emit("messagestr", `${text}${answer}`, "system", new ChatMessage("reply")));
  };
  const result = (action: string): ScenarioCall => ({ action, durationMs: 0, summary: action, result: { status: "succeeded" } }) as ScenarioCall;
  const navigated: number[][] = [];
  let endForeground: ((value: ScenarioCall) => void) | undefined;
  const call = async (action: string, input?: unknown): Promise<ScenarioCall> => {
    if (action === "view_status") return { ...result(action), survivalPolicy: { revision: "r7", effective: { combat: { hide: arm === "cover" ? "when_exposed" : "never" } } } } as unknown as ScenarioCall;
    if (action === "set_survival_policy") return result(action);
    if (action === "cancel_foreground_action") {
      cancels++;
      if (shape === "cancel_rejects") throw new Error("cancel refused");
      endForeground?.({ ...result("navigate"), result: { kind: "runtime_failure", status: "cancelled", error: "cancelled" } } as ScenarioCall);
      return result(action);
    }
    if (action === "navigate") {
      const target = input as { x: number; y: number; z: number };
      navigated.push([target.x, target.y, target.z]);
      // The first navigate is the foreground walk, left running until cancelled; a successor arrives (or stays busy).
      if (navigated.length === 1) {
        h.bot.entity.position.translate(-1, 0, 0);
        return new Promise<ScenarioCall>(done => { endForeground = done; });
      }
      if (shape === "successor_hangs") return new Promise<ScenarioCall>(done => { endForeground = done; });
      if (shape === "busy_forever") { busyAnswers++; return { ...result(action), summary: "navigate failed in 0 ms; runtime failure: [ACTION_BUSY] hostile_reflex has been running", result: { status: "failed" } } as ScenarioCall; }
      h.bot.entity.position.set(target.x + 0.5, target.y, target.z + 0.5);
      return result(action);
    }
    throw new Error(`unexpected call ${action}`);
  };
  const base = scenarioTestContext({ bot: h.bot, arena, scenario, call });
  const context = shape === "no_observer" ? base : { ...base, onSurvivalReceipt: (callback: (value: SurvivalReceipt) => void) => {
    observer = callback;
    return () => { unsubscribes++; observer = undefined; };
  } };
  const added = listenersAddedSince(h.bot);
  const { settled, after } = await settleAndWatch(clock, run(context), (scenario.goal.timeout ?? 120) * 1000 * 20 / rate, commands);
  return { settled, commands, navigated, busyAnswers, cancels, unsubscribes, addedDeath: added("death"), addedMessage: added("messagestr"), after };
}

const BROKEN: readonly { shape: Shape; arms: readonly Arm[]; proof?: string; error?: RegExp; cancelled?: number }[] = [
  { shape: "never_claimed", arms: ["cover", "fallback"], proof: "red" },
  { shape: "no_second_flight", arms: ["fallback"], proof: "red" },
  { shape: "no_shell", arms: ["cover"], proof: "red" },
  { shape: "shell_not_on_server", arms: ["cover"], proof: "red" },
  { shape: "successor_hangs", arms: ["cover", "fallback"], proof: "green", cancelled: 2 },
  { shape: "cancel_rejects", arms: ["cover", "fallback"], error: /cancel refused/u },
  { shape: "death", arms: ["cover"], proof: "died" },
  { shape: "no_observer", arms: ["cover"], error: /receipt observation required/u },
  { shape: "stall", arms: ["cover"], error: /stalled/u },
];

for (const rate of [20, 10]) {
  for (const arm of ["cover", "fallback"] as const) {
    test(`spent ranged flight driver passes the ${arm} arm and arrives after the threat clears at ${rate} tps`, async () => {
      const { settled, commands, navigated, unsubscribes, addedDeath, addedMessage, after } = await drive(arm, rate, "pass");
      if ("error" in settled) throw settled.error;
      const value = settled.value as { status: string; detail: string };
      const detail = JSON.parse(value.detail) as { proof: string; arrived: boolean; sealed: boolean };
      assert.equal(value.status, "succeeded", value.detail);
      assert.equal(detail.proof, "green");
      assert.equal(detail.arrived, true);
      assert.equal(detail.sealed, arm === "cover");
      assert.equal(navigated.length, 2, "the foreground walk and one distinct successor");
      assert.ok(commands.some(command => command.startsWith("/kill @e[tag=spent_a3_")), "the shooter was not cleared");
      assert.ok(commands.some(command => command === "/effect clear @s"), "the resistance was not cleared");
      assert.equal(commands.some(command => command.startsWith("/damage @s")), arm === "cover", "the fixture damage belongs to the cover arm only");
      assert.equal(unsubscribes, 1, "the receipt observer was not stopped exactly once");
      assert.equal(addedDeath, 0, "the driver left a death listener on the bot");
      assert.equal(addedMessage, 0, "the driver left a messagestr listener on the bot");
      assert.equal(after.sentLater, 0, "the driver sent a command after it returned");
      assert.equal(after.pendingChanged, false, "the driver left a timer pending");
    });

    for (const { shape, proof, error, cancelled } of BROKEN.filter(broken => broken.arms.includes(arm))) {
      test(`spent ranged flight driver ends the ${arm} arm's ${shape} shape on its own check at ${rate} tps`, async () => {
        const run = await drive(arm, rate, shape);
        if (error) {
          assert.ok("error" in run.settled, "the driver passed a shape it must reject");
          assert.match(String(run.settled.error), error);
        } else {
          if ("error" in run.settled) throw run.settled.error;
          const value = run.settled.value as { status: string; detail: string };
          assert.equal(value.status, "failed");
          assert.equal((JSON.parse(value.detail) as { proof: string }).proof, proof);
          if (cancelled) assert.equal(run.cancels, cancelled, "a successor still running at its bound was not cancelled");
        }
        assert.equal(run.addedDeath, 0, "the driver left a death listener on the bot");
        assert.equal(run.addedMessage, 0, "the driver left a messagestr listener on the bot");
        assert.equal(run.after.sentLater, 0, "the driver sent a command after it returned");
        assert.equal(run.after.pendingChanged, false, "the driver left a timer pending");
        if (shape === "no_observer") assert.equal(run.commands.some(command => command.startsWith("/summon")), false, "the shooter was summoned with no observer");
        else assert.equal(run.unsubscribes, 1, "the receipt observer was not stopped exactly once");
      });
    }
  }

  test(`spent ranged flight driver waits out a busy body, then judges the successor at ${rate} tps`, async () => {
    const run = await drive("cover", rate, "busy_forever");
    if ("error" in run.settled) throw run.settled.error;
    const value = run.settled.value as { status: string; detail: string };
    const detail = JSON.parse(value.detail) as { arrived: boolean; busyTicks: number };
    assert.equal(value.status, "failed");
    assert.equal(detail.arrived, false);
    assert.ok(run.busyAnswers > 1, "a busy successor was not tried again");
    assert.ok(detail.busyTicks >= 2400, `the busy wait ended after ${detail.busyTicks} ticks, before release_ticks`);
  });

  test(`spent ranged flight driver frames the shooter by the lane offset and steps the successor from where the actor stands at ${rate} tps`, async () => {
    const run = await drive("fallback", rate, "pass", { x: 64, z: 1536 });
    if ("error" in run.settled) throw run.settled.error;
    assert.equal((run.settled.value as { status: string }).status, "succeeded");
    // The foreground walk is framed once; the successor is a step from the actor's cell (the foreground walk and each flight carried it one block west).
    assert.deepEqual(run.navigated, [[24, -60, 1536], [51, -60, 1544]], "targets are not shifted by the lane offset once");
    assert.ok(run.commands.some(command => command.startsWith("/summon minecraft:skeleton 69.5 -60 1536.5")), "the shooter is not framed");
  });
}
