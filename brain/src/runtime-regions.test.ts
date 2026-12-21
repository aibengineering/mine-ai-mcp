import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ownRegionsSql, protectedAreaOfRow } from "./runtime-regions.ts";

test("ownRegionsSql throws on a name that is not a Minecraft username: a quote, empty, a hyphen, 17 characters", () => {
  for (const name of ["a'b", "", "Ayla-Bot", "A".repeat(17)]) assert.throws(() => ownRegionsSql(name), TypeError, `"${name}"`);
});

test("ownRegionsSql takes a 1-character and a 16-character username, and the underscore", () => {
  assert.doesNotThrow(() => ownRegionsSql("A"));
  assert.doesNotThrow(() => ownRegionsSql("A".repeat(16)));
  assert.match(ownRegionsSql("A".repeat(15) + "_"), /created_by_bot_id = 'A{15}_'/u);
});

test("ownRegionsSql reads only the rows one bot created, from a file the other bots share", () => {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  const insert = database.prepare("INSERT INTO protected_regions VALUES (?, 'overworld', 0, 64, 0, 4, 70, 4, ?, ?, 'test', ?, 'now')");
  insert.run(1, "Kev", "Ayla's patch", "Ayla");
  insert.run(2, "Kev", "Tom's patch", "Tom");
  insert.run(3, "Ayla", "Ayla's house", "Ayla");
  const rows = database.prepare(ownRegionsSql("Ayla")).all().map((row) => Object.values(row) as (string | number | null)[]);
  assert.deepEqual(rows.map(protectedAreaOfRow).map(({ regionId, label, owner }) => ({ regionId, label, owner })), [
    { regionId: 1, label: "Ayla's patch", owner: "Kev" },
    { regionId: 3, label: "Ayla's house", owner: "Ayla" },
  ]);
});
