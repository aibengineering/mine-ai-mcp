// What the narrate tier is asked about an order's progress, and when a fact is narrated at once.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import type { BrainEvent } from "../brain-log.ts";
import { INSTANT_TYPING } from "../body.ts";
import { refusedBuild } from "../skills/skill-fixtures.test.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { clockUntil, journaledAgent, onClock, others, say as chatLine } from "./agent-fixtures.test.ts";
import { AgentNarration } from "./narration.ts";
import { newWork } from "./work.ts";

test("a progress fact that asks something of a player is narrated at once, whatever the throttle says", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const journal: BrainEvent[] = [];
  const tiers = scriptedMind();
  const persona = testPersona({ settings: { ...testPersona().settings, narrateEverySeconds: 30 } });
  const work = newWork({ text: "build a wall", requester: "Steve", purpose: null });
  const narration = new AgentNarration({
    options: { persona, mind: tiers.mind, runtime: new FakeRuntime(), otherAgents: others(), log: () => undefined, typing: INSTANT_TYPING, journal: (event) => journal.push(event) },
    stack: [work],
    history: [],
    runSignal: () => new AbortController().signal,
    speak: () => undefined,
  });
  tiers.chat.reply({ say: "One." }, { say: "Two." }, { say: "Three." });
  const asked = () => journal.filter((event) => event.kind === "progress").map((event) => [event.fact, event.asked]);
  const say = async (seconds: number, fact: string, now?: boolean) => {
    await clock.advance(seconds * 1_000);
    narration.progress(work, fact, now);
    await flush();
  };

  await say(30, "first");
  await say(3, "second", true);
  await say(3, "third");
  await say(3, "fourth", true);
  await say(3, "fourth", true);
  // The throttle counts from the last narration asked for, an at-once one included: 29 s after "fourth" is too soon, 30 s is not.
  await say(26, "fifth");
  await say(1, "sixth");

  assert.deepEqual(asked(), [["first", true], ["second", true], ["third", false], ["fourth", true], ["fifth", false], ["sixth", true]], "a repeated fact is dropped, at once or not");
  // An ordinary fact is a phase being started; one sent at once is a thing to ask for, never "Now you start" it.
  const prompts = tiers.chat.requests.map((turns) => turns[1]?.content ?? "");
  assert.deepEqual(prompts.map((prompt) => /Now you start "(\w+)"\./u.exec(prompt)?.[1]), ["first", undefined, undefined, "sixth"]);
  assert.match(prompts[1]!, /\("build a wall"\)\. "second"\.\n\nAsk that of the player it names, in one short line, in character\./u);
});

test("an order's build stopped by a player is narrated at once through the whole agent, inside the throttle", onClock(async (clock, scope) => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, inventory: [{ name: "cobblestone", count: 41 }], players: [{ username: "Tester", position: { x: 6.46, y: 69, z: -13.49 } }] };
  runtime.failNext.build_structure = refusedBuild([{ x: 6, y: 69, z: -14, detail: "overlaps player Tester", cause: "entity" }]);
  const { agent, chat, action, events } = journaledAgent(scope, runtime, { settings: { ...testPersona().settings, narrateEverySeconds: 30 } });
  chat.reply({ say: "Sure.", route: "act", request: "build a stone wall" }, { say: "Please step out, Tester." });
  // The first step is decided at once; the one after it waits, so the order is still on while the line is asked for.
  action.hold()();
  const next = action.hold();
  action.reply({ step: { skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" } }, { done: "told" });
  await clock.settle(agent.handle(chatLine("Steve", "Ayla, build a stone wall")), 10_000);
  try {
    await clockUntil(clock, () => runtime.said.length === 2);
  } finally {
    // Released on a failure too: the agent cannot stop while its action call is held.
    next();
  }
  const occupied = events.filter((event) => event.kind === "progress" && event.fact.startsWith("Tester stands in a cell"));
  assert.deepEqual(occupied.map((event) => event.kind === "progress" && event.asked), [true]);
  assert.match(chat.requests[1]?.[1]?.content ?? "", /"Tester stands in a cell of a stone wall at 6 69 -14: it cannot be placed until they step out"\.\n\nAsk that of the player it names/u);
  assert.deepEqual(runtime.said.slice(0, 2), ["Sure.", "Please step out, Tester."]);
}));
