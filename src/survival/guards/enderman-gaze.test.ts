import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { type FakeWorld, createFakeBot, entityBodyOf, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { endermanGazeRisk } from "../perception/combat/gaze.js";
import { attachEndermanGazeControl } from "./enderman-gaze.js";
import { acquireWaterLandingAim, waterLandingAimActive } from "../../world/water-landing-aim.js";

const ENDERMAN_FEET = new Vec3(0.5, 63.07, -10);

/** The bot in open End air, facing an Enderman ten blocks north. */
function fixture(rate = 20) {
  return createFakeBot({ dimension: "the_end", groundY: null, server: { ticksPerSecond: rate }, entities: { 7: { name: "enderman", position: ENDERMAN_FEET } } });
}

/** Stone across the line between the bot's eyes and the Enderman's head (or air again). */
function screen(world: FakeWorld, block: "stone" | "air"): void {
  for (const x of [-1, 0, 1]) for (const y of [64, 65, 66]) world.setCell(new Vec3(x, y, -5), block);
}

test("the gaze guard reports risk in the overworld", () => {
  const { bot } = createFakeBot({ dimension: "overworld", groundY: null, entities: { 7: { name: "enderman", position: ENDERMAN_FEET } } });
  assert.equal(endermanGazeRisk(bot, bot.entity.position, 0, 0), true);
  bot.game.dimension = "the_nether";
  assert.equal(endermanGazeRisk(bot, bot.entity.position, 0, 0), true);
});

test("a carved pumpkin still removes the risk", () => {
  const { bot } = createFakeBot({ dimension: "overworld", groundY: null, entities: { 7: { name: "enderman", position: ENDERMAN_FEET } } });
  assert.equal(endermanGazeRisk(bot, bot.entity.position, 0, 0), true);
  bot.inventory.slots[5] = itemOf(bot.registry, "carved_pumpkin");
  assert.equal(endermanGazeRisk(bot, bot.entity.position, 0, 0), false);
});

test("gaze guard respects cover and deliberate selected Enderman combat", async () => {
  const { bot, world } = fixture();
  const risk = () => endermanGazeRisk(bot, bot.entity.position, 0, 0);
  assert.equal(risk(), true);
  screen(world, "stone");
  assert.equal(risk(), false);
  screen(world, "air");
  using _guard = attachEndermanGazeControl(bot, () => ({ kind: "mob", targetId: 7 }));
  await bot.look(0, 0, true);
  assert.equal(bot.entity.pitch, 0);
  bot.entities[8] = entityBodyOf(8, { name: "enderman", position: ENDERMAN_FEET });
  await bot.look(0, 0, true);
  assert.equal(bot.entity.pitch, -Math.PI / 2, "another Enderman is still protected from provocation");
});

for (const rate of [20, 10]) {
  test(`required water aim is per bot and restores explicit and idle protection at ${rate} tps`, async () => {
    const a = fixture(rate), b = fixture(rate);
    const originalA = a.bot.look, originalB = b.bot.look;
    const addedA = listenersAddedSince(a.bot), addedB = listenersAddedSince(b.bot);
    using _guardA = attachEndermanGazeControl(a.bot, () => null);
    using _guardB = attachEndermanGazeControl(b.bot, () => null);
    await a.bot.look(0, 0, true);
    assert.equal(a.bot.entity.yaw, 0);
    assert.equal(a.bot.entity.pitch, -Math.PI / 2, "ordinary look before rescue stays guarded");
    a.bot.entity.pitch = 0;
    await a.clock.advance(1000 / rate);
    assert.equal(a.bot.entity.pitch, -Math.PI / 2);
    await a.bot.look(0, 0.7, true);
    assert.equal(a.bot.entity.pitch, 0.7, "safe upward crystal aim stays intact");
    const abort = new AbortController();
    using aimA = acquireWaterLandingAim(a.bot, abort.signal);
    await a.bot.look(0, 0, true);
    assert.equal(a.bot.entity.pitch, 0);
    await a.clock.advance(1000 / rate);
    assert.equal(a.bot.entity.pitch, 0, "idle ticks must preserve the required aim");
    await b.bot.look(0, 0, true);
    assert.equal(b.bot.entity.pitch, -Math.PI / 2, "neighbour without a scope stays guarded");
    using aimB = acquireWaterLandingAim(b.bot, new AbortController().signal);
    await b.bot.look(0, 0, true);
    assert.equal(b.bot.entity.pitch, 0);
    abort.abort();
    aimA[Symbol.dispose]();
    assert.equal(waterLandingAimActive(b.bot), true);
    await b.clock.advance(1000 / rate);
    assert.equal(b.bot.entity.pitch, 0, "independent neighbour remains scoped");
    await a.clock.advance(1000 / rate);
    assert.equal(a.bot.entity.pitch, -Math.PI / 2, "idle protection resumes after abort");
    await a.bot.look(0, 0, true);
    assert.equal(a.bot.entity.pitch, -Math.PI / 2);
    aimB[Symbol.dispose]();
    await b.clock.advance(1000 / rate);
    assert.equal(b.bot.entity.pitch, -Math.PI / 2, "disposal restores the neighbour's guard");
    _guardA[Symbol.dispose]();
    _guardB[Symbol.dispose]();
    assert.equal(a.bot.look, originalA);
    assert.equal(b.bot.look, originalB);
    assert.equal(addedA("physicsTick"), 0);
    assert.equal(addedB("physicsTick"), 0);
  });
}
