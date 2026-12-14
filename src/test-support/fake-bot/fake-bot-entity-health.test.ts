// Shared metadata updates preserve entity identity and do not invent death/removal.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeBot } from "./index.js";
import { entityHealth } from "../../world/end-fight.js";

test("an observed health answer keeps the tracked entity and leaves unrelated metadata alone", () => {
  const h = createFakeBot(), phase = h.bot.registry.entitiesByName.ender_dragon!.metadataKeys!.indexOf("phase");
  const dragon = h.entities.spawn({ name: "ender_dragon", position: { x: 0, y: 70, z: 0 }, metadata: { [phase]: 3 } });
  const updates: number[] = []; const observe = (entity: typeof dragon) => { if (entity === dragon) updates.push(entityHealth(h.bot, dragon)!); };
  h.bot.on("entityUpdate", observe);
  try {
    h.combat.updateEntityHealth(dragon.id, 0);
    assert.deepEqual(updates, [0]); assert.equal(h.bot.entities[dragon.id], dragon); assert.equal(dragon.isValid, true); assert.equal(dragon.metadata[phase], 3);
    assert.throws(() => h.combat.updateEntityHealth(-1, 0), /no entity/u);
    const item = h.entities.spawn({ name: "item", position: dragon.position, item: { name: "stone", count: 1 } });
    assert.throws(() => h.combat.updateEntityHealth(item.id, 0), /health metadata/u);
    assert.deepEqual(updates, [0]);
  } finally { h.bot.off("entityUpdate", observe); }
});
