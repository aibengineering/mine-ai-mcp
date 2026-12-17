// Observe a held navigate, the evade of a melee zombie, and the skeleton that joins that evade: the evade's result is reconsidered.
import assert from "node:assert/strict";
import { z } from "zod";
import { arenaPoint } from "../arena/params.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";
import { drainFood } from "./fixture-food.ts";
import { shellHoldsOnServer } from "./shell-witness.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { enclosedInPlace } from "../../../src/survival/responses/shelter-cells.ts";

/** The hostile reflex's receipts, in arrival order: a claim, then its outcome. */
const reflexReceipts = (events: readonly SurvivalReceipt[]) => events.filter(event => event.source === "hostile_reflex");

/** Summon one tagged NoAI skeleton with a bow: a ranged contact the server confirms by its tag. */
async function summonShooter(context: ScenarioContext, at: readonly number[], tag: string): Promise<void> {
  const [x, y, z] = at;
  assert.ok(await acknowledgedCommand(context, [`summon minecraft:skeleton ${x} ${y} ${z} {NoAI:1b,PersistenceRequired:1b,HandItems:[{id:"minecraft:bow",count:1},{}],Tags:["${tag}"]}`],
    `if entity @e[type=minecraft:skeleton,tag=${tag}]`), "shooter not confirmed");
}

/** Summon the tagged melee zombie that starts the evade; it is removed in finally whatever happens. */
async function summonZombie(context: ScenarioContext, at: readonly number[], tag: string): Promise<void> {
  const [x, y, z] = at;
  assert.ok(await acknowledgedCommand(context, [`summon minecraft:zombie ${x} ${y} ${z} {PersistenceRequired:1b,Tags:["${tag}"]}`],
    `if entity @e[type=minecraft:zombie,tag=${tag}]`), "zombie not confirmed");
}

/** Start a navigate the driver keeps owned: it settles, or is cancelled, before the driver returns. */
function startNavigate(context: ScenarioContext, [x, y, z]: readonly number[]) {
  const action: { ended: boolean; result?: ScenarioCall; promise: Promise<void> } = { ended: false, promise: Promise.resolve() };
  action.promise = context.call("navigate", { x: Math.floor(x), y, z: Math.floor(z), range: 1, dig: false, scaffold: false })
    .then(result => { action.result = result; }).finally(() => { action.ended = true; });
  void action.promise.catch(() => {});
  return action;
}

/** The evade outcome's result, read from its settled evidence; a shape without it is a failed read, never a pass. */
function outcomeResult(evidence: unknown): { outcome: string } {
  const parsed = z.object({ outcome: z.object({ outcome: z.string() }) }).safeParse(evidence);
  assert.ok(parsed.success, `evade outcome has no result: ${JSON.stringify(evidence)}`);
  return parsed.data.outcome;
}

/** The reflex's claims in arrival order: the evade's, then the hide's once the reflex hands over to it. */
const reflexClaims = (events: readonly SurvivalReceipt[]) => reflexReceipts(events).filter(event => event.kind === "claim");

/** The second claim must be the hide: another response fails the scene before the threat is cleared. */
function assertHideClaim(claim: SurvivalReceipt | undefined): void {
  const response = z.object({ response: z.string() }).safeParse(claim?.evidence);
  assert.ok(response.success && response.data.response === "hide", `second hostile claim is not the hide: ${JSON.stringify(claim?.evidence)}`);
}

/** The held navigate returned: `cancelled`, its error text the evade's reconsidered receipt, then the hide's response, then the hide's end. */
function assertHeldReturned(result: ScenarioCall | undefined): void {
  assert.equal(result?.result.status, "cancelled", `held navigate was not returned: ${JSON.stringify(result)}`);
  const parsed = z.object({ error: z.string() }).safeParse(result?.result);
  assert.ok(parsed.success, `held navigate result has no error text: ${JSON.stringify(result)}`);
  const error = parsed.data.error;
  const evade = error.indexOf("evade ended with reconsidered");
  const response = error.indexOf("hide response");
  const ended = error.indexOf("hide ended with hidden");
  assert.ok(evade >= 0 && response >= 0 && ended >= 0, `held navigate result lacks a receipt: ${error}`);
  assert.ok(evade < response && response < ended, `held navigate receipts out of order: ${error}`);
}

