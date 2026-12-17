// Policy resolution keeps the persona trait until the runtime reads its current gear.
import assert from "node:assert/strict";
import test from "node:test";
import { resolveCavePolicy } from "./cave-caution.ts";

test("cave policy inherits each boldness verbatim unless the model explicitly overrides it", () => {
  for (const boldness of ["cautious", "steady", "bold"] as const) {
    assert.deepEqual(resolveCavePolicy(boldness), { caveBoldness: boldness });
    assert.deepEqual(resolveCavePolicy(boldness, "avoid"), { caveCaution: 1 });
    assert.deepEqual(resolveCavePolicy(boldness, "accept"), { caveCaution: 0 });
  }
});
