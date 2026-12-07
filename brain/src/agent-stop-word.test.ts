// A stop word acts in the poll that reads it, before the burst window and any model call (plan 2026-11-18-model-call-lanes
// Task 3, spec D3). The bot is Ayla; Vex is another bot, Alex a player.
import assert from "node:assert/strict";
import test from "node:test";
import { clockUntil } from "./agent/agent-fixtures.test.ts";
import { Agent, type AgentOptions } from "./agent.ts";
import { FIGHT_SKILL_NAMES, SKILL_NAMES, type SkillName } from "./actions.ts";
import { INSTANT_TYPING } from "./body.ts";
import type { BrainEvent } from "./brain-log.ts";
import { ConversationBudget } from "./conversation/controller.ts";
import { OtherAgents } from "./other-agents.ts";
import type { Persona } from "./persona.ts";
import { SpeakerBudget } from "./speaker-budget.ts";
import { FakeRuntime, scriptedMind, testPersona } from "./testing.ts";
import { createFakeClock, type FakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";

type Context = { after(fn: () => Promise<void>): void };

/** The reply the chat tier gives to a stop line it reads, and to a line that is nobody's. */
const STOP_REPLY = { spoken_to: ["Ayla"], say: "Stopped.", route: "stop", request: "" };
const IGNORE_REPLY = { spoken_to: [], say: "", route: "ignore", request: "" };
const LONG_STEP = { step: { skill: "collect_block", block: "oak_log", count: 4 } };

const say = (username: string, message: string, addressed = true) => ({ username, channel: "chat" as const, message, addressed });
const whisper = (username: string, message: string) => ({ username, channel: "whisper" as const, message, addressed: false });

/**
 * A running Ayla with the stop word "stop" and the burst window of a real persona (1.5 s), over a runtime whose collect takes ever.
 * The agent runs on `clock`, which the test installed (`clockTest`) and moves (`clock.advance`, `until`).
 */
function stopAgent(t: Context, clock: FakeClock, persona: Partial<Persona> = {}, options: Partial<AgentOptions> = {}, settings: Partial<Persona["settings"]> = {}) {
  const runtime = new FakeRuntime();
  runtime.durations.collect_block = 100_000;
  const events: BrainEvent[] = [];
  const logs: string[] = [];
  const tiers = scriptedMind();
  const agent = new Agent({
    persona: testPersona({ settings: { ...testPersona().settings, chatBurstMs: 1_500, ...settings }, ...persona }),
    runtime, mind: tiers.mind, otherAgents: new OtherAgents("Ayla", ["Vex"], null), log: (line) => logs.push(line), typing: INSTANT_TYPING, pollMs: 5,
    obeyRandom: () => 0, stopWords: ["stop"], knownNames: ["Alex"], journal: (event) => events.push(event), ...options,
  });
  const controller = new AbortController();
  const running = agent.run(controller.signal);
  t.after(async () => {
    controller.abort();
    await running;
  });
  /** Waits on the mocked clock until `condition` holds (the agent's poll and bursts run on it). */
  const until = (condition: () => boolean) => clockUntil(clock, condition);
  /** Hands `line` to the agent's `handle` and waits for it on the clock, which its own waits move. */
  const handle = (line: ReturnType<typeof say>) => clock.settle(agent.handle(line), 10_000);
  return { agent, runtime, events, logs, clock, until, handle, ...tiers };
}

/** Takes an order of `speaker` and waits until its step runs. */
async function takeOrder(built: ReturnType<typeof stopAgent>, speaker: string, request = "collect 4 oak_log"): Promise<void> {
  const steps = built.runtime.submitted.filter((call) => call.tool === "collect_block").length;
  built.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request });
  built.action.reply(LONG_STEP);
  await built.handle(say(speaker, `Ayla, ${request}`));
  await built.until(() => built.runtime.submitted.filter((call) => call.tool === "collect_block").length > steps);
}

/** A bot with an own goal running (the planner chose a long collect). */
async function withOwnGoal(t: Context, clock: FakeClock, options: Partial<AgentOptions> = {}, persona: Partial<Persona> = {}, settings: Partial<Persona["settings"]> = {}) {
  const built = stopAgent(t, clock, { goal: "build yourself a base", ...persona }, options, settings);
  built.planner.reply({ objective: "collect 16 oak_log" });
  built.action.reply(LONG_STEP);
  await built.until(() => built.runtime.submitted.some((call) => call.tool === "collect_block"));
  return built;
}

