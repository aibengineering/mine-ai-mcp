import assert from "node:assert/strict";
import test from "node:test";
import { isFallingBlock } from "./block-classes.js";

test("falling block lookup accepts measured names and rejects stable or unknown names", () => {
  assert.equal(isFallingBlock("sand"), true);
  assert.equal(isFallingBlock("stone"), false);
  assert.equal(isFallingBlock("no_such_block"), false);
});
