import assert from "node:assert/strict";
import test from "node:test";
import { scenarioDefinitionSchema } from "mine-labs";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { answerMeasureBatches } from "../../../src/test-support/fake-bot/fake-bot-measure.ts";
import { SurvivalPolicyState } from "../../../src/survival/state/survival-policy.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { applyAttributeSteps, run } from "./pinned-escape.ts";

/** Action answers exercise the driver's sequence, not Minecraft movement or the pinned watch. */
function fixture(rate: number, stopped: boolean, params: Record<string, unknown> = {},
  navigate: (call: number) => { status: "succeeded"; summary?: string } | { status: "failed"; error: string } = (call) =>
    call >= 4 ? { status: "succeeded" } : { status: "failed", error: "corridor refused" }) {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
  if (stopped) server.stop();
  const policy = new SurvivalPolicyState(bot).snapshot();
  const ages: number[] = [];
  const targets: Record<string, unknown>[] = [];
  const context = scenarioTestContext({
    bot, arena: arenaFrame({ x: 32, z: 64 }),
    scenario: scenarioDefinitionSchema.parse({
      params: { pinnedWindowMs: 2000, ...("waitServerTicks" in params ? {} : { waitTicks: 70 }), target: [0, -59, 1], ...params }, goal: { kind: "completion" },
    }),
    call: async (action, input) => {
      if (action === "view_status") return { action, durationMs: 0, result: { status: "succeeded" }, survivalPolicy: policy, summary: "policy" };
      if (action === "set_survival_policy") return { action, durationMs: 0, result: { status: "succeeded" }, summary: "set" };
      ages.push(bot.time.age);
      targets.push(input);
      const answer = navigate(ages.length);
      return { action, durationMs: 0, result: answer, summary: ("summary" in answer && answer.summary) || "navigate" };
    },
  });
  return { clock, bot, server, ages, targets, pending: () => run(context) };
}

const DROP_TEXT = "The nearest way down is a drop of 6 blocks";
const NOTHING_CARRIED = "No block carried to build with.";
const REFUSED_PARAMS = { expect: "refused", escapeErrorContains: DROP_TEXT, pinnedErrorContains: NOTHING_CARRIED };
const ESCAPE_ERROR = `no path found. ${DROP_TEXT} to 0 -60 0, about 3 health (your danger line is 8 and you have 10).`;

interface RefusalAnswers {
  /** The error of the fourth navigate (the escape) and of the fifth; `null` succeeds. */
  readonly escape?: string | null;
  readonly refused?: string | null;
  /** What the escape or the refusal does to the body the server reports. */
  readonly onCall?: (call: number, bot: ReturnType<typeof createFakeBot>["bot"]) => void;
}

/** Action errors script the driver's sequence; the server answers the driver's body read from the fake body. */
function refusalFixture(rate: number, answers: RefusalAnswers = {}, params: Record<string, unknown> = REFUSED_PARAMS) {
  const f = fixture(rate, false, params, (call) => {
    answers.onCall?.(call, f.bot);
    const error = call < 4 ? "corridor refused" : call === 4
      ? answers.escape === undefined ? ESCAPE_ERROR : answers.escape
      : answers.refused === undefined ? `[PINNED] Pinned within 1 block (last refusal: ${ESCAPE_ERROR}). ${NOTHING_CARRIED}` : answers.refused;
    return error === null ? { status: "succeeded" as const } : { status: "failed" as const, error };
  });
  answerMeasureBatches(f.bot, f.server, () => {
    const { x, y, z } = f.bot.entity.position;
    return [f.bot.health, x, y, z].map((value) => Math.trunc(value * 1_000));
  });
  return f;
}

test("refused mode: a server that stops before the body read fails it within the stall bound, before the escape", async () => {
  for (const rate of [20, 10]) {
    const f = refusalFixture(rate);
    using _timers = f.clock.install();
    const chat = f.bot.chat.bind(f.bot);
    f.bot.chat = (command) => {
      if (command.startsWith("/tellraw ")) f.server.stop();
      chat(command);
    };
    const added = listenersAddedSince(f.bot);
    await assert.rejects(f.clock.settle(f.pending(), 31_000), /server stalled/u, `${rate} tps`);
    assert.equal(f.ages.length, 3, `${rate} tps: the escape ran on an unread body`);
    assert.equal(added("messagestr"), 0);
    await f.clock.advance(31_000);
    assert.equal(f.ages.length, 3);
  }
});

test("refused mode: the escape fails, the next request is refused as pinned, and the server shows the body where it was", async () => {
  for (const rate of [20, 10]) {
    const f = refusalFixture(rate);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, "succeeded", result.detail ?? "");
    assert.equal(f.ages.length, 5);
    assert.ok(f.ages[3]! - f.ages[2]! >= 70, `${rate} tps: escape began before 70 server ticks`);
    assert.match(result.detail ?? "", /health 20/u);
  }
});

