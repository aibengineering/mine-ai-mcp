import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import type { BotDataScope } from "./bot-data-identity.js";
import { closeSqlDatabase, SQL_BOT_DATA_SCHEMA_VERSION, SqlBotData } from "./sql-bot-data.js";
import { persistentBotData, persistentFile, recordChunk } from "../test-support/bot-data.js";
import { BotDataLockError } from "./storage-diagnostics.js";
import { queryBotData } from "../actions/query-bot-data/query-bot-data.js";

/**
 * A persistent storage root, with every store opened in it closed before the
 * directory is removed: Windows refuses to remove an open SQLite file.
 */

/** One in-memory store, closed when this test finishes. */
function temporarySqlBotData(t: TestContext, worldId = "temporary-world", scope: BotDataScope = { kind: "shared" }) {
  const data = SqlBotData.create({ storage: { kind: "temporary" }, identity: { worldId, scope } });
  t.after(() => data.close());
  return data;
}

/** A table every isolation test writes its one observation into. */
function withObservations(data: SqlBotData): SqlBotData {
  data.transaction((database) => database.exec("CREATE TABLE observations (name TEXT PRIMARY KEY) STRICT"));
  return data;
}

test("async call migration preserves historical replies and publishes execution storage", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("async-migration");
  const historical = JSON.stringify({ response: { format: "markdown", markdown: "Original physical evidence\nunchanged" } });
  original.transaction((db) => {
    // A file of today has no user_version: version 1 (the baseline step) is what migrates its old shape.
    db.exec(`PRAGMA user_version = 0;
      DROP TABLE action_responses;
      CREATE TABLE action_responses (
        request_id INTEGER PRIMARY KEY, responded_at TEXT NOT NULL,
        duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
        status TEXT NOT NULL CHECK(status IN ('succeeded','partial','failed','cancelled')),
        response_json TEXT NOT NULL CHECK(json_valid(response_json)),
        FOREIGN KEY(request_id) REFERENCES action_requests(request_id) ON DELETE CASCADE
      ) STRICT;
      INSERT INTO action_requests VALUES (1, 'AsyncBot', 'navigate', 'Original intent', '2026-09-12T00:00:00Z', '{}');`);
    db.prepare("INSERT INTO action_responses VALUES (1, ?, 1234, 'succeeded', ?)").run("2026-09-12T00:00:01Z", historical);
  });
  original.close();
  const migrated = storage.open("async-migration");
  assert.deepEqual(migrated.read("SELECT duration_ms, status, response_json FROM action_responses"), [
    { duration_ms: 1234, status: "succeeded", response_json: historical },
  ]);
  migrated.transaction((db) => {
    db.exec("INSERT INTO action_requests VALUES (2, 'AsyncBot', 'navigate', 'Async intent', '2026-09-12T00:00:02Z', '{}')");
    db.exec("INSERT INTO action_responses VALUES (2, '2026-09-12T00:00:02Z', 1, 'accepted', '{}')");
  });
  assert.equal(migrated.read("SELECT description FROM data_dictionary WHERE table_name = 'action_executions'").length, 5);
  assert.deepEqual(migrated.read("PRAGMA foreign_key_check"), []);
});

