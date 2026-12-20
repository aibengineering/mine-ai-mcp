import assert from "node:assert/strict";
import test from "node:test";
import { type FakeBot, createFakeBot } from "./fake-bot.js";
import { PLAYER_TRACKING_BLOCKS } from "./fake-bot-other-players.js";

const SLICE_MS = 50;

/** The entity the bot files under the watched player (read through a function: an assertion on null narrows a property for good). */
const entityOf = (bot: FakeBot) => bot.players.Watched?.entity ?? null;

/** A bot at the origin and a survival player two blocks off (a join is tracked at once). */
function withPlayer() {
  const harness = createFakeBot();
  const player = harness.otherPlayers.join("Watched", harness.bot.entity.position.offset(2, 0, 0));
  return { harness, player, east: (blocks: number) => harness.bot.entity.position.offset(blocks, 0, 0) };
}

test("a joined player is listed with a position while within the tracking range, and listed without one beyond it", async () => {
  const { harness, player, east } = withPlayer();
  const { bot, clock } = harness;
  assert.ok(entityOf(bot)?.position);
  player.moveTo(east(PLAYER_TRACKING_BLOCKS + 1));
  await clock.advance(SLICE_MS);
  assert.ok(bot.players.Watched, "the tab list entry stays");
  assert.equal(entityOf(bot), null);
  assert.equal(Object.values(bot.entities).some((entity) => entity.username === "Watched"), false);
  player.moveTo(east(PLAYER_TRACKING_BLOCKS));
  await clock.advance(SLICE_MS);
  assert.deepEqual(entityOf(bot)?.position, east(PLAYER_TRACKING_BLOCKS));
});

test("a player who turns spectator loses the entity and shows game mode 3 on the tab list, and has the entity again back in survival", async () => {
  const { harness, player, east } = withPlayer();
  const { bot, clock } = harness;
  player.setGameMode("spectator");
  await clock.advance(SLICE_MS);
  assert.equal(entityOf(bot), null);
  assert.equal(bot.players.Watched!.gamemode, 3);
  player.setGameMode("survival");
  await clock.advance(SLICE_MS);
  assert.deepEqual(entityOf(bot)?.position, east(2));
  assert.equal(bot.players.Watched!.gamemode, 0);
});

test("a player who leaves is gone from the tab list and the entities", async () => {
  const { harness, player } = withPlayer();
  const { bot, clock } = harness;
  player.leave();
  await clock.advance(SLICE_MS);
  assert.equal(bot.players.Watched, undefined);
  assert.equal(Object.values(bot.entities).some((entity) => entity.username === "Watched"), false);
});

test("a player who leaves while tracked is untracked, and joining again under its name is tracked as a new entity (the next action)", async () => {
  const { harness, player, east } = withPlayer();
  const { bot, clock, otherPlayers } = harness;
  const oldId = entityOf(bot)!.id;
  player.leave();
  await clock.advance(SLICE_MS);
  assert.equal(otherPlayers.isTracked(oldId), false);
  assert.equal(entityOf(bot), null);
  otherPlayers.join("Watched", east(2));
  await clock.advance(SLICE_MS);
  const rejoined = entityOf(bot);
  assert.ok(rejoined, "the player who joined again is tracked");
  assert.equal(otherPlayers.isTracked(rejoined.id), true);
  assert.equal(otherPlayers.isTracked(oldId), false);
});

for (const tps of [20, 10]) test(`a player killed by a hit dies as one killed by the server: gone, then back under its id, whole and able to move (${tps} tps)`, async () => {
  const harness = createFakeBot({ server: { ticksPerSecond: tps } });
  const { bot, clock, combat } = harness;
  const player = harness.otherPlayers.join("Watched", bot.entity.position.offset(2, 0, 0));
  const playerId = entityOf(bot)!.id;
  combat.hurt(playerId, bot.entity.id, 20);
  assert.equal(entityOf(bot), null, "the dead player's entity is gone");
  await clock.advance(4_000);
  assert.equal(entityOf(bot)?.id, playerId, "the player's id after its respawn");
  const spot = bot.entity.position.offset(3, 0, 0);
  player.moveTo(spot);
  await clock.advance(100);
  assert.deepEqual(entityOf(bot)?.position, spot);
  combat.hurt(playerId, bot.entity.id, 2);
  assert.notEqual(entityOf(bot), null, "a new life takes a hit at full health");
});

test("a creature spawned while a player is dead takes its own id, and the player comes back under the id it died with", async () => {
  const { harness, player } = withPlayer();
  const { bot, clock, otherPlayers } = harness;
  const playerId = entityOf(bot)!.id;
  player.kill();
  await clock.advance(SLICE_MS);
  assert.equal(entityOf(bot), null);
  const creature = harness.entities.spawn({ name: "zombie", position: bot.entity.position.offset(3, 0, 0) });
  assert.notEqual(creature.id, playerId);
  assert.equal(otherPlayers.isTracked(creature.id), false);
  await clock.advance(2_000);
  assert.equal(entityOf(bot)?.id, playerId, "the player's id after its respawn");
  assert.equal(otherPlayers.isTracked(playerId), true);
  assert.equal(otherPlayers.isTracked(creature.id), false);
});
