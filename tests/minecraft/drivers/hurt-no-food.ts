// P4-26 observation lifetime, independent of the shared flight driver.
// Run .agent/scripts/scenario/p426-preflight.sh and apply .agent/scripts/scenario/p426-temporary-trace.patch before submitting.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ClientCompletion } from "mine-labs/client";
import { acknowledgedCommand, waitServerTicksOrStall } from "./server-commands.ts";
import { enclosedInPlace } from "../../../src/survival/responses/shelter-cells.ts";
import { protectionShell } from "../../../src/survival/positioning/combat/planner.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { trialParams, qualifyKnock, qualifyArm, qualifyShell, qualifyShellEnd, qualifySecondFlight, qualifyHold, trialStatus, type TrialParams, type TrialEvent, type TraceEvent } from "./hurt-no-food-judge.ts";
import { trialOutcome } from "./receipt-trials.ts";
import { drainFood } from "./fixture-food.ts";
let commandOrdinal = 0;
/** Server ticks the trace seam may take to show its first sample (1 s at 20 tps, 2 s at 10 tps). */
const SEAM_TICKS = 20;
const TRACE_ABSENT = "P4-26 trace seam absent: run .agent/scripts/scenario/p426-preflight.sh";
/** The command that puts one mob in the world, with the pursuer's own attributes: a zombie the scene needs in contact through both flights moves faster and hits softer than the game's. */
export function summonCommand(mob: TrialParams["mobs"][number], tag: string): string {
  const attributes = [["movement_speed", mob.speed], ["attack_damage", mob.attack_damage]].filter(([, base]) => base !== undefined)
    .map(([id, base]) => `{id:"minecraft:${id}",base:${base}}`);
  return `/summon minecraft:${mob.type} ${mob.at.join(" ")} {PersistenceRequired:1b,Tags:["${tag}"]${mob.type === "skeleton" ? ',HandItems:[{id:"minecraft:bow",count:1},{}]' : ""}${attributes.length ? `,attributes:[${attributes.join(",")}]` : ""}}`;
}
const SLOWNESS_EFFECT = "minecraft:slowness";
const knockbackResisted = (base: 0 | 1) => `if entity @s[nbt={attributes:[{id:"minecraft:knockback_resistance",base:${base}.0d}]}]`;
/**
 * A scene that reads the cells of two flights needs one flight's end and the next one's start in the same cell. A body that
 * coasts (a step's momentum) or is knocked (a zombie's hit) crosses a cell edge between them: slowed, it coasts a few hundredths
 * of a block; rooted, a hit does not move it. The release is idempotent, runs on every exit, cancellation included (it carries
 * no abort signal, as the other cleanups of `run`), and tries each clear even when the other fails.
 */
