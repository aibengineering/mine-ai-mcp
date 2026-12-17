// Automatic response ownership extends the parent's combat/bucket admission without changing its controls.
import assert from "node:assert/strict";
import test from "node:test";
import * as context from "../control/combat/context.js";
import { decideFootingResponse } from "./environment.js";

test("an automatic response's nested footing claim stays owned until the last leave", () => {
  assert.equal(typeof context.createFootingClaim, "function", "automatic responses need a shared footing claim");
  const claim = context.createFootingClaim();
  assert.equal(claim.owned(), false);
  claim.enter();
  claim.enter();
  claim.leave();
  assert.equal(claim.owned(), true);
  claim.leave();
  assert.equal(claim.owned(), false);
});

for (const combatActive of [false, true]) for (const bucketNeeded of [false, true]) {
  test(`footing ownership preserves parent admission and bucket takeover: combat ${combatActive}, bucket ${bucketNeeded}`, () => {
    assert.equal(decideFootingResponse({ combatActive, bucketNeeded, hostileOwnsFooting: true }).kind,
      bucketNeeded ? "respond" : "handled");
    const expected = combatActive && !bucketNeeded ? "handled" : "respond";
    assert.equal(decideFootingResponse({ combatActive, bucketNeeded }).kind, expected);
    assert.equal(decideFootingResponse({ combatActive, bucketNeeded, hostileOwnsFooting: false }).kind, expected);
  });
}
