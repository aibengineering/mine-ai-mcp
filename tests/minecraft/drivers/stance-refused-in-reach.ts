// Observe a refused melee stance and the target-scoped answer through expiry.
import assert from "node:assert/strict";
import { z } from "zod";
import { observeExecution } from "../../../src/execution/execution-scope.ts";
import { inDefensiveContact } from "../../../src/survival/perception/combat/contact.ts";
import { waitForWorldAge } from "../../../src/world/world-age.ts";
import { arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

interface Claim { target: number | null; startAge: number; endAge: number | null; settlementAge: number | null }
interface Receipt { target: number; outcome: string; error: string }
interface Setup { targetId: number | null; targetAlive: boolean; inReach: boolean; weaponsUnchanged: boolean; actorAlive: boolean }
interface Evidence { claims: readonly Claim[]; receipt: Receipt | null; setup: Setup; retained: boolean; observedAge: number }

/** Judge the first settled refusal and its retry against the settlement's world age. */
export function judgeStance({ claims, receipt, setup, retained, observedAge }: Evidence): string[] {
  const problems: string[] = [];
  const first = claims[0];
  if (!first || first.endAge === null || first.settlementAge === null) return ["first fight did not settle"];
  const age = first.settlementAge;
  if (setup.targetId !== first.target || !setup.targetAlive || !setup.inReach || !setup.weaponsUnchanged || !setup.actorAlive)
    problems.push("setup lost: target, reach, weapons or actor");
  if (!receipt || receipt.target !== first.target || receipt.outcome !== "target_unreachable" || !receipt.error.startsWith("No supported melee stance"))
    problems.push("first fight did not settle with a refused stance");
  if (claims.filter(claim => claim.startAge < age + 620).length !== 1) problems.push("more than one claim before A + 620");
  if (!retained) problems.push("refused stance answer was not retained");
  const second = claims.find(claim => claim.target === first.target && claim.startAge >= age + 620 && claim.startAge <= age + 820);
  if (!second || second.endAge === null || second.settlementAge === null) problems.push("no fight after the answer expired");
  if (observedAge < age + 620) problems.push("answer window not observed");
  return problems;
}

const receiptSchema = z.object({ outcome: z.object({ response: z.string(), threats: z.array(z.object({ id: z.number() })), outcome: z.string(), error: z.string().nullish() }) });

/** Extract a fight outcome only from a valid hostile receipt. */
function fightOutcome(evidence: unknown) {
  const parsed = receiptSchema.safeParse(evidence);
  return parsed.success && parsed.data.outcome.response === "fight" ? parsed.data.outcome : null;
}

/** Subscribe to setup changes and return the matching cleanup. */
function observeSetupEvents(bot: ScenarioContext["bot"], spawned: (entity: { name?: string; id: number }) => void, gone: (entity: { id: number }) => void, observe: () => void) {
  bot.on("entitySpawn", spawned); bot.on("physicsTick", observe); bot.on("entityMoved", observe);
  bot.on("entityGone", gone); bot.on("health", observe); bot.inventory.on("updateSlot", observe);
  return () => {
    bot.off("entitySpawn", spawned); bot.off("physicsTick", observe); bot.off("entityMoved", observe);
    bot.off("entityGone", gone); bot.off("health", observe); bot.inventory.off("updateSlot", observe);
  };
}

/** Count only a status read wholly within one observed world-age packet. */
export function recordAnswerSample(state: { retained: boolean; missing: boolean; lastHeldAge: number | null }, age: number, before: number, after: number, answered: boolean) {
  if (before !== after || after < age || after >= age + 620) return;
  state.retained ||= answered;
  state.missing ||= !answered;
  if (answered) state.lastHeldAge = after;
}

/** Translate the scenario's shooter coordinate into the active lane. */
export function stanceShooter(context: Pick<ScenarioContext, "scenario" | "arena">) {
  return z.object({ shooter: arenaPoint(context.arena) }).parse(context.scenario.params).shooter;
}

/** Disable escape and terrain changes before observing the refused stance. */
async function setStancePolicy(context: ScenarioContext) {
  const status = await context.call("view_status", {});
  assert.ok(status.survivalPolicy?.revision);
  const policy = await context.call("set_survival_policy", { operation: "set", expected_revision: status.survivalPolicy.revision,
    changes: { combat: { hide: "never", terrain: { dig: false, place: false } } }, lifetime: { kind: "session" }, reason: "Observe refused melee stance." });
  assert.equal(policy.result.status, "succeeded", policy.summary);
}

/** Observe claims, receipts and setup until expiry; release every observer on exit. */
export async function run(context: ScenarioContext) {
  const shooter = stanceShooter(context);
  await setStancePolicy(context);
  const claims: (Claim & { scope: string })[] = [];
  let receipt: Receipt | null = null;
  const answers = { retained: false, missing: false, lastHeldAge: null as number | null };
  let targetId: number | null = null;
  let targetAlive = true, inReach = true, weaponsUnchanged = true, actorAlive = true;
  let receiptAssociationLost = false;
  const weapons = JSON.stringify(context.bot.inventory.items().map(item => [item.name, item.count]));
  const observeSetup = () => {
    if (targetId === null) return;
    const target = context.bot.entities[targetId];
    targetAlive &&= !!target && target.isValid && target.name === "skeleton";
    inReach &&= !!target && inDefensiveContact(context.bot, target);
    weaponsUnchanged &&= JSON.stringify(context.bot.inventory.items().map(item => [item.name, item.count])) === weapons;
    actorAlive &&= context.bot.health > 0;
  };
  const spawned = (entity: { name?: string; id: number }) => { if (entity.name === "skeleton") targetId ??= entity.id; };
  const gone = (entity: { id: number }) => { if (entity.id === targetId) targetAlive = false; };
  assert.ok(context.onSurvivalReceipt, "scenario host must expose survival receipts");
  const stopSetup = observeSetupEvents(context.bot, spawned, gone, observeSetup);
  const stop = observeExecution(event => {
    if (event.owner.bot !== context.bot.username || event.owner.operation !== "combat") return;
    const claim = claims.find(entry => entry.scope === event.scopeId);
    if (event.kind === "closed") { if (claim) claim.endAge = context.bot.time.age; }
    else if (!claim) {
      if (claims.some(entry => entry.settlementAge == null)) receiptAssociationLost = true;
      claims.push({ scope: event.scopeId, target: event.owner.targetId, startAge: context.bot.time.age, endAge: null, settlementAge: null });
    }
  });
  const stopReceipts = context.onSurvivalReceipt(event => {
    if (event.kind !== "outcome" || event.source !== "hostile_reflex") return;
    const outcome = fightOutcome(event.evidence);
    if (!outcome) return;
    const pending = claims.find(entry => entry.endAge !== null && entry.settlementAge == null);
    if (!pending || !outcome.threats.some(threat => threat.id === pending.target)) { receiptAssociationLost = true; return; }
    pending.settlementAge = context.bot.time.age;
    if (pending === claims[0]) receipt = { target: pending.target ?? -1, outcome: outcome.outcome, error: outcome.error ?? "" };
  });
  try {
    context.bot.chat(`/summon minecraft:skeleton ${shooter.join(" ")} {PersistenceRequired:1b,Invulnerable:1b}`);
    const start = context.bot.time.age;
    while (true) {
      const beforeStatus = context.bot.time.age;
      const current = await context.call("view_status", {});
      const sampleAge = context.bot.time.age;
      const skeleton = Object.values(context.bot.entities).find(entity => entity.name === "skeleton");
      if (skeleton) targetId ??= skeleton.id;
      if (skeleton && targetId !== skeleton.id) targetAlive = false;
      observeSetup();
      const answered = current.survival?.answered.some(entry => entry.scope === `target:${targetId}` && entry.failure.kind === "no_melee_stance") ?? false;
      const firstEnd = claims[0]?.settlementAge;
      if (firstEnd != null) recordAnswerSample(answers, firstEnd, beforeStatus, sampleAge, answered);
      const first = claims[0];
      if (first?.settlementAge != null && context.bot.time.age >= first.settlementAge + 840 || context.bot.time.age >= start + 1200) break;
      const waited = await waitForWorldAge(context.bot, 20, { signal: context.signal, wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS });
      assert.equal(waited, "moved", `server clock did not advance: ${waited}`);
    }
    const firstAge = claims[0]?.settlementAge;
    const evidence = { claims, receipt: receiptAssociationLost ? null : receipt,
      retained: answers.retained && !answers.missing && firstAge != null && answers.lastHeldAge != null && answers.lastHeldAge >= firstAge + 600,
      setup: { targetId, targetAlive, inReach, weaponsUnchanged, actorAlive }, observedAge: context.bot.time.age };
    const problems = judgeStance(evidence);
    assert.deepEqual(problems, [], `${problems.join("; ")}: ${JSON.stringify(evidence)}`);
    return { status: "succeeded" as const, detail: JSON.stringify(evidence) };
  } finally {
    try { stopReceipts(); } finally {
      stop();
      stopSetup();
    }
  }
}