test("an old bot_inventory, bot_status and bot_tools without the family columns (bot_tools: `tier`, no `rank`) are re-created, not altered", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("families-migration");
  original.transaction((db) => {
    db.exec(`PRAGMA user_version = 3;
      DROP TABLE bot_inventory; DROP TABLE bot_status; DROP TABLE bot_tools;
      CREATE TABLE bot_tools (
        bot_id TEXT NOT NULL, class TEXT NOT NULL, category TEXT NOT NULL CHECK (category IN ('tool', 'armour')),
        tier TEXT NOT NULL, item_name TEXT, slot INTEGER, durability_left INTEGER, maximum_durability INTEGER,
        updated_at TEXT NOT NULL, PRIMARY KEY (bot_id, class)
      ) STRICT;
      INSERT INTO bot_tools VALUES ('Old', 'pickaxe', 'tool', 'stone', 'stone_pickaxe', 9, 131, 131, '2026-11-06T00:00:00Z');
      CREATE TABLE bot_status (
        bot_id TEXT PRIMARY KEY, dimension TEXT NOT NULL, game_mode TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL,
        z REAL NOT NULL, chunk_x INTEGER NOT NULL, chunk_z INTEGER NOT NULL, yaw REAL NOT NULL, pitch REAL NOT NULL,
        on_ground INTEGER NOT NULL, in_water INTEGER NOT NULL, health REAL NOT NULL, food INTEGER NOT NULL,
        saturation REAL NOT NULL, time_of_day INTEGER NOT NULL, is_sleeping INTEGER NOT NULL, is_raining INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE bot_inventory (
        bot_id TEXT NOT NULL, slot INTEGER NOT NULL, location TEXT NOT NULL, item_name TEXT NOT NULL,
        count INTEGER NOT NULL, held INTEGER NOT NULL, PRIMARY KEY (bot_id, slot)
      ) STRICT;
      INSERT INTO bot_inventory VALUES ('Old', 9, 'main', 'stick', 1, 0);`);
  });
  original.close();
  const migrated = storage.open("families-migration");
  const columns = (table: string) => migrated.read(`SELECT name FROM pragma_table_info('${table}')`).map((row) => row.name);
  assert.ok(columns("bot_inventory").includes("families"));
  assert.ok(columns("bot_status").includes("item_families_json"));
  assert.ok(columns("bot_tools").includes("rank") && !columns("bot_tools").includes("tier"));
  assert.deepEqual(migrated.read("SELECT * FROM bot_inventory"), [], "a snapshot table: the runtime's next status write refills it");
  assert.deepEqual(migrated.read("SELECT * FROM bot_tools"), [], "bot_tools too");
});

test("runtime lock contention reports an error without consuming the watchdog allowance", (t) => {
  const storage = persistentBotData(t);
  const data = storage.open("locked-runtime");
  const writer = new DatabaseSync(persistentFile(data));
  storage.alsoClose(() => {
    if (writer.isTransaction) writer.exec("ROLLBACK");
    closeSqlDatabase(writer);
  });

  writer.exec("BEGIN IMMEDIATE");
  assert.equal(data.read("PRAGMA busy_timeout")[0]?.timeout, 0);
  assert.throws(
    () => data.transaction(() => {}, { name: "recordActionResponse", requestId: 115 }),
    (error) => {
      assert.ok(error instanceof BotDataLockError);
      assert.equal(error.details.phase, "begin");
      assert.equal(error.details.sqliteCode, 5);
      assert.equal(error.details.file, persistentFile(data));
      assert.equal(error.details.pid, process.pid);
      assert.equal(error.details.transactionActive, false);
      assert.deepEqual(error.details.operation, { name: "recordActionResponse", requestId: 115 });
      assert.ok(error.cause instanceof Error);
      assert.match(error.details.stack!, /sql-bot-data.test/);
      return true;
    },
  );
  assert.equal(data.diagnostics().lockFailures, 1, "Diagnostic reads must work while the other writer holds its lock.");
  assert.equal(data.read("PRAGMA query_only")[0]?.query_only, 1);
  writer.exec("ROLLBACK");
  assert.equal(
    data.transaction(() => "recovered"),
    "recovered",
  );
  assert.equal(data.diagnostics().lastLockFailure?.operation.requestId, 115, "Keep the failure after recovery.");
});

test("distinguishes a stale read snapshot from an active competing writer", (t) => {
  const storage = persistentBotData(t);
  const data = withObservations(storage.open("stale-snapshot"));
  data.transaction((db) => db.exec("INSERT INTO observations VALUES ('one'), ('two')"));
  const writer = new DatabaseSync(persistentFile(data));
  storage.alsoClose(() => closeSqlDatabase(writer));
  // Deliberately leave a native cursor open to reproduce SQLITE_BUSY_SNAPSHOT.
  // isTransaction is false here: that property does not detect this implicit read snapshot.
  const cursor = data.withReadOnlyDatabase((db) => db.prepare("SELECT * FROM observations").iterate());
  try {
    cursor.next();
    writer.exec("INSERT INTO observations VALUES ('three')");
    assert.throws(
      () => data.transaction(() => {}),
      (error) => {
        assert.ok(error instanceof BotDataLockError);
        assert.equal(error.details.sqliteCode, 517);
        assert.equal(error.details.phase, "begin");
        assert.equal(error.details.transactionActive, false);
        return true;
      },
    );
  } finally {
    cursor.return?.();
  }
  assert.equal(
    data.transaction(() => "recovered"),
    "recovered",
  );
});

