// The marks of the players a bot chose to fight, and the guard that only `fight_player` sets one.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createMinecraftRuntime } from "../../runtime/minecraft-runtime.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { createCombatController } from "../index.js";
import type { CombatPerception } from "../perception/combat/observations.js";
import { FoeMarks } from "./foe-marks.js";

// check-reads: src/**/*.ts
const sources = fileURLToPath(new URL("../../", import.meta.url));
/**
 * A `mark` call with an argument. The other `mark()` methods of the sources (the server tick pace, the route outcomes) take
 * none, so this finds a `FoeMarks.mark(username)` whatever the receiver is called.
 */
const MARK_WITH_ARGUMENT = /\.mark\(\s*[^\s)]/;

test("marks, unmarks, answers has and lists the names sorted", () => {
  const foes = new FoeMarks();
  assert.deepEqual(foes.list(), []);
  foes.mark("Zed");
  foes.mark("Amy");
  assert.equal(foes.has("Zed"), true);
  assert.equal(foes.has("Bob"), false);
  assert.deepEqual(foes.list(), ["Amy", "Zed"]);
  assert.equal(foes.unmark("Zed"), true);
  assert.equal(foes.has("Zed"), false);
  assert.equal(foes.unmark("Zed"), false, "no longer marked");
  assert.equal(foes.unmark("Bob"), false, "never marked");
  assert.deepEqual(foes.list(), ["Amy"]);
  foes.clear();
  assert.deepEqual(foes.list(), []);
});

test("each change is reported once with its name and state, and a stopped listener hears nothing", () => {
  const foes = new FoeMarks();
  const heard: { username: string; marked: boolean }[] = [];
  const stop = foes.onChange((change) => heard.push(change));
  foes.mark("Zed");
  foes.mark("Zed");
  foes.mark("Amy");
  foes.unmark("Bob");
  foes.unmark("Zed");
  assert.deepEqual(heard, [
    { username: "Zed", marked: true },
    { username: "Amy", marked: true },
    { username: "Zed", marked: false },
  ]);
  heard.length = 0;
  foes.mark("Zed");
  heard.length = 0;
  foes.clear();
  assert.deepEqual(heard, [
    { username: "Amy", marked: false },
    { username: "Zed", marked: false },
  ], "a clear reports each name unmarked");
  stop();
  heard.length = 0;
  foes.mark("Amy");
  assert.deepEqual(heard, []);
});

/** The fake respawns the bot a tick or two after the death and closes its hurt window 10 server ticks after a hit. */
const NEW_LIFE_MS = 1_000;

test("the bot's death drops every mark of its runtime and the foe's standing as attacker; a new mark works (spec D2)", async () => {
  const { bot, combat, clock } = createFakeBot({
    loadedColumns: [], entities: { 5: { name: "player", username: "Kevin", position: { x: 2.5, y: 64, z: 0.5 } } },
  });
  bot.setMaxListeners(40); // as the runtime host allows its observers (`runtime-host.ts`)
  let perception!: CombatPerception;
  let foes!: FoeMarks;
  const runtime = await createMinecraftRuntime(bot, {
    botData: { storage: { kind: "temporary" }, identity: { worldId: "foe-marks", scope: { kind: "bot", botId: "foe-marks-bot" } } },
    createCombatController: (...parts) => {
      perception = parts[2];
      foes = perception.foes as FoeMarks; // the perception holds the runtime's own marks
      return createCombatController(...parts);
    },
  });
  try {
    foes.mark("Kevin");
    foes.mark("Bob");
    combat.hurtBot(1, 5, undefined, "player_attack");
    assert.deepEqual([...perception.attackerIds], [5]);
    combat.setHealth(0);
    assert.deepEqual(foes.list(), []);
    assert.deepEqual([...perception.attackerIds], [], "the new life answers nobody from the old one");
    await clock.advance(NEW_LIFE_MS);
    assert.equal(bot.health, 20, "respawned");
    combat.hurtBot(1, 5, undefined, "player_attack");
    assert.deepEqual([...perception.attackerIds], [], "their hit in the new life is not answered unmarked");
    await clock.advance(NEW_LIFE_MS);
    foes.mark("Kevin");
    combat.hurtBot(1, 5, undefined, "player_attack");
    assert.deepEqual([...perception.attackerIds], [5], "marked again, answered again");
  } finally {
    await runtime.close();
  }
});

test("no score or name marks: only fight_player marks a player (spec 2026-12-05-pvp-by-relationship D2)", () => {
  const marking = readdirSync(sources, { recursive: true, encoding: "utf8" })
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("actions/fight-player/"))
    .filter((file) => MARK_WITH_ARGUMENT.test(readFileSync(sources + file, "utf8")));
  assert.deepEqual(marking, [], "only the brain's fight_player step sets a mark: no code reading a score, stance, name or hit does");
});
