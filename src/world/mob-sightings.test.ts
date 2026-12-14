import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, type FakeHarness } from "../test-support/fake-bot/index.js";
import { listenersAddedSince } from "../test-support/fake-bot/listener-counts.js";
import { createMobSightings, describePlaces, mobSightingsOf } from "./mob-sightings.js";

// Frame: the bot's feet stay at (0.5, 64, 0.5). Mobs sit at x + 0.5 so every distance is a whole number of blocks
// (x 16.5 is 16 blocks from the bot). Distances are horizontal and measured on floored block positions, as the places are stored.

/** A mob of `name` at `x` (z 0.5): spawned, then removed as a departure (not a death). */
function departAt(h: FakeHarness, name: string, x: number, y = 64): void {
  const entity = h.entities.spawn({ name, entityType: h.bot.registry.entitiesByName[name]!.id, position: new Vec3(x, y, 0.5) });
  h.entities.remove(entity.id);
}

/** A mob of `name` at `x` that stays loaded. */
function loadAt(h: FakeHarness, name: string, x: number, y = 64) {
  return h.entities.spawn({ name, entityType: h.bot.registry.entitiesByName[name]!.id, position: new Vec3(x, y, 0.5) });
}

/** Moves the bot's feet and emits `move` with the new position (Mineflayer passes the old one; the module ignores the argument). */
function moveBot(h: FakeHarness, x: number, y = 64): void {
  h.bot.entity.position = new Vec3(x, y, 0.5);
  h.bot.emit("move", h.bot.entity.position.clone());
}

const placeXs = (places: readonly { x: number }[]) => places.map((place) => place.x);

test("a dying neighbour is not counted in a living herd", () => {
  const h = createFakeBot();
  const sightings = createMobSightings(h.bot);
  const entityType = h.bot.registry.entitiesByName.cow!.id;
  const dying = h.entities.spawn({ name: "cow", entityType, position: new Vec3(110, 64, 0) });
  const living = h.entities.spawn({ name: "cow", entityType, position: new Vec3(111, 64, 0) });
  h.bot.emit("entityDead", dying);
  h.entities.remove(living.id);
  assert.equal(sightings.places("cow", h.bot.time.age)[0]?.count, 1);
  h.entities.remove(dying.id);
  assert.equal(sightings.places("cow", h.bot.time.age)[0]?.count, 1);
  sightings.dispose();
});

test("sightings are isolated, dimension scoped and disposed", () => {
  const first = createFakeBot();
  const second = createFakeBot();
  const before = first.bot.listenerCount("entityGone");
  const beforeDead = first.bot.listenerCount("entityDead");
  const added = listenersAddedSince(first.bot);
  const a = createMobSightings(first.bot);
  const b = createMobSightings(second.bot);
  assert.equal(first.bot.listenerCount("entityGone"), before + 1);
  assert.equal(added("move"), 1);
  const cow = first.entities.spawn({ name: "cow", entityType: first.bot.registry.entitiesByName.cow!.id, position: new Vec3(110.5, 64, 0.5) });
  first.entities.remove(cow.id);
  assert.equal(a.places("cow", first.bot.time.age)[0]?.count, 1);
  assert.deepEqual(b.places("cow", second.bot.time.age), []);
  first.bot.game.dimension = "the_nether";
  assert.deepEqual(a.places("cow", first.bot.time.age), []);
  a.dispose(); b.dispose();
  assert.equal(first.bot.listenerCount("entityGone"), before);
  assert.equal(first.bot.listenerCount("entityDead"), beforeDead);
  assert.equal(added("move"), 0);
  assert.equal(mobSightingsOf(first.bot), undefined);
  const after = first.entities.spawn({ name: "pig", entityType: first.bot.registry.entitiesByName.pig!.id, position: new Vec3(100.5, 64, 0.5) });
  first.entities.remove(after.id);
  assert.deepEqual(a.places("pig", first.bot.time.age), []);
});

