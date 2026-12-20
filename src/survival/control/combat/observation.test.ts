import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../test-support/fake-bot/index.js";
import { assessContacts, observeCombatDecision } from "./observation.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import { FoeMarks, NO_FOES } from "../../state/foe-marks.js";
import { survivalResources } from "../../state/resources.js";
import { DEFAULT_SURVIVAL_POLICY } from "../../policy/contract.js";
import { responseScope } from "./scopes/response.js";
import { combatDecisionEvidence, decideCombatResponse } from "../../policy/combat/decision.js";
import { replayCombatDecision } from "../../policy/combat/replay.js";
import { DEFAULT_COMBAT_POLICY } from "../../policy/combat/contract.js";
import { describeDirectiveReason } from "../../policy/combat/reflex-decision.js";
import { setCarriedCount } from "../../../test-support/carried-counts.js";

test("unobserved hoglin melee blocks automatic fighting alone or beside a priced zombie", () => {
  for (const withZombie of [false, true]) {
    const { bot, combat, entities } = createFakeBot({ entities: {
      3: { name: "hoglin", position: new Vec3(2.5, 64, 0.5) },
    } });
    if (withZombie) entities.spawn({ id: 2, name: "zombie", position: new Vec3(2.5, 64, -0.5) });
    using perception = new CombatPerception(bot, new FoeMarks());
    const context = { perception, resolvedIds: perception.resolvedIds, attackerIds: perception.attackerIds, foes: perception.foes,
      policy: { ...DEFAULT_COMBAT_POLICY, fight_margin: 0.1 } };
    const facts = observeCombatDecision(bot, context);
    assert.equal(facts.assessment.weapon.item, null);
    assert.equal(facts.assessment.contacts.find((c) => c.id === 3)!.damageSource, "unknown");
    assert.equal(facts.assessment.margin, null, "a known neighbour cannot make the combined cost known");
    const response = decideCombatResponse(facts, { kind: "automatic" });
    assert.equal(response.kind === "evade" ? response.reason : response.kind, "outmatched");
    assert.deepEqual(replayCombatDecision(combatDecisionEvidence(facts, { kind: "automatic" }, response)), response);
    assert.match(describeDirectiveReason("outmatched", facts), /unknown.*hoglin.*keep away/i);
    assert.equal(decideCombatResponse(facts, { kind: "contact_defence", targetId: 3 }).kind, "fight");
    combat.hurtBot(2, 3);
    const measured = observeCombatDecision(bot, context);
    assert.equal(measured.assessment.contacts.find((c) => c.id === 3)!.unknownMelee, false);
    assert.equal(decideCombatResponse(measured, { kind: "automatic" }).kind, "fight");
  }
});

test("an answered fight for a contact is still found", () => {
  const { bot } = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(4.5, 64, 0.5) } } });
  const survival = survivalResources();
  const entry = survival.answered.remember(responseScope(bot, () => DEFAULT_SURVIVAL_POLICY, "fight", 2),
    { kind: "unreachable", why: "No route reached this target." },
    { premise: "unreachable", ticks: 600, why: "The previous approach failed." });
  const facts = observeCombatDecision(bot, { survival, resolvedIds: new Set(), attackerIds: new Set(), foes: NO_FOES });
  assert.ok(facts.contacts.some(contact => contact.id === 2));
  assert.equal(facts.answeredFights.get(2), entry.id);
});

test("a live observation carries the contact-health version, so a contact defence under critical_health hands over", () => {
  const { bot } = createFakeBot({ health: 7, entities: { 2: { name: "zombie", position: new Vec3(1.5, 64, 0.5) } } });
  const facts = observeCombatDecision(bot, { resolvedIds: new Set(), attackerIds: new Set(), foes: NO_FOES });
  assert.equal(facts.contactHealthVersion, 1);
  assert.ok(facts.contacts.some((contact) => contact.id === 2 && contact.inReach));
  const response = decideCombatResponse(facts, { kind: "contact_defence", targetId: 2 });
  assert.ok(response.kind === "hide" || response.kind === "evade", `a handover, got ${response.kind}`);
});