test("refused mode fails on an escape that got out, on a missing text, and on a body that was hurt or moved", async () => {
  const cases: readonly [RefusalAnswers, RegExp][] = [
    [{ escape: null }, /the escape should fail/u],
    [{ escape: "no path found" }, /the escape's failure lacks/u],
    [{ refused: null }, /expected \[PINNED\]/u],
    [{ refused: `no path found. ${NOTHING_CARRIED}` }, /expected \[PINNED\]/u],
    [{ refused: `[PINNED] Pinned within 1 block (last refusal: ${ESCAPE_ERROR}).` }, /expected \[PINNED\]/u],
    [{ refused: `[PINNED] Pinned (last refusal: ${ESCAPE_ERROR.slice(0, -20)}). ${NOTHING_CARRIED}` }, /does not quote the escape's/u],
    [{ onCall: (call, bot) => { if (call === 5) bot.health = 17; } }, /the body changed/u],
    [{ onCall: (call, bot) => { if (call === 5) bot.entity.position.y -= 6; } }, /the body changed/u],
  ];
  for (const [answers, detail] of cases) {
    const f = refusalFixture(20, answers);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, "failed", String(detail));
    assert.match(result.detail ?? "", detail);
  }
});

test("invalid parameters are refused before any navigate: refused mode needs both texts and no follow-up, escaped mode takes neither, a summary text is not empty, attributes are registry names with a number value and no extra key", async () => {
  for (const params of [
    { expect: "refused" }, { expect: "refused", escapeErrorContains: DROP_TEXT }, { expect: "refused", pinnedErrorContains: NOTHING_CARRIED },
    { ...REFUSED_PARAMS, escapeErrorContains: "" }, { ...REFUSED_PARAMS, pinnedErrorContains: "" },
    { ...REFUSED_PARAMS, followUpTarget: [4, -59, 1] }, { expect: "stuck" },
    { escapeErrorContains: DROP_TEXT }, { expect: "escaped", pinnedErrorContains: NOTHING_CARRIED },
    { ...REFUSED_PARAMS, escapeSummaryContains: "Dropped 21 blocks" }, { expect: "escaped", escapeSummaryContains: "" },
    { ...REFUSED_PARAMS, escapeSummaryContains: "" },
    { attributes: [{ attribute: "max_healt", value: 24 }] },
    { attributes: [{ attribute: "minecraft:max_health", value: 24 }] },
    { attributes: [{ attribute: "max_health" }] },
    { attributes: [{ attribute: "max_health", value: "24" }] },
    { attributes: [{ attribute: "max_health", value: 24, id: 18 }] },
  ]) {
    const f = fixture(20, false, params);
    await assert.rejects(f.pending(), JSON.stringify(params));
    assert.deepEqual(f.targets, [], JSON.stringify(params));
  }
});

test("the pinned escape waits server ticks, translates an optional follow-up and strictly rejects invalid inputs", async () => {
  for (const rate of [20, 10]) for (const [stopped, params] of [
    [false, {}], [true, {}], [false, { expect: "escaped" }],
    [false, { followUpTarget: [4, -59, 1] }],
    [false, { waitServerTicks: 70, followUpTarget: [4, -59, 1] }],
  ] as const) {
    const f = fixture(rate, stopped, params);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, stopped ? "failed" : "succeeded", `${rate} tps, stopped=${stopped}`);
    const calls = stopped ? 3 : "followUpTarget" in params ? 5 : 4;
    assert.equal(f.ages.length, calls);
    if (stopped) assert.match(result.detail ?? "", /server clock stopped/);
    else {
      assert.ok(f.ages[3]! - f.ages[2]! >= 70, `${rate} tps: escape began before 70 server ticks`);
      assert.deepEqual(f.targets[3], { x: 32, y: -59, z: 65, range: 0 });
      if ("followUpTarget" in params) assert.deepEqual(f.targets[4], { x: 36, y: -59, z: 65, range: 0 });
    }
    await f.clock.advance(31_000);
    assert.equal(f.ages.length, calls);
  }
  for (const params of [{ waitTicks: 0 }, { waitTicks: 1.5 }, { pinnedWindowMs: 0 }, { target: [0, 1] },
    { followUpTarget: [4, 1] }, { followUpTarget: [4, 1, "bad"] }, { unexpected: true },
    { waitServerTicks: 0 }, { waitServerTicks: 1.5 }, { waitServerTicks: 70, waitTicks: 70 }]) {
    const f = fixture(20, false, params);
    await assert.rejects(f.pending());
    assert.deepEqual(f.targets, []);
  }
});

const ATTRIBUTE_COMMAND = (name: string, value: number) => `/attribute @s minecraft:${name} base set ${value}`;
const FALL_SUMMARY = "Dropped 21 blocks out of a perch: about 0 health";

