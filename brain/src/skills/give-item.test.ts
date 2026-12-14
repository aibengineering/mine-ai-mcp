// Tests of give_item: the bot walks to the player, then hands over the item it asked for, held or not.
import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema } from "../actions.ts";
import { runStep } from "../skills.ts";
import { FakeRuntime } from "../testing.ts";
import { contextFor } from "./skill-fixtures.test.ts";

test("give_item walks to the player and drops the item with allow_equipped, so a held item is handed over", async () => {
  // Backlog P1, live P4-19 T6 stage 1 (Ayla, seq 65): the drop without the flag was refused as DROP_HELD.
  const runtime = new FakeRuntime();
  runtime.walkOnNavigate = true;
  runtime.snapshot = { ...runtime.snapshot, players: [{ username: "Steve", position: { x: 4, y: 64, z: 0 } }], inventory: [{ name: "cobblestone", count: 1 }] };
  const result = await runStep(stepSchema.parse({ skill: "give_item", player: "Steve", item: "cobblestone", count: 1 }), contextFor(runtime));
  assert.deepEqual(result, { status: "done", detail: "gave 1 cobblestone to Steve" });
  assert.deepEqual(runtime.submitted.map((call) => [call.tool, call.input]), [
    ["navigate", { x: 4, y: 64, z: 0, range: runtime.submitted[0]?.input.range }],
    ["drop_item", { items: [{ item_name: "cobblestone", count: 1 }], to_player: "Steve", allow_equipped: true }],
  ]);
});
