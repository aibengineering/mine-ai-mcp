// Situation lifecycle: dawn, orders, deaths and respawn, stop and open sky.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { SKILL_NAMES } from "../actions.ts";
import { testPersona } from "../testing.ts";
import { CARRY, FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";
import { newWork } from "./work.ts";

for (const underOrder of [false, true]) test(`dawn ends the night situation ${underOrder ? "under an order" : "at home during craft"} and resumes the set-aside work`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h);
  h.runtime.durations.navigate = 0;
  h.runtime.durations.craft_item = 100_000;
  h.action.reply(FETCH, HOME, { step: { skill: "craft_item", item: "stick", count: 4 } }, ...(underOrder ? [HOME, CARRY] : []), FETCH);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "craft_item"));
    const event = h.stack.at(-1)!;
    if (underOrder) {
      h.runtime.durations.navigate = 100;
      h.agent["take"]({ text: "walk for Alice", requester: "Alice", purpose: null });
      await reaches(clock, () => h.stack.at(-1)?.running?.step.skill === "go_to");
    }
    h.runtime.durations.collect_block = 0;
    await h.sample({ clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 13_083 / 1_200, sleeping: false } });
    await reaches(clock, () => !h.stack.includes(event));
    assert.equal(h.situations().filter((entry) => entry.event === "ended" && entry.detail === "day came").length, 1);
    await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
  } finally { await h.stop(); }
});

test("dawn while dig_shelter climbs out does not cut it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  const controller = new AbortController();
  const event = newWork({ text: "night", requester: null, purpose: null }, null, { info: { kind: "night", cause: "Night", raisedAt: 0 }, order: null, told: true });
  event.running = { step: { skill: "dig_shelter" }, controller };
  h.stack.push(event);
  h.agent["situations"].end("night", "day came", h.runtime.snapshot);
  await flush();
  assert.equal(controller.signal.aborted, false);
  assert.ok(h.stack.includes(event));
  event.running = null;
  await h.agent["situations"].settled();
  assert.equal(h.stack.includes(event), false);
  assert.equal(h.situations().at(-1)?.detail, "day came");
});

for (const whispered of [false, true]) test(`a new ${whispered ? "whispered " : ""}order during a held event keeps running when the old answer returns`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h, "Bob");
  h.hold()();
  const answer = h.hold();
  h.action.reply(FETCH);
  h.chat.reply({ say: "The work changed." });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    h.agent["take"]({ text: "new walk", requester: "Alice", purpose: null }, whispered ? "Alice" : null);
    h.action.reply(HOME, FETCH);
    answer();
    await reaches(clock, () => h.stack.at(-1)?.running !== null && h.stack.at(-1)?.objective.requester === "Alice");
    assert.equal(h.situations().at(-1)?.detail, "the work changed");
    assert.equal(h.stack.some((entry) => entry.situation !== null), false);
    assert.equal(h.stack.at(-1)?.running?.controller.signal.aborted, false);
    assert.equal(h.chat.requests.length, 1);
  } finally { await h.stop(); }
});

test("one order hears each of two event decisions once, including a whispered answer", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h, "Bob").whisperTo = "Bob";
  h.action.reply(FETCH, CARRY, CARRY);
  h.chat.reply({ say: "Night choice." }, { say: "Health choice." });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await h.sample({ health: 7 });
    await reaches(clock, () => h.runtime.said.length === 2);
    assert.equal(h.chat.requests.length, 2);
    assert.ok(h.runtime.submitted.filter((call) => call.tool === "send_message").every((call) => call.input.to === "Bob"));
    await h.sample({});
    assert.equal(h.chat.requests.length, 2);
  } finally { await h.stop(); }
});

