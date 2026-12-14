// Standing stance keeping, refusal recovery and serialized model choices.
import assert from "node:assert/strict";
import test from "node:test";
import { BUILT_IN_STANCES, stancesOf } from "../combat-stances.ts";
import { FakeRuntime } from "../testing.ts";
import { StanceKeeper, type CombatStanceEntry } from "./stance-keeper.ts";

const defaults = {
  engagement: "respond_to_threats", hide: "when_recovery_possible", engage_min_health: 12,
  critical_health: 8, recover_to_health: 18, prefer_ranged: false, fight_margin: 1.5,
  melee: true, bow: true, shield: true, terrain: { dig: true, place: true },
};

/** Shared runtime's policy seam mirrors status-snapshot's defaults and standing-only overrides. */
function setup(start = "balanced", stances = BUILT_IN_STANCES) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, combatDefaults: defaults, combatSet: {}, responding: false } };
  const logs: string[] = [], journal: CombatStanceEntry[] = [], notes: string[] = [];
  const keeper = new StanceKeeper({ runtime, stances, log: (line) => { logs.push(line); },
    journal: (entry) => { journal.push(entry); }, note: async (name) => { notes.push(name); }, fights: () => "last 1 fights: other stance fled 1, lost 0 health" }, start);
  return { runtime, keeper, logs, journal, notes };
}

test("default policy and a hunt's effective bow suppression require no standing edit", async () => {
  const { runtime, keeper } = setup();
  runtime.snapshot = { ...runtime.snapshot, combat: { melee: null, bow: null, arrows: 0, shield: null } };
  assert.equal(await keeper.keep(runtime.snapshot), "in_force");
  assert.deepEqual(runtime.combatEdits, []);
  assert.equal(keeper.stanceAt("r1"), "balanced");
  assert.equal(keeper.stanceAt("unseen"), null);
  assert.deepEqual(keeper.view(runtime.snapshot), { name: "balanced", inForce: true, configured: defaults, refused: null,
    fights: "last 1 fights: other stance fled 1, lost 0 health" });
});

test("a stance sends the complete combat part once, survives death, and repairs a host restart", async () => {
  const { runtime, keeper, journal } = setup("defend_and_run");
  assert.equal(await keeper.keep(runtime.snapshot), "sent");
  assert.deepEqual(runtime.combatEdits, [{ revision: "r1", reason: "combat stance defend_and_run", changes: {
    ...defaults, engagement: "defend_only", hide: "when_exposed", engage_min_health: 16,
    critical_health: 12, recover_to_health: 20, prefer_ranged: true, fight_margin: 2.5,
  } }]);
  assert.equal(keeper.stanceAt("r1+"), "defend_and_run");
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "respawn" } };
  assert.equal(await keeper.keep(runtime.snapshot), "in_force");
  assert.equal(runtime.combatEdits.length, 1);
  assert.equal(keeper.stanceAt("respawn"), "defend_and_run");
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "restart", combatSet: {} } };
  assert.equal(await keeper.keep(runtime.snapshot), "sent");
  assert.deepEqual(journal.at(-1), { kind: "combat_stance", name: "defend_and_run", by: "reapplied", applied: true, refused: null });
  assert.equal(keeper.view(runtime.snapshot).configured?.prefer_ranged, true);
});

test("session values do not count as standing, and switching restores omitted fields to defaults", async () => {
  const stances = stancesOf({ combatStances: { quiet: { bow: false, terrain: { dig: false } } } });
  const { runtime, keeper } = setup("quiet", stances);
  // Status excludes session overrides, even when effective values match the stance (1c).
  assert.equal(await keeper.keep(runtime.snapshot), "sent");
  assert.deepEqual(keeper.view(runtime.snapshot).configured?.terrain, { dig: false, place: true });
  assert.equal((await keeper.choose("balanced")).result, "sent");
  assert.equal(runtime.combatEdits.at(-1)?.changes.bow, true);
  assert.deepEqual(runtime.combatEdits.at(-1)?.changes.terrain, { dig: true, place: true });
});

