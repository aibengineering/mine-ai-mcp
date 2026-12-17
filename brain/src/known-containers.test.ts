import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { recordContainerObservation } from "../../src/bot-data/container-observations.js";
import type { SqlBotData } from "../../src/bot-data/sql-bot-data.js";
import { temporaryBotData } from "../../src/test-support/bot-data.js";
import { McpBotRuntime, type ToolClient } from "./runtime-client.ts";

const NEAR = { x: 0, y: 64, z: 0 };

/** A runtime whose `query_bot_data` runs its SQL on this real bot-data store, as the server does. */
function runtimeOver(data: SqlBotData): McpBotRuntime {
  const client: ToolClient = {
    callTool: async (call) => {
      const rows = data.read(String((call.arguments as { sql: string }).sql)).map((row) => Object.values(row));
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows } } } } } };
    },
    close: async () => {},
  };
  return McpBotRuntime.over(client, "Ayla");
}

/** A chest the bot placed at `x` on row 64, z 0 (`placed_containers`). */
function placeChest(data: SqlBotData, x: number): void {
  data.transaction((database) =>
    database
      .prepare("INSERT INTO placed_containers (container_key, dimension, block_x, block_y, block_z, block_name, placed_by_bot_id, placed_at) VALUES (?, 'overworld', ?, 64, 0, 'chest', 'Tester', 'now')")
      .run(`overworld|${x}|64|0`, x),
  );
}

/** The bot's last look inside the chest at `x` (`observed_containers`), with 27 slots. */
function openChest(data: SqlBotData, x: number, contents: readonly { slot: number; item: string; count: number }[]): void {
  recordContainerObservation(data, {
    dimension: "overworld",
    x,
    y: 64,
    z: 0,
    blockName: "chest",
    slotCount: 27,
    contents,
    observedByBotId: "Tester",
    observedAt: "2026-12-12T00:00:00.000Z",
  });
}

test("knownContainers on the real store: the reach bounds it, nearest first, each with the items of its last look", async (t: TestContext) => {
  const data = temporaryBotData({ botId: "Tester", closeAfter: t });
  for (const x of [30, 10, 64, 65]) placeChest(data, x);
  openChest(data, 10, [
    { slot: 0, item: "cobblestone", count: 64 },
    { slot: 1, item: "dirt", count: 5 },
  ]);
  openChest(data, 30, [{ slot: 0, item: "oak_log", count: 3 }]);
  openChest(data, 64, [{ slot: 0, item: "dirt", count: 3 }]);
  const runtime = runtimeOver(data);
  assert.deepEqual(await runtime.knownContainers("Tester", NEAR, 64, "overworld"), [
    { x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 2, items: [{ item: "cobblestone", count: 64 }, { item: "dirt", count: 5 }] },
    { x: 30, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "oak_log", count: 3 }] },
    { x: 64, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 1, items: [{ item: "dirt", count: 3 }] },
  ], "within 64: x 65 is beyond the reach");
  assert.deepEqual((await runtime.knownContainers("Tester", NEAR, 63, "overworld")).map(({ x }) => x), [10, 30], "within 63: x 64 is beyond it too");
});
