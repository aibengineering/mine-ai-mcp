// The death-during-reflex scene judges what the step sent after a death, and each of its waits ends on a stopped server.
import test from "node:test";
import assert from "node:assert/strict";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenerCounts } from "../../../src/test-support/fake-bot/index.ts";
import { columnRevision } from "../../../src/world/column-changes.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "../drivers/server-ticks.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { assertNoWalkAfterDeath, isRefusedForReflex, run } from "./death-during-reflex.ts";

/** One recorded tool call as the scene's runtime keeps it, with the runtime's answer when it has one. */
function call(name: string, data?: Record<string, unknown>) {
  return { request: { name }, ...(data !== undefined && { response: { structuredContent: { response: { data } } } }) };
}
const busy = call("navigate", { state: "refused", code: "ACTION_BUSY", error: "body owner: hostile_reflex" });
const accepted = call("navigate", { state: "pending", actionId: "a1" });
const died = { kind: "step", objective: "walk", requester: "Player", step: "go_to", input: {}, thought: "", outcome: "interrupted", detail: "you died during this step at 0 -60 0 (Actor was slain by Husk)", ms: 10, purpose: null } as const;

for (const [what, calls, sentBeforeDeath] of [
  ["no walk sent after the death", [busy, busy, call("view_status")], 2],
  ["a walk refused after the death", [busy, busy], 1],
] as const) {
  test(`${what}, with the step recorded as ended by the death, passes`, () => {
    assert.doesNotThrow(() => assertNoWalkAfterDeath(calls, sentBeforeDeath, died));
  });
}
for (const [what, late] of [["accepted", accepted], ["not answered", call("navigate")], ["thrown", { request: { name: "navigate" }, error: new Error("lost") }]] as const) {
  test(`a walk sent after the death and ${what} fails the scene`, () => {
    assert.throws(() => assertNoWalkAfterDeath([busy, late], 1, died), /sent after the death/u);
  });
}
for (const [what, calls, sentBeforeDeath, message] of [
  ["a walk accepted before the death", [busy, accepted], 2, /scene: a walk before the death was not refused/u],
  ["no walk before the death", [call("view_status")], 1, /scene: no walk was refused before the death/u],
] as const) {
  test(`${what} is a scene fault`, () => {
    assert.throws(() => assertNoWalkAfterDeath(calls, sentBeforeDeath, died), message);
  });
}
for (const [what, step] of [["no step record", undefined], ["another outcome", { ...died, outcome: "failed" }], ["another detail", { ...died, detail: "set aside" }]] as const) {
  test(`${what} fails the scene`, () => {
    assert.throws(() => assertNoWalkAfterDeath([busy], 1, step), /recorded as ended by the death/u);
  });
}

for (const [what, record, held] of [
  ["a walk refused while a reflex holds the body", busy, true],
  ["a walk refused behind a running action", call("navigate", { state: "refused", code: "ACTION_BUSY", activeActionId: "a0" }), false],
  ["a walk refused for another reason", call("navigate", { state: "refused", code: "RUNTIME_UNAVAILABLE" }), false],
  ["another tool refused", call("collect_block", { state: "refused", code: "ACTION_BUSY" }), false],
] as const) {
  test(`${what}: ${held ? "the reflex's refusal" : "not the reflex's refusal"}`, () => {
    assert.equal(isRefusedForReflex(record), held);
  });
}

type Scene = Parameters<NonNullable<Parameters<typeof run>[1]>["beforeWait"]>[1];

