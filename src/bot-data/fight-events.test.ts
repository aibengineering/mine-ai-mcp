import assert from "node:assert/strict";
import test from "node:test";
import { captureStderr } from "../test-support/stderr.js";
import { temporaryBotData } from "../test-support/bot-data.js";
import { botEventInputSchema } from "./event-log.js";
import { createFightEvents } from "./fight-events.js";

const rows = (data: ReturnType<typeof temporaryBotData>) =>
  data.read("SELECT event_type, summary, payload_json FROM events ORDER BY event_id").map((row) => ({
    type: String(row.event_type), summary: String(row.summary), payload: JSON.parse(String(row.payload_json)) as unknown,
  }));

test("a mark and an unmark are each one foe_mark row naming who and why", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const events = createFightEvents(data, "Bot");
  events.foeMark("Rival", true, "fight_player");
  events.foeMark("Rival", false, "call_off_fight");
  events.foeMark("Other", false, "death");
  assert.deepEqual(rows(data), [
    { type: "foe_mark", summary: "Bot marked Rival as a foe (fight_player).", payload: { username: "Rival", state: "marked", why: "fight_player" } },
    { type: "foe_mark", summary: "Bot dropped the mark on Rival (call_off_fight).", payload: { username: "Rival", state: "unmarked", why: "call_off_fight" } },
    { type: "foe_mark", summary: "Bot dropped the mark on Other (death).", payload: { username: "Other", state: "unmarked", why: "death" } },
  ]);
});

test("a fight_ended row keeps the outcome, the stop that held, both hit counts and whether the mark stays", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  createFightEvents(data, "Bot").fightEnded({ target: "Rival", outcome: "goal_met", met: "hits_landed", hitsLanded: 2, hitsTaken: 1, swings: 3, marked: true });
  assert.deepEqual(rows(data), [{
    type: "fight_ended",
    summary: "Bot's fight with Rival ended: goal_met (hits_landed), 2 hits landed, 1 taken.",
    payload: { target: "Rival", outcome: "goal_met", met: "hits_landed", hitsLanded: 2, hitsTaken: 1, swings: 3, marked: true },
  }]);
});

test("an outcome or a why the vocabulary lacks is refused by the event schema", () => {
  const base = { observedAt: "2026-12-06T00:00:00.000Z", summary: "x" };
  assert.equal(botEventInputSchema.safeParse({ ...base, type: "foe_mark", payload: { username: "A", state: "marked", why: "a hit" } }).success, false);
  assert.equal(botEventInputSchema.safeParse({ ...base, type: "fight_ended", payload: { target: "A", outcome: "won", met: null, hitsLanded: 0, hitsTaken: 0, swings: 0, marked: false } }).success, false);
});

test("a row the store cannot write is lost, logged once on stderr, and never thrown into the fight", (t) => {
  const lines = captureStderr(t);
  const data = temporaryBotData();
  data.close();
  const events = createFightEvents(data, "Bot");
  events.foeMark("Rival", true, "fight_player");
  events.foeMark("Rival", true, "fight_player");
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^\[fight-events\] /);
});
