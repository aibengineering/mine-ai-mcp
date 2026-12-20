// Physical ranged-preference witnesses, armed before the fixture summons its target.
import assert from "node:assert/strict";
import { z } from "zod";
import { Vec3 } from "vec3";
import type { Entity } from "prismarine-entity";
import type { ScenarioContext } from "../scenario.ts";
import { arenaPoint } from "../arena/params.ts";
import { arenaActionInput } from "../arena/frame.ts";
import { meleeDistance } from "../../../src/survival/weapons/melee.ts";
import { MELEE_RANGE } from "../../../src/survival/weapons/equipment.ts";
import { aimPoint } from "../../../src/survival/weapons/aim.ts";
import { bowTrajectory, clearBowTrajectory } from "../../../src/survival/weapons/bow-trajectory.ts";
import { observedEyeHeight } from "../../../src/world/block-visibility.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { readResumeObservation, readResumeShooter } from "./evade-flight-observation.ts";
import { damageTypeId, type DamageEvent } from "../contract/checks/combat-scene.ts";
import { hasExposedBody } from "../../../src/world/entity-visibility.ts";
import { mobCombatData, combatDataSource } from "../../../src/world/combat-data.ts";
import { defendsOnContact } from "../../../src/survival/perception/combat/contact.ts";
import { isRangedAttacker } from "../../../src/survival/perception/combat/observations.ts";
import { hostileRelationship } from "../../../src/survival/perception/combat/threats.ts";
import { NO_FOES } from "../../../src/survival/state/foe-marks.ts";
import { isSafeSupport, liveBlockReader, standsOnDryGround } from "../../../src/navigation/index.ts";

const outcomeSchema = z.object({ response: z.literal("fight"), outcome: z.string(), attacks: z.number().int().nonnegative(),
  combatStyles: z.array(z.string()), killedTargetIds: z.array(z.number().int()) });
/** The authoritative hostile receipt contains its encounter under evidence.outcome. */
export function fightOutcome(receipt: unknown) {
  const parsed = z.object({ kind: z.literal("outcome"), source: z.literal("hostile_reflex"),
    evidence: z.object({ outcome: outcomeSchema }) }).safeParse(receipt);
  return parsed.success ? parsed.data.evidence.outcome : null;
}
interface Leg { actor: number[]; target: number[]; admitted?: number[]; arrows: boolean; prefer: boolean; screened: boolean; insideSix: boolean }

/** Shared scalar witnesses, kept separate from the event subscriptions for the boundary census. */
export const targetMatches = (actual: Vec3, expected: Vec3) => actual.distanceTo(expected) < 0.5;
export const outsideContact = (distance: number, insideSix: boolean) => distance > MELEE_RANGE && (!insideSix || distance < 6);
export const ownArrowOrigin = (horizontal: number, below: number) => horizontal < 1 && below >= 0.05 && below <= 0.15;

/** Judge the stationary target from the actual eye, using the runtime's trajectory. */
function clearShot(context: ScenarioContext, target: Entity) {
  const { bot } = context;
  const trajectory = bowTrajectory(bot.entity.position.offset(0, observedEyeHeight(bot.entity) - 0.1, 0), aimPoint(bot, target));
  return trajectory !== null && clearBowTrajectory(trajectory, (from, direction, distance) => bot.world.raycast(from, direction, distance));
}

/** Require positive evidence while the server advances, with its stopped-clock backstop. */
async function reached(context: ScenarioContext, ticks: number, label: string, until: () => boolean, failure: () => string | null) {
  context.signal?.throwIfAborted();
  const result = await waitServerTicks(context.bot, ticks, { signal: context.signal, until: () => {
    const error = failure() ?? (context.bot.health <= 0 ? "actor died before observation" : null);
    if (error) throw new Error(error);
    return until();
  } });
  assert.equal(result, "until", `${label}: ${result}; observation was not reached`);
}