/** Retain a failed fight against an exposed zombie in sword reach. */
function answeredContact(kind: string) {
  const fixture = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(1.5, 64, 0.5) } } });
  const survival = survivalResources();
  const scope = responseScope(fixture.bot, () => DEFAULT_SURVIVAL_POLICY, "fight", 2);
  const entry = survival.answered.remember(scope,
    { kind, why: kind === "no_melee_stance" ? "No supported melee stance: no path found." : "Combat approach stopped: no path." },
    { premise: "unreachable", ticks: 600, why: "The previous fight failed." });
  const context = { survival, resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes: NO_FOES };
  return { ...fixture, survival, scope, entry, context };
}

test("a plain approach failure is forgotten once its target is exposed in reach", () => {
  const { bot, survival, scope, context } = answeredContact("unreachable");
  const facts = observeCombatDecision(bot, context);
  assert.equal(facts.contacts.find(contact => contact.id === 2)?.inReach, true);
  assert.equal(survival.answered.find(scope.capability, scope.scope), null);
  assert.equal(facts.answeredFights.has(2), false);
  assert.equal(facts.reachHeldFights?.has(2) ?? false, false);
});

test("a hidden target keeps its answer until it is seen again", () => {
  const { bot, world, survival, scope, entry, context } = answeredContact("unreachable");
  for (const y of [64, 65, 66]) world.setCell(new Vec3(1, y, 0), "stone");
  assert.equal(observeCombatDecision(bot, context).contacts.some(contact => contact.id === 2), false);
  assert.equal(survival.answered.find(scope.capability, scope.scope), entry);
  for (const y of [64, 65, 66]) world.setCell(new Vec3(1, y, 0), "air");
  const seen = observeCombatDecision(bot, context);
  assert.equal(seen.contacts.find(contact => contact.id === 2)?.inReach, true);
  assert.equal(survival.answered.find(scope.capability, scope.scope), null);
});

test("a refused stance stays answered while its target is in reach", () => {
  const { bot, survival, scope, entry, context } = answeredContact("no_melee_stance");
  const facts = observeCombatDecision(bot, context);
  assert.equal(facts.contacts.find(contact => contact.id === 2)?.inReach, true);
  assert.equal(facts.answeredFights.get(2), entry.id);
  assert.equal(facts.reachHeldFights?.has(2), true);
  assert.equal(survival.answered.find(scope.capability, scope.scope), entry);
});

test("a new weapon reopens a refused stance", () => {
  const { bot, inventory, survival, scope, entry, context } = answeredContact("no_melee_stance");
  assert.equal(survival.answered.find(scope.capability, scope.scope), entry);
  setCarriedCount(inventory, bot.registry, bot.registry.itemsByName.bow!.id, 1);
  const facts = observeCombatDecision(bot, context);
  assert.equal(survival.answered.find(scope.capability, scope.scope), null);
  assert.equal(facts.answeredFights.has(2), false);
  assert.equal(facts.reachHeldFights?.has(2) ?? false, false);
});

/** A bot alone on dry ground, hurt enough that hiding is the policy's answer to a threat. */
function loneBot(body: { readonly isInWater?: boolean; readonly isInLava?: boolean } = {}): Bot {
  const { bot } = createFakeBot({ health: 6, position: new Vec3(0, 0, 0), server: { timeOfDay: 18_000 } });
  Object.assign(bot.entity, body);
  return bot;
}

test("hiding requires dry ground rather than water or lava", () => {
  for (const [body, allowed] of [[{}, true], [{ isInWater: true }, false], [{ isInLava: true }, false]] as const)
    assert.equal(observeCombatDecision(loneBot(body)).hideAllowed, allowed, JSON.stringify(body));
});

test("contact assessment weighs a nearby zombie with bare hands and finite live health", () => {
  const { bot } = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(2.5, 64, 0.5) } } });
  const context = { resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes: NO_FOES };
  const observed = observeCombatDecision(bot, context);
  const contacts = observed.contacts;
  const assessment = assessContacts(bot, contacts, context);
  assert.deepEqual(observed.assessment, assessment);
  assert.ok(Math.abs(assessment.margin! - 0.60606) < 0.001);
  assert.equal(assessment.contacts[0]!.damagePerHit, 3);
  const health = bot.registry.entitiesByName.zombie!.metadataKeys!.indexOf("health");
  for (const value of [10, NaN, Infinity, undefined]) {
    Reflect.set(bot.entities[2]!.metadata, health, value);
    assert.equal(assessContacts(bot, contacts, context).contacts[0]!.health, value === 10 ? 10 : 20);
  }
});

