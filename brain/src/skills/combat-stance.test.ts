// Model-facing stance results over the real keeper and the shared MCP boundary.
import assert from "node:assert/strict";
import test from "node:test";
import { StanceKeeper } from "../agent/stance-keeper.ts";
import { BUILT_IN_STANCES, describeStance } from "../combat-stances.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

const defaults = { engagement: "respond_to_threats", hide: "when_recovery_possible", engage_min_health: 12,
  critical_health: 8, recover_to_health: 18, prefer_ranged: false, fight_margin: 1.5 };
const fights = "last 1 fights: balanced fled 1, lost 2 health";

/** The policy shape is the shared FakeRuntime's status/setCombatPolicy boundary, as in keeper tests. */
function setup(summary: string | null = null, note?: (name: string) => Promise<void>) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, policy: { revision: "r1", digStraightDown: false, combatDefaults: defaults, combatSet: {}, responding: false } };
  const notes: string[] = [];
  const keeper = new StanceKeeper({ runtime, stances: BUILT_IN_STANCES, log: () => {},
    fights: () => summary, note: async (name) => { notes.push(name); await note?.(name); } }, "balanced");
  return { runtime, keeper, notes, context: contextFor(runtime, { combatStance: keeper }) };
}

for (const summary of [null, fights]) for (const kind of ["unknown", "in_force", "sent", "refused", "waiting", "older"] as const) {
  test(`combat stance ${kind} reports its result${summary ? " and fights" : " without fights"}`, async () => {
    const h = setup(summary);
    const name = kind === "unknown" ? "absent" : kind === "in_force" ? "balanced" : "defend_and_run";
    if (kind === "refused") h.runtime.combatAnswer = { error: "[MCP_CALL_FAILED] invalid policy" };
    if (kind === "waiting") h.runtime.combatAnswer = { error: "[POLICY_SETTLING] wait" };
    if (kind === "older") h.runtime.snapshot = { ...h.runtime.snapshot, policy: null };
    const detail = kind === "unknown" ? 'no combat stance "absent"; yours are: stand_and_fight, balanced, defend_and_run'
      : kind === "in_force" ? `combat stance balanced already in force: ${describeStance(BUILT_IN_STANCES[1]!)}`
      : kind === "sent" ? `combat stance now defend_and_run: ${describeStance(BUILT_IN_STANCES[2]!)}`
      : kind === "refused" ? "combat stance defend_and_run refused: [MCP_CALL_FAILED] invalid policy"
      : "combat stance defend_and_run chosen; it takes effect before the next step";
    assert.deepEqual(await runStep({ skill: "combat_stance", stance: name }, h.context), {
      status: kind === "unknown" || kind === "refused" ? "failed" : "done", detail: detail + (summary ? `; ${summary}` : ""),
    });
    assert.deepEqual(h.runtime.submitted, [], "choosing never takes a body action");
    assert.deepEqual(h.notes, kind === "unknown" ? [] : [name]);
  });
}

test("a choose whose set answers a disconnect ends done with the transient detail, not failed", async () => {
  const h = setup(null);
  h.runtime.combatAnswer = { error: "[MINECRAFT_DISCONNECTED] Connection lost." };
  assert.deepEqual(await runStep({ skill: "combat_stance", stance: "defend_and_run" }, h.context), {
    status: "done", detail: "combat stance defend_and_run chosen; it takes effect before the next step",
  });
});

for (const text of ["[MINECRAFT_DISCONNECTED] Connection lost.", "Error: unexpected failure"]) {
  test(`a status read that throws "${text}" after selection ends done with the next-step detail`, async () => {
    const h = setup(null);
    const status = h.runtime.status.bind(h.runtime);
    let reads = 0;
    h.runtime.status = async () => {
      reads++;
      if (reads === 1) throw new Error(text);
      return status();
    };
    assert.deepEqual(await runStep({ skill: "combat_stance", stance: "defend_and_run" }, h.context), {
      status: "done", detail: "combat stance defend_and_run chosen; it takes effect before the next step",
    });
    assert.equal(h.keeper.chosen, "defend_and_run");
    assert.deepEqual(h.notes, ["defend_and_run"]);
    h.runtime.status = status;
    assert.equal((await h.keeper.keep(await h.runtime.status())), "sent");
    assert.equal(h.runtime.combatEdits.length, 1);
  });
}

test("a note that throws a disconnect after selection ends done, and the next keep sends the stance", async () => {
  const h = setup(null, async () => { throw new Error("[MINECRAFT_DISCONNECTED] Connection lost."); });
  assert.deepEqual(await runStep({ skill: "combat_stance", stance: "defend_and_run" }, h.context), {
    status: "done", detail: "combat stance defend_and_run chosen; it takes effect before the next step",
  });
  assert.equal(h.keeper.chosen, "defend_and_run");
  assert.deepEqual(h.notes, ["defend_and_run"]);
  assert.equal(await h.keeper.keep(await h.runtime.status()), "sent");
  assert.equal(h.runtime.combatEdits.length, 1);
});