test("low health on top of night closes after its step recovers and night goes on", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, HOME, HOME, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.at(-1)?.running?.step.skill === "go_to");
    h.runtime.durations.navigate = 100;
    await h.sample({ health: 7 });
    await reaches(clock, () => h.stack.at(-1)?.situation?.info.kind === "low_health" && h.stack.at(-1)?.running !== null);
    const low = h.stack.at(-1)!;
    await h.sample({ health: 20 });
    assert.equal(low.running?.controller.signal.aborted, false, "recovery never cuts the running step");
    assert.ok(h.stack.includes(low));
    await reaches(clock, () => !h.stack.includes(low));
    await reaches(clock, () => h.stack.at(-1)?.situation?.info.kind === "night");
    assert.equal(h.situations().filter((entry) => entry.event === "ended" && entry.situation === "low_health").length, 1);
  } finally { await h.stop(); }
});

for (const held of [false, true]) test(`a second death ends ${held ? "a held respawn decision before respawn" : "the running respawn situation"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const release = held ? h.hold() : () => {};
  if (!held) h.action.reply(HOME);
  try {
    await h.start();
    h.runtime.die("Zombie");
    await h.sample({});
    await reaches(clock, () => held ? h.action.requests.length === 1 : h.runtime.submitted.some((call) => call.tool === "navigate"));
    await h.sample({ health: 0 });
    await clock.settle(h.agent["situations"].settled(), 500);
    if (!held) await reaches(clock, () => h.situations().some((entry) => entry.event === "ended"));
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
    h.runtime.die("Skeleton");
    h.action.reply(CARRY);
    await h.sample({ health: 20 });
    await reaches(clock, () => h.situations().filter((entry) => entry.event === "raised" && entry.situation === "respawn").length === 2);
    assert.equal(h.action.requests.length, 2);
    if (held) {
      await clock.settle(h.agent["situations"].settled(), 500);
      h.action.reply(HOME);
      release();
      await flush();
      assert.equal(h.runtime.submitted.some((call) => call.tool === "navigate"), false, "the old respawn answer cannot submit go_to");
    }
  } finally { await h.stop(); }
});

test("a respawn detaches a held night decision before raising its decision", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.hold()();
  h.hold();
  h.action.reply(FETCH);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    h.runtime.die("Zombie");
    h.action.reply(CARRY);
    await h.sample({});
    await reaches(clock, () => h.situations().some((entry) => entry.event === "decided" && entry.situation === "respawn"));
    assert.ok(h.situations().some((entry) => entry.event === "ended" && entry.situation === "night" && entry.detail === "died"));
  } finally { await h.stop(); }
});

test("later respawn call past five wall minutes keeps go back (no wall cut, spec D5) and refreshes age", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.navigate = 100;
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    h.runtime.die("Zombie");
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { ...h.runtime.snapshot.lastDeath!, minutesAgo: 2 } };
    await h.sample({});
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /go back for your things/u);
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { ...h.runtime.snapshot.lastDeath!, minutesAgo: 6 } };
    await reaches(clock, () => h.action.requests.length >= 2);
    const later = h.action.requests[1]?.at(-1)?.content ?? "";
    assert.match(later, /go back for your things: \{"skill":"recover_items"\}/u);
    assert.doesNotMatch(later, /no longer takes them/u);
    assert.match(later, /last death 6 min ago/u);
  } finally { await h.stop(); }
});

// Plan 2026-12-11-l5-death-trips-a2 Task 4: the agent's trip memory reaches the respawn menu through the situation host.
// Set 58 (r58f, r58g, r58h): a trip still running with no death since its start is offered, not hidden; a trip that ended in a death is hidden.
for (const [name, ended, offered] of [["a trip still running, no death since its start (the work call started it before the respawn question)", false, true], ["a trip that ended in a death", true, false]] as const) test(`the respawn menu of the agent hides go back for a pile already tried from here, and offers a running trip: ${name}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    h.runtime.die("Zombie");
    const trips = h.agent["failedSteps"];
    trips.beginPileTrip(h.runtime.snapshot);
    if (ended) trips.endPileTrip({ status: "stopped" }, true);
    await h.sample({});
    await reaches(clock, () => h.action.requests.length >= 1);
    const menu = h.situations().find((entry) => entry.event === "raised" && entry.situation === "respawn");
    if (offered) {
      assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /go back for your things: \{"skill":"recover_items"\}/u);
      assert.ok(menu?.options?.includes("go back for your things"));
    } else {
      assert.doesNotMatch(h.action.requests[0]?.at(-1)?.content ?? "", /go back for your things: \{"skill":"recover_items"\}/u);
      assert.ok(menu?.hidden?.includes("go back for your things: already tried from here with the same things; it is offered again when where you stand or what you carry changes"));
    }
  } finally { await h.stop(); }
});