const stopEvents = (events: readonly BrainEvent[]) => events.filter((event) => event.kind === "stop");

/** A test on its own mocked clock: installed for the body (`using`), so it is gone before the test's cleanup runs. */
function clockTest(name: string, body: (t: Context, clock: FakeClock) => Promise<void>): void {
  test(name, async (t) => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    await body(t, clock);
  });
}

clockTest("a whispered stop word ends the speaker's order in the poll that reads it, before any chat call ends", async (t, clock) => {
  const built = stopAgent(t, clock);
  await takeOrder(built, "Steve");
  assert.match(built.agent.activity, /for Steve/u);
  const release = built.chat.hold(); // the chat call for the stop line, whenever it starts, stays open until released
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => built.runtime.cancelled.length === 1);
  assert.equal(built.agent.activity, "idle");
  assert.deepEqual(built.runtime.said, ["On it."], "the stop line's chat call has not ended: nothing it says was said");
  assert.deepEqual(stopEvents(built.events), [{ kind: "stop", speaker: "Steve", text: "stop", channel: "whisper" }]);
  release();
  await built.until(() => built.runtime.said.length === 2);
  assert.deepEqual(built.runtime.said, ["On it.", "Stopped."], "the chat tier still answers the line, in its own voice");
  const kinds = built.events.map((event) => event.kind).filter((kind) => kind === "stop" || kind === "chat");
  assert.deepEqual(kinds, ["chat", "stop", "chat"], "the order's own chat row, then the stop row before the chat row of the stop line");
});

clockTest("a stop word naming the bot ends the speaker's work and the bot's own goal, and keeps Alex's order", async (t, clock) => {
  const built = await withOwnGoal(t, clock);
  await takeOrder(built, "Alex", "collect 2 dirt");
  await takeOrder(built, "Steve", "collect 4 oak_log");
  assert.match(built.agent.activity, /for Steve/u);
  built.action.reply(LONG_STEP);
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(say("Steve", "Ayla, STOP!"));
  await built.until(() => !built.agent.activity.includes("for Steve"));
  assert.match(built.agent.activity, /for Alex/u, "Alex's order is on top again");
  assert.doesNotMatch(built.agent.activity, /your own goal/u, "the own goal under it ended too");
  assert.equal(stopEvents(built.events).length, 1);
});

clockTest("a public stop word naming nobody from a player with no order on the stack, and the bot's own line 'stop', change nothing", async (t, clock) => {
  const built = await withOwnGoal(t, clock);
  built.chat.reply(IGNORE_REPLY);
  built.runtime.inbox.push(say("Steve", "stop", false), say("Ayla", "stop", false), whisper("Ayla", "stop"));
  await built.clock.advance(300);
  assert.match(built.agent.activity, /your own goal/u);
  assert.equal(built.runtime.cancelled.length, 0);
  assert.deepEqual(stopEvents(built.events), []);
});

clockTest("a stop word naming another bot or player is not this bot's, even from a speaker with an order on it", async (t, clock) => {
  const built = stopAgent(t, clock);
  await takeOrder(built, "Steve");
  built.chat.reply(IGNORE_REPLY, IGNORE_REPLY);
  built.runtime.inbox.push(say("Steve", "Vex stop", false));
  built.runtime.inbox.push(say("Steve", "Alex, stop", false));
  await built.clock.advance(300);
  assert.match(built.agent.activity, /for Steve/u);
  assert.deepEqual(stopEvents(built.events), []);
});

clockTest("a public stop word naming nobody, just after the speaker named another bot, is not this bot's", async (t, clock) => {
  const built = stopAgent(t, clock);
  await takeOrder(built, "Steve");
  built.chat.reply(IGNORE_REPLY, IGNORE_REPLY);
  built.runtime.inbox.push(say("Steve", "Vex, come here", false));
  await built.until(() => built.chat.requests.length === 2); // the line to Vex was read: the agent noted whom it named
  built.runtime.inbox.push(say("Steve", "stop", false));
  await built.clock.advance(300);
  assert.match(built.agent.activity, /for Steve/u);
  assert.deepEqual(stopEvents(built.events), []);
});

