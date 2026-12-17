// Observe a hurt actor's shaft cap refused in Adventure, then placed again from the same shaft once Survival is restored.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaCell, arenaPoint } from "../arena/params.ts";
import { isRangedAttacker } from "../../../src/survival/perception/combat/observations.ts";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import type { ScenarioContext } from "../scenario.ts";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";

type Cell = { readonly x: number; readonly y: number; readonly z: number };

/** The hide's own result, wherever the outcome receipt keeps it (the receipt's evidence is a tree of facts). */
function findHideResult(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object") return undefined;
  if ("enclosed" in value && "capped" in value && "dug" in value) return value as Record<string, unknown>;
  for (const child of Object.values(value)) {
    const found = findHideResult(child);
    if (found) return found;
  }
  return undefined;
}

/** A block position as the `execute if block` / `unless block` argument text. */
const serverCell = (cell: Cell) => `${cell.x} ${cell.y} ${cell.z}`;

/** Bound the Survival restoration to its own command and answer, sent after the refusal window. */
async function restoreSurvival(context: ScenarioContext): Promise<void> {
  assert.ok(await acknowledgedCommand(context, ["gamemode survival @s"], "if entity @s[gamemode=survival]"), "Survival restoration unconfirmed");
}

/** The actor's hostile-reflex outcome, the first that ends the hide. */
function outcomeOf(events: readonly SurvivalReceipt[]): SurvivalReceipt | undefined {
  return events.find(event => event.source === "hostile_reflex" && event.kind === "outcome");
}

/** The hide policy is set to `when_exposed` and read back from the server's stored state. */
async function armHidePolicy(context: ScenarioContext, reason: string): Promise<void> {
  const before = await context.call("view_status", {});
  assert.ok(before.survivalPolicy?.revision, "policy revision unavailable");
  const policy = await context.call("set_survival_policy", { operation: "set", expected_revision: before.survivalPolicy.revision,
    changes: { combat: { hide: "when_exposed" } }, lifetime: { kind: "session" }, reason });
  assert.equal(policy.result.status, "succeeded", policy.summary);
  assert.equal((await context.call("view_status", {})).survivalPolicy?.effective.combat.hide, "when_exposed", "hide policy not stored");
}

/** The tagged NoAI bow skeleton: a ranged shooter the hide has to answer, confirmed by the server. */
async function summonShooter(context: ScenarioContext, shooter: readonly number[], tag: string): Promise<void> {
  assert.ok(await acknowledgedCommand(context, [`summon minecraft:skeleton ${shooter.join(" ")} {NoAI:1b,PersistenceRequired:1b,HandItems:[{id:"minecraft:bow",count:1},{}],Tags:["${tag}"]}`],
    `if entity @e[type=minecraft:skeleton,tag=${tag}]`), "shooter not confirmed");
}

/** The cap refusal the hide reports: the refused cell is the cap cell, and a missing refusal is a failed setup, never a pass. */
function capRefusal(hide: Record<string, unknown>, cap: Cell): { cell?: Cell; reason?: string } {
  const refusal = hide.firstPlacementRefusal as { cell?: Cell; reason?: string } | undefined;
  assert.ok(refusal?.cell, `first cap refusal missing (setup did not refuse): ${JSON.stringify(hide)}`);
  assert.deepEqual(refusal.cell, { x: cap.x, y: cap.y, z: cap.z }, "first refusal is not the cap cell");
  return refusal;
}

/** Server-confirmed state: the cap stands in the original shaft, no cell below its bottom was dug, the body is in the shaft. */
async function assertCappedShaft(context: ScenarioContext, shaft: { cap: Cell; final: Cell; bottom: Cell }): Promise<void> {
  assert.ok(await acknowledgedCommand(context, [], `unless block ${serverCell(shaft.cap)} air`), "cap is not server-confirmed");
  assert.ok(await acknowledgedCommand(context, [], `if block ${serverCell(shaft.final)} air`), "shaft floor cell is not air");
  assert.ok(await acknowledgedCommand(context, [], `unless block ${serverCell(shaft.bottom)} air`), "cell below the shaft was dug");
  const feet = context.bot.entity.position.floored();
  assert.ok(feet.equals(new Vec3(shaft.final.x, shaft.final.y, shaft.final.z)), `body left its shaft: ${context.bot.entity.position}`);
}

