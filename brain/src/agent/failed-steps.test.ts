// Failed steps are counted in the bed window they failed in: a by-day refusal does not stop a night step.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import type { LastDeath } from "../last-death.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import type { SkillResult } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { FailedSteps } from "./failed-steps.ts";
import { OSKAR_DEATHS, OSKAR_TRIPS, type OskarTrip } from "./fixtures/pile-trips-r57b-oskar.ts";

const DAY_TICK = 6000;
const BEDTIME_TICK = 12_542;
const HERE: Position = { x: 0, y: 64, z: 0 };
const objective = { text: "sleep in a bed", requester: "Bob", purpose: null };

/** A snapshot at the given clock tick (the bed window is read from the clock). */
function snapshotAt(timeOfDay: number): BotSnapshot {
  return { ...new FakeRuntime().snapshot, position: HERE, clock: { phase: dayPhase(timeOfDay), minutesUntilChange: null, timeOfDay, sleeping: false } };
}

const day = snapshotAt(DAY_TICK);
const bedtime = snapshotAt(BEDTIME_TICK);

// Each row: the bed window of each failure in order (null: unknown), the window the bot is in now, and what `earlier` says.
const rows: [string, (boolean | null)[], BotSnapshot, number, boolean][] = [
  ["two failures by day are counted by day", [false, false], day, 2, false],
  ["two failures by day are not counted at bedtime, and the window change is a change", [false, false], bedtime, 0, true],
  ["two failures by day, one at bedtime: count 1 at bedtime, so not refused", [false, false, true], bedtime, 1, false],
  ["an unknown bed window is counted by day", [null, null], day, 2, false],
  ["an unknown bed window is counted at bedtime and is never a change", [null, null], bedtime, 2, false],
  // Each failure's window is checked against the earlier ones: a window change drops the failures of the other window.
  ["flip: by day, bedtime, by day leaves only the last by-day failure", [false, true, false], day, 1, false],
  ["flip: by day then unknown: the unknown one counts by day too", [false, null], day, 2, false],
  ["flip: unknown then at bedtime: the unknown one counts at bedtime too", [null, true], bedtime, 2, false],
];

for (const [name, windows, now, count, changed] of rows) {
  test(`failure windows: ${name}`, () => {
    const failed = new FailedSteps();
    for (const window of windows) failed.remember(objective, "sleep", "sleep-key", "refused", null, HERE, window);
    const [entry] = failed.earlier(now);
    assert.equal(entry?.count, count);
    assert.equal(entry?.changed, changed);
  });
}

// Pile trips (plan 2026-12-11-l5-death-trips-a2 Task 4): a second trip to one pile from the same place with the same things carried is refused, the first never.
const PILE = { dimension: "overworld", position: { x: 50, y: 64, z: 0 }, observedAt: "2026-12-12T10:00:00Z", minutesAgo: 1, cause: null, worldTicksAgo: null, carried: [{ item: "stone", count: 4 }] as { item: string; count: number }[] | null };
const UNREACHABLE = "[RECOVERY_SITE_UNREACHABLE] No route to the death site.";
/** The respawn state a trip starts from: at `at`, carrying `inventory`, `pile` the one to recover (nothing of it is back). */
function atPile(inventory: BotSnapshot["inventory"] = [], at: Position = HERE, pile: LastDeath = PILE): BotSnapshot {
  return { ...snapshotAt(DAY_TICK), position: at, inventory, lastDeath: pile, recentDeaths: [pile] };
}
const REFUSED = (end: string, minutes = 1) => `[RECOVERY_TRY_REPEATED] You tried this pile, 4 items at 50 64 0, from here with the same things carried; it ended "${end}" ${minutes} min ago. It is tried again when what you carry or where you stand changes; you died at that place.`;
/** One trip from `from`, begun and ended as a step record ends it (`detail`; `died` when the death watch ended the step). */
function tried(failed: FailedSteps, from: BotSnapshot, end: SkillResult, died = false): void {
  failed.beginPileTrip(from);
  failed.endPileTrip(end, died);
}
/** The state an Oskar trip started from (the bag is empty). */
function oskarStart(trip: OskarTrip): BotSnapshot {
  return { ...snapshotAt(DAY_TICK), position: trip.from, inventory: [], lastDeath: trip.lastDeath, recentDeaths: [...trip.recentDeaths] };
}
/** Replays one Oskar trip as `recoverItems` does after its refusal check: begun, then ended (a death or a set-aside stop). */
function replayOskar(failed: FailedSteps, trip: OskarTrip): void {
  failed.beginPileTrip(oskarStart(trip));
  failed.endPileTrip({ status: "stopped" }, trip.end === "died");
}
/** Begins an Oskar trip and leaves it running: its step has not ended when the next snapshot shows the death it caused. */
function replayOskarRunning(failed: FailedSteps, trip: OskarTrip): void {
  failed.beginPileTrip(oskarStart(trip));
}

test("pile trips: a second try after RECOVERY_SITE_UNREACHABLE from the same place with the same bag is refused with the text", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE"));
  assert.equal(failed.pileTried(PILE, atPile()), true);
});