test("assessment reads held bonuses, observations, explosion fuses and varying melee damage", () => {
  const { bot, combat } = createFakeBot({ entities: {
    2: { name: "zombie", position: new Vec3(2.5, 64, 0.5) },
    3: { name: "creeper", position: new Vec3(2.5, 64, 1.5) },
    4: { name: "slime", position: new Vec3(2.5, 64, -0.5) },
  }, carried: { stone_sword: 1 } });
  using perception = new CombatPerception(bot, new FoeMarks());
  const context = { perception, resolvedIds: perception.resolvedIds, attackerIds: perception.attackerIds, foes: perception.foes };
  const contacts = observeCombatDecision(bot, context).contacts;
  bot.entities[2]!.equipment[0] = bot.inventory.items()[0]!;
  let assessed = assessContacts(bot, contacts, context);
  assert.equal(assessed.contacts.find((c) => c.id === 2)!.damagePerHit, 7);
  assert.equal(assessed.contacts.find((c) => c.id === 3)!.explosion!.fuseRemainingTicks, 30);
  assert.equal(assessed.contacts.find((c) => c.id === 4)!.unknownMelee, true);
  combat.hurtBot(4, 4);
  assessed = assessContacts(bot, contacts, context);
  assert.equal(assessed.contacts.find((c) => c.id === 4)!.damagePerHit, 4);
  assert.equal(assessed.contacts.find((c) => c.id === 4)!.unknownMelee, false);
  assert.equal(assessContacts(bot, contacts, { ...context, perception: undefined }).contacts.find((c) => c.id === 3)!.explosion!.fuseRemainingTicks, null);
});

// P4-26 part 3 (D1, D2): the shell estimate rides on the observation only when a contact makes a hide possible.
test("the observation carries the shell estimate only with a contact: stone under a bare bot cannot close", () => {
  const lone = createFakeBot({ health: 6 });
  assert.equal(observeCombatDecision(lone.bot).shelter, undefined, "no contact: no estimate, the old order decides");
  const { bot } = createFakeBot({ health: 6, entities: { 2: { name: "zombie", position: new Vec3(2.5, 64, 0.5) } } });
  const facts = observeCombatDecision(bot, { resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes: NO_FOES });
  assert.equal(facts.shelter?.closes, false);
  assert.equal(facts.shelter?.path, "shaft");
  assert.equal(facts.shelter?.why, "no block to cap a shelter, and stone drops nothing without a pickaxe");
  const evidence = combatDecisionEvidence(facts, { kind: "automatic" }, decideCombatResponse(facts, { kind: "automatic" }));
  assert.deepEqual((evidence as unknown as { inputs: { shelter?: unknown } }).inputs.shelter, { ...facts.shelter }, "the receipt records the estimate");
  const carrying = createFakeBot({ health: 6, carried: { cobblestone: 4 },
    entities: { 2: { name: "zombie", position: new Vec3(2.5, 64, 0.5) } } });
  const withBlock = observeCombatDecision(carrying.bot, { resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes: NO_FOES });
  assert.equal(withBlock.shelter?.closes, true, "a cap block makes the same stone shaft close");
  // The analysis replays a recorded receipt: the estimate it carries decides again as it did live.
  const recorded = (input: typeof facts) => JSON.parse(JSON.stringify(
    combatDecisionEvidence(input, { kind: "automatic" }, decideCombatResponse(input, { kind: "automatic" }))));
  const hurt = (directive: unknown) => { const { kind, reason } = directive as { kind: string; reason?: string }; return { kind, reason }; };
  assert.deepEqual(hurt(replayCombatDecision(recorded(facts))), { kind: "evade", reason: "hurt" });
  assert.deepEqual(hurt(replayCombatDecision(recorded(withBlock))), { kind: "hide", reason: "hurt" });
});

test("in water or lava the stance permits no hide and the shell estimate changes no decision", () => {
  for (const body of [{ isInWater: true }, { isInLava: true }]) {
    const { bot } = createFakeBot({ health: 6, entities: { 2: { name: "zombie", position: new Vec3(2.5, 64, 0.5) } } });
    Object.assign(bot.entity, body);
    const facts = observeCombatDecision(bot, { resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes: NO_FOES });
    assert.equal(facts.hideAllowed, false, JSON.stringify(body));
    assert.equal(facts.protectiveHideAllowed, false, JSON.stringify(body));
    const { shelter: _shelter, ...without } = facts;
    assert.deepEqual(decideCombatResponse(facts, { kind: "automatic" }), decideCombatResponse(without, { kind: "automatic" }));
  }
});