test("death writes nothing and distant departures add a second place", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  const spawn = (name: string, x: number) => h.entities.spawn({ name, entityType: h.bot.registry.entitiesByName[name]!.id, position: new Vec3(x, 64, 0.5) });
  const pig = spawn("pig", 120.5); h.bot.emit("entityDead", pig); h.entities.remove(pig.id);
  const first = spawn("cow", 110.5); const second = spawn("cow", 150.5);
  h.entities.remove(first.id); h.entities.remove(second.id);
  assert.equal(sightings.places("pig", h.bot.time.age).length, 0);
  const places = sightings.places("cow", h.bot.time.age);
  assert.deepEqual(placeXs(places), [150, 110]);
  assert.equal(places[0]!.count, 1);
  sightings.dispose();
});

test("minutesAgo counts server ticks: the same 240 seconds is 4 minutes at 20 tps and 2 at 10 tps", async () => {
  for (const [rate, minutes] of [[20, 4], [10, 2]] as const) {
    const h = createFakeBot({ server: { ticksPerSecond: rate, startAge: 1000 } });
    const sightings = createMobSightings(h.bot);
    departAt(h, "cow", 120.5);
    await h.clock.advance(240_000);
    assert.equal(sightings.places("cow", h.bot.time.age)[0]?.minutesAgo, minutes, `${rate} tps`);
    sightings.dispose();
  }
});

test("two herds of one species keep two places, newest first", async () => {
  for (const rate of [20, 10]) {
    const h = createFakeBot({ server: { ticksPerSecond: rate, startAge: 1000 } });
    const sightings = createMobSightings(h.bot);
    departAt(h, "cow", 120.5);
    await h.clock.advance(40 * 1000 / rate);
    departAt(h, "cow", 170.5);
    assert.deepEqual(placeXs(sightings.places("cow", h.bot.time.age)), [170, 120], `${rate} tps, after 40 ticks`);
    sightings.dispose();
  }
});

test("a departure near a kept place updates it and moves it first", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  departAt(h, "cow", 120.5);
  departAt(h, "cow", 170.5);
  departAt(h, "cow", 130.5);
  assert.deepEqual(placeXs(sightings.places("cow", h.bot.time.age)), [130, 170]);
  sightings.dispose();
});

test("a departure is recorded only from 17 to 192 blocks", () => {
  // [x, y, places kept]: within 16 blocks (horizontal) and beyond 192 are not recorded; 17 and 192 are.
  const cases: Array<[number, number, number]> = [[16.5, 64, 0], [17.5, 64, 1], [10.5, 74, 0], [192.5, 64, 1], [193.5, 64, 0], [190.5, 100, 1]];
  for (const [x, y, count] of cases) {
    const h = createFakeBot(); const sightings = createMobSightings(h.bot);
    departAt(h, "cow", x, y);
    assert.equal(sightings.places("cow", h.bot.time.age).length, count, `x ${x}, y ${y}`);
    sightings.dispose();
  }
});

test("a place beyond 192 blocks is dropped", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  departAt(h, "cow", 150.5);
  moveBot(h, -41.5);
  assert.deepEqual(placeXs(sightings.places("cow", h.bot.time.age)), [150]);
  moveBot(h, -42.5);
  assert.deepEqual(sightings.places("cow", h.bot.time.age), []);
  moveBot(h, 0.5);
  assert.deepEqual(sightings.places("cow", h.bot.time.age), []);
  sightings.dispose();

  const read = createFakeBot(); const readSightings = createMobSightings(read.bot);
  departAt(read, "cow", 150.5);
  read.bot.entity.position = new Vec3(-42.5, 64, 0.5);
  assert.deepEqual(readSightings.places("cow", read.bot.time.age), []);
  readSightings.dispose();
});

test("a move alone drops a place, with no read while the bot is there", () => {
  for (const away of [-42.5, 145.5]) { // beyond 192; reached and empty
    const h = createFakeBot(); const sightings = createMobSightings(h.bot);
    departAt(h, "cow", 150.5);
    moveBot(h, away);
    moveBot(h, 0.5);
    assert.deepEqual(sightings.places("cow", h.bot.time.age), [], `moved to ${away}`);
    sightings.dispose();
  }
});