for (const error of ["Error: [POLICY_REVISION_STALE] read again", "Error: [POLICY_SETTLING] wait", "fetch failed", "[MINECRAFT_DISCONNECTED] lost connection"]) {
  test(`${error}: keep waits without marking a permanent refusal`, async () => {
    const { runtime, keeper, logs } = setup("defend_and_run");
    runtime.combatAnswer = { error };
    assert.equal(await keeper.keep(runtime.snapshot), "waiting");
    assert.equal(keeper.view(runtime.snapshot).refused, null);
    runtime.combatAnswer = { error };
    assert.equal(await keeper.keep(runtime.snapshot), "waiting");
    assert.equal(logs.length, 1);
    assert.equal(await keeper.keep(runtime.snapshot), "sent");
  });
}

test("a transport failure during restart reapplication can recover on identical healthy defaults", async () => {
  const { runtime, keeper } = setup("defend_and_run");
  await keeper.keep(runtime.snapshot);
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "restart", combatSet: {} } };
  runtime.combatAnswer = { error: "[BODY_RESTARTED] lost session" };
  assert.equal(await keeper.keep(runtime.snapshot), "waiting");
  assert.equal(await keeper.keep(await runtime.status()), "sent");
  assert.equal(keeper.view(runtime.snapshot).inForce, true);
});

for (const transport of ["error", "throws"] as const) {
test(`schema refusal (${transport}) is marked per stance and defaults, sanitized, and cleared by a choice`, async () => {
  const { runtime, keeper, journal, logs } = setup("defend_and_run");
  runtime.combatAnswer = { [transport]: "[MCP_CALL_FAILED] bad; value|\nread policy" } as { error: string } | { throws: string };
  assert.equal(await keeper.keep(runtime.snapshot), "refused");
  for (let i = 0; i < 3; i++) assert.equal(await keeper.keep(runtime.snapshot), "refused");
  assert.equal(runtime.combatEdits.length, 1);
  assert.equal(logs.length, 1);
  assert.deepEqual(journal.filter((entry) => entry.by === "reapplied"), []);
  assert.doesNotMatch(keeper.view(runtime.snapshot).refused!, /[;|\n]/u);
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, combatDefaults: { ...defaults, fight_margin: 2 } } };
  assert.equal(await keeper.keep(runtime.snapshot), "sent");
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, combatDefaults: defaults, combatSet: {} } };
  assert.equal((await keeper.choose("defend_and_run")).result, "sent");
  assert.equal(keeper.view(runtime.snapshot).refused, null);
  assert.equal((await keeper.choose("stand-and-fight")).result, "sent");
  assert.equal(keeper.chosen, "stand_and_fight");
  assert.equal(keeper.view(runtime.snapshot).refused, null);
});
}

test("refusal text keeps 79 and 80 characters and cuts 81 to 80 with an ellipsis", async () => {
  for (const length of [79, 80, 81]) {
    const { runtime, keeper } = setup("defend_and_run");
    const tag = "[POLICY_UNKNOWN_PATH] ";
    const text = tag + "x".repeat(length - tag.length);
    runtime.combatAnswer = { error: text };
    assert.equal(await keeper.keep(runtime.snapshot), "refused");
    assert.equal(keeper.view(runtime.snapshot).refused, length > 80 ? `${text.slice(0, 79)}…` : text);
  }
});

for (const error of ["Error: [POLICY_SETTLING] wait", "fetch failed"]) {
  test(`choose leaves ${error} to the next step rather than retrying now`, async () => {
    const { runtime, keeper } = setup();
    runtime.combatAnswer = { error };
    const choice = await keeper.choose("defend_and_run");
    assert.equal(choice.result, "waiting");
    assert.match(choice.detail, /chosen; it takes effect before the next step; last 1 fights:/u);
    assert.equal(runtime.combatEdits.length, 1);
  });
}