/** The chat commands the driver sends, each with the server age it went out at. */
function recordChat(f: ReturnType<typeof fixture>): { command: string; age: number }[] {
  const sent: { command: string; age: number }[] = [];
  f.bot.chat = (command: string) => void sent.push({ command, age: f.bot.time.age });
  return sent;
}

test("attribute steps go out in order before the first navigate, each waited at least 40 server ticks, at 20 and 10 tps", async () => {
  for (const rate of [20, 10]) {
    const f = fixture(rate, false, { attributes: [{ attribute: "max_health", value: 24 }, { attribute: "max_health", value: 20 }] });
    const sent = recordChat(f);
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, "succeeded", `${rate} tps: ${result.detail ?? ""}`);
    assert.deepEqual(sent.map(({ command }) => command), [ATTRIBUTE_COMMAND("max_health", 24), ATTRIBUTE_COMMAND("max_health", 20)]);
    assert.ok(sent[1]!.age - sent[0]!.age >= 40, `${rate} tps: the second step came before 40 server ticks`);
    assert.ok(f.ages[0]! - sent[1]!.age >= 40, `${rate} tps: the first navigate came before 40 server ticks after the last step`);
  }
});

test("attribute steps on a stopped server fail the run before any navigate", async () => {
  for (const rate of [20, 10]) {
    const f = fixture(rate, true, { attributes: [{ attribute: "max_health", value: 24 }] });
    using _timers = f.clock.install();
    const result = await f.clock.settle(f.pending(), 31_000);
    assert.equal(result.status, "failed", `${rate} tps`);
    assert.match(result.detail ?? "", /the server clock stopped after max_health was set/u);
    assert.deepEqual(f.targets, [], `${rate} tps: a navigate ran after the stall`);
  }
});

test("escapeSummaryContains: an escaped run's summary must hold the text", async () => {
  const escapedWith = (text: string, summary: string) => fixture(20, false, { escapeSummaryContains: text },
    (call) => call >= 4 ? { status: "succeeded", summary } : { status: "failed", error: "corridor refused" });
  {
    const holds = escapedWith("Dropped 21 blocks", FALL_SUMMARY);
    using _holds = holds.clock.install();
    assert.equal((await holds.clock.settle(holds.pending(), 31_000)).status, "succeeded");
  }
  {
    const lacks = escapedWith("Dropped 6 blocks", FALL_SUMMARY);
    using _lacks = lacks.clock.install();
    const refused = await lacks.clock.settle(lacks.pending(), 31_000);
    assert.equal(refused.status, "failed");
    assert.match(refused.detail ?? "", /the escape's summary lacks "Dropped 6 blocks"/u);
  }
});

test("applyAttributeSteps ends a stopped server by the stall bound and sends nothing after it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server } = createFakeBot({ clock, server: { ticksPerSecond: 20 } });
  using _timers = clock.install();
  server.stop();
  const sent: string[] = [];
  const outcome = await clock.settle(applyAttributeSteps(bot, [{ attribute: "max_health", value: 24 }, { attribute: "max_health", value: 20 }],
    new AbortController().signal, (command) => void sent.push(command)), 31_000);
  assert.equal(outcome?.status, "failed");
  assert.match(outcome?.detail ?? "", /server clock stopped/u);
  assert.equal(sent.length, 1);
});

test("applyAttributeSteps rejects on an aborted signal before its first send", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  const { bot } = createFakeBot({ clock, server: { ticksPerSecond: 20 } });
  using _timers = clock.install();
  const controller = new AbortController();
  controller.abort();
  const sent: string[] = [];
  await assert.rejects(clock.settle(applyAttributeSteps(bot, [{ attribute: "max_health", value: 24 }], controller.signal,
    (command) => void sent.push(command)), 31_000));
  assert.deepEqual(sent, []);
});

test("applyAttributeSteps rejects when aborted during a wait and sends nothing after the abort, at 20 and 10 tps", async () => {
  for (const rate of [20, 10]) {
    const clock = createFakeClock({ mode: "mocked" });
    const { bot } = createFakeBot({ clock, server: { ticksPerSecond: rate } });
    using _timers = clock.install();
    const controller = new AbortController();
    const sent: string[] = [];
    setTimeout(() => controller.abort(), 1_000);
    const outcome = clock.settle(applyAttributeSteps(bot, [{ attribute: "max_health", value: 24 }, { attribute: "max_health", value: 20 }],
      controller.signal, (command) => void sent.push(command)), 31_000);
    await assert.rejects(outcome, `${rate} tps`);
    assert.equal(sent.length, 1, `${rate} tps: the second step went out after the abort`);
    await clock.advance(31_000);
    assert.equal(sent.length, 1, `${rate} tps: a step went out after the abort`);
  }
});
