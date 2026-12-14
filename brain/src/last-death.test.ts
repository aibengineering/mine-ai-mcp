// Tests of the one `lastDeath` shape the brain reads from `view_status` (plan 2026-11-07-p4-02c T2).
import assert from "node:assert/strict";
import test from "node:test";
import { parseLastDeath, parseRecentDeaths } from "./last-death.ts";
import { playerDeathPayloadSchema } from "../../src/bot-data/event-log.ts";
import { deathStatus } from "../../src/bot-data/last-death.ts";

/** What `view_status` returns for a death (`src/actions/view-status/view-status.ts:75-80`): the position is already rounded. */
const RAW = { dimension: "overworld", position: { x: 10, y: 64, z: -3 }, observedAt: "2026-11-07T10:00:00.000Z", cause: "Zombie" };

test("a death seen 7.5 minutes after it happened is 7 minutes ago", () => {
  assert.deepEqual(parseLastDeath(RAW, "2026-11-07T10:07:30.000Z"), { ...RAW, minutesAgo: 7, worldTicksAgo: null, carried: null, pileChecked: false });
  assert.equal(parseLastDeath({ ...RAW, pileChecked: true }, RAW.observedAt)?.pileChecked, true);
});

test("tick age and carried items survive parsing while malformed history rows are dropped", () => {
  const raw = { ...RAW, worldTicksAgo: 23999, carried: [{ item: "stone", count: 4 }] };
  assert.deepEqual(parseRecentDeaths([raw, {}, RAW], RAW.observedAt), [{ ...raw, minutesAgo: 0, pileChecked: false }, { ...RAW, minutesAgo: 0, worldTicksAgo: null, carried: null, pileChecked: false }]);
});

test("a death dated after the situation (a stepped wall clock) is 0 minutes ago", () => {
  assert.equal(parseLastDeath(RAW, "2026-11-07T09:50:00.000Z")?.minutesAgo, 0);
});

test("a death with no combat message keeps its null cause", () => {
  assert.equal(parseLastDeath({ ...RAW, cause: null }, "2026-11-07T10:01:00.000Z")?.cause, null);
});

test("a situation with no date still gives the death, 0 minutes ago", () => {
  assert.equal(parseLastDeath(RAW, undefined)?.minutesAgo, 0);
});

test("a missing, null or malformed death is null", () => {
  const at = "2026-11-07T10:01:00.000Z";
  for (const raw of [undefined, null, "dead", 3, [], {}, { ...RAW, position: null }, { ...RAW, position: { x: 1, y: 2 } }, { ...RAW, dimension: 4 }, { ...RAW, observedAt: 12 }, { ...RAW, cause: 5 }]) {
    assert.equal(parseLastDeath(raw, at), null, JSON.stringify(raw));
  }
});

test("an unparsable date is null, the death's own or the situation's", () => {
  assert.equal(parseLastDeath({ ...RAW, observedAt: "yesterday" }, "2026-11-07T10:01:00.000Z"), null);
  assert.equal(parseLastDeath(RAW, "later"), null);
});

test("a death keeps a valid place and hostilesNow (null too) and drops a malformed place, keeping the death", () => {
  const place = { inCave: true, surfaceY: 59, hostiles: [{ name: "zombie", count: 2, nearest: 3 }] };
  assert.deepEqual(parseLastDeath({ ...RAW, place, hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }] }, RAW.observedAt), { ...RAW, minutesAgo: 0, worldTicksAgo: null, carried: null, pileChecked: false, place, hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }] });
  assert.equal(parseLastDeath({ ...RAW, hostilesNow: null }, RAW.observedAt)?.hostilesNow, null);
  const malformed = parseLastDeath({ ...RAW, place: { inCave: true, surfaceY: 59, hostiles: "zombie" }, hostilesNow: [{ name: "zombie", count: "1", nearest: 5 }] }, RAW.observedAt);
  assert.deepEqual(malformed, { ...RAW, minutesAgo: 0, worldTicksAgo: null, carried: null, pileChecked: false });
});

test("parses a view_status death built by the runtime", () => {
  // The runtime's own payload schema and projection (plan 2026-12-11-l5-death-trips T2 step 5, Task 1 merged 7cf9b1a3).
  const payload = playerDeathPayloadSchema.parse({
    dimension: "minecraft:overworld",
    position: { x: 10.4, y: 31.7, z: -4.2 },
    cause: "Zombie",
    worldAge: 100_000,
    context: {
      lastAlive: null, food: 20, held: null, armour: { head: null, chest: null, legs: null, feet: null },
      carriesWeapon: false, bestMelee: null, enclosed: false, respawn: null,
      place: { inCave: true, surfaceY: 59, hostiles: [{ name: "zombie", count: 2, nearest: 3 }] },
    },
  });
  // `view_status` adds `hostilesNow` on top of the projection (`readDeathStatus`, `withHostilesNow`).
  const status = { ...deathStatus({ ...payload, observedAt: "2026-12-11T10:00:00.000Z" }, 100_840), hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }] };
  assert.deepEqual(parseLastDeath(status, "2026-12-11T10:00:00.000Z"), {
    dimension: "minecraft:overworld", position: { x: 10.4, y: 31.7, z: -4.2 }, observedAt: "2026-12-11T10:00:00.000Z", cause: "Zombie",
    minutesAgo: 0, worldTicksAgo: 840, carried: null, pileChecked: false,
    place: { inCave: true, surfaceY: 59, hostiles: [{ name: "zombie", count: 2, nearest: 3 }] },
    hostilesNow: [{ name: "zombie", count: 1, nearest: 5 }],
  });
});