clockTest("a public stop word right after a line to another bot, still waiting in the burst window, is not this bot's", async (t, clock) => {
  const built = stopAgent(t, clock);
  await takeOrder(built, "Steve");
  built.chat.reply(IGNORE_REPLY);
  built.runtime.inbox.push(say("Steve", "Vex, come here", false), say("Steve", "stop", false)); // one poll: the chat tier has read neither, only the inbox knows the first
  await built.clock.advance(300);
  assert.match(built.agent.activity, /for Steve/u);
  assert.deepEqual(stopEvents(built.events), []);
});

clockTest("a speaker outside listensTo stops nothing", async (t, clock) => {
  const built = await withOwnGoal(t, clock, {}, { listensTo: ["Steve"] });
  built.runtime.inbox.push(whisper("Mallory", "stop"));
  await built.clock.advance(300);
  assert.match(built.agent.activity, /your own goal/u);
  assert.deepEqual(stopEvents(built.events), []);
});

clockTest("another agent outside the bot's conversation stops nothing; inside it, it stops what that agent asked", async (t, clock) => {
  const built = await withOwnGoal(t, clock, { conversations: { budget: new ConversationBudget(2), modelFree: () => true } });
  built.runtime.inbox.push(say("Vex", "Ayla, stop"));
  await built.clock.advance(300);
  assert.match(built.agent.activity, /your own goal/u, "Vex is not a member of any conversation of hers");
  assert.deepEqual(stopEvents(built.events), []);
  built.chat.reply({ spoken_to: ["Ayla"], say: "Hi.", route: "talk", request: "" }, STOP_REPLY);
  await built.handle(say("Vex", "Ayla, got a minute?"));
  assert.notEqual(built.agent.conversation, null, "Vex is a member now");
  built.runtime.inbox.push(say("Vex", "Ayla, stop"));
  await built.until(() => !built.agent.activity.includes("your own goal"));
  assert.equal(built.agent.activity, "idle");
  assert.equal(stopEvents(built.events).length, 1);
});

clockTest("a stop word while idle rests the bot: the objective its goal tier chooses meanwhile is dropped and no goal starts in the rest time", async (t, clock) => {
  const built = stopAgent(t, clock, { goal: "build yourself a base" }, {}, { restAfterStopSeconds: 30 });
  const release = built.planner.hold();
  built.planner.reply({ objective: "collect 16 oak_log" });
  built.action.reply(LONG_STEP);
  await built.until(() => built.planner.requests.length === 1); // idle: the goal tier is thinking, nothing is on the stack
  assert.equal(built.agent.activity, "idle");
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => stopEvents(built.events).length === 1);
  release();
  await built.clock.advance(500);
  assert.equal(built.agent.activity, "idle", "the bot rests");
  assert.equal(built.planner.requests.length, 1, "and the goal tier is not asked again");
});

clockTest("a stop word drops the speaker's earlier lines still in the burst window: the chat tier reads the stop alone", async (t, clock) => {
  const built = stopAgent(t, clock);
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(say("Steve", "Ayla get 4 oak_log"), say("Steve", "Ayla stop")); // one poll: both are in the burst window
  await built.until(() => built.runtime.said.length === 1);
  assert.equal(built.chat.requests.length, 1, "one chat call");
  const read = built.chat.requests[0]?.[1]?.content ?? "";
  assert.match(read, /Ayla stop/u);
  assert.doesNotMatch(read, /oak_log/u, "the order line before the stop was dropped, not joined");
  assert.equal(built.agent.activity, "idle");
});

clockTest("an order line awaiting a trade's decision when the stop word comes is not taken", async (t, clock) => {
  const built = stopAgent(t, clock, {}, {}, { chatBurstMs: 0 });
  let decide!: () => void;
  let waitingForDecision = false;
  const decided = new Promise<void>((resolve) => { decide = resolve; });
  const relations = (built.agent as unknown as { relations: { decided: () => Promise<string | null> } }).relations;
  relations.decided = async () => {
    waitingForDecision = true; // `handle` has read the reply and waits for the trade decision
    await decided;
    return null;
  };
  const swap = { spoken_to: ["Ayla"], say: "Deal.", route: "act", request: "get 4 oak_log", trade: { action: "propose", give: [{ item: "bread", count: 2 }], get: [{ item: "oak_log", count: 4 }], first: "me" } };
  built.chat.reply(swap, STOP_REPLY);
  built.runtime.snapshot = { ...built.runtime.snapshot, inventory: [{ name: "bread", count: 10 }], players: [{ username: "Steve", position: { x: 3, y: 64, z: 0 } }] };
  built.runtime.inbox.push(say("Steve", "Ayla, swap 2 bread for 4 oak_log and fetch them"));
  await built.until(() => waitingForDecision);
  built.runtime.inbox.push(say("Steve", "Ayla stop"));
  await built.until(() => stopEvents(built.events).length === 1);
  decide();
  await built.until(() => built.runtime.said.length === 2);
  assert.equal(built.agent.activity, "idle", "the order the line gave was not taken after the stop");
  assert.ok(built.logs.some((line) => line.includes("superseded during the trade decision: no order taken")), built.logs.join("\n"));
});

