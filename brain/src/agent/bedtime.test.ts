// Bedtime eligibility, observed-night ownership and its independent menu.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime, testPersona } from "../testing.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import { SituationWatch, type SituationHost, type SituationInfo, type SituationKind } from "./situations.ts";
import { situationView } from "./situation-options.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { ordinary, setup } from "./situation-fixtures.test.ts";

const bed = [{ name: "arbitrary", count: 1, families: ["bed"] }];
const snapshot = (time = 12_542, extra: Partial<BotSnapshot> = {}): BotSnapshot => ({ ...new FakeRuntime().snapshot, inventory: bed, lastDeath: null, clock: { timeOfDay: time, phase: "night", minutesUntilChange: null, sleeping: false }, ...extra });
test("a running night dig with minutes answers the whole night", async () => {
  const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install();
  const h = setup(clock);
  h.runtime.snapshot = snapshot();
  ordinary(h).running = { step: { skill: "dig_shelter", minutes: 9 }, controller: new AbortController() };
  try { assert.equal(h.agent["situations"].answeringNight(), "night"); }
  finally { await h.stop(); }
});
/** Only cover I/O is substituted; all lifecycle transitions belong to the real watch. */
function fixture() {
  const raised: SituationInfo[] = [], ended: SituationKind[] = [];
  const host: SituationHost = { persona: testPersona(), random: () => 0.9999, status: async () => snapshot(), underCover: async () => true, busy: () => [], answeringNight: () => "night", raise: (info) => { raised.push(info); }, end: (kind) => { ended.push(kind); } };
  return { host, watch: new SituationWatch(host), raised, ended };
}

test("bedtime has inclusive boundaries and its sleep menu ignores the later dusk draw", async () => {
  for (const [time, count] of [[12_541, 0], [12_542, 1], [23_458, 1], [23_459, 0], [13_000, 1]]) {
    const f = fixture();
    await f.watch.observe(snapshot(time));
    assert.equal(f.raised.filter((info) => info.kind === "bedtime").length, count, `tick ${time}`);
    const view = situationView({ info: { kind: "bedtime", cause: "beds work now", raisedAt: 0 }, snapshot: snapshot(time), places: [], objective: null, ordinary: null, pushed: false, skills: ["sleep", "dig_shelter"], boldness: "cautious", deaths: { total: 0, atNight: 0 }, night: false, timeOfDay: time! });
    assert.equal(view.options.some((option) => option.label === "sleep"), count === 1);
    assert.match(view.options[0]!.form, /carry on/u);
  }
});

test("bed eligibility is family or respawn based, and missing facts never consume it", async () => {
  for (const change of [
    { inventory: [] }, { inventory: [], respawn: { kind: "world_spawn", position: { x: 0, y: 64, z: 0 }, distance: 0 } }, { inventory: [{ name: "bedrock", count: 1, families: [] }] },
    { clock: undefined }, { clock: { phase: null, timeOfDay: 13_000, minutesUntilChange: null } },
    { dimension: "unknown" }, { health: 0 }, { clock: { phase: "night", timeOfDay: 13_000, minutesUntilChange: null, sleeping: true } },
  ] satisfies Partial<BotSnapshot>[]) {
    const f = fixture();
    await f.watch.observe(snapshot(13_000, change));
    assert.equal(f.raised.length, 0);
    await f.watch.observe(snapshot(13_001));
    assert.deepEqual(f.raised.map(({ kind }) => kind), ["bedtime"]);
  }
  const f = fixture();
  Object.assign(f.host, { persona: testPersona({ skills: ["go_to"] }) });
  await f.watch.observe(snapshot());
  assert.equal(f.raised.length, 0);
  Object.assign(f.host, { persona: testPersona() });
  await f.watch.observe(snapshot(13_000, { inventory: [], respawn: { kind: "bed", position: { x: 90, y: 64, z: 0 }, distance: 90 } }));
  assert.deepEqual(f.raised.map(({ kind }) => kind), ["bedtime"]);
});

test("only observed day rearms bedtime; stops, death, carry on and bed churn do not", async () => {
  const f = fixture();
  for (const time of [12_542, 13_000, 12_542, 12_541, 23_458]) await f.watch.observe(snapshot(time));
  f.watch.invalidate();
  await f.watch.observe(snapshot(13_000, { inventory: [], health: 0 }));
  await f.watch.observe(snapshot(13_001));
  assert.deepEqual(f.raised.map(({ kind }) => kind), ["bedtime"]);
  await f.watch.observe(snapshot(1_000));
  await f.watch.observe(snapshot(12_542));
  assert.deepEqual(f.raised.map(({ kind }) => kind), ["bedtime", "bedtime"]);
});

test("cover I/O cannot swallow bedtime or let it raise after a stop", async () => {
  const f = fixture();
  f.host.answeringNight = () => null;
  Object.assign(f.host, { random: () => 0 });
  let release!: (covered: boolean) => void;
  f.host.underCover = () => new Promise<boolean>((resolve) => { release = resolve; });
  const first = f.watch.observe(snapshot(12_100));
  const next = f.watch.observe(snapshot());
  assert.deepEqual(f.raised.map(({ kind }) => kind), ["bedtime"]);
  f.watch.invalidate();
  release(true);
  await Promise.all([first, next]);
  f.host.underCover = async () => true;
  await f.watch.observe(snapshot(13_000));
  assert.deepEqual(f.raised.map(({ kind }) => kind), ["bedtime"]);
});