// Set 58 (T8 point 3): the respawn answer `go back for your things` while the trip runs keeps the running step (neither stopped nor begun again).
test("a respawn answer that picks go back while its trip runs keeps the running step: not stopped, no second pick", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const RECOVER = { step: { skill: "recover_items" as const } };
  h.action.reply(RECOVER, RECOVER);
  h.runtime.durations.pick_up_items = 100_000;
  const death = { dimension: "overworld", position: { x: 10, y: 64, z: 0 }, observedAt: "2026-11-16T10:00:00Z", minutesAgo: 1, cause: "Zombie", worldTicksAgo: 840, carried: [{ item: "stone", count: 4 }] };
  h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: death, recentDeaths: [death] };
  const work = ordinary(h);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "pick_up_items"));
    const running = work.running!;
    const step = running.step;
    h.agent["situations"].raise({ kind: "respawn", cause: "respawn", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length >= 2);
    await clock.settle(h.agent["situations"].settled(), 20_000);
    assert.match(h.action.requests[1]?.at(-1)?.content ?? "", /recover_items is running, on its way to your things; carry on keeps it\./u);
    assert.ok(h.situations().some((entry) => entry.event === "decided" && entry.situation === "respawn" && entry.choiceForm === '{"skill":"recover_items"}'));
    assert.equal(work.running?.step, step, "the running step is the same step");
    assert.equal(running.controller.signal.aborted, false, "the running step is not stopped");
    assert.deepEqual(h.runtime.cancelled, []);
    assert.equal(h.runtime.submitted.filter((call) => call.tool === "pick_up_items").length, 1, "no second pick is begun");
  } finally { await h.stop(); }
});

// Set 58 (T8 review item 2): the kept step is run to its end, as any step is: no stale respawn is left and the work call after it goes on.
test("a kept recover_items step ends as any step does: the respawn menu is over and the work call after it goes on without its fact", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const RECOVER = { step: { skill: "recover_items" as const } };
  h.action.reply(RECOVER, CARRY);
  h.runtime.durations.pick_up_items = 200;
  const death = { dimension: "overworld", position: { x: 10, y: 64, z: 0 }, observedAt: "2026-11-16T10:00:00Z", minutesAgo: 1, cause: "Zombie", worldTicksAgo: 840, carried: [{ item: "stone", count: 4 }] };
  h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: death, recentDeaths: [death] };
  const work = ordinary(h);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "pick_up_items"));
    h.agent["situations"].raise({ kind: "respawn", cause: "respawn", raisedAt: 0 }, h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length >= 2);
    await clock.settle(h.agent["situations"].settled(), 20_000);
    await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
    assert.equal(h.runtime.submitted.filter((call) => call.tool === "pick_up_items").length, 1, "the kept step is the only pick");
    assert.equal(work.steps.length, 1, "the kept step is the only step record: it ran to its end once");
    assert.deepEqual(h.runtime.cancelled, [], "the kept step ends by itself, not stopped");
    assert.equal(h.stack.some((entry) => entry.situation?.info.kind === "respawn"), false, "no respawn is left on the stack");
    assert.ok(h.action.requests.slice(2).every((turns) => !/recover_items is running/u.test(turns.at(-1)?.content ?? "")), "no work call after the step carries the running fact");
  } finally { await h.stop(); }
});