test("another dimension's places are neither pruned nor merged", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  departAt(h, "cow", 150.5);
  h.bot.game.dimension = "the_nether";
  departAt(h, "cow", 150.5);
  moveBot(h, 400.5);
  moveBot(h, 145.5);
  assert.deepEqual(sightings.places("cow", h.bot.time.age), []);
  h.bot.game.dimension = "overworld";
  moveBot(h, 0.5);
  assert.deepEqual(placeXs(sightings.places("cow", h.bot.time.age)), [150]);
  sightings.dispose();
});

test("a reached place with none loaded is dropped", () => {
  const reached = createFakeBot(); const reachedSightings = createMobSightings(reached.bot);
  departAt(reached, "cow", 150.5);
  moveBot(reached, 134.5);
  assert.deepEqual(reachedSightings.places("cow", reached.bot.time.age), []);
  reachedSightings.dispose();

  const near = createFakeBot(); const nearSightings = createMobSightings(near.bot);
  departAt(near, "cow", 150.5);
  moveBot(near, 133.5);
  assert.deepEqual(placeXs(nearSightings.places("cow", near.bot.time.age)), [150]);
  nearSightings.dispose();

  const aside = createFakeBot(); const asideSightings = createMobSightings(aside.bot);
  departAt(aside, "cow", 150.5);
  moveBot(aside, 140.5, 80);
  assert.deepEqual(asideSightings.places("cow", aside.bot.time.age), []);
  asideSightings.dispose();
});

test("a reached place with its herd loaded is kept", () => {
  const kept = createFakeBot(); const keptSightings = createMobSightings(kept.bot);
  departAt(kept, "cow", 150.5);
  loadAt(kept, "cow", 166.5);
  moveBot(kept, 140.5);
  assert.deepEqual(placeXs(keptSightings.places("cow", kept.bot.time.age)), [150]);
  keptSightings.dispose();

  const high = createFakeBot(); const highSightings = createMobSightings(high.bot);
  departAt(high, "cow", 150.5);
  loadAt(high, "cow", 160.5, 80);
  moveBot(high, 140.5);
  assert.deepEqual(placeXs(highSightings.places("cow", high.bot.time.age)), [150], "herd 16 blocks up, 10 across: horizontal");
  highSightings.dispose();

  const hunted = createFakeBot(); const huntedSightings = createMobSightings(hunted.bot);
  departAt(hunted, "cow", 150.5);
  const herd = loadAt(hunted, "cow", 166.5);
  moveBot(hunted, 140.5);
  assert.deepEqual(placeXs(huntedSightings.places("cow", hunted.bot.time.age)), [150]);
  hunted.bot.emit("entityDead", herd); hunted.entities.remove(herd.id);
  moveBot(hunted, 140.5);
  assert.deepEqual(huntedSightings.places("cow", hunted.bot.time.age), [], "herd killed, bot reaches the place");
  huntedSightings.dispose();

  const gone = createFakeBot(); const goneSightings = createMobSightings(gone.bot);
  departAt(gone, "cow", 150.5);
  loadAt(gone, "cow", 167.5);
  moveBot(gone, 140.5);
  assert.deepEqual(goneSightings.places("cow", gone.bot.time.age), []);
  goneSightings.dispose();
});

test("reach checks the place's own species", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  departAt(h, "cow", 150.5);
  loadAt(h, "pig", 150.5);
  moveBot(h, 145.5);
  assert.deepEqual(sightings.places("cow", h.bot.time.age), []);
  sightings.dispose();
});

test("seen lists species with kept places", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  departAt(h, "pig", 60.5);
  departAt(h, "cow", 50.5);
  const seen = sightings.seen(h.bot.time.age);
  assert.deepEqual(seen.map((entry) => entry.species), ["cow", "pig"]);
  assert.deepEqual(placeXs(seen[0]!.places), [50]);
  assert.deepEqual(placeXs(seen[1]!.places), [60]);
  h.bot.game.dimension = "the_nether";
  assert.deepEqual(sightings.seen(h.bot.time.age), []); // places kept, none in this dimension
  h.bot.game.dimension = "overworld";
  moveBot(h, 55.5); // reaches both places (50 and 60), none loaded
  assert.deepEqual(sightings.seen(h.bot.time.age), []);
  moveBot(h, 0.5);
  departAt(h, "cow", 50.5); // an emptied species records again
  assert.deepEqual(sightings.seen(h.bot.time.age).map((entry) => entry.species), ["cow"]);
  sightings.dispose();
});

