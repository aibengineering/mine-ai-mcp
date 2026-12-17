import assert from "node:assert/strict";
import test from "node:test";
import { measuredObjects } from "./measured-lines.js";

test("measurement objects survive log prefixes, nested braces and escaped quotes", () => {
  const first = { kind: "one", note: 'a } brace and an escaped " quote {', nested: { n: 1 } };
  const second = { kind: "two", values: [1, 2] };
  assert.deepEqual(measuredObjects(`noise MEASURED ${JSON.stringify(first)}; detail\nMEASURED ${JSON.stringify(second)} trailing`), [first, second]);
  assert.deepEqual(measuredObjects("a passing log without measurements"), []);
});

test("a truncated measurement throws with its first eighty characters", () => {
  const cut = '{"nested":{"value":"' + "x".repeat(100);
  assert.throws(() => measuredObjects(`MEASURED ${cut}`), { message: `MEASURED line cut off: ${cut.slice(0, 80)}` });
});