clockTest("an order typed just before the stop word does not start after it", async (t, clock) => {
  const built = stopAgent(t, clock);
  const release = built.chat.hold();
  built.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "collect 4 oak_log" }, STOP_REPLY);
  built.runtime.inbox.push(say("Steve", "Ayla get 4 oak_log"));
  await built.until(() => built.chat.requests.length === 1); // the first line's chat call is open
  await built.clock.advance(500);
  built.runtime.inbox.push(say("Steve", "Ayla stop"));
  await built.until(() => stopEvents(built.events).length === 1);
  release();
  await built.until(() => built.events.filter((event) => event.kind === "chat").length === 1);
  const [first] = built.events.filter((event) => event.kind === "chat");
  assert.equal(first?.kind === "chat" && first.superseded, true);
  assert.equal(built.agent.activity, "idle");
  assert.deepEqual(built.events.filter((event) => event.kind === "objective"), []);
});

clockTest("next action: an order right after the stop is taken, the rest time blocks only own goals", async (t, clock) => {
  const built = stopAgent(t, clock, {}, {}, { restAfterStopSeconds: 30 });
  await takeOrder(built, "Steve");
  built.chat.reply(STOP_REPLY, { spoken_to: ["Ayla"], say: "Coming.", route: "act", request: "follow Steve" });
  built.action.reply(LONG_STEP);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => stopEvents(built.events).length === 1);
  await built.until(() => built.runtime.said.length === 2); // the chat call of the stop line ended: route stop, idempotent
  built.runtime.inbox.push(say("Steve", "Ayla follow me"));
  await built.until(() => built.agent.activity.includes("follow Steve"));
  assert.match(built.agent.activity, /for Steve/u);
});

clockTest("a speaker whose budget is empty stops the order at once during a flood and loses the lines waiting", async (t, clock) => {
  const speakerBudget = new SpeakerBudget({ perMinute: 1, burst: 1 });
  const built = stopAgent(t, clock, {}, { speakerBudget });
  await takeOrder(built, "Steve");
  assert.equal(speakerBudget.tryTake("Steve"), true, "the one token is spent");
  const asked = built.chat.requests.length;
  built.runtime.inbox.push(say("Steve", "Ayla do this"));
  built.runtime.inbox.push(say("Steve", "Ayla and that"));
  await built.clock.advance(100);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => built.runtime.cancelled.length === 1);
  assert.equal(built.agent.activity, "idle");
  assert.equal(built.chat.requests.length, asked, "no model call and no token: the stop word needs neither");
  assert.ok(built.logs.some((line) => line.includes("stopped at once (2 earlier lines dropped)")), built.logs.join("\n"));
});

/** The default skills plus the two fight skills (not on the work tier's menu since plan 2026-12-05-pvp-by-relationship-w2-a1): the fight tests' persona. */
const WITH_FIGHT: SkillName[] = [...SKILL_NAMES, ...FIGHT_SKILL_NAMES];
const FIGHT_STEP = { step: { skill: "fight_player", player: "Zed" } };
const fightsRunning = (built: ReturnType<typeof stopAgent>) => built.runtime.submitted.filter((call) => call.tool === "fight_player").length;

/** Takes an order of `speaker` whose step is a fight with Zed that never ends by itself, and waits until it runs. */
async function takeFightOrder(built: ReturnType<typeof stopAgent>, speaker: string): Promise<void> {
  built.runtime.durations.fight_player = 100_000;
  built.chat.reply({ spoken_to: ["Ayla"], say: "On it.", route: "act", request: "fight Zed" });
  built.action.reply(FIGHT_STEP);
  await built.handle(say(speaker, "Ayla, fight Zed"));
  await built.until(() => fightsRunning(built) === 1);
}

