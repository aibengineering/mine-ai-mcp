// Sleep and its shelter phase in the situation loop: a sleep in its shelter counts as sheltering, a walk to a bed does not.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { CARRY, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import type { WorkInput } from "../mind.ts";

// A `sleep` in its bed shelter's phase counts as sheltering (spec 2026-12-07-l4b-shelter-bed D5).
for (const running of [null, "dig", "sleep shelter"] as const) test(`low-health request journals why the night dig is hidden (${running === null ? "close home" : `running ${running}`})`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  const controller = new AbortController();
  h.agent["memory"].knownPlaces = () => [{ name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x: 3, y: 64, z: 0 }, facing: "north", materials: {} } }];
  h.action.reply(CARRY);
  const inputs: WorkInput[] = [];
  const next = h.mind.next.bind(h.mind);
  h.mind.next = async (input, signal) => { inputs.push(input); return next(input, signal); };
  try {
    h.runtime.snapshot = { ...h.runtime.snapshot, position: { x: 0, y: 64, z: 0 }, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
    decisions.underCover = async () => true;
    await decisions.watch.observe(h.runtime.snapshot);
    if (running === "dig") work.running = { step: { skill: "dig_shelter" }, controller };
    if (running === "sleep shelter") work.running = { step: { skill: "sleep" }, controller, shelterPhase: true };
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await clock.settle(decisions.settled(), 20_000);
    const requested = h.situations().find((e) => e.event === "requested" && e.situation === "low_health")!;
    const sleepRunning = running === "sleep shelter";
    assert.deepEqual(requested.hidden, [running === null ? "dig an emergency shelter here: home 3 blocks away (close: 92.4 or less)" : `dig an emergency shelter here: ${sleepRunning ? "sleep" : "dig_shelter"} is running`]);
    assert.equal(requested.offeredForms?.includes('{"skill":"dig_shelter"}'), false);
    const facts = inputs.find((input) => input.situation?.info.kind === "low_health")?.situation?.view.facts ?? [];
    assert.equal(facts.includes("sleep is running in its shelter; carry on keeps it."), sleepRunning, "the carry-on fact is shown in a sleep shelter only");
  } finally { controller.abort(); decisions.stopFor(null); await h.stop(); }
});

test("a sleep step walking to a far bed does not mark the night handled; one in its shelter phase does", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  decisions.underCover = async () => true;
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { phase: "night", timeOfDay: 14_000, minutesUntilChange: 1 } };
  try {
    work.running = { step: { skill: "sleep" }, controller: new AbortController() };
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(decisions.answeringNight(), null);
    assert.equal(decisions.watch.nightHandled(), false, "the walk to a bed may fail: the night is still to be answered");
    work.running.shelterPhase = true;
    assert.equal(decisions.answeringNight(), "night");
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(decisions.watch.nightHandled(), true);
  } finally { decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a night event asked after the sleep's shelter began shows the sleep fact", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  const inputs: WorkInput[] = [];
  const next = h.mind.next.bind(h.mind);
  h.mind.next = async (input, signal) => { inputs.push(input); return next(input, signal); };
  decisions.underCover = async () => true;
  // One reply per event: a call with none left is an unusable answer, and the decision then asks a second time.
  h.action.reply(CARRY, CARRY);
  const release = h.hold();
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "white_bed", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } };
  try {
    // The sleep runs before the first observation: no bedtime event, so the held request is the low-health one.
    work.running = { step: { skill: "sleep" }, controller: new AbortController() };
    await decisions.watch.observe(h.runtime.snapshot);
    h.runtime.snapshot = { ...h.runtime.snapshot, health: 6 };
    decisions.raise({ kind: "low_health", health: 6, cause: "health", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length === 1);
    decisions.raise({ kind: "night", cause: "Night", raisedAt: 0 }, h.runtime.snapshot);
    work.running!.shelterPhase = true;
    release();
    await clock.settle(decisions.settled(), 20_000);
    const nights = inputs.filter((input) => input.situation?.info.kind === "night");
    assert.deepEqual(inputs.map((input) => input.situation?.info.kind), ["low_health", "night"], "each event is asked once, the night after the shelter began");
    assert.equal(nights[0]!.situation!.view.facts.includes("sleep is running in its shelter; carry on keeps it."), true, "the night ask in the shelter shows the carry-on fact");
  } finally { release(); decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

for (const skill of ["sleep", "collect_block"] as const) test(`${skill === "sleep" ? "no" : "a"} bedtime event while a ${skill} step runs`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  decisions.underCover = async () => true;
  h.action.reply(CARRY);
  const raised = () => h.situations().filter((e) => e.event === "raised" && e.situation === "bedtime").length;
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "white_bed", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1, sleeping: false } };
  try {
    work.running = skill === "sleep" ? { step: { skill }, controller: new AbortController() } : { step: { skill, block: "dirt", count: 1 }, controller: new AbortController() };
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(raised(), skill === "sleep" ? 0 : 1);
    // A sleep that ended without a night in bed leaves this night's offer unused.
    work.running = null;
    await decisions.watch.observe(h.runtime.snapshot);
    assert.equal(raised(), 1);
    await clock.settle(decisions.settled(), 20_000);
  } finally { decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});

test("a bedtime answer that returns after a sleep step began is dropped as no longer eligible", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  const work = ordinary(h);
  const sleeping = new AbortController();
  decisions.underCover = async () => true;
  h.action.reply(HOME);
  const release = h.hold();
  h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "white_bed", count: 1, families: ["bed"] }], clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1, sleeping: false } };
  try {
    await decisions.watch.observe(h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length === 1);
    work.running = { step: { skill: "sleep" }, controller: sleeping };
    release();
    await clock.settle(decisions.settled(), 20_000);
    assert.equal(h.situations().find((e) => e.event === "ended" && e.situation === "bedtime")?.detail, "no longer eligible");
    assert.deepEqual(h.stack, [work]);
    assert.equal(sleeping.signal.aborted, false);
  } finally { decisions.stopFor(null); await h.stop(); }
  assert.equal(clock.pendingGlobalTimers(), 0);
});