test("pile trips: after a death on the trip, an empty bag at the same respawn point is refused", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("died"));
  assert.equal(failed.pileTried(PILE, atPile()), true);
});

test("pile trips: a trip still running with no death since its start is not tried: the respawn menu offers it and the refusal does not name it", () => {
  // Set 58 (r58f Theo, r58g Rosa, r58h Mira): the work call starts recover_items 0.3 to 1.7 s before the respawn question.
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  assert.equal(failed.pileTried(PILE, atPile()), false, "the running trip is the one the menu offers, not a tried one");
  assert.equal(failed.pileTripRefusal(atPile()), null);
});

test("pile trips: a running trip that has just killed the bot is tried (the respawn menu is raised before the step ends)", () => {
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  const death: LastDeath = { ...PILE, observedAt: "2026-12-12T10:05:00Z" };
  const after = { ...atPile([], HERE, death), recentDeaths: [death, PILE] };
  assert.equal(failed.pileTried(death, after), true, "its death is the one the trip caused");
  assert.match(failed.pileTripRefusal(after) ?? "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, 4 items at 50 64 0, from here/u);
});

test("pile trips: the same pile with a sword carried now, or from 20 blocks away, is tried", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTripRefusal(atPile([{ name: "iron_sword", count: 1 }])), null);
  assert.equal(failed.pileTried(PILE, atPile([{ name: "iron_sword", count: 1 }])), false);
  assert.equal(failed.pileTripRefusal(atPile([], { x: 20, y: 64, z: 0 })), null, "20 blocks away");
});

test("pile trips: 7.9 blocks from the earlier start is still the same place, 8 is not (MOVED_BLOCKS)", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTripRefusal(atPile([], { x: 7.9, y: 64, z: 0 })), REFUSED("RECOVERY_SITE_UNREACHABLE"));
  assert.equal(failed.pileTripRefusal(atPile([], { x: 8, y: 64, z: 0 })), null);
});

test("pile trips: every other end (items not seen, done, hostile contact, stopped) blocks nothing", () => {
  const ends: [string, SkillResult][] = [
    ["items not seen", { status: "failed", detail: "[DEATH_ITEMS_NOT_SEEN] No dropped item is seen within 16 blocks." }],
    ["done", { status: "done", detail: "recovered stone +4; observed 1, collected 1" }],
    ["hostile contact", { status: "failed", detail: "[HOSTILE_CONTACT] a creeper is close" }],
    ["stopped", { status: "stopped" }],
  ];
  for (const [name, end] of ends) {
    const failed = new FailedSteps();
    tried(failed, atPile(), end);
    assert.equal(failed.pileTripRefusal(atPile()), null, name);
    assert.equal(failed.pileTried(PILE, atPile()), false, name);
  }
});

test("pile trips: a trip from a new start that is then stopped leaves the fatal record of the first start", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  tried(failed, atPile([], { x: 20, y: 64, z: 0 }), { status: "stopped" });
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("died"));
});

test("pile trips: r57b Oskar replayed: the first trip goes, the second from the same respawn spot is refused, the respawn menu hides that offer", () => {
  const failed = new FailedSteps();
  const first = oskarStart(OSKAR_TRIPS.A);
  assert.equal(failed.pileTripRefusal(first), null, "the first trip to lost items always goes");
  replayOskar(failed, OSKAR_TRIPS.A);
  const second = oskarStart(OSKAR_TRIPS.B);
  assert.match(failed.pileTripRefusal(second) ?? "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, 341 items at -2309 69 -1674, from here with the same things carried; it ended "died" 1 min ago\./u);
  assert.equal(failed.pileTried(OSKAR_DEATHS.D2, second), true);
});

test("pile trips: a trip still running when its death shows joins the pile (the respawn menu is raised before the step ends)", () => {
  const failed = new FailedSteps();
  replayOskarRunning(failed, OSKAR_TRIPS.A);
  const second = oskarStart(OSKAR_TRIPS.B);
  assert.equal(failed.pileTried(OSKAR_DEATHS.D2, second), true, "trip A is still running: its death D2 is the one it caused");
});

test("pile trips: a death on a trip from a new start joins the first start's pile (Oskar A, C, then D)", () => {
  // C's death (D3) is a death of a trip of this bot from a later start: D, begun from spawn, is refused by A's record.
  const failed = new FailedSteps();
  for (const trip of [OSKAR_TRIPS.A, OSKAR_TRIPS.C]) {
    assert.equal(failed.pileTripRefusal(oskarStart(trip)), null);
    replayOskar(failed, trip);
  }
  assert.match(failed.pileTripRefusal(oskarStart(OSKAR_TRIPS.D)) ?? "", /^\[RECOVERY_TRY_REPEATED\]/u);
});

test("pile trips: a running trip with no new death joins nothing", () => {
  const failed = new FailedSteps();
  failed.beginPileTrip(atPile());
  const nearby = { ...PILE, observedAt: "2026-12-12T10:40:00Z", position: { x: 55, y: 64, z: 0 } };
  assert.equal(failed.pileTried(nearby, atPile()), false, "no death since the trip's start: nothing to join");
});

test("pile trips: a trip death 16 blocks from the pile joins it, 16.1 and 17 do not", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  // The trip's death at `x` on the pile's line (PILE is at x 50): the newest death the next snapshot shows.
  const deathAt = (x: number): LastDeath => ({ ...PILE, observedAt: "2026-12-12T10:05:00Z", position: { x, y: 64, z: 0 }, carried: [{ item: "stone", count: 4 }] });
  const afterDeath = (x: number): BotSnapshot => ({ ...atPile([], HERE, deathAt(x)), recentDeaths: [deathAt(x), PILE] });
  assert.match(failed.pileTripRefusal(afterDeath(66)) ?? "", /RECOVERY_TRY_REPEATED/u, "16.0 blocks: joined");
  assert.equal(failed.pileTripRefusal(afterDeath(66.1)), null, "16.1 blocks: not joined");
});

