// The `hit` situation: its facts and options (spec D7), and how the hurts of a read raise it (one per attacker, thorns never).
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { FIGHT_SKILL_NAMES, SKILL_NAMES, skillUsage } from "../actions.ts";
import type { KnownPlace } from "../mind.ts";
import { workSystemPrompt } from "../llm-mind.ts";
import { snapshotWith, workP50 } from "../prompt-fixtures.ts";
import { situationEventPart } from "../prompt-parts.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { FakeRuntime } from "../testing.ts";
import { situationView, type SituationViewInput } from "./situation-options.ts";
import { reaches, setup, FETCH, CARRY, HOME, ordinary, fightBackEvidence } from "./situation-fixtures.test.ts";
import type { HitFact, SituationInfo } from "./situations.ts";
import { newWork } from "./work.ts";

const snapshot = (facts: Partial<BotSnapshot> = {}): BotSnapshot => ({
  ...snapshotWith([]),
  position: { x: 0, y: 64, z: 0 },
  dimension: "overworld",
  health: 20,
  food: 20,
  foods: [],
  lastDeath: null,
  respawn: null,
  clock: { phase: "day", minutesUntilChange: 5, timeOfDay: 2_000 },
  ...facts,
});
const hitInfo = (hit: Partial<HitFact> = {}): SituationInfo => ({
  kind: "hit", cause: "Bob hit you", raisedAt: 0, hit: { attacker: "Bob", direct: null, kind: "player_attack", near: [], relation: null, ...hit },
});
const viewOf = (info: SituationInfo, facts: Partial<BotSnapshot> = {}, input: Partial<SituationViewInput> = {}) => situationView({
  info, snapshot: snapshot(facts), places: [], objective: null, pushed: false, skills: SKILL_NAMES, boldness: "steady", ordinary: null,
  deaths: { total: 0, atNight: 0 }, night: false, timeOfDay: 2_000, ...input,
});
const bed = [{ name: "white_bed", count: 1, families: ["bed"] }];
const house = (name: string, x: number): KnownPlace => ({ name, detail: "", own: true, house: { size: "small", style: "medieval", door: { x, y: 64, z: 0 }, facing: "north", materials: {} } });
/** The prompts the action tier was sent, as text. */
const sent = (h: ReturnType<typeof setup>): string => JSON.stringify(h.action.requests);
const hitsRaised = (h: ReturnType<typeof setup>): string[] => h.situations().filter((event) => event.event === "raised" && event.situation === "hit").map((event) => event.text);

/** Counts the status reads a runtime serves, and fails the next `failNext` of them. */
function countStatusReads(runtime: FakeRuntime): { reads: number; failNext: number } {
  const counter = { reads: 0, failNext: 0 };
  const status = runtime.status.bind(runtime);
  runtime.status = async () => {
    counter.reads++;
    if (counter.failNext > 0) { counter.failNext--; throw new Error("runtime down"); }
    return status();
  };
  return counter;
}

test("a hit's facts name who hit, how, the hostiles beside, the health and the fight; an older runtime's row reads as unknown", () => {
  const cases: [Partial<HitFact>, Partial<BotSnapshot>, string[]][] = [
    [{ near: ["zombie"], relation: "You and Bob: 40, friendly." }, { health: 17, foes: ["Bob"] }, [
      "Bob hit you (player_attack)", "a zombie was beside you", "your health 17/20", "You and Bob: 40, friendly.", "you are fighting: Bob",
    ]],
    [{ kind: "arrow", direct: "arrow", near: ["zombie", "skeleton"] }, {}, [
      "Bob hit you (arrow, by arrow)", "a zombie and a skeleton were beside you", "your health 20/20",
    ]],
    [{ kind: null, near: [] }, {}, ["Bob hit you (unknown)", "your health 20/20"]],
  ];
  for (const [hit, facts, expected] of cases) assert.deepEqual(viewOf(hitInfo(hit), facts).facts, expected);
});

test("a hit cut to the shrink floor still names who hit, how, the hostiles beside, the relation and the fight-back step", () => {
  const info = hitInfo({ near: ["zombie"], relation: "You and Bob: -60, you count Bob an enemy." });
  const view = viewOf(info, { health: 17, foes: ["Bob"] });
  const floor = situationEventPart({ info, view, objective: null, running: null, deciding: true }).render(1);
  assert.ok(floor.includes("\n- Facts: Bob hit you (player_attack); a zombie was beside you; You and Bob: -60, you count Bob an enemy.\n- Weigh: "), floor);
  assert.ok(floor.includes('fight back: {"skill":"fight_player","player":"Bob"}'), floor);
});

