// Observe the requested fight and its unrelated ranged safety decision.
import assert from "node:assert/strict";
import { z } from "zod";
import { arenaPoint } from "../arena/params.ts";
import { isRangedAttacker } from "../../../src/survival/perception/combat/observations.ts";
import type { ScenarioContext } from "../scenario.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioCall } from "../scenario.ts";
import { ticksOnTime } from "../../../src/world/world-age.ts";

/** Preserve decision inputs as well as the admission decision that consumed them. */
const decision = z.object({ decision: z.object({ kind: z.string(), by: z.string().optional() }),
  inputs: z.object({ selection: z.object({ decision: z.object({ kind: z.string() }),
    inputs: z.object({ contacts: z.array(z.object({ id: z.number(), ranged: z.boolean(),
      relationship: z.object({ defend: z.boolean() }) })) }) }) }) });

/** Prove the reflex takes the released body before clearing the fixture. */
async function observePhysicalEntry(context: ScenarioContext, events: SurvivalReceipt[], ticks: number, done: () => boolean) {
  await waitServerTicksOrStall(context, ticks, () => events.some(event => event.source === "hostile_reflex" &&
    event.status.owner.current === "hostile_reflex") || done());
  const claim = events.findIndex(event => event.source === "hostile_reflex" && event.kind === "claim");
  const entry = events.findIndex(event => event.source === "hostile_reflex" && event.status.owner.current === "hostile_reflex");
  assert.ok(claim >= 0 && entry > claim, `hostile physical entry missing or preceded claim: ${JSON.stringify(events)}`);
  return { claim, entry };
}

