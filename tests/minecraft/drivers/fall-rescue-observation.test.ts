/** The shared fall witness: bucket sends, batched source changes and a disposal that restores the client. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince } from "../../../src/test-support/fake-bot/index.ts";
import type { ScenarioContext } from "../scenario.ts";
import { observeFall } from "./fall-rescue-observation.ts";

test("bucket sends after the blast stamp one pour and one scoop, batched water changes track the source, disposal restores all", () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "manual" }), username: "Actor", slots: { 36: { name: "water_bucket" } } });
  const { bot, world } = harness, added = listenersAddedSince(bot), clientAdded = listenersAddedSince(bot._client), write = bot._client.write;
  let unsubscribed = 0;
  const context = { bot, onSurvivalReceipt: () => () => { unsubscribed++; } } as Pick<ScenarioContext, "bot" | "onSurvivalReceipt"> as ScenarioContext;
  const use = () => bot._client.write("use_item", { hand: 0, sequence: 1, rotation: { x: 90, y: 0 } });
  {
    using observation = observeFall(context);
    const { witness } = observation, cell = new Vec3(5, 70, 3), key = cell.toString();
    use(); assert.equal(witness.pour, undefined, "a send before the blast is not the rescue's");
    bot._client.emit("explosion", {});
    use(); const pour = witness.pour!; assert.equal(pour.held, "water_bucket"); assert.deepEqual(pour.rotation, { x: 90, y: 0 });
    use(); assert.equal(witness.pour, pour, "the first pour is kept");
    // multi_block_change packs a section-relative cell as state:x<<8|z<<4|y.
    const batch = () => bot._client.emit("multi_block_change", { chunkCoordinates: { x: 0, y: 4, z: 0 }, records: [(5 << 8) | (3 << 4) | 6] });
    world.setCell(cell, "water"); batch();
    assert.ok(witness.sources.get(key)?.opened); assert.deepEqual([...witness.water], [key]); assert.equal(witness.drained, undefined);
    bot.entity.position = new Vec3(4.8, 70, 3.5);
    bot.entity.onGround = true; Reflect.set(bot.entity, "isInWater", true); bot.emit("physicsTick");
    assert.deepEqual(witness.landing?.source, cell, "strict footprint overlap, not centre equality");
    const landing = witness.landing!;
    bot.entity.position.x = 9; bot.emit("physicsTick");
    assert.equal(witness.landing, landing, "later wet samples cannot replace the first contact");
    assert.equal(landing.position.x, 4.8, "the first position is cloned");
    world.setCell(cell, "air"); batch();
    assert.ok(witness.sources.get(key)!.closed!.seq > witness.sources.get(key)!.opened.seq); assert.ok(witness.drained); assert.equal(witness.water.size, 0);
    harness.inventory.updateSlot(36, itemOf(bot.registry, "bucket"));
    use(); assert.ok(witness.scoop);
  }
  assert.equal(bot._client.write, write); assert.equal(unsubscribed, 1);
  for (const name of ["death", "physicsTick"]) assert.equal(added(name), 0, name);
  for (const name of ["explosion", "entity_velocity", "damage_event", "block_change", "multi_block_change"]) assert.equal(clientAdded(name), 0, name);
});