export async function steadyBody(context: ScenarioContext, p: Pick<TrialParams, "slowness" | "no_knockback">): Promise<{ release(): Promise<void> }> {
  let held = true;
  const release = async () => {
    if (!held) return;
    held = false;
    const bare = { bot: context.bot };
    const failures: unknown[] = [];
    const steps: (() => Promise<void>)[] = [];
    if (p.no_knockback) steps.push(async () => assert.ok(await acknowledgedCommand(bare, ["attribute @s minecraft:knockback_resistance base set 0"], knockbackResisted(0)), "knockback release unconfirmed"));
    if (p.slowness !== undefined) steps.push(async () => assert.ok(await acknowledgedCommand(bare, [`effect clear @s ${SLOWNESS_EFFECT}`],
      `unless entity @s[nbt={active_effects:[{id:"${SLOWNESS_EFFECT}"}]}]`), "slowness release unconfirmed"));
    for (const step of steps) await step().catch(error => { failures.push(error); });
    if (failures.length) throw failures[0];
  };
  try {
    if (p.no_knockback) assert.ok(await acknowledgedCommand(context, ["attribute @s minecraft:knockback_resistance base set 1"], knockbackResisted(1)), "knockback resistance unconfirmed");
    if (p.slowness !== undefined) assert.ok(await acknowledgedCommand(context, [`effect give @s ${SLOWNESS_EFFECT} infinite ${p.slowness} true`],
      `if entity @s[nbt={active_effects:[{id:"${SLOWNESS_EFFECT}",amplifier:${p.slowness}b}]}]`), "slowness unconfirmed");
  } catch (error) { await release().catch(() => {}); throw error; }
  return { release };
}
/** Keep action settlement owned until cancellation has actually released it. */
function navigate(context: ScenarioContext, [x, y, z]: readonly number[]) {
  const action: { ended: boolean; result?: ScenarioCall; promise: Promise<void> } = { ended: false, promise: Promise.resolve() };
  action.promise = context.call("navigate", { x, y, z, range: 1, dig: true, scaffold: true })
    .then(result => { action.result = result; }).finally(() => { action.ended = true; });
  void action.promise.catch(() => {});
  return action;
}
/** Read the actual shell throughout the registered hold clock; absence is an honest old-code red. */
async function witnessHold(context: ScenarioContext, p: TrialParams, tag: string, done: () => boolean) {
  const { bot } = context;
  const readings: { tick: number; closed: boolean; near: boolean }[] = [];
  let began: number | undefined;
  let removedAt: number | undefined;
  let broken = false;
  const changed = () => { if (began !== undefined && !enclosedInPlace(bot)) broken = true; };
  bot.on("blockUpdate", changed);
  try {
    const deadline = bot.time.age + p.observe_ticks;
    while (!done() && bot.time.age < deadline) {
      const status = (await context.call("view_status", {})).survival;
      const budget = status?.budgets.find(b => b.name === "covered_recovery");
      began ??= budget && bot.time.age - budget.spent;
      changed();
      if (budget && enclosedInPlace(bot)) {
        const feet = bot.entity.position.floored();
        const query = protectionShell(feet, [feet]).map(cell => {
          const block = bot.blockAt(cell)!;
          const properties = Object.entries(block.getProperties()).map(([key, value]) => `${key}=${value}`).join(",");
          return `if block ${cell.x} ${cell.y} ${cell.z} minecraft:${block.name}${properties ? `[${properties}]` : ""}`;
        }).join(" ");
        const closed = await acknowledgedCommand(context, [], query);
        readings.push({ tick: bot.time.age, closed, near: await acknowledgedCommand(context, [], `if entity @e[tag=${tag},distance=..${status!.policy.effective.combat.evade_safe_range}]`) });
        if (p.remove_threat_ticks && removedAt === undefined && bot.time.age - began! >= p.remove_threat_ticks) {
          assert.ok(await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat removal unconfirmed"); removedAt = bot.time.age;
        }
      }
      await waitServerTicksOrStall(context, Math.min(20, deadline - bot.time.age), done);
    }
  } finally { bot.off("blockUpdate", changed); }
  return { began, removedAt, broken, readings };
}
/** Stacks summed by item name: the count of each item the inventory holds, so a declared list compares as a multiset. */
function sumCounts(stacks: readonly { name: string; count: number }[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const { name, count } of stacks) totals[name] = (totals[name] ?? 0) + count;
  return totals;
}
/** Drain the actor's food when the scene asks, validate the declared actor and read back the requested policy. */
async function prepareTrial(context: ScenarioContext) {
  const p = trialParams(context.arena).parse(context.scenario.params);
  const { bot } = context;
  if (p.drain_food !== undefined) await drainFood(context, p.drain_food);
  const food = bot.food;
  assert.ok(bot.health === 6 && food >= 1 && food <= 4, `P4-26 requires health 6 and food 1-4 (got [${bot.health}, ${food}])`);
  assert.ok(bot.inventory.items().every(item => !bot.registry.foodsByName[item.name]), "P4-26 actor carries food");
  // A shell scene's shelter is its subject: the stacks it needs (or lacks) must be the declared ones before anything is in flight.
  if (p.mode === "shell") assert.deepEqual(sumCounts(bot.inventory.items()), sumCounts((p.inventory ?? []).map(({ item, count }) => ({ name: item, count }))),
    "P4-26 shell inventory differs from its declared inventory");
  const before = await context.call("view_status", {});
  assert.ok(before.survivalPolicy?.revision, "policy revision unavailable");
  const combat = { hide: p.hide_policy, ...(p.evade_timeout_ms ? { evade_timeout_ms: p.evade_timeout_ms } : {}),
    ...(p.recovery_timeout_ms ? { recovery_timeout_ms: p.recovery_timeout_ms } : {}), ...(p.evade_clear_range ? { evade_clear_range: p.evade_clear_range } : {}) };
  const policy = await context.call("set_survival_policy", { operation: "set", expected_revision: before.survivalPolicy?.revision,
    changes: { combat }, lifetime: { kind: "session" }, reason: "P4-26 independent acceptance collection" });
  assert.equal(policy.result.status, "succeeded");
  const stored = (await context.call("view_status", {})).survivalPolicy;
  for (const [key, value] of Object.entries(combat)) assert.equal(Reflect.get(stored!.effective.combat, key), value);
  return { p, bot, food, stored: stored! };
}
/** Authoritative arrival, including its answer, must fit the same successor budget. */
async function observeSuccessor(context: ScenarioContext, p: TrialParams, active: ReturnType<typeof navigate>, began: number) {
  await waitServerTicksOrStall(context, p.successor_ticks, () => active.ended);
  let observationError: string | null = null;
  const observed = active.ended ? await readResumeObservation(context, "entity @s", `p426_${++commandOrdinal}`)
    .catch(error => { context.signal?.throwIfAborted(); observationError = String(error); return null; }) : null;
  return { ticks: context.bot.time.age - began, late: context.bot.time.age - began > p.successor_ticks, result: active.result?.result, observed, observationError,
    arrived: context.bot.time.age - began <= p.successor_ticks && active.result?.result.status === "succeeded" && !!observed?.matched && observed.position.floored().distanceTo(new Vec3(...p.next_target)) <= 1 };
}
const fightsIn = (events: readonly TrialEvent[]) => events.filter(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome" && trialOutcome(e.receipt).response === "fight").length;
/**
 * Keep the encounter going until its window ends, the bot dies, the knock lands or a second-flight fight witnessed the premise.
 * A second-flight fight that did not (the bot left its cell between two flights) is followed by a new pursuer, `repursuits` times.
 */
export async function awaitEncounter(context: ScenarioContext, p: TrialParams,
  encounter: { until: number; events: readonly TrialEvent[]; died: () => boolean; ended: () => boolean; origin: Vec3; tag: string }): Promise<void> {
  const { bot } = context, { until, events, died, ended, origin, tag } = encounter;
  let fightsSeen = 0;
  const settled = () => died() || (p.mode === "knock" && ended()) || (p.mode === "second_flight" && fightsIn(events) > fightsSeen);
  for (let waves = 0; ; waves++) {
    await waitServerTicksOrStall(context, Math.max(0, until - bot.time.age), settled);
    if (p.mode !== "second_flight" || died() || fightsIn(events) === fightsSeen || qualifySecondFlight(events) === "green" || waves >= (p.repursuits ?? 0)) return;
    fightsSeen = fightsIn(events);
    for (const mob of p.mobs) bot.chat(summonCommand({ ...mob, at: bot.entity.position.plus(new Vec3(...mob.at).minus(origin)).toArray().map(v => Number(v.toFixed(2))) as [number, number, number] }, tag));
  }
}
/** The knock scene's contact, once: a mob at the last declared offset and its hit, as soon as the reflex owns the body (a shelter build: at its phase). */
function knockStrike(bot: ScenarioContext["bot"], p: TrialParams, origin: Vec3, tag: string): (sample: P426TraceSample) => void {
  let struck = false;
  return sample => {
    if (p.mode !== "knock" || struck || sample.session.owner !== "takeover" || sample.session.activeAction?.action !== "hostile_reflex" ||
      (p.hide_policy !== "never" && sample.phase !== "center" && sample.phase !== "shaft_dig")) return;
    struck = true;
    const contact = p.mobs.at(-1)!;
    const at = bot.entity.position.plus(new Vec3(...contact.at).minus(origin));
    bot.chat(`/summon minecraft:${contact.type} ${at.x} ${at.y} ${at.z} {PersistenceRequired:1b,Tags:["${tag}"]}`);
    bot.chat(`/damage @s 1 minecraft:mob_attack by @e[tag=${tag},type=minecraft:${contact.type},sort=nearest,limit=1]`);
  };
}
/** Collect first, clean lane threats, then prove a separate foreground request. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { p, bot, food, stored } = await prepareTrial(context);
  await using life = new AsyncDisposableStack();
  const events: TrialEvent[] = [];
  const trace: TraceEvent[] = [];
  let ordinal = 0;
  let admission: number | undefined;
  let deathTick: number | undefined;
  let windowOpen = true;
  let lateDeath = false;
  const died = () => { if (windowOpen) deathTick ??= bot.time.age; else lateDeath = true; };
  bot.on("death", died);
  life.defer(() => { bot.off("death", died); });
  assert.ok(context.onSurvivalReceipt, "P4-26 requires receipt observation");
  life.defer(context.onSurvivalReceipt(receipt => {
    events.push({ ordinal: ++ordinal, worldAge: bot.time.age, receipt, position: bot.entity.position.clone() });
    if (receipt.source === "hostile_reflex" && receipt.kind === "claim") admission ??= bot.time.age;
    if (receipt.kind === "outcome") context.progress("P4-26 response settled");
  }));
  const origin = bot.entity.position.clone();
  const tag = `p426_${bot.username}`;
  const previousTrace = globalThis.__p426Trace;
  const strike = knockStrike(bot, p, origin, tag);
  globalThis.__p426Trace = sample => { trace.push({ ordinal: ++ordinal, sample }); strike(sample); };
  life.defer(() => { globalThis.__p426Trace = previousTrace; });
  const steady = await steadyBody(context, p);
  life.defer(() => steady.release());
  // The trace seam is known before anything is in flight: a physics tick samples every 50 ms at any server rate, so a healthy
  // run has its first sample within a few server ticks; without the patch the wait ends SEAM_TICKS after the hook, inside
  // every scene's no-progress bound.
  await waitServerTicksOrStall(context, SEAM_TICKS, () => trace.length > 0);
  assert.ok(trace.length > 0, TRACE_ABSENT);
  let active = navigate(context, p.target);
  life.defer(async () => {
    if (!active.ended) {
      await context.call("cancel_foreground_action", { reason: "P4-26 observation ended" });
      await waitServerTicksOrStall({ bot }, p.foreground_ticks, () => active.ended);
      assert.ok(active.ended, "foreground did not settle after cancellation");
    }
  });
  let cleared = false;
  life.defer(async () => { if (!cleared) assert.ok(await acknowledgedCommand({ bot }, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat cleanup unconfirmed"); });
  await waitServerTicksOrStall(context, p.observe_ticks, () => bot.entity.position.distanceTo(origin) > 0 || active.ended);
  assert.ok(bot.entity.position.distanceTo(origin) > 0, `foreground never moved: ${JSON.stringify(active.result)}`);
  for (const mob of p.mode === "knock" ? p.mobs.slice(0, 1) : p.mobs) bot.chat(summonCommand(mob, tag));
  await waitServerTicksOrStall(context, p.observe_ticks, () => admission !== undefined || deathTick !== undefined);
  const ended = () => deathTick !== undefined || events.some(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome");
  const hold = admission !== undefined && p.mode === "hold" ? await witnessHold(context, p, tag, ended) : undefined;
  if (admission !== undefined && p.mode !== "hold") await awaitEncounter(context, p,
    { until: admission + p.observe_ticks, events, died: () => deathTick !== undefined, ended, origin, tag });
  windowOpen = false;
  const horizon = { tick: bot.time.age, ordinal, health: bot.health, died: deathTick !== undefined, deathTick };
  assert.ok(await acknowledgedCommand(context, [`kill @e[tag=${tag}]`], `unless entity @e[tag=${tag}]`), "threat cleanup unconfirmed");
  cleared = true;
  await waitServerTicksOrStall(context, p.foreground_ticks, () => active.ended);
  if (!active.ended) await context.call("cancel_foreground_action", { reason: "P4-26 foreground observation budget spent" });
  await waitServerTicksOrStall(context, p.foreground_ticks, () => active.ended);
  assert.ok(active.ended, "foreground is still active");
  const cleanupOrdinal = ordinal;
  const released = await waitServerTicksOrStall(context, p.foreground_ticks, () => horizon.died || lateDeath || (trace.at(-1)?.ordinal ?? 0) > cleanupOrdinal && trace.at(-1)?.sample.session.busy === false);
  assert.equal(released, "until", "body ownership did not settle after threat cleanup");
  const foreground = active.result?.result;
  let successor: Awaited<ReturnType<typeof observeSuccessor>> | null = null;
  if (!horizon.died && !lateDeath) {
    await steady.release();
    active = navigate(context, p.next_target);
    successor = await observeSuccessor(context, p, active, bot.time.age);
  }
  const responseProof = p.mode === "knock" ? qualifyKnock(events, trace, p.hide_policy === "never" ? "evade" : "hide")
    : p.mode === "arm" ? qualifyArm(events, stored!.effective.combat) : p.mode === "second_flight" ? qualifySecondFlight(events)
    : p.mode === "shell" ? qualifyShell(events, p.expect!) : qualifyHold(events, p, hold);
  const verdict = trialStatus(p.mode, responseProof, horizon, lateDeath, successor);
  return { status: verdict.status, detail: JSON.stringify({ mode: p.mode, food, arm: `${p.mobs[0]!.type}/${p.hide_policy}`,
    policy: stored, admission, horizon, foreground, successor, events, trace, hold, lateDeath, responseProof,
    ...(p.mode === "shell" ? { shellEnd: qualifyShellEnd(events) } : {}),
    outcomes: events.filter(e => e.receipt.source === "hostile_reflex" && e.receipt.kind === "outcome").map(e => ({ ...trialOutcome(e.receipt), tick: e.worldAge, inWindow: e.ordinal <= horizon.ordinal })),
    proof: verdict.proof, ...(verdict.cause !== undefined ? { cause: verdict.cause } : {}) }) };
}