test("pile trips: an unrelated later death at a fatal place is a first trip to new items", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  const trip1Death = { ...PILE, observedAt: "2026-12-12T10:20:00Z", carried: [{ item: "stone", count: 4 }] };
  const trip2Death = { ...PILE, observedAt: "2026-12-12T11:00:00Z", carried: [{ item: "stone", count: 4 }] };
  const later = { ...atPile([], HERE, trip2Death), recentDeaths: [trip2Death, trip1Death, PILE] };
  assert.equal(failed.pileTripRefusal(later), null, "a death after the trip's own death, at the same place, is not a trip death");
  assert.equal(failed.pileTried(trip2Death, later), false);
});

test("pile trips: a trip death in another dimension never joins", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "stopped" }, true);
  const nether = { ...PILE, dimension: "the_nether", observedAt: "2026-12-12T10:20:00Z", carried: [{ item: "stone", count: 4 }] };
  const after = { ...atPile([], HERE, nether), recentDeaths: [nether, PILE] };
  assert.equal(failed.pileTripRefusal(after), null);
});

test("pile trips: a different pile is tried", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  const other = { ...PILE, observedAt: "2026-12-12T10:30:00Z" };
  assert.equal(failed.pileTripRefusal(atPile([], HERE, other)), null);
  assert.equal(failed.pileTried(other, atPile([], HERE, other)), false);
  assert.equal(failed.pileTripRefusal(atPile([], HERE, { ...PILE, dimension: "the_nether" })), null, "the same time in another dimension is another pile");
});

test("pile trips: a refused try is no trip, so the earlier one stays on record and the step's own record ends nothing", () => {
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  assert.notEqual(failed.pileTripRefusal(atPile()), null);
  failed.endPileTrip({ status: "failed", detail: REFUSED("RECOVERY_SITE_UNREACHABLE") }, false);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE"));
});

test("pile trips: the memory is 30 minutes long: its minutes are shown, then it is gone", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const failed = new FailedSteps();
  tried(failed, atPile(), { status: "failed", detail: UNREACHABLE });
  await clock.advance(5 * 60_000);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE", 5));
  await clock.advance(25 * 60_000);
  assert.equal(failed.pileTripRefusal(atPile()), REFUSED("RECOVERY_SITE_UNREACHABLE", 30), "at 30 min: still kept (as FAILED_STEP_MINUTES)");
  await clock.advance(1);
  assert.equal(failed.pileTripRefusal(atPile()), null);
});

test("pile trips: at most 8 piles are kept, the oldest goes first", () => {
  const failed = new FailedSteps();
  // 20 blocks apart: no two piles join, so the count of 8 is the only limit tested.
  const piles = Array.from({ length: 9 }, (_, index) => ({ ...PILE, observedAt: `2026-12-12T10:${String(index).padStart(2, "0")}:00Z`, position: { x: 50 + 20 * index, y: 64, z: 0 } }));
  for (const pile of piles) tried(failed, atPile([], HERE, pile), { status: "failed", detail: UNREACHABLE });
  assert.equal(failed.pileTried(piles[0]!, atPile([], HERE, piles[0])), false, "the 1st of 9 is forgotten");
  assert.equal(failed.pileTried(piles[1]!, atPile([], HERE, piles[1])), true, "the 2nd of 9 is kept");
  assert.equal(failed.pileTried(piles[8]!, atPile([], HERE, piles[8])), true);
});

test("pile trips: no pile known (never died) is no trip and no refusal", () => {
  const failed = new FailedSteps();
  const none = { ...snapshotAt(DAY_TICK), lastDeath: null };
  failed.beginPileTrip(none);
  failed.endPileTrip({ status: "failed", detail: UNREACHABLE }, false);
  assert.equal(failed.pileTripRefusal(none), null);
  assert.equal(failed.pileTripRefusal(atPile()), null);
});

test("pile trips: an unknown carried list reads 'your things' in the text", () => {
  const failed = new FailedSteps();
  const unknown = { ...PILE, carried: null };
  tried(failed, atPile([], HERE, unknown), { status: "failed", detail: UNREACHABLE });
  assert.match(failed.pileTripRefusal(atPile([], HERE, unknown)) ?? "", /^\[RECOVERY_TRY_REPEATED\] You tried this pile, your things at 50 64 0, from here/u);
});
