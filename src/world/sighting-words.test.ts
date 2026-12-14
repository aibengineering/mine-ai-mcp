import assert from "node:assert/strict";
import test from "node:test";
import { exploredLead } from "./sighting-words.js";

test("an explored biome within the herd radius leads without coordinates; farther it keeps its coordinates", () => {
  const explored = (distance: number) => ({ biome: "forest", x: 12, z: -40, distance });
  assert.equal(exploredLead(explored(0)), "explored forest within 16 blocks of you; ");
  assert.equal(exploredLead(explored(16)), "explored forest within 16 blocks of you; ");
  assert.equal(exploredLead(explored(17)), "nearest explored forest at 12 -40, 17 blocks away; ");
});