/** Run the scene: a held navigate, a zombie's evade, a joining skeleton, the evade's reconsidered result, the hide's claim, the threat's clearance, the held navigate's return, then a distinct navigate. */
export async function run(context: ScenarioContext) {
  const p = z.object({
    zombie: arenaPoint(context.arena),
    shooter: arenaPoint(context.arena),
    target: arenaPoint(context.arena),
    next: arenaPoint(context.arena),
    foodTarget: z.number().int().nonnegative(),
    observeTicks: z.number().int().positive(),
  }).parse(context.scenario.params);
  const { bot } = context;
  const tag = `a3j_${bot.username}`;
  const events: SurvivalReceipt[] = [];
  assert.ok(context.onSurvivalReceipt, "survival receipt observer missing");
  const stopReceipts = context.onSurvivalReceipt(receipt => { events.push(receipt); });
  let died = false;
  const onDeath = () => { died = true; };
  bot.on("death", onDeath);
  const claimed = () => reflexReceipts(events).some(event => event.kind === "claim");
  const outcomed = () => reflexReceipts(events).some(event => event.kind === "outcome");
  let navigation: ReturnType<typeof startNavigate> | undefined;
  let failure: { error: unknown } | undefined;
  let success: { status: "succeeded"; detail: string } | undefined;
  try {
    await drainFood(context, p.foodTarget);
    navigation = startNavigate(context, p.target);
    await summonZombie(context, p.zombie, tag);
    await waitServerTicksOrStall(context, p.observeTicks, () => claimed() || died);
    assert.ok(!died, "actor died before the evade claim");
    assert.ok(claimed(), `no hostile claim within ${p.observeTicks} ticks; receipts=${JSON.stringify(events.map(e => [e.source, e.kind]))}`);
    await summonShooter(context, p.shooter, tag);
    await waitServerTicksOrStall(context, p.observeTicks, () => outcomed() || died);
    assert.ok(!died, "actor died during the evade");
    assert.ok(outcomed(), `no hostile outcome within ${p.observeTicks} ticks; receipts=${JSON.stringify(events.map(e => [e.source, e.kind]))}`);
    const outcome = reflexReceipts(events).find(event => event.kind === "outcome");
    // The evade gives up its route for a cover hide: its result is `reconsidered`, and the reflex's next decision is the hide's claim.
    const result = outcomeResult(outcome?.evidence);
    assert.equal(result.outcome, "reconsidered", `evade outcome is not reconsidered: ${JSON.stringify(outcome?.evidence)}`);
    assert.ok(!died, "actor died while the hide was handed over");
    await waitServerTicksOrStall(context, p.observeTicks, () => reflexClaims(events).length >= 2 || died);
    assert.ok(!died, "actor died waiting for the hide");
    assert.ok(reflexClaims(events).length >= 2, `no hide claim within ${p.observeTicks} ticks after reconsidered; receipts=${JSON.stringify(events.map(e => [e.source, e.kind]))}`);
    assertHideClaim(reflexClaims(events)[1]);
    // The wait gives the hide's shell time to close round the body, as the client sees it; the server then confirms every cell of it.
    await waitServerTicksOrStall(context, p.observeTicks, () => enclosedInPlace(bot) || died);
    assert.ok(!died, "actor died before the hide's shell closed");
    assert.ok(await shellHoldsOnServer(context), "hide shell not closed on server");
    // Threat clearance, after the hide's claim: it ends the covered hide, and the held request returns with its receipts in order.
    assert.ok(await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat clearance not confirmed");
    await waitServerTicksOrStall(context, p.observeTicks, () => navigation?.ended === true || died);
    assert.ok(!died, "actor died after threat clearance");
    assert.ok(navigation?.ended, "held navigate did not settle after threat clearance");
    assertHeldReturned(navigation.result);
    // A point beyond the held target's range: the next navigate digs out of the hide's shell and must move the bot there, which the server confirms.
    const next = await context.call("navigate", { x: Math.floor(p.next[0]), y: p.next[1], z: Math.floor(p.next[2]), range: 1, dig: true, scaffold: false });
    assert.equal(next.result.status, "succeeded", `next navigation failed: ${JSON.stringify(next.result)}`);
    const arrival = await readResumeObservation(context, `entity @s[x=${Math.floor(p.next[0])},y=${p.next[1]},z=${Math.floor(p.next[2])},distance=..2]`, tag);
    assert.ok(arrival.matched && !died, "next navigation did not arrive alive");
    success = { status: "succeeded", detail: JSON.stringify({ receipts: events.map(e => [e.source, e.kind]), result: result.outcome,
      held: navigation.result?.result.status, arrival: arrival.matched, feet: bot.entity.position.toString() }) };
  } catch (error) {
    failure = { error };
  } finally {
    stopReceipts();
    bot.off("death", onDeath);
    try { await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`); } catch (error) { failure ??= { error }; }
    if (navigation && !navigation.ended) {
      void context.call("cancel_foreground_action", { reason: "joined ranged cover scene cleanup" }).catch(() => {});
      await navigation.promise.catch(() => {});
    }
  }
  if (failure || !success) {
    const error = failure?.error;
    throw error instanceof Error ? error : new Error(`joined ranged cover: ${String(error)}`);
  }
  return success;
}