test("a hit offers the same options to a friend's and a rival's relation, and none of the night ones", () => {
  const night = { clock: { phase: "night" as const, minutesUntilChange: 2, timeOfDay: 13_000 }, inventory: bed };
  const friend = viewOf(hitInfo({ relation: "You and Ayla: 80, friendly." }), night, { boldness: "cautious", night: true, timeOfDay: 13_000, places: [house("home", 5)] });
  const rival = viewOf(hitInfo({ relation: "You and Bob: -60, hostile." }), night, { boldness: "bold", night: true, timeOfDay: 13_000, places: [house("home", 5)] });
  assert.deepEqual(friend.options, rival.options);
  assert.deepEqual(friend.hidden, []);
});

test("fight back is the one option a hit adds: the step fights the attacker, whatever the relation, and a character without the skill is offered carry on only", () => {
  for (const relation of [null, "You and Bob: 80, friendly.", "You and Bob: -60, hostile."]) {
    const view = viewOf(hitInfo({ relation }));
    assert.deepEqual(view.options.map(({ label }) => label), ["go back to your own goals", "fight back"]);
    assert.equal(view.options[1]?.form, '{"skill":"fight_player","player":"Bob"}', "the model's answer is its own full step: it may add stop_when");
  }
  assert.equal(viewOf(hitInfo({ attacker: "Carl_9" })).options[1]?.form, '{"skill":"fight_player","player":"Carl_9"}');
  const without = viewOf(hitInfo(), {}, { skills: SKILL_NAMES.filter((skill) => skill !== "fight_player") });
  assert.deepEqual(without.options.map(({ label }) => label), ["go back to your own goals"]);
});

test("the work tier offers both fight skills by default: its prompt holds both usage lines", () => {
  const { persona } = workP50();
  assert.equal(persona.skills, undefined, "the default menu, not a persona's own list");
  const prompt = workSystemPrompt(persona, false);
  for (const skill of FIGHT_SKILL_NAMES) assert.ok(prompt.includes(skillUsage(skill, "medieval")), skill);
});

test("the model is sent the hit's facts: who, how, the hostiles beside, health, the fight and the attacker's relation line", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, CARRY);
  try {
    await h.start();
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 17, foes: ["Bob"] };
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: ["zombie"], at: 1 });
    await reaches(clock, () => sent(h).includes("you are fighting: Bob"));
    assert.ok(sent(h).includes("Bob hit you (player_attack); a zombie was beside you; your health 17/20"));
    assert.match(sent(h), /You and Bob: /u, "the line the hit just scored, not the one before it");
  } finally { await h.stop(); }
});

test("a hit from an older runtime, with no kind and no near, is sent as unknown and raises", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, CARRY);
  try {
    await h.start();
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, at: 1 });
    await reaches(clock, () => sent(h).includes("Bob hit you (unknown)"));
    assert.deepEqual(hitsRaised(h), ["Bob hit you"]);
  } finally { await h.stop(); }
});

test("a thorns hit raises nothing and reads no status", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const reads = countStatusReads(h.runtime);
  await h.agent["situations"].raiseHits([{ attacker: "Bob", direct: null, kind: "thorns", near: [], at: 1 }], Promise.resolve());
  assert.equal(reads.reads, 0);
  assert.deepEqual(hitsRaised(h), []);
});

test("a batch raises one hit situation per attacker, carry on as its option, and no thorns hit; the same attacker twice raises one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, CARRY);
  try {
    await h.start();
    h.runtime.hurtEvents.push(
      { attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 },
      { attacker: "Dan", direct: null, kind: "thorns", near: [], at: 2 },
      { attacker: "Carl", direct: null, kind: "player_attack", near: [], at: 3 },
      { attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 4 },
    );
    await reaches(clock, () => hitsRaised(h).length === 2);
    assert.deepEqual(hitsRaised(h), ["Bob hit you", "Carl hit you"]);
    const first = h.situations().find((event) => event.event === "raised" && event.situation === "hit");
    assert.match(first?.options?.[0] ?? "", /^carry on with/u);
  } finally { await h.stop(); }
});

const FIGHT_BOB = { step: { skill: "fight_player" as const, player: "Bob" } };

