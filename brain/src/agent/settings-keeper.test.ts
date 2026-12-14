// Between-step settings: a revision read while the stance is in force is recorded before a dig edit moves it on.
import assert from "node:assert/strict";
import test from "node:test";
import { BUILT_IN_STANCES } from "../combat-stances.ts";
import { FakeRuntime, testPersona } from "../testing.ts";
import { keepAgentSettings } from "./settings-keeper.ts";
import { StanceKeeper } from "./stance-keeper.ts";

const defaults = {
  engagement: "respond_to_threats", hide: "when_recovery_possible", engage_min_health: 12,
  critical_health: 8, recover_to_health: 18, prefer_ranged: false, fight_margin: 1.5,
  melee: true, bow: true, shield: true, terrain: { dig: true, place: true },
};

test("a dig edit records the incoming revision under the stance in force before it moves on", async () => {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, combatDefaults: defaults, combatSet: {}, responding: false } };
  const keeper = new StanceKeeper({ runtime, stances: BUILT_IN_STANCES, log: () => undefined }, "balanced");
  const base = testPersona();
  const persona = { ...base, settings: { ...base.settings, digStraightDown: true } };
  const logs: string[] = [];
  const after = await keepAgentSettings(runtime.snapshot, { runtime, persona, keeper, log: (line) => { logs.push(line); } });
  assert.deepEqual(runtime.digSettings, [true]);
  assert.equal(after.policy?.revision, "r1+");
  assert.equal(keeper.stanceAt("r1"), "balanced");
});
