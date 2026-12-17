// P4-26 part 2 T5: the second flight's own answered scope and the first flight's remembered failure kind.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../../test-support/fake-bot/index.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../../policy/contract.js";
import { Answered } from "../../../state/answered.js";
import type { SurvivalResources } from "../../../state/resources.js";
import { answeredEvadeKind, answeredResponses, responseScope, secondFlightScope } from "./response.js";

const policy = () => DEFAULT_SURVIVAL_POLICY;

function setup() {
  const { bot } = createFakeBot({ position: new Vec3(0.5, 64, 0.5) });
  const answered = new Answered();
  return { bot, answered, survival: { answered } as unknown as SurvivalResources };
}

test("the second flight scope keeps the evade's response, cell and permissions, renames its capability and moves with the cell", () => {
  const { bot } = setup();
  const first = responseScope(bot, policy, "evade");
  const second = secondFlightScope(bot, policy);
  assert.equal(first.capability, "combat.evade");
  assert.equal(second.capability, "combat.evade_second");
  assert.equal(second.response, "evade");
  assert.equal(second.scope, first.scope);
  assert.deepEqual(second.permissions(), first.permissions());
  assert.deepEqual(second.facts(), first.facts());
  bot.entity.position.x += 5;
  assert.notEqual(secondFlightScope(bot, policy).scope, second.scope, "another cell is another scope");
});

test("answeredResponses lists evade_second only for an answered second flight: evade alone leaves it out, it needs no evade entry, a policy change reopens it", () => {
  const { bot, answered, survival } = setup();
  let live = DEFAULT_SURVIVAL_POLICY;
  const livePolicy = () => live;
  assert.deepEqual([...answeredResponses(bot, livePolicy, survival)], []);
  answered.remember(responseScope(bot, livePolicy, "evade"), { kind: "flight_ran_out", why: "clock" });
  assert.deepEqual([...answeredResponses(bot, livePolicy, survival)], ["evade"]);
  answered.remember(secondFlightScope(bot, livePolicy), { kind: "second_flight_spent", why: "clock" });
  assert.deepEqual([...answeredResponses(bot, livePolicy, survival)].sort(), ["evade", "evade_second"]);
  // A permission the evade reads changes: both scopes reopen (an entry's permissions are read live, as `Answered.find` compares).
  live = { ...DEFAULT_SURVIVAL_POLICY,
    combat: { ...DEFAULT_SURVIVAL_POLICY.combat, evade_safe_range: DEFAULT_SURVIVAL_POLICY.combat.evade_safe_range + 2 } };
  assert.deepEqual([...answeredResponses(bot, livePolicy, survival)], []);
  // A second flight answer alone (no first-flight answer in this cell).
  const alone = setup();
  alone.answered.remember(secondFlightScope(alone.bot, policy), { kind: "second_flight_spent", why: "clock" });
  assert.deepEqual([...answeredResponses(alone.bot, policy, alone.survival)], ["evade_second"]);
});

test("answeredEvadeKind is the combat.evade entry's failure kind of this cell: null with none, never the second flight's entry", () => {
  const { bot, answered, survival } = setup();
  assert.equal(answeredEvadeKind(bot, policy, survival), null);
  answered.remember(secondFlightScope(bot, policy), { kind: "second_flight_spent", why: "clock" });
  assert.equal(answeredEvadeKind(bot, policy, survival), null);
  answered.remember(responseScope(bot, policy, "evade"), { kind: "flight_ran_out", why: "clock" });
  assert.equal(answeredEvadeKind(bot, policy, survival), "flight_ran_out");
  bot.entity.position.x += 5;
  assert.equal(answeredEvadeKind(bot, policy, survival), null, "a cell the bot left holds no answer");
});