/** Bound cancellation and attempt fixture removal even when either cleanup step fails. */
async function cleanupTrial(context: ScenarioContext, controller: AbortController, action: Promise<ScenarioCall> | undefined,
  ended: () => boolean, cleared: boolean, ticks: number, tag: string) {
  const errors: unknown[] = [];
  controller.abort();
  if (action && !ended()) {
    try { await waitServerTicksOrStall({ bot: context.bot }, ticks, ended); assert.ok(ended(), "collection cancellation did not settle"); }
    catch (error) { errors.push(error); }
  }
  if (action && ended()) await action.catch(() => {});
  if (!cleared) try { await acknowledgedCommand({ bot: context.bot }, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`); }
  catch (error) { errors.push(error); }
  return errors;
}

/** Require the active fight to belong to the still-running collection request. */
async function collectionRequestInCombat(context: ScenarioContext, ticks: number, ended: () => boolean) {
  const start = context.bot.time.age;
  while (!ended() && context.bot.time.age - start < ticks) {
    const status = (await context.call("view_status", {})).survival;
    if (status?.request?.action === "collect_mob_drop" && status.response?.capability === "combat")
      return { requestId: status.request.requestId, recoveryTicks: ticksOnTime(status.policy.effective.combat.recovery_timeout_ms) };
    await waitServerTicksOrStall(context, 1, ended);
  }
  return null;
}

/** Count stacks by item, reject every loss, and retain incidental pickups as evidence. */
export function inventoryGains(before: readonly { name: string; count: number }[], after: readonly { name: string; count: number }[]) {
  const counts = (items: typeof before) => {
    const totals = new Map<string, number>();
    for (const item of items) totals.set(item.name, (totals.get(item.name) ?? 0) + item.count);
    return totals;
  };
  const previous = counts(before), current = counts(after);
  for (const [item, count] of previous)
    assert.ok((current.get(item) ?? 0) >= count, `next action lost ${item}: ${count} -> ${current.get(item) ?? 0}`);
  return [...current].flatMap(([item, count]) => count > (previous.get(item) ?? 0)
    ? [{ item, before: previous.get(item) ?? 0, after: count, gained: count - (previous.get(item) ?? 0) }] : []);
}

/** Observe the admitted healing hold, then prove a distinct action from its released cell. */
async function settleAndNavigate(context: ScenarioContext, action: Promise<ScenarioCall>, nextPoint: readonly number[],
  ticks: number, end: () => { ended: boolean; died: boolean }) {
  const { bot } = context;
  const clearedAge = bot.time.age;
  await waitServerTicksOrStall(context, ticks, () => end().ended || end().died);
  assert.ok(end().ended && !end().died, "collection did not settle alive after clearance");
  const settledTicks = bot.time.age - clearedAge;
  context.log?.(`requested collection settled after ${settledTicks} server ticks (observation bound ${ticks})`);
  const result = await action;
  assert.match(JSON.stringify(result), /\[HOSTILE_CONTACT\]/u, "collection did not return the hostile interruption");
  const before = bot.inventory.slots.flatMap(item => item ? [{ name: item.name, count: item.count }] : []);
  const next = await context.call("navigate", { x: Math.floor(nextPoint[0]!), y: nextPoint[1], z: Math.floor(nextPoint[2]!), range: 1, scaffold: false });
  assert.equal(next.result.status, "succeeded", "next navigation failed");
  const arrival = await readResumeObservation(context, `entity @s[x=${nextPoint[0]},y=${nextPoint[1]},z=${nextPoint[2]},distance=..2]`, `a3_${bot.username}`);
  assert.ok(arrival.matched && !end().died, "next action lost the drop count or arrival");
  const after = bot.inventory.slots.flatMap(item => item ? [{ name: item.name, count: item.count }] : []);
  return { result, settledTicks, inventory: { before, after, gains: inventoryGains(before, after) }, arrival };
}

/** Run the collection with observers armed before exposing the shooter. */
export async function run(context: ScenarioContext) {
  const p = z.object({ quarry: arenaPoint(context.arena), staging: arenaPoint(context.arena), shooter: arenaPoint(context.arena), next: arenaPoint(context.arena),
    observeTicks: z.number().int().positive() }).parse(context.scenario.params);
  const { bot } = context;
  const tag = `a3_${bot.username}`;
  const receipts: unknown[] = [];
  const events: SurvivalReceipt[] = [];
  const ages: number[] = [];
  assert.ok(context.onSurvivalReceipt, "survival receipt observer missing");
  const unsubscribe = context.onSurvivalReceipt(receipt => {
    events.push(receipt);
    ages.push(bot.time.age);
    if (receipt.source === "hostile_reflex" && receipt.kind === "decision") receipts.push(receipt.evidence);
  });
  const controller = new AbortController();
  let ended = false;
  let action: Promise<ScenarioCall> | undefined;
  let cleared = false;
  let died = false;
  let primary: unknown;
  let settlementTicks = p.observeTicks;
  const onDeath = () => { died = true; };
  bot.on("death", onDeath);
  try {
    assert.ok(await acknowledgedCommand(context, [`summon minecraft:pig ${p.quarry.join(" ")} {NoAI:1b,Invulnerable:1b,Tags:["${tag}"]}`],
      `if entity @e[type=minecraft:pig,tag=${tag}]`), "quarry not confirmed");
    assert.ok(await acknowledgedCommand(context, [`summon minecraft:skeleton ${p.staging.join(" ")} {NoAI:1b,PersistenceRequired:1b,HandItems:[{id:"minecraft:bow",count:1},{}],Tags:["${tag}"]}`],
      `if entity @e[type=minecraft:skeleton,tag=${tag}]`), "staged shooter not confirmed");
    await waitServerTicksOrStall(context, p.observeTicks, () => Object.values(bot.entities).some(entity => entity.name === "skeleton" && isRangedAttacker(bot, entity)));
    assert.ok(Object.values(bot.entities).some(entity => entity.name === "skeleton" && isRangedAttacker(bot, entity)), "shooter bow not observed");
    action = context.call("collect_mob_drop", { mob_name: "pig", drop_name: "porkchop", count: 3 }, { signal: controller.signal })
      .finally(() => { ended = true; });
    void action.catch(() => {});
    const engagement = await collectionRequestInCombat(context, p.observeTicks, () => ended);
    assert.ok(engagement, "requested collection never entered combat with its request ID");
    const { requestId, recoveryTicks } = engagement;
    // Same game-duration conversion as recover.ts's covered_recovery budget, plus the existing phase observation.
    settlementTicks += recoveryTicks;
    assert.ok(!ended, "collection ended before shooter release");
    const released = bot.time.age;
    assert.ok(await acknowledgedCommand(context, [`tp @e[type=minecraft:skeleton,tag=${tag},limit=1] ${p.shooter.join(" ")}`,
      `data merge entity @e[type=minecraft:skeleton,tag=${tag},limit=1] {NoAI:0b}`],
      `if entity @e[type=minecraft:skeleton,tag=${tag}]`), "shooter not confirmed");
    await waitServerTicksOrStall(context, p.observeTicks, () => receipts.some(value => {
      const parsed = decision.safeParse(value);
      return parsed.success && parsed.data.inputs.selection.inputs.contacts.some(contact => contact.ranged && contact.relationship.defend);
    }) || ended || bot.health <= 0);
    const captured = receipts.map(value => decision.safeParse(value)).filter(value => value.success).map(value => value.data)
      .find(value => value.inputs.selection.inputs.contacts.some(contact => contact.ranged && contact.relationship.defend) &&
        ["hide", "evade"].includes(value.inputs.selection.decision.kind));
    assert.ok(captured, `missing ranged contact and selected hide/evade; receipts=${JSON.stringify(receipts)}`);
    assert.notDeepEqual(captured.decision, { kind: "handled", by: "combat" },
      `unrelated shooter suppressed by combat; request=${requestId}, age=${bot.time.age - released}, evidence=${JSON.stringify(captured)}`);
    const physical = await observePhysicalEntry(context, events, p.observeTicks, () => ended || died);
    assert.ok(!died, "actor died before physical entry");
    assert.ok(await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat clearance not confirmed");
    cleared = true;
    const following = await settleAndNavigate(context, action, p.next, settlementTicks, () => ({ ended, died }));
    return { status: "succeeded" as const, detail: JSON.stringify({ requestId, evidence: captured, ...physical,
      entryTicks: ages[physical.entry]! - ages[physical.claim]!, recoveryTicks, settlementTicks,
      age: bot.time.age - released, ...following }) };
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    let errors: unknown[] = [];
    try {
      errors = await cleanupTrial(context, controller, action, () => ended, cleared, settlementTicks, tag);
    } finally {
      try { unsubscribe(); } catch (error) { errors.push(error); }
      bot.off("death", onDeath);
    }
    if (errors.length) throw new AggregateError(primary === undefined ? errors : [primary, ...errors], "requested fight cleanup failed");
  }
}