/** Arm packet, movement and receipt witnesses before any fixture command. */
function watchRangedLeg(context: ScenarioContext, leg: Leg, mob: string) {
  const { bot } = context;
  let target: Entity | undefined, melee = 0, contact = false, fault: string | null = null;
  const settlement: { outcome: ReturnType<typeof fightOutcome> } = { outcome: null };
  const shots: { distance: number; clear: boolean; moved: number; supported: boolean; age: number }[] = [];
  let owner: string | null | undefined, claimed = false;
  const start = bot.entity.position.clone();
  const count = () => bot.inventory.count(bot.registry.itemsByName.arrow!.id, null);
  const initial = count(), wantsShot = leg.arrows && leg.prefer;
  let spent = 0;
  const onInventory = () => { spent = initial - count(); };
  const onSpawn = (entity: Entity) => {
    if (entity.name === mob && targetMatches(entity.position, new Vec3(...leg.target as [number, number, number]))) {
      if (target) fault = "ambiguous target identity";
      target = entity;
      const distance = meleeDistance(bot, entity);
      if (!outsideContact(distance, leg.insideSix)) fault = `start distance ${distance} is outside the required open interval`;
      if (leg.screened && clearShot(context, entity)) fault = `actual eye was not screened: actor=${bot.entity.position} target=${entity.position}`;
    }
    if (entity.name !== "arrow") return;
    const eye = bot.entity.position.offset(0, observedEyeHeight(bot.entity), 0), below = eye.y - entity.position.y;
    if (!target || !ownArrowOrigin(Math.hypot(eye.x - entity.position.x, eye.z - entity.position.z), below)) {
      fault = "ambiguous arrow identity: no release near the actor's eye"; return;
    }
    const supported = !!bot.entity.onGround && isSafeSupport(liveBlockReader(bot)(Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y) - 1, Math.floor(bot.entity.position.z)));
    shots.push({ distance: meleeDistance(bot, target), clear: clearShot(context, target), moved: start.distanceTo(bot.entity.position), supported, age: bot.time.age });
    if (!supported) fault = "own-arrow release has no supported standing line";
    if (shots.length === 1 && (contact || melee || !outsideContact(shots[0]!.distance, leg.insideSix))) fault = `melee preceded the own-arrow release or release left the required interval: ${JSON.stringify({ shots, contact, melee })}`;
  };
  const onMove = () => { if (target && meleeDistance(bot, target) <= MELEE_RANGE) contact = true; };
  const onDeath = () => { fault = "actor died before observation"; };
  const attackType = damageTypeId(bot.registry, "player_attack");
  const onHurt = (packet: DamageEvent) => {
    if (target && packet.entityId === target.id && packet.sourceCauseId === bot.entity.id + 1 &&
      packet.sourceDirectId === bot.entity.id + 1 && packet.sourceTypeId === attackType &&
      bot.heldItem?.name === "stone_sword" && meleeDistance(bot, target) <= MELEE_RANGE) melee++;
  };
  const unsubscribe = context.onSurvivalReceipt?.(receipt => {
    owner = receipt.status?.owner.current;
    if (receipt.kind === "claim" && receipt.source === "hostile_reflex" && (receipt.evidence as { response?: string })?.response === "fight") claimed = true;
    settlement.outcome = fightOutcome(receipt) ?? settlement.outcome;
  });
  assert.ok(unsubscribe, "host must supply current survival receipts");
  bot.on("entitySpawn", onSpawn); bot.on("move", onMove); bot._client.on("damage_event", onHurt); bot.on("death", onDeath);
  bot.on("entityMoved", onMove); bot.on("forcedMove", onMove);
  bot.inventory.on("updateSlot", onInventory);
  const failure = () => fault ?? (bot.health <= 0 ? "actor died before observation" : wantsShot && melee && shots.length === 0 ?
    "melee preceded the first own-arrow release" : settlement.outcome && !melee ?
    `fight ended before the required attack: ${JSON.stringify({ claimed, outcome: settlement.outcome, position: bot.entity.position })}` : null);
  return { get target() { return target; }, get melee() { return melee; }, get claimed() { return claimed; },
    get spent() { return spent; }, get owner() { return owner; }, get outcome() { return settlement.outcome; }, shots, failure,
    close: () => {
      bot.off("entitySpawn", onSpawn); bot.off("move", onMove); bot._client.off("damage_event", onHurt); bot.off("death", onDeath);
      bot.off("entityMoved", onMove); bot.off("forcedMove", onMove);
      bot.inventory.off("updateSlot", onInventory); unsubscribe();
      context.log?.(`ranged_witness ${JSON.stringify({ leg, claimed, shots, melee, owner, outcome: settlement.outcome, actor: bot.entity.position, target: target?.position })}`);
    },
  };
}

