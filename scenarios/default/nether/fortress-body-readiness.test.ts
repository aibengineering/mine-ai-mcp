// Pure certificate predicates and observation ownership; server command semantics stay physical.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "../../../tests/minecraft/drivers/server-ticks.ts";
import { observeFortressBody, queryFortressBody, readFortressMaximum, type BodyEvidence } from "./fortress-body-readiness.ts";

const token = "trial-private-token";
/** Inject pure answer records, never a fabricated chat-command handler on the fake. */
function fixture(rate: number, record: (row: BodyEvidence) => void = () => {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, server: { ticksPerSecond: rate }, simulatePhysics: false });
  const parent = new AbortController();
  const added = listenersAddedSince(h.bot);
  const rawAdded = listenersAddedSince(h.bot._client);
  const body = observeFortressBody(h.bot, parent.signal, record);
  body.setMaximumHealth(20);
  return { ...h, clock, parent, added, rawAdded, body };
}

for (const rate of [20, 10]) {
  for (const order of ["packet-first", "answer-first"] as const) {
    test(`hurt restoration requires both answers in ${order} order at ${rate} tps`, () => {
      const rows: BodyEvidence[] = [];
      const h = fixture(rate, row => rows.push(row));
      h.combat.setHealth(15);
      h.body.beginRestore(token);
      assert.throws(() => h.body.assertReady(), /answer|health/);
      if (order === "packet-first") h.combat.setHealth(20);
      else h.body.acceptAnswer(token);
      assert.throws(() => h.body.assertReady(), /answer|health/);
      if (order === "packet-first") h.body.acceptAnswer(token);
      else h.combat.setHealth(20);
      assert.doesNotThrow(() => h.body.assertReady());
      assert.ok(rows.some(row => row.health === 15), "original hurt evidence retained");
      h.body.close();
    });
  }
  test(`a full packet still requires this trial's exact fresh predicate at ${rate} tps`, () => {
    const h = fixture(rate);
    h.body.acceptAnswer(token); // stale, before the restore send
    h.body.beginRestore(token);
    for (const answer of ["", `${token}_wrong`, "other-lane-token", `/tellraw @s ${token}`]) {
      h.body.acceptAnswer(answer);
      h.combat.setHealth(20);
      assert.throws(() => h.body.assertReady(), /answer/);
    }
    h.body.acceptAnswer(token);
    h.body.assertReady();
    assert.throws(() => h.body.beginRestore(token), /already/);
    h.body.close();
  });
  test(`exact maximum accepts and one float below rejects at ${rate} tps`, () => {
    const h = fixture(rate);
    h.combat.setHealth(19.999998092651367);
    h.body.beginRestore(token);
    h.body.acceptAnswer(token);
    assert.equal(h.body.signal.aborted, false, "a pre-epoch low input must not trip the damage latch");
    assert.throws(() => h.body.assertReady(), /health.*differs from maximum/);
    h.combat.setHealth(20);
    h.body.assertReady();
    h.body.close();
  });
  for (const phase of ["restore-wait", "post-answer"] as const) {
    test(`${phase} damage remains latched after recovery at ${rate} tps`, () => {
      const h = fixture(rate);
      h.body.beginRestore(token);
      if (phase === "post-answer") h.body.acceptAnswer(token);
      h.combat.hurtBot(1, null);
      h.combat.setHealth(20);
      h.body.acceptAnswer(token);
      assert.throws(() => h.body.assertReady(), /post-restore/);
      h.body.close();
    });
  }
  for (const exit of ["bound", "stalled", "completion"] as const) {
    test(`${exit} releases wait without physics at ${rate} tps`, async () => {
      const rows: BodyEvidence[] = [];
      const h = fixture(rate, row => rows.push(row));
      using _timers = h.clock.install();
      let answered = false;
      const initialAge = h.bot.time.age;
      const pending = h.body.wait(40, () => answered);
      if (exit === "stalled") h.server.stop();
      else if (exit === "completion") h.clock.after(100, () => { answered = true; });
      if (exit === "completion") {
        await h.clock.settle(pending, 200);
        assert.equal(h.clock.now(), 100);
      } else await assert.rejects(h.clock.settle(pending, DRIVER_CLOCK_STOPPED_MS + 5_000),
        exit === "bound" ? /missing.*moved/ : /stalled/);
      if (exit === "bound") assert.equal(h.bot.time.age - initialAge, 40);
      if (exit === "stalled") assert.equal(h.bot.time.age, initialAge);
      h.body.close(); h.body.close();
      for (const event of ["death", "end"]) assert.equal(h.added(event), 0, event);
      for (const event of ["damage_event", "update_health"]) assert.equal(h.rawAdded(event), 0, event);
      assert.equal(getEventListeners(h.parent.signal, "abort").length, 0);
      const writes = rows.length;
      await h.clock.advance(DRIVER_CLOCK_STOPPED_MS + 5_000);
      assert.equal(rows.length, writes);
      assert.equal(h.clock.pendingGlobalTimers(), 0);
    });
  }
  for (const site of ["query", "maximum"] as const) {
    test(`${site} releases its actual pending query on every exit at ${rate} tps`, async () => {
      for (const stopped of [false, true]) for (const exit of ["abort", "death", "disconnect", "expiry"] as const) {
        const rows: BodyEvidence[] = [];
        const h = fixture(rate, row => rows.push(row));
        using _timers = h.clock.install();
        if (stopped) h.server.stop();
        const pending = site === "query" ? queryFortressBody({ bot: h.bot }, h.body, 40, () => "/t22j_pending_query")
          : readFortressMaximum({ bot: h.bot }, h.body, 40);
        assert.equal(h.added("messagestr"), 1, "real query listener installed before cancellation");
        let settlements = 0;
        const settled = pending.finally(() => { settlements++; });
        if (exit !== "expiry") h.clock.after(100, () => {
          if (exit === "abort") h.parent.abort(new Error("requested abort"));
          if (exit === "death") h.combat.setHealth(0);
          if (exit === "disconnect") h.bot.quit();
        });
        await assert.rejects(h.clock.settle(settled, DRIVER_CLOCK_STOPPED_MS + 8_000),
          exit === "abort" ? /abort/ : exit === "death" ? /died/ : exit === "disconnect" ? /disconnect/ : /missing|stalled/);
        h.body.close(); h.body.close();
        for (const event of ["messagestr", "death", "end"]) assert.equal(h.added(event), 0, `${site}/${exit}/${event}`);
        for (const event of ["update_health", "damage_event"]) assert.equal(h.rawAdded(event), 0, event);
        assert.equal(getEventListeners(h.parent.signal, "abort").length, 0);
        const writes = rows.length;
        await h.clock.advance(DRIVER_CLOCK_STOPPED_MS + 8_000);
        assert.equal(rows.length, writes);
        assert.equal(settlements, 1);
        assert.equal(h.clock.pendingGlobalTimers(), 0);
      }
    });
  }
}

test("invalid or unrepresentable maximum cannot certify a body", () => {
  for (const maximum of [0, -1, NaN, Infinity, 20.00001]) {
    const h = fixture(20);
    assert.throws(() => h.body.setMaximumHealth(maximum), /maximum/);
    h.body.close();
  }
});

test("initial death and abort fail before any restore", () => {
  const h = createFakeBot();
  assert.throws(() => observeFortressBody(h.bot, AbortSignal.abort(new Error("already aborted")), () => {}), /aborted/);
  h.combat.setHealth(0);
  assert.throws(() => observeFortressBody(h.bot, new AbortController().signal, () => {}), /dead/);
});

test("throwing evidence still releases the whole observation", () => {
  const h = createFakeBot();
  const added = listenersAddedSince(h.bot._client);
  const body = observeFortressBody(h.bot, new AbortController().signal, row => {
    if (row.kind === "death") throw new Error("evidence sink failed");
  });
  assert.throws(() => h.combat.setHealth(0), /evidence sink failed/);
  assert.equal(added("update_health"), 0);
  assert.equal(added("damage_event"), 0);
  body.close();
});