test("a hit by the player the running fight step targets raises nothing; a hit by a third player during that fight raises one", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.fight_player = 100_000;
  ordinary(h);
  h.action.reply(FIGHT_BOB, CARRY);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "fight_player"));
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 }, { attacker: "bob", direct: null, kind: "player_attack", near: [], at: 2 });
    await reaches(clock, () => h.events.some((event) => event.kind === "relation" && event.event === "scored" && event.scoreKind === "hurt" && event.partner === "Bob"));
    await flush();
    assert.deepEqual(hitsRaised(h), [], "Bob is the fight's own target, whatever the case of the name the hurt carries: the fight answers him");
    h.runtime.hurtEvents.push({ attacker: "Carl", direct: null, kind: "player_attack", near: [], at: 2 });
    await reaches(clock, () => hitsRaised(h).length === 1);
    assert.deepEqual(hitsRaised(h), ["Carl hit you"]);
  } finally { await h.stop(); }
});

test("a fight back answer pushes the fight step and stops the running step at a safe point; once the fight ends, the step after it runs", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  // The reply after the fight is a walk, a tool no earlier step used.
  fightBackEvidence(h);
  h.action.reply(FETCH, FIGHT_BOB, HOME);
  const tools = () => h.runtime.submitted.map((call) => call.tool);
  try {
    await h.start();
    await reaches(clock, () => tools().includes("collect_block"));
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 });
    await reaches(clock, () => tools().includes("fight_player"));
    assert.ok(h.runtime.cancelled.length >= 1, "the running step was stopped once the bot stood safe");
    assert.deepEqual(h.runtime.submitted.find((call) => call.tool === "fight_player")?.input, { player: "Bob" });
    assert.equal(h.stack.some((work) => work.situation?.info.kind === "hit"), true, "the fight runs as the hit's own work");
    await reaches(clock, () => tools().includes("navigate"));
    assert.ok(tools().indexOf("fight_player") < tools().indexOf("navigate"), tools().join(", "));
    assert.match(sent(h), /fought Bob: hits landed 2, taken 1; your health 15, Bob's health 11; Bob stays marked/u, "the model reads how the fight ended");
  } finally { await h.stop(); }
});

test("a hit on the death blow raises nothing: no decision is asked for a dead bot", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, CARRY);
  try {
    await h.start();
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 0 };
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 });
    await reaches(clock, () => h.events.some((event) => event.kind === "relation" && event.event === "scored" && event.scoreKind === "hurt" && event.partner === "Bob"));
    await flush();
    assert.deepEqual(hitsRaised(h), []);
    assert.equal(sent(h).includes("Bob hit you"), false);
  } finally { await h.stop(); }
});

test("a failed status read raises no hit, and its error reaches the caller that logs it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const reads = countStatusReads(h.runtime);
  reads.failNext = 1;
  await assert.rejects(h.agent["situations"].raiseHits([{ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 }], Promise.resolve()), /runtime down/u);
  assert.equal(reads.reads, 1);
  assert.deepEqual(hitsRaised(h), []);
});

test("a death ends every hit situation on the stack at once, each one journaled", () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  // Two pushed hits with no running step: their ending is then complete at once, with no stop to wait for.
  for (const attacker of ["Bob", "Carl"]) {
    const info: SituationInfo = { kind: "hit", cause: `${attacker} hit you`, raisedAt: 0, hit: { attacker, direct: null, kind: "player_attack", near: [], relation: null } };
    h.stack.push(newWork({ text: `answer ${attacker}`, requester: null, purpose: null }, null, { info, order: null, told: false }, null));
  }
  // One observation of a dead bot, as the status reads make it: the death is seen once and both hits end then.
  h.agent["situations"].observe({ ...h.runtime.snapshot, health: 0 });
  const ended = h.situations().filter((event) => event.event === "ended" && event.situation === "hit");
  assert.deepEqual(ended.map((event) => event.text), ["Bob hit you", "Carl hit you"]);
  assert.deepEqual(ended.map((event) => event.detail), ["died", "died"]);
  assert.deepEqual(h.stack, []);
});

test("a hit by a new attacker is decided and pushed while an earlier hit's answer is on the stack", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, FETCH, FETCH);
  try {
    await h.start();
    h.runtime.hurtEvents.push({ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 });
    await reaches(clock, () => h.stack.some((work) => work.situation?.info.kind === "hit"));
    h.runtime.hurtEvents.push({ attacker: "Carl", direct: null, kind: "player_attack", near: [], at: 2 });
    await reaches(clock, () => h.situations().filter((event) => event.event === "decided" && event.situation === "hit").length === 2);
    assert.equal(h.stack.filter((work) => work.situation?.info.kind === "hit").length, 2, "each answer is on the stack once its decision is made");
  } finally { await h.stop(); }
});