test("bounded and rejected public SQL reads release their cursors before a later write", async (t) => {
  const storage = persistentBotData(t);
  const data = withObservations(storage.open("read-lifetime"));
  data.transaction((db) =>
    db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x<150)
    INSERT INTO observations SELECT CAST(x AS TEXT) FROM n`),
  );
  const writer = new DatabaseSync(persistentFile(data));
  storage.alsoClose(() => closeSqlDatabase(writer));
  const result = await queryBotData(data, { sql: "SELECT name FROM observations" });
  assert.equal(result.truncated, true);
  writer.exec("INSERT INTO observations VALUES ('after truncation')");
  data.transaction((db) => db.exec("INSERT INTO observations VALUES ('local after truncation')"));
  await assert.rejects(queryBotData(data, { sql: "SELECT CAST(name AS BLOB) FROM observations" }), /BLOB/);
  writer.exec("INSERT INTO observations VALUES ('after rejection')");
  data.transaction((db) => db.exec("INSERT INTO observations VALUES ('local after rejection')"));
  assert.equal(data.diagnostics().lockFailures, 0);
});

test("waits for a transient database lock while configuring persistent storage", async (t) => {
  // The locked and reopened file is a copy of a closed store's: under Bun the closed store's own connection can stay
  // open, with its shared lock, until a later garbage collection (seen in a test process of 56 files before this one,
  // reports/2026-12-21-lock-test-analysis.md), and the locker then fails at once with "database is locked".
  const seeds = persistentBotData(t);
  const seed = seeds.open("locked-startup");
  seed.close();
  const storage = persistentBotData(t);
  const file = path.join(storage.root, path.relative(seeds.root, persistentFile(seed)));
  mkdirSync(path.dirname(file), { recursive: true });
  const copier = new DatabaseSync(persistentFile(seed));
  copier.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
  closeSqlDatabase(copier);
  // Release on another thread: opening SqlBotData blocks this thread in SQLite.
  const locker = new Worker(
    `
    const { DatabaseSync } = require("node:sqlite");
    const { parentPort, workerData } = require("node:worker_threads");
    const database = new DatabaseSync(workerData);
    database.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
    parentPort.postMessage("locked");
    setTimeout(() => {
      database.exec("COMMIT");
      database.close();
    }, 250);
  `,
    { eval: true, workerData: file },
  );
  storage.alsoClose(() => void locker.terminate());
  await once(locker, "message");

  const reopened = storage.open("locked-startup");
  assert.equal(persistentFile(reopened), file, "the store opens the file the locker held");
  assert.deepEqual(reopened.read("PRAGMA journal_mode"), [{ journal_mode: "wal" }]);
});

test("an old frontier_chunk_materials table of the world file gains sky and keeps its rows", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("sky-migration");
  // A world file of step 1: materials without sky, the user version as it was.
  original.world.write((db) => {
    db.exec(`DROP TABLE frontier_chunk_materials;
      CREATE TABLE frontier_chunk_materials (
        chunk_key TEXT NOT NULL, material TEXT NOT NULL, PRIMARY KEY (chunk_key, material)
      ) STRICT, WITHOUT ROWID;
      INSERT INTO frontier_chunk_materials VALUES ('overworld|-2|4', 'oak_log');
      PRAGMA user_version = 1;`);
  }, { name: "old materials" });
  original.close();
  const migrated = storage.open("sky-migration");
  // The world's own table: the bot's view lists only the chunks it has seen (`frontier_seen`).
  assert.deepEqual(migrated.read("SELECT chunk_key, material, sky FROM world.frontier_chunk_materials"), [
    { chunk_key: "overworld|-2|4", material: "oak_log", sky: null },
  ], "the row stays, not known until the chunk is scanned again");
  const written = migrated.world.write((db) => {
    db.exec("INSERT INTO frontier_chunk_materials VALUES ('overworld|-2|5', 'stone', 'open')");
  }, { name: "open sky" });
  assert.equal(written.status, "written");
  assert.throws(() => migrated.world.write((db) => db.exec("INSERT INTO frontier_chunk_materials VALUES ('overworld|-2|6', 'stone', 'sideways')"), { name: "bad sky" }));
});

test("a fresh database has the sky column on frontier_chunk_materials", (t) => {
  const migrated = temporarySqlBotData(t, "sky-fresh");
  assert.ok(migrated.read("SELECT name FROM pragma_table_info('frontier_chunk_materials')").some((row) => row.name === "sky"));
});

test("an old world file gains the empty ground table", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("ground-migration");
  original.world.write((db) => {
    db.exec("DROP TABLE IF EXISTS frontier_chunk_ground; PRAGMA user_version = 1");
  }, { name: "old ground" });
  original.close();
  const migrated = storage.open("ground-migration");
  assert.deepEqual(migrated.read("SELECT COUNT(*) AS count FROM frontier_chunk_ground"), [{ count: 0 }]);
});

test("persistent files are stable per world and scope, and neither shares the other's writes", (t) => {
  const storage = persistentBotData(t);
  const shared = storage.open("local/world");
  const sameShared = storage.open("local/world");
  // A world id that differs only where the file name would be sanitised.
  const collisionSafeWorld = storage.open("local-world");
  const collector = storage.open("local/world", { kind: "bot", botId: "collector" });
  const builder = storage.open("local/world", { kind: "bot", botId: "builder" });

  assert.equal(persistentFile(shared), persistentFile(sameShared));
  assert.notEqual(persistentFile(shared), persistentFile(collisionSafeWorld));
  assert.notEqual(persistentFile(shared), persistentFile(collector));
  assert.notEqual(persistentFile(collector), persistentFile(builder));
  assert.match(persistentFile(shared), /[\\/]shared[\\/]bot-data\.sqlite$/);
  assert.match(persistentFile(collector), /[\\/]bots[\\/].+[\\/]bot-data\.sqlite$/);

  for (const data of [shared, collector, builder]) withObservations(data);
  shared.transaction((database) => database.prepare("INSERT INTO observations VALUES (?)").run("shared"));
  collector.transaction((database) => database.prepare("INSERT INTO observations VALUES (?)").run("collector"));

  assert.deepEqual(sameShared.read("SELECT name FROM observations"), [{ name: "shared" }]);
  assert.deepEqual(collector.read("SELECT name FROM observations"), [{ name: "collector" }]);
  assert.deepEqual(builder.read("SELECT name FROM observations"), []);
});

test("opens an isolated in-memory representation for disposable work", (t) => {
  const data = withObservations(temporarySqlBotData(t, "world", { kind: "bot", botId: "collector" }));
  const other = temporarySqlBotData(t, "world", { kind: "bot", botId: "collector" });

  data.transaction((database) => database.prepare("INSERT INTO observations VALUES (?)").run("coal_ore"));

  assert.deepEqual(data.location, { kind: "temporary" });
  assert.deepEqual(data.read("SELECT name FROM observations"), [{ name: "coal_ore" }]);
  assert.throws(() => other.read("SELECT name FROM observations"), /no such table/);
  assert.deepEqual(data.read("SELECT key, value FROM sql_bot_data_metadata ORDER BY key"), [
    { key: "bot_id", value: "collector" },
    { key: "schema_version", value: String(SQL_BOT_DATA_SCHEMA_VERSION) },
    { key: "scope_kind", value: "bot" },
    { key: "world_id", value: "world" },
  ]);
});

test("temporary storage enforces the same identity contract as persistent storage", () => {
  const create = (worldId: string, scope: BotDataScope) =>
    SqlBotData.create({ storage: { kind: "temporary" }, identity: { worldId, scope } });

  assert.throws(() => create("", { kind: "shared" }), /worldId must not be empty/);
  assert.throws(() => create("world", { kind: "bot", botId: "" }), /scope\.botId must not be empty/);
});

test("a transaction is synchronous, all-or-nothing, and never interleaved with a read", (t) => {
  const data = withObservations(temporarySqlBotData(t));

  assert.throws(
    () =>
      data.transaction((database) => {
        database.prepare("INSERT INTO observations (name) VALUES (?)").run("iron_ore");
        throw new Error("chunk observation failed");
      }),
    /chunk observation failed/,
  );
  assert.throws(
    () =>
      data.transaction(async (database) => {
        database.prepare("INSERT INTO observations (name) VALUES (?)").run("diamond_ore");
      }),
    /transactions must be synchronous/,
  );
  assert.deepEqual(data.read("SELECT name FROM observations"), [], "neither failure leaves a written row behind");

  assert.throws(() => data.transaction(() => data.read("SELECT 1")), /cannot read while a transaction is active/);
  assert.deepEqual(data.read("SELECT 1 AS healthy"), [{ healthy: 1 }]);
});

test("host reads cannot mutate temporary or persistent bot data", (t) => {
  const sources = [temporarySqlBotData(t), persistentBotData(t).open("persistent-world")];

  for (const data of sources) {
    assert.throws(
      () => data.read("INSERT INTO sql_bot_data_metadata (key, value) VALUES ('intruder', 'true')"),
      /read.?only/i,
    );
    data.read("PRAGMA query_only = OFF");
    assert.throws(
      () => data.read("INSERT INTO sql_bot_data_metadata (key, value) VALUES ('intruder', 'true')"),
      /read.?only/i,
    );
  }
});

test("rejects a SQL database whose recorded identity has been altered", (t) => {
  const storage = persistentBotData(t);
  const data = storage.open("world");
  const file = persistentFile(data);
  data.close();

  const database = new DatabaseSync(file);
  database.prepare("UPDATE sql_bot_data_metadata SET value = ? WHERE key = 'world_id'").run("another-world");
  closeSqlDatabase(database);

  assert.throws(() => storage.open("world"), /SQL bot data identity mismatch for world_id/);
});

test("close is idempotent and rejects later SQL work", (t) => {
  const data = temporarySqlBotData(t);

  data.close();
  data.close();

  assert.throws(() => data.read("SELECT 1"), /SqlBotData is closed/);
  assert.throws(() => data.transaction(() => undefined), /SqlBotData is closed/);
});

/** One integer connection setting of the store's own connection. */
function pragma(data: SqlBotData, name: string): number {
  return data.withReadOnlyDatabase((database) => Number((database.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[name]));
}

test("a persistent store leaves checkpoints to the worker", (t) => {
  const data = persistentBotData(t).open("worker-checkpoints");
  assert.equal(pragma(data, "wal_autocheckpoint"), 0);
  assert.equal(pragma(data, "journal_size_limit"), 64 * 1024 * 1024);
});

test("a temporary store starts no checkpointer", (t) => {
  const started: string[] = [];
  const data = SqlBotData.create({
    storage: { kind: "temporary" },
    identity: { worldId: "memory-world", scope: { kind: "shared" } },
    startWalCheckpointer: (file) => {
      started.push(file);
      return { [Symbol.dispose]() {} };
    },
  });
  t.after(() => data.close());
  assert.deepEqual(started, []);
  assert.equal(pragma(data, "wal_autocheckpoint"), 1000);
});

test("a checkpointer that falls back restores automatic checkpoints and says so once", (t) => {
  const storage = persistentBotData(t);
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  let fellBack: (cause: string) => void = () => assert.fail("fellBack was not given");
  const disposed: string[] = [];
  const data = SqlBotData.create({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId: "fall-back", scope: { kind: "shared" } },
    startWalCheckpointer: (_file, options) => {
      fellBack = options.fellBack;
      return { [Symbol.dispose]: () => void disposed.push("checkpointer") };
    },
  });
  storage.alsoClose(() => data.close());
  assert.equal(pragma(data, "wal_autocheckpoint"), 0);

  fellBack("worker exited with code 1");
  fellBack("worker exited with code 1");

  assert.equal(pragma(data, "wal_autocheckpoint"), 1000);
  const notices = lines.filter((line) => line.includes("WAL checkpointer stopped"));
  assert.deepEqual(notices, ["[minecraft-bot-data] WAL checkpointer stopped (worker exited with code 1); automatic checkpoints restored\n"]);
});

test("the bot connection's write transaction does not lock the world file", (t) => {
  const data = persistentBotData(t).open("world-lock");

  const answer = data.transaction(() => data.world.write((database) => database.exec("SELECT 1"), { name: "test" }));

  assert.equal(answer.status, "written");
});

test("query_bot_data reads world.frontier_chunks and the TEMP views by their old names", async (t) => {
  const data = persistentBotData(t).open("world-views", { kind: "bot", botId: "u-1" });
  recordChunk(data, { chunkX: 3, chunkZ: -2, materials: ["birch_log"], biomes: [["forest", 64]], waterFraction: 0.25 });

  const count = (sql: string) => queryBotData(data, { sql }).then((result) => result.rows);
  assert.deepEqual(await count("SELECT COUNT(*) FROM world.frontier_chunks"), [[1]]);
  assert.deepEqual(await count("SELECT chunk_x, chunk_z, is_frontier FROM frontier_chunks"), [[3, -2, 1]]);
  assert.deepEqual(await count("SELECT material FROM frontier_chunk_materials"), [["birch_log"]]);
  assert.deepEqual(await count("SELECT biome, sample_count FROM frontier_chunk_biomes"), [["forest", 64]]);
  assert.deepEqual(await count("SELECT dominant_biome, materials FROM frontier_map_chunks"), [["forest", "birch_log"]]);
  assert.deepEqual(await count("SELECT chunk_key FROM frontier_seen"), [["overworld|3|-2"]]);
});

test("a path with a space and a # attaches the right file", (t) => {
  const storage = persistentBotData(t);
  const odd = SqlBotData.create({
    storage: { kind: "persistent", root: `${storage.root}/a b#c?d%e` },
    identity: { worldId: "odd-path", scope: { kind: "shared" } },
  });
  storage.alsoClose(() => odd.close());
  recordChunk(odd, { chunkX: 1, chunkZ: 1 });

  assert.deepEqual(odd.read("SELECT chunk_key FROM world.frontier_chunks"), [{ chunk_key: "overworld|1|1" }]);
});