/** Arm the receipt observer and policy, summon the shooter, then restore Survival in finally whatever happens. */
export async function run(context: ScenarioContext) {
  const p = z.object({
    shooter: arenaPoint(context.arena),
    cap: arenaCell(context.arena),
    final: arenaCell(context.arena),
    bottom: arenaCell(context.arena),
    next: arenaPoint(context.arena),
    observeTicks: z.number().int().positive(),
    restoreAfterTicks: z.number().int().nonnegative(),
  }).parse(context.scenario.params);
  const { bot } = context;
  const tag = `a3s_${bot.username}`;
  const events: SurvivalReceipt[] = [];
  assert.ok(context.onSurvivalReceipt, "survival receipt observer missing");
  const stopReceipts = context.onSurvivalReceipt(receipt => { events.push(receipt); });
  let died = false;
  const onDeath = () => { died = true; };
  bot.on("death", onDeath);
  const skeletonRanged = () => Object.values(bot.entities).some(entity => entity.name === "skeleton" && isRangedAttacker(bot, entity));
  const claimed = () => events.some(event => event.source === "hostile_reflex" && event.kind === "claim");
  const finalAir = () => bot.blockAt(new Vec3(p.final.x, p.final.y, p.final.z))?.name === "air";
  const shaft = { cap: p.cap, final: p.final, bottom: p.bottom };
  let success: { status: "succeeded"; detail: string } | undefined;
  let failure: { error: unknown } | undefined;
  let modeSet = false;
  try {
    await armHidePolicy(context, "Refused shaft cap (combat a3 T4s)");
    await summonShooter(context, p.shooter, tag);
    await waitServerTicksOrStall(context, p.observeTicks, () => skeletonRanged() || died);
    assert.ok(!died, "actor died before the shooter was observed");
    assert.ok(skeletonRanged(), "shooter bow not observed");
    // The hide claims the body from the hurt, exposed contact; its shaft is the three cells below the body.
    await waitServerTicksOrStall(context, p.observeTicks, () => claimed() || died);
    assert.ok(!died, "actor died before the hide claimed the body");
    assert.ok(claimed(), `no hostile claim within ${p.observeTicks} ticks; receipts=${JSON.stringify(events.map(e => [e.source, e.kind]))}`);
    // The last dig opens the final cell; the landing and the cap follow it. Adventure is sent at once so it precedes the cap.
    await waitServerTicksOrStall(context, p.observeTicks, () => finalAir() || outcomeOf(events) !== undefined || died);
    assert.ok(!died, "actor died during the shaft");
    assert.ok(finalAir(), "final shaft cell never opened before the hide ended");
    const adventure = acknowledgedCommand(context, ["gamemode adventure @s"], "if entity @s[gamemode=adventure]");
    modeSet = true;
    assert.ok(await adventure, "Adventure mode not confirmed");
    await waitServerTicksOrStall(context, p.restoreAfterTicks, () => outcomeOf(events) !== undefined || died);
    await restoreSurvival(context);
    await waitServerTicksOrStall(context, p.observeTicks, () => outcomeOf(events) !== undefined || died);
    assert.ok(!died, "actor died while the cap was refused");
    const outcome = outcomeOf(events);
    assert.ok(outcome, `hide outcome missing after restoration; receipts=${JSON.stringify(events.map(e => [e.source, e.kind]))}`);
    const hide = findHideResult(outcome.evidence);
    assert.ok(hide, `hide result missing from the outcome: ${JSON.stringify(outcome.evidence)}`);
    assert.equal(hide.capped, true, `shelter not capped: ${JSON.stringify(hide)}`);
    // `enclosed` is not asserted: the no-refusal control reads `enclosed: false` in this scene (walled 0), so it does not
    // show the refusal. The green check is the cap at the refused cell, the shaft floor and the next action.
    const refusal = capRefusal(hide, p.cap);
    await assertCappedShaft(context, shaft);
    // Threat clearance, then a distinct navigation from the shaft.
    assert.ok(await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat clearance not confirmed");
    const next = await context.call("navigate", { x: Math.floor(p.next[0]), y: p.next[1], z: Math.floor(p.next[2]), range: 1, dig: true, scaffold: true });
    assert.equal(next.result.status, "succeeded", `next navigation failed: ${JSON.stringify(next.result)}`);
    const arrival = await readResumeObservation(context, `entity @s[x=${Math.floor(p.next[0])},y=${p.next[1]},z=${Math.floor(p.next[2])},distance=..2]`, `a3s_${bot.username}`);
    assert.ok(arrival.matched && !died, "next navigation did not arrive alive");
    success = { status: "succeeded", detail: JSON.stringify({ refusal, outcome: outcome.kind, hide, arrival: arrival.matched,
      receipts: events.map(e => [e.source, e.kind]) }) };
  } catch (error) {
    failure = { error };
  } finally {
    stopReceipts();
    bot.off("death", onDeath);
    // Each restoration runs on its own, so a failed Survival answer never keeps the tagged shooter alive.
    try { if (modeSet) await restoreSurvival(context); } catch (error) { failure ??= { error }; }
    try { await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`); } catch (error) { failure ??= { error }; }
  }
  if (failure || !success) {
    const error = failure?.error;
    throw error instanceof Error ? error : new Error(`refused shaft cap: ${String(error)}`);
  }
  return success;
}
