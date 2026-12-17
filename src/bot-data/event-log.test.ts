import assert from "node:assert/strict";
import test from "node:test";
import { botEventInputSchema, botEventSchema } from "./event-log.js";

test("cave transitions accept the same position and dimension when written and read", () => {
  for (const type of ["cave_entered", "cave_left"]) {
    const event = { type, observedAt: "2026-11-27T10:00:00Z", summary: "Cave transition",
      payload: { position: { x: 12, y: -4, z: 3 }, dimension: "overworld" } };
    const stored = { ...event, eventId: 1, botId: "a" };
    for (const [field, valid, invalid] of [
      ["observedAt", { ...event, observedAt: "a" }, { ...event, observedAt: "" }],
      ["summary", { ...event, summary: "a" }, { ...event, summary: "" }],
      ["dimension", { ...event, payload: { ...event.payload, dimension: "a" } },
        { ...event, payload: { ...event.payload, dimension: "" } }],
    ] as const) {
      assert.equal(botEventInputSchema.safeParse(valid).success, true, field);
      assert.equal(botEventInputSchema.safeParse(invalid).success, false, field);
      assert.equal(botEventSchema.safeParse({ ...valid, eventId: 1, botId: "a" }).success, true, field);
      assert.equal(botEventSchema.safeParse({ ...invalid, eventId: 1, botId: "a" }).success, false, field);
    }
    assert.equal(botEventSchema.safeParse(stored).success, true);
    assert.equal(botEventSchema.safeParse({ ...stored, eventId: 0 }).success, false);
    assert.equal(botEventSchema.safeParse({ ...stored, botId: "" }).success, false);
    assert.equal(botEventInputSchema.safeParse({ ...event, payload: { position: event.payload.position } }).success, false);
  }
});

test("death ages and carried counts reject invalid values while old deaths parse", () => {
  const event = { type: "player_death", observedAt: "now", summary: "died",
    payload: { dimension: "overworld", position: { x: 0, y: 64, z: 0 }, cause: null } };
  assert.equal(botEventInputSchema.safeParse(event).success, true);
  assert.throws(() => botEventInputSchema.parse({ ...event, payload: { ...event.payload, context: { held: 3 } } }));
  for (const age of [-1, 0.5, Infinity]) {
    assert.equal(botEventInputSchema.safeParse({ ...event, payload: { ...event.payload, worldAge: age } }).success, false);
  }
  assert.equal(botEventInputSchema.safeParse({ ...event, payload: { ...event.payload, worldAge: 0 } }).success, true);
  const context = { lastAlive: null, food: 20, held: null, armour: { head: null, chest: null, legs: null, feet: null },
    carriesWeapon: false, bestMelee: null, enclosed: false, respawn: null };
  for (const [carried, valid] of [[undefined, true], [[], true], [[{ item: "bread", count: 1 }], true],
    ...[0, -1, 0.5].map((count) => [[{ item: "bread", count }], false])] as const) {
    const payload = { ...event.payload, context: { ...context, ...(carried === undefined ? {} : { carried }) } };
    assert.equal(botEventInputSchema.safeParse({ ...event, payload }).success, valid);
    assert.equal(botEventSchema.safeParse({ ...event, payload, eventId: 1, botId: "a" }).success, valid);
  }
});