test("herd radius and age boundaries preserve only nearby recent counts", async () => {
  for (const rate of [20, 10]) for (const distance of [15, 16, 17]) for (const ticks of [1180, 1200, 1220]) {
    const h = createFakeBot({ server: { ticksPerSecond: rate, startAge: 1000 } });
    const sightings = createMobSightings(h.bot);
    const entityType = h.bot.registry.entitiesByName.cow!.id;
    const spawn = (x: number) => h.entities.spawn({ name: "cow", entityType, position: new Vec3(x, 64, 0) });
    const first = spawn(100.5); const neighbour = spawn(100.5);
    h.entities.remove(first.id);
    h.entities.remove(neighbour.id);
    await h.clock.advance(ticks * 1000 / rate);
    const later = spawn(100.5 + distance);
    h.entities.remove(later.id);
    const result = sightings.places("cow", h.bot.time.age)[0]!;
    assert.equal(result.x, 100 + distance);
    assert.equal(result.count, distance <= 16 && ticks < 1200 ? 2 : 1, `${rate} tps, ${distance} blocks, ${ticks} ticks`);
    assert.equal(sightings.places("cow", h.bot.time.age).length, distance <= 16 ? 1 : 2, `${rate} tps, ${distance} blocks, ${ticks} ticks: merged or kept apart`);
    sightings.dispose();
  }
  for (const distance of [15, 16, 17]) {
    const h = createFakeBot(); const sightings = createMobSightings(h.bot);
    const entityType = h.bot.registry.entitiesByName.cow!.id;
    const first = h.entities.spawn({ name: "cow", entityType, position: new Vec3(100.5, 64, 0) });
    h.entities.spawn({ name: "cow", entityType, position: new Vec3(100.5 + distance, 64, 0) });
    h.entities.remove(first.id);
    assert.equal(sightings.places("cow", h.bot.time.age)[0]?.count, distance <= 16 ? 2 : 1);
    sightings.dispose();
  }
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  const cow = h.entities.spawn({ name: "cow", entityType: h.bot.registry.entitiesByName.cow!.id, position: new Vec3(100.5, 64, 0) });
  h.entities.remove(cow.id);
  h.server.stop(); await h.clock.advance(240_000);
  assert.equal(sightings.places("cow", h.bot.time.age)[0]?.minutesAgo, 0);
  sightings.dispose();
});

test("describePlaces words each place: one count, a count above 1 with a second place, none", () => {
  const near = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 };
  const herd = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 3 };
  const far = { x: 1300, y: 64, z: -2200, distance: 150, minutesAgo: 9, count: 1 };
  assert.equal(describePlaces("sheep", [near]), "go_to X Z walks to one: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you");
  assert.equal(describePlaces("sheep", [herd, far]), "go_to X Z walks to one: 3 sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you; a sheep went out of sight 9 minutes ago at 1300 -2200, 150 blocks from you");
  assert.equal(describePlaces("sheep", []), "");
  assert.equal(describePlaces("axolotl", [{ ...near, minutesAgo: 1 }]), "go_to X Z walks to one: an axolotl went out of sight 1 minute ago at 1158 -2335, 128 blocks from you");
  assert.equal(describePlaces("sheep", [near], { lead: false }), "a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you");
  assert.equal(describePlaces("sheep", [], { lead: false }), "");
});

test("a place 192 blocks off horizontally and 40 blocks up is kept and shown at 192", () => {
  const h = createFakeBot(); const sightings = createMobSightings(h.bot);
  departAt(h, "sheep", 192.5, 104);
  const places = sightings.places("sheep", h.bot.time.age);
  assert.deepEqual(placeXs(places), [192]);
  assert.equal(places[0]?.distance, 192);
  sightings.dispose();
});
