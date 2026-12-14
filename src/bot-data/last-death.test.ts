import assert from "node:assert/strict";
import test from "node:test";
import { temporaryBotData } from "../test-support/bot-data.js";
import { recordEvent } from "./event-log.js";
import { readDeathStatus, readRecentDeaths } from "./last-death.js";

test("recent deaths skip malformed rows and return the newest eight for this bot", (t) => {
  const data = temporaryBotData({ botId: "A", closeAfter: t });
  for (let i = 0; i < 10; i++) recordEvent(data, "A", {
    type: "player_death", observedAt: `time${i}`, summary: "died",
    payload: { dimension: "overworld", position: { x: i, y: 64, z: 0 }, cause: null },
  });
  data.transaction((db) => db.prepare("INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json) VALUES (?, ?, ?, ?, ?)").run("A", "player_death", "bad", "bad", "{}"));
  assert.deepEqual(readRecentDeaths(data, "A").map((death) => death.position.x), [9, 8, 7, 6, 5, 4, 3, 2]);
});

test("a death's pile is marked checked by its own visit event, on the last death and its history entry", (t) => {
  const data = temporaryBotData({ botId: "A", closeAfter: t });
  recordEvent(data, "A", { type: "player_death", observedAt: "t-earlier", summary: "died", payload: {
    dimension: "overworld", position: { x: 1, y: 64, z: 0 }, cause: null } });
  recordEvent(data, "A", { type: "player_death", observedAt: "t-last", summary: "died", payload: {
    dimension: "overworld", position: { x: 2, y: 64, z: 0 }, cause: null } });
  recordEvent(data, "A", { type: "death_pile_checked", observedAt: "t-visit", summary: "looked", payload: {
    deathObservedAt: "t-last", outcome: "empty" } });
  recordEvent(data, "B", { type: "death_pile_checked", observedAt: "other", summary: "looked", payload: {
    deathObservedAt: "t-earlier", outcome: "empty" } });
  data.transaction((db) => db.prepare("INSERT INTO events (bot_id, event_type, observed_at, summary, payload_json) VALUES (?, ?, ?, ?, ?)")
    .run("A", "death_pile_checked", "bad", "bad", '{"deathObservedAt":1}'));
  const { lastDeath, recentDeaths } = readDeathStatus(data, "A", null);
  assert.equal(lastDeath?.observedAt, "t-last");
  assert.equal(lastDeath?.pileChecked, true);
  assert.equal(recentDeaths[0]?.pileChecked, true);
  assert.equal("pileChecked" in recentDeaths[1]!, false);
});

test("deathStatus copies the place, and readDeathStatus adds hostilesNow to the death it is found on", (t) => {
  const data = temporaryBotData({ botId: "A", closeAfter: t });
  const context = { lastAlive: null, food: 20, held: null, armour: { head: null, chest: null, legs: null, feet: null },
    carriesWeapon: false, bestMelee: null, enclosed: false, respawn: null };
  const place = { inCave: true, surfaceY: 59, hostiles: [{ name: "zombie", count: 2, nearest: 3 }] };
  recordEvent(data, "A", { type: "player_death", observedAt: "earlier", summary: "died", payload: {
    dimension: "overworld", position: { x: 1, y: 31, z: 0 }, cause: null, context: { ...context, place } } });
  recordEvent(data, "A", { type: "player_death", observedAt: "last", summary: "died", payload: {
    dimension: "overworld", position: { x: 2, y: 64, z: 0 }, cause: null, context } });
  const around = (_dimension: string, position: { x: number }) =>
    position.x === 2 ? [{ name: "zombie", count: 1, nearest: 5 }] : null;
  const withNow = readDeathStatus(data, "A", null, around);
  assert.deepEqual(withNow.lastDeath?.hostilesNow, [{ name: "zombie", count: 1, nearest: 5 }]);
  assert.equal(withNow.recentDeaths[1]?.hostilesNow, null);
  assert.deepEqual(withNow.recentDeaths[1]?.place, place);
  assert.equal("place" in withNow.recentDeaths[0]!, false);
  assert.equal("hostilesNow" in readDeathStatus(data, "A", null).lastDeath!, false);
});
