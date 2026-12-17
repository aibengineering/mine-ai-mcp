// The footing protocol evade and hide share (R10): the pending test, the claim around an effect, the recovery and its cleanup.
import assert from "node:assert/strict";
import test from "node:test";
import { createNavigationRuntime } from "../../navigation/index.js";
import { combatTestContext } from "../../test-support/combat.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { createFootingClaim } from "../control/combat/context.js";
import { FootingRecovery } from "./footing.js";
import { footingPending, recoverPendingFooting, withFootingClaim } from "./owned-footing.js";

/** A real recovery and claim as the runtime wires them; `needed`, `active` and `recover` are set per case (no packet needed). */
function ownedFooting(state: { needed?: boolean; active?: boolean } = {}) {
  const { bot } = createFakeBot();
  const recovery = new FootingRecovery(bot, createNavigationRuntime(bot).world);
  Object.defineProperty(recovery, "needed", { get: () => state.needed ?? false });
  Object.defineProperty(recovery, "active", { get: () => state.active ?? false });
  const claim = createFootingClaim();
  const claimEvents: string[] = [];
  const { enter, leave } = claim;
  claim.enter = () => { claimEvents.push("enter"); enter(); };
  claim.leave = () => { claimEvents.push("leave"); leave(); };
  const context = { ...combatTestContext(bot), footingRecovery: recovery, footingClaim: claim };
  return { bot, recovery, claim, claimEvents, context };
}

const pendingRows = [
  { name: "no claim", needed: true, active: false, claim: false, recovery: true, expected: false },
  { name: "no recovery", needed: true, active: false, claim: true, recovery: false, expected: false },
  { name: "a recovery already active", needed: true, active: true, claim: true, recovery: true, expected: false },
  { name: "no impulse needed", needed: false, active: false, claim: true, recovery: true, expected: false },
  { name: "a needed impulse and no active recovery", needed: true, active: false, claim: true, recovery: true, expected: true },
];
for (const row of pendingRows) {
  test(`footingPending is ${row.expected} with ${row.name}`, () => {
    const { context, recovery } = ownedFooting(row);
    using _recovery = recovery;
    assert.equal(footingPending({ ...context, footingClaim: row.claim ? context.footingClaim : undefined,
      footingRecovery: row.recovery ? context.footingRecovery : undefined }), row.expected);
  });
}

test("withFootingClaim enters once, leaves once after the effect, and returns its value", async () => {
  const { context, recovery, claim, claimEvents } = ownedFooting();
  using _recovery = recovery;
  const value = await withFootingClaim(context, async () => {
    assert.equal(claim.owned(), true, "the claim is held while the effect runs");
    return 7;
  });
  assert.equal(value, 7);
  assert.deepEqual(claimEvents, ["enter", "leave"]);
  assert.equal(claim.owned(), false);
});

test("withFootingClaim leaves the claim once when the effect throws", async () => {
  const { context, recovery, claim, claimEvents } = ownedFooting();
  using _recovery = recovery;
  await assert.rejects(withFootingClaim(context, async () => { throw new Error("effect failed"); }), /effect failed/);
  assert.deepEqual(claimEvents, ["enter", "leave"]);
  assert.equal(claim.owned(), false);
});

test("withFootingClaim only runs the effect when the recovery service is absent", async () => {
  const { context, recovery, claim, claimEvents } = ownedFooting();
  using _recovery = recovery;
  const value = await withFootingClaim({ ...context, footingRecovery: undefined }, async () => "ran");
  assert.equal(value, "ran");
  assert.deepEqual(claimEvents, []);
  assert.equal(claim.owned(), false);
});

const recoveries: readonly { name: string; recover: () => Promise<"landed" | "failed">; outcome: "landed" | "failed" | "throws" }[] = [
  { name: "a landing", recover: async () => "landed", outcome: "landed" },
  { name: "a failed landing", recover: async () => "failed", outcome: "failed" },
  { name: "a recovery that throws", recover: async () => { throw new Error("recover broke"); }, outcome: "throws" },
];
for (const { name, recover, outcome } of recoveries) {
  test(`recoverPendingFooting clears the controls and lowers the shield once after ${name}`, async () => {
    const { bot, recovery, context } = ownedFooting({ needed: true });
    using _recovery = recovery;
    const events: string[] = [];
    bot.clearControlStates = () => { events.push("controls"); };
    recovery.recover = async () => { events.push("recover"); return await recover(); };
    const run = recoverPendingFooting(context, bot, new AbortController().signal, () => { events.push("shield"); });
    if (outcome === "throws") await assert.rejects(run, /recover broke/);
    else assert.equal(await run, outcome);
    assert.deepEqual(events, ["recover", "controls", "shield"]);
  });
}

test("recoverPendingFooting hands the caller's signal and a guard on the context's policy to the recovery", async () => {
  const { bot, recovery, context } = ownedFooting({ needed: true });
  using _recovery = recovery;
  const abort = new AbortController();
  let seen: AbortSignal | undefined;
  let guard: (() => Promise<void>) | undefined;
  recovery.recover = async (signal, protect) => { seen = signal; guard = protect; return "landed"; };
  await recoverPendingFooting({ ...context, policy: { ...context.policy, shield: false } }, bot, abort.signal, () => {});
  assert.equal(seen, abort.signal);
  // With no shield in the policy, the footing guard lowers whatever is in use: the guard ran on this policy.
  let lowered = 0;
  bot.deactivateItem = () => { lowered++; };
  await guard?.();
  assert.equal(lowered, 1);
});