test("a later respawn prompt follows its newest snapshot: items back in the inventory drop the pile sentence, its facts and go back; the respawn place stays the one at the raise", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.durations.navigate = 100;
  h.action.reply(HOME, CARRY);
  try {
    await h.start();
    h.runtime.die("Zombie");
    const died = { ...h.runtime.snapshot.lastDeath!, carried: [{ item: "stone", count: 2 }] };
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: died, recentDeaths: [died] };
    await h.sample({});
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    const work = h.stack.find((item) => item.situation?.info.kind === "respawn")!;
    const raised = work.situation!.info;
    assert.match(h.action.requests[0]?.at(-1)?.content ?? "", /Your things lie at that place/u);
    h.runtime.snapshot = { ...h.runtime.snapshot, inventory: [{ name: "stone", count: 2 }], respawn: { kind: "bed", position: { x: 150, y: 70, z: 40 }, distance: null }, lastDeath: { ...died, minutesAgo: 6 }, recentDeaths: [{ ...died, minutesAgo: 6 }] };
    await reaches(clock, () => h.action.requests.length >= 2);
    const later = h.action.requests[1]?.at(-1)?.content ?? "";
    assert.match(later, /last death 6 min ago/u);
    assert.doesNotMatch(later, /go back for your things/u);
    assert.doesNotMatch(later, /Your things lie|dropped things vanish/u);
    assert.match(later, /and respawned at 0 64 0\./u);
    assert.doesNotMatch(later, /150 70 40/u);
    assert.equal(work.situation!.info, raised);
  } finally { await h.stop(); }
});