test("merged health is refused locally below recovery, but allowed at equality", async () => {
  const stances = stancesOf({ combatStances: { invalid: { engage_min_health: 19 }, equal: { engage_min_health: 18 } } });
  const { runtime, keeper } = setup("invalid", stances);
  assert.equal(await keeper.keep(runtime.snapshot), "refused");
  assert.match(keeper.view(runtime.snapshot).refused!, /recover_to_health.*engage_min_health/u);
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "r2", combatSet: { engage_min_health: 19 } } };
  assert.equal(await keeper.keep(runtime.snapshot), "refused");
  assert.equal(keeper.stanceAt("r2"), null);
  assert.deepEqual(runtime.combatEdits, []);
  assert.equal((await keeper.choose("equal")).result, "sent");
});

const defendAndRunStanding = {
  engagement: "defend_only", hide: "when_exposed", engage_min_health: 16, critical_health: 12,
  recover_to_health: 20, prefer_ranged: true, fight_margin: 2.5,
};

test("a stance refused at r1 that the standing policy now matches is in force at r2, and a later repair sends", async () => {
  const { runtime, keeper, journal } = setup("defend_and_run");
  runtime.combatAnswer = { error: "[POLICY_UNKNOWN_PATH] bad path" };
  assert.equal(await keeper.keep(runtime.snapshot), "refused");
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r2", digStraightDown: false, combatDefaults: defaults,
    combatSet: defendAndRunStanding, responding: false } };
  assert.equal(await keeper.keep(runtime.snapshot), "in_force");
  assert.equal(keeper.view(runtime.snapshot).refused, null);
  assert.equal(keeper.view(runtime.snapshot).inForce, true);
  assert.equal(keeper.stanceAt("r2"), "defend_and_run");
  assert.equal(runtime.combatEdits.length, 1);
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "r3", combatSet: {} } };
  assert.equal(await keeper.keep(runtime.snapshot), "sent");
  assert.equal(runtime.combatEdits.length, 2);
  assert.equal(keeper.stanceAt("r3+"), "defend_and_run");
  assert.deepEqual(journal.at(-1), { kind: "combat_stance", name: "defend_and_run", by: "reapplied", applied: true, refused: null });
});

test("a refusal at a first start journals no reapplication, a refusal after an applied stance does", async () => {
  const first = setup("defend_and_run");
  first.runtime.combatAnswer = { error: "[POLICY_UNKNOWN_PATH] bad path" };
  assert.equal(await first.keeper.keep(first.runtime.snapshot), "refused");
  assert.deepEqual(first.journal.filter((entry) => entry.by === "reapplied"), []);

  const later = setup("defend_and_run");
  assert.equal(await later.keeper.keep(later.runtime.snapshot), "sent");
  later.runtime.combatAnswer = { error: "[POLICY_UNKNOWN_PATH] bad path" };
  later.runtime.snapshot = { ...later.runtime.snapshot, policy: { ...later.runtime.snapshot.policy!, revision: "restart", combatSet: {} } };
  assert.equal(await later.keeper.keep(later.runtime.snapshot), "refused");
  assert.equal(later.journal.at(-1)?.by, "reapplied");
  assert.equal(later.journal.at(-1)?.applied, false);
});

test("automatic reapplication waits during a response but a fresh choice sends", async () => {
  const { runtime, keeper } = setup("defend_and_run");
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, responding: true } };
  assert.equal(await keeper.keep(runtime.snapshot), "waiting");
  assert.deepEqual(runtime.combatEdits, []);
  assert.equal((await keeper.choose("stand_and_fight")).result, "sent");
});

test("unsupported stance fields are omitted and logged once per name", async () => {
  const { runtime, keeper, logs } = setup("defend_and_run");
  const { fight_margin: _unsupported, ...olderDefaults } = defaults;
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, combatDefaults: olderDefaults } };
  assert.equal(await keeper.keep(runtime.snapshot), "sent");
  assert.equal("fight_margin" in runtime.combatEdits[0]!.changes, false);
  assert.equal(await keeper.keep(runtime.snapshot), "in_force");
  assert.equal(logs.length, 1);
});

