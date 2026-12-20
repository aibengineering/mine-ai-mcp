import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { FightRegistry } from "./fight-registry.js";

/** A bot with two other players beside it and a registry on it. */
function registryFixture() {
  const harness = createFakeBot();
  const rival = harness.otherPlayers.join("Rival", new Vec3(2, 64, 0));
  const bystander = harness.otherPlayers.join("Bystander", new Vec3(-2, 64, 0));
  const registry = new FightRegistry(harness.bot);
  return { harness, registry, rival, bystander, rivalId: rival.entity()!.id, bystanderId: bystander.entity()!.id };
}

const COUNTS = { swings: 4, ticks: 400 };

test("a fight is one entry from start to end, a call-off aborts its signal with the reason called_off and names only its player", () => {
  const { registry } = registryFixture();
  assert.equal(registry.size(), 0);
  const signal = registry.start("Rival");
  assert.equal(registry.size(), 1);
  assert.equal(signal.aborted, false);
  assert.equal(registry.callOff("Rival"), true);
  assert.equal(signal.aborted, true);
  assert.equal(signal.reason, "called_off");
  registry.end("Rival");
  assert.equal(registry.size(), 0);
  assert.equal(registry.callOff("Rival"), false, "no fight is left to call off");
  // A call-off names only the player it was for.
  const next = registry.start("Rival");
  const other = registry.start("Other");
  assert.equal(registry.callOff("Other"), true);
  assert.deepEqual([next.aborted, other.aborted, registry.callOff("Nobody")], [false, true, false]);
});

test("a no-damage record is read back by the entity it was made for and by no other", () => {
  const { registry, rivalId, bystanderId } = registryFixture();
  registry.recordNoDamage(rivalId, COUNTS);
  assert.deepEqual(registry.noDamage(rivalId), COUNTS);
  assert.equal(registry.noDamage(bystanderId), null);
});

test("a player seen hurting the recorded player clears the record; a mob, the bot itself and another victim do not", async () => {
  const { harness, registry, rivalId, bystanderId } = registryFixture();
  const zombie = harness.entities.spawn({ name: "zombie", position: new Vec3(0, 64, 3) });
  registry.recordNoDamage(rivalId, COUNTS);
  harness.combat.hurt(rivalId, zombie.id, 2);
  assert.deepEqual(registry.noDamage(rivalId), COUNTS, "a zombie's hit proves nothing about players");
  harness.combat.hurt(bystanderId, rivalId, 2);
  assert.deepEqual(registry.noDamage(rivalId), COUNTS, "a hit on someone else is not a hit on the recorded player");
  await harness.clock.advance(1_500); // the zombie's hit opened the hurt window: the next one is told only after it
  harness.combat.hurt(rivalId, bystanderId, 2);
  assert.equal(registry.noDamage(rivalId), null, "the Bystander's hit hurt the recorded player: players can be damaged after all");
});

test("a hit by the bot itself on the recorded player does not clear the record: it is the very fight that found no damage", () => {
  const { harness, registry, rivalId } = registryFixture();
  registry.recordNoDamage(rivalId, COUNTS);
  harness.combat.hurt(rivalId, harness.bot.entity.id, 2);
  assert.deepEqual(registry.noDamage(rivalId), COUNTS);
});

test("the record ends with the entity: gone clears it, and a respawn under the same id starts clean", async () => {
  const { harness, registry, rival, rivalId } = registryFixture();
  registry.recordNoDamage(rivalId, COUNTS);
  rival.kill();
  await harness.clock.advance(1_500);
  assert.equal(registry.noDamage(rivalId), null);
  assert.equal(harness.bot.players.Rival?.entity?.id, rivalId, "the player came back under the same id");
  assert.equal(registry.noDamage(rivalId), null, "the respawned player has no record");
});

test("a registry holding no record listens to nothing, and one that held records releases every listener when the last clears", () => {
  const { harness, registry, rivalId, bystanderId } = registryFixture();
  const addedToBot = listenersAddedSince(harness.bot);
  const addedToClient = listenersAddedSince(harness.bot._client);
  registry.start("Rival");
  registry.end("Rival");
  assert.equal(addedToBot("entityGone"), 0);
  assert.equal(addedToClient("damage_event"), 0);
  registry.recordNoDamage(rivalId, COUNTS);
  registry.recordNoDamage(bystanderId, COUNTS);
  assert.equal(addedToClient("damage_event"), 1, "one listener serves every record");
  harness.combat.hurt(rivalId, bystanderId, 2);
  assert.equal(addedToClient("damage_event"), 1, "a record is left");
  registry.clearNoDamage(bystanderId);
  assert.equal(addedToBot("entityGone"), 0);
  assert.equal(addedToClient("damage_event"), 0);
  assert.equal(registry.noDamage(rivalId), null);
});