test("a refused bot file closes the world it had opened", (t) => {
  const storage = persistentBotData(t);
  const original = storage.open("refused-world");
  const file = persistentFile(original);
  original.close();
  const future = new DatabaseSync(file);
  future.exec("PRAGMA user_version = 99");
  future.close();
  const events: string[] = [];

  assert.throws(
    () =>
      SqlBotData.create({
        storage: { kind: "persistent", root: storage.root },
        identity: { worldId: "refused-world", scope: { kind: "shared" } },
        startWorldWalCheckpointer: () => ({ [Symbol.dispose]: () => void events.push("world checkpointer stopped") }),
      }),
    /BOT_DATA_TOO_NEW/,
  );

  assert.deepEqual(events, ["world checkpointer stopped"]);
  const worldFile = path.join(path.dirname(path.dirname(file)), "world", "world-data.sqlite");
  assert.equal(existsSync(`${worldFile}-wal`), false, "a closed world connection leaves no WAL behind");
});

test("the world checkpointer is stopped at close", (t) => {
  const storage = persistentBotData(t);
  const events: string[] = [];
  const data = SqlBotData.create({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId: "world-checkpointer", scope: { kind: "shared" } },
    startWalCheckpointer: () => ({ [Symbol.dispose]: () => void events.push("bot checkpointer stopped") }),
    startWorldWalCheckpointer: () => ({ [Symbol.dispose]: () => void events.push("world checkpointer stopped") }),
  });

  data.close();
  data.close();

  assert.deepEqual(events, ["bot checkpointer stopped", "world checkpointer stopped"]);
});

test("closing a store disposes its checkpointer once and a later write from a new connection works", (t) => {
  const storage = persistentBotData(t);
  const order: string[] = [];
  const data = SqlBotData.create({
    storage: { kind: "persistent", root: storage.root },
    identity: { worldId: "close-order", scope: { kind: "shared" } },
    startWalCheckpointer: () => ({ [Symbol.dispose]: () => void order.push("disposed") }),
  });
  const file = persistentFile(data);
  data.close();
  data.close();
  assert.deepEqual(order, ["disposed"]);
  const later = new DatabaseSync(file);
  later.exec("INSERT INTO notes (bot_id, note, context, remembered_at, dimension, x, y, z) VALUES ('b', 'late', '', '2026-10-20T00:00:00Z', 'overworld', 0, 0, 0)");
  later.close();
});