for (const policy of [null, { revision: "old", digStraightDown: false }]) {
  test(`missing combat defaults (${policy?.revision ?? "no policy"}) preserves the choice for a later step`, async () => {
    const { runtime, keeper } = setup();
    runtime.snapshot = { ...runtime.snapshot, policy };
    assert.equal(await keeper.keep(runtime.snapshot), "no_combat_part");
    const choice = await keeper.choose("defend_and_run");
    assert.equal(choice.result, "no_combat_part");
    assert.match(choice.detail, /chosen; it takes effect before the next step/u);
    assert.equal(keeper.view(runtime.snapshot).configured, null);
    assert.deepEqual(runtime.combatEdits, []);
  });
}

test("choose refreshes a stale revision once and records the choice and model journal", async () => {
  const { runtime, keeper, notes, journal } = setup();
  runtime.combatAnswer = { error: "Error: [POLICY_REVISION_STALE] read again" };
  const held = runtime.holdNextCombat();
  const chosen = keeper.choose("defend_and_run");
  await held.started;
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "r2" } };
  held.release();
  assert.equal((await chosen).result, "sent");
  assert.deepEqual(runtime.combatEdits.map((edit) => edit.revision), ["r1", "r2"]);
  assert.deepEqual(notes, ["defend_and_run"]);
  assert.deepEqual(journal.at(-1), { kind: "combat_stance", name: "defend_and_run", by: "model", applied: true, refused: null });
});

test("a twice-stale choice stops after its one fresh retry", async () => {
  const { runtime, keeper } = setup();
  const held = runtime.holdNextStatus();
  const choice = keeper.choose("defend_and_run");
  await held.started;
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "r2" } };
  const second = runtime.holdNextStatus();
  held.release();
  await second.started;
  runtime.snapshot = { ...runtime.snapshot, policy: { ...runtime.snapshot.policy!, revision: "r3" } };
  second.release();
  assert.equal((await choice).result, "waiting");
  assert.equal(runtime.combatEdits.length, 2);
});

test("keep and choices serialize reads and edits behind a deferred answer", async () => {
  const { runtime, keeper } = setup("defend_and_run");
  const held = runtime.holdNextCombat();
  const first = keeper.keep(runtime.snapshot);
  await held.started;
  const nextRead = runtime.holdNextStatus();
  const second = keeper.choose("stand_and_fight");
  assert.equal(keeper.chosen, "defend_and_run");
  held.release();
  assert.equal(await first, "sent");
  await nextRead.started;
  assert.equal(runtime.combatEdits.length, 1);
  nextRead.release();
  assert.equal((await second).result, "sent");
  assert.deepEqual(runtime.combatEdits.map((edit) => edit.revision), ["r1", "r1+"]);
});

test("a rejected operation does not poison later choices or keeps", async () => {
  const { runtime } = setup();
  let fail = true;
  const keeper = new StanceKeeper({ runtime, stances: BUILT_IN_STANCES, log: () => undefined,
    note: async () => { if (fail) throw new Error("note failed"); } }, "balanced");
  await assert.rejects(keeper.choose("defend_and_run"), /note failed/u);
  fail = false;
  assert.equal(await keeper.keep(runtime.snapshot), "sent");
  assert.equal((await keeper.choose("balanced")).result, "sent");
});

test("unknown choices and recalled names preserve the current stance; details include fights", async () => {
  const { runtime, keeper, notes } = setup();
  assert.equal(keeper.setStart("absent"), false);
  const unknown = await keeper.choose("absent");
  assert.equal(unknown.result, "unknown");
  assert.match(unknown.detail, /no combat stance "absent"; yours are: stand_and_fight, balanced, defend_and_run/u);
  assert.deepEqual(notes, []);
  assert.equal(keeper.chosen, "balanced");
  assert.equal(keeper.setStart("defend_and_run"), true);
  const applied = await keeper.choose("balanced");
  assert.match(applied.detail, /already in force:.*; last 1 fights:/u);
  assert.equal(keeper.view(runtime.snapshot).inForce, true);
});
