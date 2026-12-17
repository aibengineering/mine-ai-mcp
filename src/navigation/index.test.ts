// Public navigation helper export identity.
import assert from "node:assert/strict";
import test from "node:test";
import * as barrel from "./index.js";
import { navigationFeet } from "./world/block-geometry.js";

test("the public navigation barrel exports the geometry feet helper", () => {
  assert.equal(Reflect.has(barrel, "navigationFeet"), true);
  assert.equal(Reflect.get(barrel, "navigationFeet"), navigationFeet);
});