test("a policy refusal of an unknown path or an empty change ends failed with could-not-finish", async () => {
  for (const code of ["[POLICY_UNKNOWN_PATH] bad", "[POLICY_EMPTY_CHANGE] none"]) {
    const h = setup(null);
    h.keeper.choose = async () => { throw new Error(code); };
    const result = await runStep({ skill: "combat_stance", stance: "defend_and_run" }, h.context);
    assert.equal(result.status, "failed");
    assert.ok("detail" in result && /could not finish: /u.test(result.detail));
  }
});

test("an unavailable combat stance keeper fails explicitly", async () => {
  assert.deepEqual(await runStep({ skill: "combat_stance", stance: "balanced" }, contextFor(new FakeRuntime())), {
    status: "failed", detail: "combat stance not available",
  });
});

for (const phase of ["first status", "retry status", "note"] as const) for (const abort of [false, true]) {
  test(`a failed ${phase} after selection is reported ${abort ? "despite abort" : "without abort"} and the next choice finishes`, async () => {
    const controller = new AbortController();
    let failNote = phase === "note";
    const h = setup(null, async () => {
      if (abort) controller.abort();
      if (failNote) { failNote = false; throw new Error("memory unavailable"); }
    });
    const status = h.runtime.status.bind(h.runtime);
    let reads = 0;
    h.runtime.status = async () => {
      reads++;
      if (phase === "first status" || (phase === "retry status" && reads === 2)) throw new Error("fetch failed");
      return status();
    };
    if (phase === "retry status") h.runtime.combatAnswer = { error: "Error: [POLICY_REVISION_STALE] read again" };
    const result = await runStep({ skill: "combat_stance", stance: "Defend-and-Run" }, { ...h.context, signal: controller.signal });
    assert.equal(result.status, "done");
    assert.ok("detail" in result && result.detail.includes("combat stance defend_and_run"));
    assert.ok("detail" in result && result.detail.includes("it takes effect before the next step"));
    assert.deepEqual(h.notes, ["defend_and_run"]);
    assert.equal(h.keeper.chosen, "defend_and_run");
    h.runtime.status = status;
    assert.equal((await runStep({ skill: "combat_stance", stance: "balanced" }, h.context)).status, "done");
    assert.equal(h.keeper.chosen, "balanced");
  });
}

test("two stale revisions keep the choice and report the next-step application", async () => {
  const h = setup(fights);
  h.runtime.setCombatPolicy = async () => ({ ok: false, revision: null, error: "Error: [POLICY_REVISION_STALE] read again" });
  assert.deepEqual(await runStep({ skill: "combat_stance", stance: "defend_and_run" }, h.context), {
    status: "done", detail: `combat stance defend_and_run chosen; it takes effect before the next step; ${fights}`,
  });
  assert.deepEqual(h.notes, ["defend_and_run"]);
});

test("a local health refusal reports failure without editing the runtime", async () => {
  const h = setup(fights);
  const keeper = new StanceKeeper({ runtime: h.runtime, stances: [{ name: "invalid", combat: { engage_min_health: 15, recover_to_health: 14 } }],
    log: () => {}, fights: () => fights }, "invalid");
  const answer = await runStep({ skill: "combat_stance", stance: "invalid" }, { ...h.context, combatStance: keeper });
  assert.equal(answer.status, "failed");
  assert.ok("detail" in answer && answer.detail.startsWith("combat stance invalid refused: "));
  assert.ok("detail" in answer && answer.detail.endsWith(`; ${fights}`));
  assert.deepEqual(h.runtime.combatEdits, []);
});

test("an already aborted stance step chooses nothing", async () => {
  const h = setup();
  const controller = new AbortController();
  controller.abort();
  assert.deepEqual(await runStep({ skill: "combat_stance", stance: "defend_and_run" }, { ...h.context, signal: controller.signal }), { status: "stopped" });
  assert.deepEqual(h.notes, []);
  assert.deepEqual(h.runtime.combatEdits, []);
  assert.equal(h.keeper.chosen, "balanced");
});

test("an abort after the note still finishes and reports the choice, then the next step finishes", async () => {
  const controller = new AbortController();
  const h = setup(null, async () => { controller.abort(); });
  h.runtime.combatAnswer = { error: "[POLICY_SETTLING] wait" };
  assert.deepEqual(await runStep({ skill: "combat_stance", stance: "defend_and_run" }, { ...h.context, signal: controller.signal }), {
    status: "done", detail: "combat stance defend_and_run chosen; it takes effect before the next step",
  });
  assert.deepEqual(h.notes, ["defend_and_run"]);
  assert.equal(h.keeper.chosen, "defend_and_run");
  assert.equal((await runStep({ skill: "combat_stance", stance: "balanced" }, h.context)).status, "done");
  assert.equal(h.keeper.chosen, "balanced");
});

test("a choice that throws reports its reason with no ; or | in the result", async () => {
  const h = setup(null);
  h.keeper.choose = async () => { throw new Error("[MCP_CALL_FAILED] bad; value|x"); };
  const result = await runStep({ skill: "combat_stance", stance: "defend_and_run" }, h.context);
  assert.equal(result.status, "failed");
  assert.match(result.detail, /could not finish: \[MCP_CALL_FAILED\] bad, value,x; check status or choose it again$/u);
});
