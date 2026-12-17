// Observe zero health on the same tracked dragon before treating preparation as death.
import assert from "node:assert/strict";
import type { Entity } from "prismarine-entity";
import type { ContractCheck } from "../checks.ts";
import { entityHealth } from "../../../../src/world/end-fight.ts";
import { waitForCommandReply } from "./combat-data-measure.ts";
import { SERVER_CLOCK_STOPPED_MS } from "../../../../src/world/world-age.ts";

export const dragonZeroHealth: ContractCheck = {
  name: "dragon-zero-health", withoutRuntime: true, fakeTickRates: [20, 10],
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5],
    entities: [{ name: "ender_dragon", position: [0.5, -60, 3.5], nbt: "{NoAI:1b,NoGravity:1b}" }] },
  async run(subject) {
    const { bot } = subject;
    const position = subject.world([0.5, -60, 3.5]);
    const dragon = Object.values(bot.entities).find(entity => entity.name === "ender_dragon" && entity.position.distanceTo(position) < 2);
    assert.ok(dragon?.isValid, "the selected dragon must be loaded before the health command");
    const updates: { health: number | null; same: boolean; valid: boolean }[] = [];
    const observe = (entity: Entity) => {
      if (entity === dragon) updates.push({ health: entityHealth(bot, entity), same: bot.entities[entity.id] === entity, valid: entity.isValid });
    };
    bot.on("entityUpdate", observe);
    try {
      const before = entityHealth(bot, dragon);
      assert.ok(before !== null && before > 0, "the selected dragon starts alive");
      await subject.setEntityHealth(dragon, 0);
      await waitForCommandReply(bot, () => updates.some(update => update.health === 0), {
        observedTicks: 40, stallMs: SERVER_CLOCK_STOPPED_MS, now: subject.now, sleep: subject.wait,
      });
      assert.ok(updates.some(update => update.health === 0 && update.same && update.valid), JSON.stringify(updates));
      assert.equal(bot.entities[dragon.id], dragon, "zero health arrives before the tracked dragon is removed");
      return `MEASURED ${JSON.stringify({ before, updates, health: entityHealth(bot, dragon), age: bot.time.age })}`;
    } finally { bot.off("entityUpdate", observe); }
  },
};