/** How many hits the model has answered. */
const hitsDecided = (h: ReturnType<typeof setup>) => h.situations().filter((event) => event.event === "decided" && event.situation === "hit").length;
const hitWorks = (h: ReturnType<typeof setup>) => h.stack.filter((work) => work.situation?.info.kind === "hit").map((work) => work.situation!.info.hit!.attacker);

// Review 2026-12-20 C-S1: a chase left one work per hit on the stack, each asked again later about a hit long past.
test("each newer hit by the same player replaces their earlier one on the stack: 8 answered hits leave one, another player's stays", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, ...Array.from({ length: 20 }, () => HOME));
  const hit = (attacker: string, at: number) => h.runtime.hurtEvents.push({ attacker, direct: null, kind: "player_attack", near: [], at });
  try {
    await h.start();
    hit("Carl", 1);
    await reaches(clock, () => hitsDecided(h) === 1);
    for (let count = 1; count <= 8; count += 1) {
      hit("Bob", count + 1);
      await reaches(clock, () => hitsDecided(h) === count + 1);
      await clock.advance(1_500);
    }
    assert.deepEqual(hitWorks(h), ["Carl", "Bob"]);
    assert.equal(h.stack.at(-1)?.running?.step.skill, "go_to", "the newest answer runs");
    const replaced = h.situations().filter((event) => event.event === "ended" && event.detail === "replaced by a newer hit by the same player");
    assert.equal(replaced.length, 7);
  } finally { await h.stop(); }
});

// Review 2026-12-20 C-S2: a dig is never stopped, so a fight planned for a hit at dusk ran at dawn with no model call.
test("a hit answered while a dig_shelter runs drops its planned step: once the dig ends the model is asked again before any fight", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const goal = ordinary(h);
  const controller = new AbortController();
  goal.running = { step: { skill: "dig_shelter" }, controller };
  h.action.reply(FIGHT_BOB, CARRY, FETCH);
  try {
    await h.agent["situations"].raiseHits([{ attacker: "Bob", direct: null, kind: "player_attack", near: [], at: 1 }], Promise.resolve());
    await clock.settle(h.agent["situations"].settled(), 20_000);
    assert.equal(controller.signal.aborted, false, "the dig goes on");
    assert.equal(h.stack.at(-1)?.planned, null);
    goal.running = null;
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    assert.equal(h.runtime.submitted.some((call) => call.tool === "fight_player"), false);
    assert.match(JSON.stringify(h.action.requests[1]), /Bob hit you/u);
  } finally { await h.stop(); }
});

// Plan w2-a3 T3 (F2, the 7.6 min): a fight back planned for a hit is stale once a newer situation is pushed above it.
// The night is answered first (its own planned step), then the hit's later view is the one model call, before any fight.
test("a planned fight back waits for a model call after a night answer above it: no fight runs before that call, and carry on ends the hit", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const goal = ordinary(h);
  const info: SituationInfo = { kind: "hit", cause: "Bob hit you", raisedAt: 0, hit: { attacker: "Bob", direct: null, kind: "player_attack", near: [], relation: null } };
  h.stack.push(newWork({ text: "answer Bob", requester: null, purpose: null }, null, { info, order: null, told: false }, { kind: "step", thought: "", step: FIGHT_BOB.step }));
  // Decisions in order: the night's answer, the hit's later view, then the goal's work below.
  h.action.reply(HOME, CARRY, FETCH);
  try {
    // The status reads must still say night, or the first read after start would end the night as dawn.
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false } };
    h.agent["situations"].raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(h.agent["situations"].settled(), 20_000);
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    h.agent["situations"].end("night", "day came", h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length >= 2);
    assert.equal(h.runtime.submitted.some((call) => call.tool === "fight_player"), false, "the planned fight is not run before the model is asked again");
    assert.match(JSON.stringify(h.action.requests[1]), /Bob hit you/u, "the model is asked with the hit's later view");
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    assert.equal(h.stack.some((work) => work.situation?.info.kind === "hit"), false, "carry on ends the hit");
    assert.equal(h.stack.at(-1), goal);
    assert.equal(h.runtime.submitted.some((call) => call.tool === "fight_player"), false);
  } finally { await h.stop(); }
});