/** The composed scene's fake bot and context, and the check that the scene left nothing: husk removed, no listener, no timer. */
function fakeScene(clock: ReturnType<typeof createFakeClock>, rate: 20 | 10) {
  const { bot, server } = createFakeBot({ clock, username: "Actor", server: { ticksPerSecond: rate } });
  bot.setMaxListeners(40);
  columnRevision(bot);
  const chats: string[] = [];
  const chat = bot.chat.bind(bot);
  bot.chat = (line) => { chats.push(line); chat(line); };
  const botListeners = listenerCounts(bot), clientListeners = listenerCounts(bot._client), timers = clock.pendingGlobalTimers();
  const controller = new AbortController();
  const context = { ...scenarioTestContext({ bot, scenario: scenarioDefinitionSchema.parse({ goal: { kind: "completion" }, params: { far: { x: 60, y: 64, z: 0 } } }), call: async () => assert.fail("the scene uses its own real runtime") }), signal: controller.signal };
  const assertNothingLeft = async () => {
    assert.equal(chats.at(-1), "/kill @e[type=minecraft:husk,tag=death_during_reflex]");
    await clock.advance(DRIVER_CLOCK_STOPPED_MS + 100);
    assert.deepEqual(listenerCounts(bot), botListeners);
    assert.deepEqual(listenerCounts(bot._client), clientListeners);
    assert.ok(clock.pendingGlobalTimers() <= timers);
  };
  return { bot, server, controller, context, assertNothingLeft };
}

/** What the real server and runtime show the scene before its later waits; the live scenario covers them. */
function answerWait(label: string, scene: Scene, bot: ReturnType<typeof fakeScene>["bot"]): void {
  if (label === "reflex owns the body") {
    Reflect.set(scene.minecraft, "status", () => ({ survival: { owner: { current: "hostile_reflex" } } }));
    scene.runtime.submit = async () => ({ state: "refused", code: "ACTION_BUSY", error: "body owner: hostile_reflex", activeActionId: null, unretrievedActionId: null });
  }
  if (label === "refused walk") scene.calls.push(busy);
  if (label === "death") bot.emit("death");
}

for (const rate of [20, 10] as const) for (const [what, atWait, status, detail] of [
  ["a death and only refused walks", (scene: Scene, label: string) => { if (label === "step record") scene.events.unshift(died); }, "succeeded", /1 refused before it/u],
  // The step record is withheld: only the accepted walk can end the wait.
  ["an accepted walk after the death", (scene: Scene, label: string) => {
    if (label !== "step record") return;
    scene.events.push = () => 0;
    scene.calls.push(accepted);
  }, "failed", /sent after the death and not refused/u],
  ["an abort", (_scene: Scene, label: string, controller: AbortController) => { if (label === "reflex owns the body") controller.abort(); }, "failed", /^AbortError/u],
] as const) {
  test(`the composed scene ends on ${what} at ${rate} tps, removes its husk and leaves nothing`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
    const { bot, controller, context, assertNothingLeft } = fakeScene(clock, rate);
    const result = await clock.settle(run(context, { beforeWait(label, scene) {
      if (!controller.signal.aborted) answerWait(label, scene, bot);
      atWait(scene, label, controller);
    } }), 20_000);
    assert.equal(result.status, status);
    assert.match(result.detail ?? "", detail);
    await assertNothingLeft();
  });
}

const LABELS = ["held answer", "reflex owns the body", "refused walk", "death", "step record"] as const;
for (const rate of [20, 10] as const) for (const target of LABELS) {
  test(`the composed scene stops at ${target} on a stopped server at ${rate} tps, removes its husk and leaves nothing`, async () => {
    const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
    const { bot, server, context, assertNothingLeft } = fakeScene(clock, rate);
    const reached = Promise.withResolvers<void>();
    let stoppedAge = -1;
    const pending = run(context, { beforeWait(label, scene) {
      if (label === target) {
        // The model call is not paced by the server: with no work to do it never comes.
        if (label === "held answer") scene.agent["stack"].length = 0;
        stoppedAge = server.age; server.stop(); reached.resolve(); return;
      }
      if (label === "death" && target === "step record") {
        const push = scene.events.push.bind(scene.events);
        scene.events.push = (...events) => push(...events.filter(event => event.kind !== "step"));
      }
      answerWait(label, scene, bot);
    } });
    await clock.settle(reached.promise, 90_000);
    await clock.advance(DRIVER_CLOCK_STOPPED_MS + 1_000);
    const result = await pending;
    assert.equal(result.status, "failed");
    assert.match(result.detail ?? "", new RegExp(`${target}: stalled`, "u"));
    assert.equal(server.age, stoppedAge);
    await assertNothingLeft();
  });
}
