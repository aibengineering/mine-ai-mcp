import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  FIGHT_HISTORY_LIMIT,
  type FightRecord,
  fightRecordQuery,
  fightResult,
  mergeFights,
  parseFightEvent,
  summariseFights,
} from "./fight-record.ts";

const at = (second: number) => `2026-11-27T10:00:${String(second).padStart(2, "0")}.000Z`;

const encounter = (overrides: Record<string, unknown> = {}) => ({
  response: "fight",
  outcome: "target_died",
  reason: "The zombie died.",
  interrupted: null,
  policyRevision: "rev-1",
  threats: [{ id: 7, name: "Zombie", position: { x: 1, y: 64, z: 1 } }],
  healthBefore: 20,
  healthAfter: 16,
  killedTargetIds: [7],
  attacks: 3,
  combatStyles: ["melee"],
  weaponsUsed: ["iron_sword"],
  shieldRaisedSwings: 0,
  projectileGuards: 0,
  explosions: 0,
  finalPosition: { x: 1, y: 64, z: 1 },
  finalDistances: [{ id: 7, distance: 2 }],
  ...overrides,
});

// The receipt a hostile_reflex settlement stores as a survival_outcome event.
const receipt = (outcome: unknown, source = "hostile_reflex") => ({
  kind: "outcome",
  source,
  evidence: { response: "fight", decision: {}, cancelled: false, outcome, interrupted: null },
  status: { mode: "idle" },
});

const fight = (overrides: Partial<FightRecord> = {}): FightRecord => ({
  at: at(1),
  response: "fight",
  outcome: "target_died",
  threats: ["Zombie"],
  healthBefore: 20,
  healthAfter: 16,
  policyRevision: "rev-1",
  killedTargetIds: [7],
  ...overrides,
});

test("parseFightEvent reads a hostile_encounter payload into its fight record", () => {
  assert.deepEqual(parseFightEvent("hostile_encounter", encounter(), at(5)), {
    at: at(5),
    response: "fight",
    outcome: "target_died",
    threats: ["Zombie"],
    healthBefore: 20,
    healthAfter: 16,
    policyRevision: "rev-1",
    killedTargetIds: [7],
  });
});

test("parseFightEvent reads a current hostile_reflex survival_outcome, as an object and as its stored JSON", () => {
  const expected = parseFightEvent("hostile_encounter", encounter(), at(5));
  assert.deepEqual(parseFightEvent("survival_outcome", receipt(encounter()), at(5)), expected);
  assert.deepEqual(parseFightEvent("survival_outcome", JSON.stringify(receipt(encounter())), at(5)), expected);
  assert.deepEqual(parseFightEvent("hostile_encounter", JSON.stringify(encounter()), at(5)), expected);
});

test("a malformed payload gives null", () => {
  assert.equal(parseFightEvent("hostile_encounter", encounter({ healthAfter: undefined }), at(5)), null);
  assert.equal(parseFightEvent("hostile_encounter", encounter({ response: "flee" }), at(5)), null);
  assert.equal(parseFightEvent("hostile_encounter", encounter({ threats: "Zombie" }), at(5)), null);
  assert.equal(parseFightEvent("hostile_encounter", "{not json", at(5)), null);
  assert.equal(parseFightEvent("hostile_encounter", null, at(5)), null);
  assert.equal(parseFightEvent("survival_outcome", receipt(encounter({ healthBefore: "20" })), at(5)), null);
});

test("unrelated outcomes are ignored: other sources, other kinds, limits and shield preparation", () => {
  assert.equal(parseFightEvent("survival_outcome", receipt(encounter(), "search"), at(5)), null);
  assert.equal(parseFightEvent("survival_outcome", receipt(encounter(), "dragon_reflex"), at(5)), null);
  assert.equal(parseFightEvent("survival_outcome", { ...receipt(encounter()), kind: "phase" }, at(5)), null);
  assert.equal(parseFightEvent("survival_outcome", receipt({ kind: "shield_prepared", equipped: true, error: null }), at(5)), null);
  assert.equal(parseFightEvent("survival_outcome", receipt({ outcome: "standing_down", reason: "limit" }), at(5)), null);
  assert.equal(parseFightEvent("survival_danger", receipt(encounter()), at(5)), null);
  assert.equal(parseFightEvent("hunger_reflex", encounter(), at(5)), null);
});