clockTest("a stop word during a fight step calls the fight off once, for its player, and stops the step (plan pvp-by-relationship-w2 T1, O3)", async (t, clock) => {
  const built = stopAgent(t, clock, { skills: WITH_FIGHT });
  await takeFightOrder(built, "Steve");
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => built.runtime.cancelled.length === 1 && built.runtime.callOffs.length === 1);
  assert.deepEqual(built.runtime.callOffs, ["Zed"]);
  assert.equal(built.agent.activity, "idle");
  assert.equal(stopEvents(built.events).length, 1);
  await built.clock.advance(500);
  assert.deepEqual(built.runtime.callOffs, ["Zed"], "once, not once per poll");
});

clockTest("a stop word whose call-off fails still stops the fight step, with one log line", async (t, clock) => {
  const built = stopAgent(t, clock, { skills: WITH_FIGHT });
  await takeFightOrder(built, "Steve");
  built.runtime.callOffFails = "the body is down";
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => built.runtime.cancelled.length === 1 && built.logs.some((line) => line.includes("call-off")));
  assert.equal(built.agent.activity, "idle", "the stop happened");
  assert.equal(built.logs.filter((line) => line.includes("call-off")).length, 1, built.logs.join("\n"));
  assert.match(built.logs.find((line) => line.includes("call-off")) ?? "", /Zed.*the body is down/u);
});

clockTest("a stop word whose call-off never answers does not hold the stop: the fight step is cancelled at once", async (t, clock) => {
  const built = stopAgent(t, clock, { skills: WITH_FIGHT });
  await takeFightOrder(built, "Steve");
  built.runtime.callOffHangs = true;
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => built.runtime.cancelled.length === 1);
  assert.equal(built.agent.activity, "idle");
  await built.clock.advance(6_000);
  assert.ok(built.logs.some((line) => line.includes("call-off") && line.includes("5 s")), `the hung call-off is given up after its 5 s bound: ${built.logs.join("\n")}`);
});

clockTest("a stop word with no fight running calls nothing off", async (t, clock) => {
  const built = stopAgent(t, clock);
  await takeOrder(built, "Steve");
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => built.runtime.cancelled.length === 1);
  assert.deepEqual(built.runtime.callOffs, []);
});

clockTest("a stop word from another player, who ordered nothing, leaves Steve's fight and its mark alone", async (t, clock) => {
  const built = stopAgent(t, clock, { skills: WITH_FIGHT });
  await takeFightOrder(built, "Steve");
  built.chat.reply(IGNORE_REPLY);
  built.runtime.inbox.push(say("Alex", "Ayla, stop"));
  await built.clock.advance(300);
  assert.deepEqual(built.runtime.callOffs, [], "Alex's stop ends Alex's work, not Steve's fight");
  assert.equal(built.runtime.cancelled.length, 0);
});

clockTest("a new order that stops a fight (a stop with a request) calls nothing off: only the stop word does", async (t, clock) => {
  const built = stopAgent(t, clock, { skills: WITH_FIGHT });
  await takeFightOrder(built, "Steve");
  built.chat.reply({ spoken_to: ["Ayla"], say: "Right.", route: "stop", request: "collect 2 dirt" });
  built.action.reply(LONG_STEP);
  built.runtime.inbox.push(say("Steve", "Ayla, collect 2 dirt instead"));
  await built.until(() => built.runtime.cancelled.length === 1);
  assert.deepEqual(built.runtime.callOffs, []);
});

clockTest("no stop words, no early stop: the order ends when the chat reply 'stop' returns", async (t, clock) => {
  const built = stopAgent(t, clock, {}, { stopWords: [] });
  await takeOrder(built, "Steve");
  const asked = built.chat.requests.length;
  const release = built.chat.hold();
  built.chat.reply(STOP_REPLY);
  built.runtime.inbox.push(whisper("Steve", "stop"));
  await built.until(() => built.chat.requests.length === asked + 1);
  await built.clock.advance(100);
  assert.match(built.agent.activity, /for Steve/u, "the chat call is open and nothing stopped the order");
  release();
  await built.until(() => built.agent.activity === "idle");
  assert.deepEqual(stopEvents(built.events), []);
});