/** Summon the registry fixture and verify its observed equipment, admission prerequisites and staging. */
async function summonRangedTarget(context: ScenarioContext, leg: Leg, ticks: number, mob: string, witness: ReturnType<typeof watchRangedLeg>) {
  const { bot } = context;
  context.signal?.throwIfAborted();
  const species = bot.registry.entitiesByName[mob];
  assert.ok(species, `registry has no fixture ${mob}`);
  bot.chat(`/summon minecraft:${species.name} ${leg.target.join(" ")} {NoAI:1b,PersistenceRequired:1b,HandItems:[{},{}],ArmorItems:[{},{},{},{}],Tags:["ranged_probe"]}`);
  await reached(context, ticks, "target ready", () => !!witness.target, witness.failure);
  const target = witness.target;
  assert.ok(target);
  assert.ok(target.equipment.every(item => !item), "fixture equipment must be empty");
  assert.equal(hostileRelationship(bot, target, { resolvedIds: new Set(), attackerIds: new Set(), foes: NO_FOES }).defend, true);
  assert.equal(defendsOnContact(bot, target), false);
  assert.equal(isRangedAttacker(bot, target), false);
  const data = mobCombatData(species.name, bot.version);
  assert.ok(combatDataSource(bot.version).measured && data?.attackDamage && data.maxHealth === 20 && data.explosion === null, "fixture needs measured non-explosive melee data");
  if (leg.screened) {
    assert.equal(hasExposedBody(bot, target), true, "screened target must be visibly admitted");
    const feet = bot.entity.position.floored();
    assert.ok(standsOnDryGround(liveBlockReader(bot), feet), "screened actor must stand in a collision-free supported cell");
  }
  if (leg.admitted) {
    assert.ok((await readResumeShooter(context, "ranged_probe")).distanceTo(new Vec3(...leg.target as [number, number, number])) < 0.5, "initial twelve-block server position");
    bot.chat(`/tp @e[tag=ranged_probe,limit=1] ${leg.admitted.join(" ")}`);
    await reached(context, ticks, "admission position", () => targetMatches(target!.position, new Vec3(...leg.admitted as [number, number, number])), witness.failure);
    assert.ok((await readResumeShooter(context, "ranged_probe")).distanceTo(new Vec3(...leg.admitted as [number, number, number])) < 0.5, "seven-block server position");
  }
  return target;
}

/** Observe physical attacks, release the response, and retain evidence even on failure. */
export async function observeRangedLeg(context: ScenarioContext, leg: Leg, ticks: number, mob = "skeleton") {
  const { bot } = context, witness = watchRangedLeg(context, leg, mob);
  const spans: Record<string, number> = {}, started = bot.time.age, wantsShot = leg.arrows && leg.prefer;
  try {
    const target = await summonRangedTarget(context, leg, ticks, mob, witness);
    spans.setup = bot.time.age - started;
    await reached(context, ticks, "first attack", () => wantsShot ? witness.shots.length > 0 && witness.spent === 1 : witness.melee > 0, witness.failure);
    assert.ok(target, "summoned target was observed");
    assert.ok(witness.claimed, "automatic hostile fight must actually claim the body");
    spans.attack = bot.time.age - started - spans.setup;
    if (wantsShot) {
      assert.equal(witness.melee, 0, "melee preceded the first shot");
      assert.ok(witness.shots[0]!.clear, "released arrow needs a clear firing line");
      if (leg.screened) assert.ok(witness.shots[0]!.moved > 0.1, "screened approach never moved to a firing line");
      bot.chat(`/tp @e[tag=ranged_probe,limit=1] ${bot.entity.position.x + 1} ${bot.entity.position.y} ${bot.entity.position.z}`);
      await reached(context, ticks, "contact melee", () => witness.melee > 0, witness.failure);
    } else assert.equal(witness.shots.length, 0, "melee control released an arrow before contact");
    spans.contact = bot.time.age - started - spans.setup - spans.attack;
    bot.chat("/kill @e[tag=ranged_probe]");
    await reached(context, ticks, "response release", () => witness.outcome !== null && witness.owner === null, witness.failure);
    spans.release = bot.time.age - started - spans.setup - spans.attack - spans.contact;
    const outcome = witness.outcome;
    assert.ok(outcome?.combatStyles.includes("melee"), "hostile receipt confirms a melee answer");
    assert.ok(outcome!.attacks > 0 && outcome!.killedTargetIds.includes(target.id), "receipt belongs to the observed target");
    context.log?.(`prefer_ranged ${JSON.stringify({ ...leg, shots: witness.shots, melee: witness.melee, spans, age: bot.time.age })}`);
    return { shots: witness.shots, melee: witness.melee };
  } finally { witness.close(); }
}