test("a fight without a start revision parses to a null policyRevision", () => {
  const { policyRevision: _omitted, ...withoutRevision } = encounter();
  assert.equal(parseFightEvent("hostile_encounter", withoutRevision, at(5))?.policyRevision, null);
});

test("fightResult gives one result per rule, killed targets outrank a fled outcome, a death outranks both", () => {
  const cases: [Partial<FightRecord>, string][] = [
    [{ outcome: "bot_died", killedTargetIds: [] }, "died"],
    [{ outcome: "target_died", killedTargetIds: [] }, "won"],
    [{ outcome: "contact_ended", killedTargetIds: [7] }, "won"],
    [{ response: "evade", outcome: "safe_separation", killedTargetIds: [] }, "fled"],
    [{ response: "hide", outcome: "hidden", killedTargetIds: [] }, "fled"],
    [{ response: "hide", outcome: "disengaged", killedTargetIds: [] }, "fled"],
    // A fight handed over for health (plan 2026-12-13-l6fix-fight-health): the hide or evade after it is the other half.
    [{ response: "fight", outcome: "disengaged", killedTargetIds: [] }, "fled"],
    [{ response: "fight", outcome: "failed", killedTargetIds: [] }, "other"],
    [{ outcome: "target_lost", killedTargetIds: [] }, "other"],
    [{ response: "evade", outcome: "safe_separation", killedTargetIds: [7] }, "won"],
    [{ outcome: "bot_died", killedTargetIds: [7] }, "died"],
  ];
  for (const [overrides, result] of cases) assert.equal(fightResult(fight(overrides)), result, JSON.stringify(overrides));
});

test("summariseFights gives the exact summary, newest stance first, unknown revisions as other stance", () => {
  // Oldest first. Balanced: won 10 + 0 lost, died 13 lost (23); unknown revisions: fled 2 + 4 lost (6).
  const records = [
    fight({ at: at(1), response: "evade", outcome: "safe_separation", healthBefore: 10, healthAfter: 8, policyRevision: "r9", killedTargetIds: [] }),
    fight({ at: at(2), healthBefore: 20, healthAfter: 10, policyRevision: "r1", outcome: "target_died" }),
    fight({ at: at(3), response: "evade", outcome: "safe_separation", healthBefore: 10, healthAfter: 6, policyRevision: "r9", killedTargetIds: [] }),
    fight({ at: at(4), healthBefore: 14, healthAfter: 14, policyRevision: "r1", outcome: "contact_ended", killedTargetIds: [5] }),
    fight({ at: at(5), healthBefore: 13, healthAfter: 0, policyRevision: "r1", outcome: "bot_died", killedTargetIds: [] }),
  ];
  const stanceOf = (revision: string) => (revision === "r1" ? "balanced" : null);
  assert.equal(
    summariseFights(records, stanceOf),
    "last 5 fights: balanced won 2, died 1, lost 23 health / other stance fled 2, lost 6 health",
  );
  // The newest fight's stance comes first, even when it is the unknown one.
  const newestUnknown = [
    fight({ at: at(1), policyRevision: "r1", outcome: "bot_died", killedTargetIds: [], healthBefore: 5, healthAfter: 0 }),
    fight({ at: at(2), policyRevision: "r9", outcome: "bot_died", killedTargetIds: [], healthBefore: 5, healthAfter: 0 }),
  ];
  assert.equal(summariseFights(newestUnknown, (revision) => (revision === "r1" ? "balanced" : null)),
    "last 2 fights: other stance died 1, lost 5 health / balanced died 1, lost 5 health");
});

test("health gained in a fight counts 0 lost, and zero counts are left out", () => {
  assert.equal(summariseFights([fight({ healthBefore: 12, healthAfter: 18 })], () => "balanced"), "last 1 fights: balanced won 1");
});

test("summariseFights gives null when no fight is held", () => {
  assert.equal(summariseFights([], () => "balanced"), null);
});

test("mergeFights de-duplicates by observedAt and orders the result chronologically", () => {
  const streamed = [fight({ at: at(3) }), fight({ at: at(4) })];
  // A query reads newest first and overlaps the stream on at(4).
  const queried = [fight({ at: at(4) }), fight({ at: at(2) }), fight({ at: at(1) })];
  assert.deepEqual(mergeFights(streamed, queried).map((record) => record.at), [at(1), at(2), at(3), at(4)]);
  assert.deepEqual(mergeFights([], queried).map((record) => record.at), [at(1), at(2), at(4)]);
});