for (const night of [true, false]) test(`a respawn that carried nothing with one option is ${night ? "skipped at night" : "raised by day"}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  // Without the fight reflex and the dig, carry on is the only option: the night menu then has nothing to choose.
  const h = setup(clock, { persona: { ...testPersona(), skills: SKILL_NAMES.filter((skill) => skill !== "combat_stance" && skill !== "dig_shelter") } });
  h.action.reply(CARRY);
  try {
    await h.start();
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: night ? { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } : { phase: "day", timeOfDay: 2_000, minutesUntilChange: 10 } };
    h.runtime.die("Zombie");
    h.runtime.snapshot = { ...h.runtime.snapshot, lastDeath: { ...h.runtime.snapshot.lastDeath!, carried: [] } };
    await h.sample({});
    await reaches(clock, () => h.situations().some((entry) => (entry.event === "raised" || entry.event === "skipped") && entry.situation === "respawn"));
    const entry = h.situations().find((item) => item.situation === "respawn" && (item.event === "raised" || item.event === "skipped"))!;
    assert.equal(entry.event, night ? "skipped" : "raised");
    if (night) assert.equal(entry.reason, "one option");
    assert.deepEqual(entry.offeredForms, ['{"done":"carry on"}']);
  } finally { await h.stop(); }
});

test("a player's stop ends pushed situations and decisions; the night stays handled", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.stack.at(-1)?.running?.step.skill === "go_to");
    h.agent["stopWorkOf"]("Bob");
    await h.sample({});
    assert.equal(h.stack.length, 0);
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 1);
    assert.equal(h.situations().filter((entry) => entry.event === "raised").length, 1);
  } finally { await h.stop(); }
});

test("a covered bot at dusk has the open-sky report on, with no night event (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  const decisions = h.agent["situations"];
  decisions.underCover = async () => true;
  ordinary(h);
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    assert.equal(h.runtime.snapshot.policy?.reportOpenSky, false);
    await h.night();
    await reaches(clock, () => h.runtime.snapshot.policy?.reportOpenSky === true);
    assert.equal(h.runtime.snapshot.policy?.reportOpenSky, true);
    assert.equal(h.situations().filter((entry) => entry.event === "raised").length, 0);
  } finally { await h.stop(); }
});

test("an order on top of a covered night sets the open-sky report on as for an own goal (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  h.agent["situations"].underCover = async () => true;
  ordinary(h, "Bob");
  h.action.reply(FETCH, HOME);
  try {
    await h.start();
    await h.night();
    await reaches(clock, () => h.runtime.snapshot.policy?.reportOpenSky === true);
    assert.equal(h.situations().filter((entry) => entry.event === "raised").length, 0);
  } finally { await h.stop(); }
});

test("a fallback poll sets the open-sky report like any observation (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false }, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  h.agent["situations"].underCover = async () => true;
  await h.agent["situations"].poll();
  assert.equal(h.runtime.snapshot.policy?.reportOpenSky, true);
});

test("a held open-sky write never holds back a fallback poll (plan 2026-11-15-p4-18-night-reflex-l2-part2 T9)", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = { ...h.runtime.snapshot, clock: { timeOfDay: 12_100, phase: "day", minutesUntilChange: 442 / 1_200, sleeping: false }, policy: { revision: "r1", digStraightDown: false, reportOpenSky: false } };
  h.agent["situations"].underCover = async () => true;
  let writes = 0;
  h.runtime.setReportOpenSky = () => { writes++; return new Promise<boolean>(() => undefined); };
  await h.agent["situations"].poll();
  assert.equal(writes, 1);
});

test("stop while a cover read is held raises nothing after release", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH);
  let release!: () => void;
  const held = new Promise<boolean>((resolve) => { release = () => resolve(false); });
  const decisions = h.agent["situations"];
  const cover = decisions.underCover.bind(decisions);
  let reading = false;
  decisions.underCover = () => { reading = true; return held; };
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => reading);
    h.agent["stopWorkOf"]("Bob");
    release();
    await flush();
    assert.equal(h.situations().length, 0);
    assert.equal(h.action.requests.length, 1);
  } finally { release(); decisions.underCover = cover; await h.stop(); }
});

test("an order above a pushed situation completes then resumes it", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  ordinary(h);
  h.action.reply(FETCH, HOME, { step: { ...HOME.step, x: 200 } }, CARRY, { step: { ...HOME.step, x: 300 } });
  try {
    await h.start();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "collect_block"));
    await h.night();
    await reaches(clock, () => h.runtime.submitted.some((call) => call.tool === "navigate"));
    const event = h.stack.at(-1)!;
    h.runtime.durations.navigate = 10;
    h.agent["take"]({ text: "new order", requester: "Alice", purpose: null });
    await reaches(clock, () => h.runtime.submitted.some((call) => call.input.x === 300));
    assert.equal(h.stack.at(-1), event);
    assert.equal(h.situations().filter((entry) => entry.event === "ended").length, 0);
  } finally { await h.stop(); }
});

test("dawn drops an idle held decision and the next order finishes", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  h.hold();
  h.runtime.durations.navigate = 0;
  try {
    await h.start();
    await h.night();
    await reaches(clock, () => h.action.requests.length === 1);
    await h.sample({ clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 13_083 / 1_200, sleeping: false } });
    await clock.settle(h.agent["situations"].settled(), 500);
    h.action.reply(HOME, CARRY);
    h.agent["take"]({ text: "walk", requester: "Alice", purpose: null });
    await reaches(clock, () => h.events.some((event) => event.kind === "step" && event.outcome === "done"));
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 1);
  } finally { await h.stop(); }
});

test("a stale fallback status answer cannot detach the new life's held respawn decision", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const decisions = h.agent["situations"];
  h.runtime.die("Zombie");
  decisions.observe(h.runtime.snapshot);
  await flush();
  const held = h.runtime.holdNextStatus();
  const read = decisions.status();
  await clock.settle(held.started, 500);
  h.hold();
  try {
    h.runtime.die("Skeleton");
    decisions.observe(h.runtime.snapshot);
    await reaches(clock, () => h.action.requests.length === 1);
    held.release();
    await read;
    await flush();
    assert.equal(h.situations().filter((event) => event.event === "ended").length, 0);
  } finally { held.release(); decisions.stopFor(null); await h.stop(); }
});
