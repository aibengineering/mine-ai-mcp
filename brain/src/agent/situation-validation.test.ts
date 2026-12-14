// A concurrent situation must fence mutations made during work-reply validation too.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { describeStep, stepKey } from "../actions.ts";
import { CARRY, FETCH, HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

// A night raised while the work call is out stops it (plan 2026-12-13-l6fix-nightfall T2): the reply that still arrives validates nothing, counts no bad reply, and a carried-on event lets the work ask again.
for (const carry of [false, true]) test(`work validation of a reply that arrives after a night was raised is dropped${carry ? ", and carrying on asks the work again" : ""}`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const h = setup(clock);
  const work = ordinary(h, "Bob");
  const key = stepKey(FETCH.step);
  for (let i = 0; i < 2; i++) h.agent["failedSteps"].remember(work.objective, describeStep(FETCH.step), key, "blocked", "", h.runtime.snapshot.position, null);
  const workAnswer = h.hold();
  const eventAnswer = h.hold();
  // Content send-backs and format repairs have separate budgets: exhaust all three format attempts.
  h.action.reply(FETCH, "nope", "nope", "nope", carry ? CARRY : HOME);
  try {
    await h.start();
    await reaches(clock, () => h.action.requests.length === 1);
    await h.night();
    workAnswer();
    await flush();
    assert.equal(work.refused.size, 0, "the stopped call's reply validates nothing");
    h.hold();
    eventAnswer();
    // Carry on: the work asks again (request 3), after the stopped call used its three format repairs (requests 1 to 6 in all).
    await reaches(clock, () => carry ? h.action.requests.length >= 6 : h.runtime.submitted.some((call) => call.tool === "navigate"));
    await flush();
    await flush();
    assert.equal(work.refused.get(key) ?? 0, 0);
    assert.equal(work.badReplies, 0);
    assert.ok(h.stack.includes(work));
  } finally { await h.stop(); }
});