test("mergeFights keeps the last eight: eight stay whole, a ninth drops the oldest", () => {
  const eight = Array.from({ length: FIGHT_HISTORY_LIMIT }, (_, index) => fight({ at: at(index + 1) }));
  assert.equal(mergeFights([], eight).length, 8);
  const nine = [...eight, fight({ at: at(9) })];
  assert.deepEqual(mergeFights([], nine).map((record) => record.at), eight.slice(1).map((record) => record.at).concat(at(9)));
});

test("fightRecordQuery quotes the username and limits to eight", () => {
  const query = fightRecordQuery("o'brien");
  assert.match(query, /bot_id = 'o''brien'/u);
  assert.match(query, /LIMIT 8$/u);
  assert.match(query, /ORDER BY event_id DESC/u);
});

// The query runs against the events table of bot-data.sql (the same columns), so the filter and the limit are proven
// by SQLite itself, not by its text.
function eventsDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, event_type TEXT NOT NULL,
    observed_at TEXT NOT NULL, summary TEXT NOT NULL, payload_json TEXT NOT NULL CHECK (json_valid(payload_json)))`);
  return db;
}

const insert = (db: DatabaseSync, botId: string, type: string, second: number, payload: unknown) =>
  db.prepare("INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json) VALUES (?, ?, ?, 'x', ?)")
    .run(botId, type, at(second), JSON.stringify(payload));

test("the fight query reads the newest eight fights, other reflexes never displacing them", () => {
  const db = eventsDatabase();
  for (let second = 1; second <= 9; second++) {
    insert(db, "o'brien", "hostile_encounter", second, encounter({ healthBefore: second + 1 }));
    // Newer rows of other kinds: a survival outcome of another reflex, a shield preparation, a limit, another bot.
    insert(db, "o'brien", "survival_outcome", second, receipt(encounter(), "search"));
    insert(db, "o'brien", "survival_outcome", second, receipt({ kind: "shield_prepared", equipped: true, error: null }));
    insert(db, "other", "hostile_encounter", second, encounter());
  }
  insert(db, "o'brien", "survival_outcome", 10, receipt(encounter()));
  const rows = db.prepare(fightRecordQuery("o'brien")).all() as { event_type: string; observed_at: string; payload_json: string }[];
  const records = rows.reverse().map((row) => parseFightEvent(row.event_type, row.payload_json, row.observed_at));
  assert.equal(records.length, 8);
  // Ten fights in all (seconds 1-9 and 10): the newest eight are seconds 3-10, in chronological order.
  assert.deepEqual(records.map((record) => record?.at), [3, 4, 5, 6, 7, 8, 9, 10].map(at));
  db.close();
});

test("incomplete current outcomes never take a place in the fight history", () => {
  const db = eventsDatabase();
  for (let second = 1; second <= 3; second++) insert(db, "o'brien", "survival_outcome", second, receipt(encounter()));
  // Newer than the valid fights, and each one the parser rejects: no threats, or health as a string.
  const incomplete = [
    { response: "fight", outcome: "target_died", healthBefore: 20, healthAfter: 10 },
    { response: "fight", outcome: "target_died", healthBefore: "20", healthAfter: 10, threats: [] },
  ];
  for (let second = 4; second <= 11; second++) {
    insert(db, "o'brien", "survival_outcome", second, receipt(incomplete[second % 2]));
  }
  const rows = db.prepare(fightRecordQuery("o'brien")).all() as { event_type: string; observed_at: string; payload_json: string }[];
  const records = rows.reverse().map((row) => parseFightEvent(row.event_type, row.payload_json, row.observed_at));
  assert.deepEqual(records.map((record) => record?.at), [1, 2, 3].map(at));
  db.close();
});

test("a current bot_died envelope parses to a died fight, with or without killed targets", () => {
  const died = (killedTargetIds: number[]) =>
    fightResult(parseFightEvent("survival_outcome", receipt(encounter({ outcome: "bot_died", killedTargetIds })), at(5)) as FightRecord);
  assert.equal(died([]), "died");
  assert.equal(died([7]), "died");
});

test("summary rounds health lost to the nearest whole point, half up", () => {
  const summary = (healthBefore: number, healthAfter: number) =>
    summariseFights([fight({ healthBefore, healthAfter })], () => "balanced");
  assert.equal(summary(10.49, 10), "last 1 fights: balanced won 1");
  assert.equal(summary(10.5, 10), "last 1 fights: balanced won 1, lost 1 health");
});