/** Confirm fixture position and ammunition before configuring the response and summoning. */
async function arrange(context: ScenarioContext, leg: Leg, ticks: number, wall: number[][]) {
  const { bot } = context;
  context.signal?.throwIfAborted();
  bot.chat("/kill @e[type=!player]");
  bot.chat(`/tp @s ${leg.actor.join(" ")}`);
  bot.chat("/clear @s");
  bot.chat("/give @s minecraft:bow"); bot.chat("/give @s minecraft:stone_sword");
  if (leg.arrows) bot.chat("/give @s minecraft:arrow 32");
  bot.chat(`/fill ${wall[0]!.join(" ")} ${wall[1]!.join(" ")} ${leg.screened ? "stone" : "air"}`);
  bot.chat(`/setblock ${wall[2]!.join(" ")} air`);
  const wallReady = () => {
    for (let x = wall[0]![0]!; x <= wall[1]![0]!; x++) for (let y = wall[0]![1]!; y <= wall[1]![1]!; y++) {
      const window = x === wall[2]![0] && y === wall[2]![1];
      if (bot.blockAt(new Vec3(x, y, wall[0]![2]!))?.name !== (leg.screened && !window ? "stone" : "air")) return false;
    }
    return true;
  };
  await reached(context, ticks, "fixture ready", () => bot.entity.position.distanceTo(new Vec3(...leg.actor as [number, number, number])) < 0.15 &&
    bot.inventory.count(bot.registry.itemsByName.arrow!.id, null) === (leg.arrows ? 32 : 0) &&
    bot.inventory.items().some(item => item.name === "stone_sword") && bot.entity.onGround && wallReady(), () => null);
  const status = await context.call("view_status", {});
  const revision = z.object({ revision: z.string() }).parse(status.survivalPolicy).revision;
  const set = await context.call("set_survival_policy", { operation: "set", expected_revision: revision,
    changes: { combat: { prefer_ranged: leg.prefer, terrain: { dig: !leg.screened, place: !leg.screened } } },
    lifetime: { kind: "session" }, reason: "Measure ranged preference before contact" });
  assert.equal(set.result.status, "succeeded", set.summary);
}

/** Run controls and distinguishing approaches, then navigate after each released response. */
export async function run(context: ScenarioContext) {
  const params = z.object({ responseWithinTicks: z.number().positive(), mob: z.string(), wall: z.array(arenaPoint(context.arena)).length(3),
    legs: z.array(z.object({ actor: arenaPoint(context.arena), target: arenaPoint(context.arena), arrows: z.boolean(),
      admitted: arenaPoint(context.arena).optional(), prefer: z.boolean(), screened: z.boolean(), insideSix: z.boolean() })), input: z.record(z.string(), z.unknown()) }).parse(context.scenario.params);
  for (const leg of params.legs) {
    const setupAge = context.bot.time.age;
    await arrange(context, leg, params.responseWithinTicks, params.wall);
    context.log?.(`prefer_ranged arrange ${context.bot.time.age - setupAge}`);
    await observeRangedLeg(context, leg, params.responseWithinTicks, params.mob);
    context.signal?.throwIfAborted();
    const started = context.bot.time.age;
    const input = arenaActionInput(params.input, context.arena);
    const next = await context.call("navigate", input);
    assert.equal(next.result.status, "succeeded", `next navigate: ${next.summary}`);
    const arrival = await readResumeObservation(context, `entity @s[x=${input.x},y=${input.y},z=${input.z},dx=0,dy=1,dz=0]`, "ranged_arrival");
    assert.equal(arrival.matched, true, "next navigate must reach the server-confirmed cell");
    context.log?.(`prefer_ranged navigate ${context.bot.time.age - started}`);
  }
  return { status: "succeeded" as const, detail: `${params.legs.length} ranged/contact legs and next navigations confirmed` };
}
