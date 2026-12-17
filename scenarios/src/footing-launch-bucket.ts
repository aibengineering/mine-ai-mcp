/** Observe a native hit or labelled packet replay while the real combat controller stays idle. */
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { z } from "zod";
import { createCombatController } from "../../src/survival/control/combat/controller.ts";
import type { CombatController } from "../../src/survival/control/combat/contract.ts";
import type { FootingRecovery } from "../../src/survival/responses/footing.ts";
import { predictWaterLanding, saveWaterLanding, waterableLanding, type WaterLandingEvidence } from "../../src/navigation/mineflayer/water-landing.ts";
import { canAccessLiquid } from "../../src/navigation/index.ts";
import { observedEyeHeight } from "../../src/world/block-visibility.ts";
import { readNavigationPolicy } from "../../src/survival/state/navigation-policy.ts";
import { createFakeClock } from "../../src/test-support/fake-bot/fake-clock.ts";
import { damageSourceName } from "../../src/world/damage-registry.ts";
import { DRIVER_CLOCK_STOPPED_MS, waitServerTicks } from "../../tests/minecraft/drivers/server-ticks.ts";
import { declaredEntitiesArranged, openRuntime, waitForScenarioFact, type Runtime } from "./runtime.ts";
import type { MineAiScenario, MineAiScenarioContext } from "./scenario-client.ts";
import { recordSourceIdentity } from "./source-identity.ts";

const cellSchema = z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int() });
const preludeSchema = z.strictObject({ source: cellSchema, release: cellSchema, velocity: cellSchema });
type Prelude = z.infer<typeof preludeSchema>;
const RUN6_VELOCITY = { x: -10703, y: 7297, z: 0 };

/** Prove the driver's retained stopped-age outcome without stopping a shared physical server. */
async function assertStoppedAge(context: MineAiScenarioContext): Promise<void> {
  const clock = createFakeClock({ mode: "manual" });
  const time = { ...context.bot.time };
  const age = time.age;
  const result = await clock.settle(waitServerTicks({ time }, 40, { now: clock.now, sleep: clock.sleep }),
    DRIVER_CLOCK_STOPPED_MS, DRIVER_CLOCK_STOPPED_MS);
  assert.equal(result, "stalled", "a stopped server age must fail the driver's wait");
  assert.equal(time.age, age, "the stopped age must remain unchanged");
  assert.equal(clock.pendingTimers(), 0, "stopped-age wait must release its timer");
}

/** Observe actual cell/slot receipts from before the pour, never predicting the bucket conversion. */
function observePrelude(context: MineAiScenarioContext, runtime: Runtime, fixture: Prelude) {
  const { bot, navigation, signal, log } = context;
  const source = new Vec3(fixture.source.x, fixture.source.y, fixture.source.z);
  const dimension = bot.game.dimension, entity = bot.entity, owner = runtime.status().owner;
  const write = bot._client.write;
  const uses: { age: number; slot: number; item: string | null }[] = [];
  const receipts: unknown[] = [];
  let acknowledged = false, invalidated = false, bodyChanged = false, emptyAcknowledged = false;
  let evidence: WaterLandingEvidence | null = null, qualified: object | null = null;
  const ownsBody = () => !signal.aborted && !bodyChanged && bot.entity === entity &&
    bot.game.dimension === dimension && readNavigationPolicy(bot).bucket_fall_save && runtime.status().owner === owner;
  const sample = () => {
    const cell = bot.blockAt(source);
    const access = canAccessLiquid(navigation.world, bot.entity.position, fixture.source, "water", observedEyeHeight(bot.entity));
    if (!qualified && evidence?.pours === 1 && acknowledged && emptyAcknowledged && !invalidated &&
      cell?.name === "water" && Number(cell.getProperties().level) === 0 && bot.heldItem?.name === "bucket" &&
      bot.entity.onGround && bot.entity.position.y > source.y + 0.05 &&
      !Reflect.get(bot.entity, "isInWater") && ownsBody() && access) {
      qualified = { age: bot.time.age, position: bot.entity.position.clone(), eyeHeight: observedEyeHeight(bot.entity),
        access, evidence: { ...evidence }, uses: [...uses], receipts: [...receipts], dimension, owner };
      log("SOURCE_LOSS_QUALIFIED " + JSON.stringify(qualified));
    }
  };
  const block = (_before: ReturnType<typeof bot.blockAt>, after: ReturnType<typeof bot.blockAt>) => {
    if (!after?.position.equals(source)) return;
    const isSource = after.name === "water" && Number(after.getProperties().level) === 0;
    // A removal before a real scoop invalidates ownership; an unseen identical replacement is unknowable.
    if (acknowledged && !isSource && !uses.some(use => use.item === "bucket")) invalidated = true;
    if (isSource && uses.some(use => use.item === "water_bucket")) acknowledged = true;
    receipts.push({ kind: "cell", age: bot.time.age, name: after.name, properties: after.getProperties() });
    sample();
  };
  const slot = (index: number) => {
    const use = uses.find(use => use.item === "water_bucket");
    if (use?.slot !== index) return;
    const item = bot.inventory.slots[index]?.name ?? null;
    emptyAcknowledged ||= item === "bucket";
    receipts.push({ kind: "slot", age: bot.time.age, index, item });
    sample();
  };
  const reset = () => { bodyChanged = true; };
  const game = () => { if (bot.game.dimension !== dimension) reset(); };
  bot._client.write = (name, packet) => {
    if (name === "use_item") {
      uses.push({ age: bot.time.age, slot: 36 + bot.quickBarSlot, item: bot.heldItem?.name ?? null });
      log("SOURCE_LOSS_USE " + JSON.stringify(uses.at(-1)));
    }
    write.call(bot._client, name, packet);
  };
  bot.on("blockUpdate", block).on("physicsTick", sample);
  bot.on("game", game);
  bot.inventory.on("updateSlot", slot);
  for (const event of ["death", "respawn", "forcedMove", "end", "mount", "dismount"] as const) bot.on(event, reset);
  return {
    observe: (next: WaterLandingEvidence) => { evidence = next; sample(); },
    result: () => ({ qualified, acknowledged, emptyAcknowledged, invalidated, ownsBody: ownsBody(), uses, receipts }),
    [Symbol.dispose]() {
      bot._client.write = write;
      bot.off("blockUpdate", block).off("physicsTick", sample);
      bot.off("game", game);
      bot.inventory.off("updateSlot", slot);
      for (const event of ["death", "respawn", "forcedMove", "end", "mount", "dismount"] as const) bot.off(event, reset);
    },
  };
}

/** Use the real helper and native physics for a directed dry failed settlement beside its issued source. */
async function runSourceLossPrelude(context: MineAiScenarioContext, runtime: Runtime, fixture: Prelude) {
  const { bot, signal, log, navigation } = context;
  await assertStoppedAge(context);
  assert.equal(waterableLanding(navigation.world, fixture.source), true, "directed source starts dry and waterable");
  using ledger = observePrelude(context, runtime, fixture);
  const lifetime = new AbortController();
  const ownedSignal = AbortSignal.any([signal, lifetime.signal]);
  let shifted = false;
  const settled = saveWaterLanding(bot, { signal: ownedSignal, permitted: () => readNavigationPolicy(bot).bucket_fall_save,
    observe(evidence) {
      ledger.observe(evidence);
      if (evidence.pours !== 1 || shifted) return;
      shifted = true;
      log("SOURCE_LOSS_ARTIFICIAL_IMPULSE " + JSON.stringify({ age: bot.time.age, velocity: fixture.velocity, position: bot.entity.position }));
      bot._client.emit("entity_velocity", { entityId: bot.entity.id, velocity: fixture.velocity });
    },
  });
  let result: WaterLandingEvidence | undefined, failure: unknown;
  void settled.then(value => { result = value; }, error => { failure = error; });
  try {
    const { x, y, z: cellZ } = fixture.release;
    log("SOURCE_LOSS_RELEASE " + JSON.stringify({ ...fixture, age: bot.time.age, engagement: "synthetic", helper: "saveWaterLanding" }));
    bot.chat(`/setblock ${x} ${y} ${cellZ} air`);
    await waitForScenarioFact(context, () => !!result || failure !== undefined, "directed helper settlement", 400);
    if (failure !== undefined) throw failure;
    const proof = ledger.result();
    const access = canAccessLiquid(navigation.world, bot.entity.position, fixture.source, "water", observedEyeHeight(bot.entity));
    const stillAccessible = bot.entity.onGround && !Reflect.get(bot.entity, "isInWater") && access && bot.heldItem?.name === "bucket";
    log("SOURCE_LOSS_PRELUDE " + JSON.stringify({ result, ...proof, position: bot.entity.position, age: bot.time.age, stillAccessible }));
    assert.ok(proof.qualified && !proof.invalidated && proof.ownsBody && result?.pours === 1 && result.phase === "failed" &&
      (result.waterRecovered || stillAccessible),
      "nonqualifying directed failed-settlement prelude: " + JSON.stringify({ result, ...proof, stillAccessible }));
    return { result, proof };
  } finally {
    lifetime.abort("Directed prelude ended.");
    await settled.catch(() => {});
  }
}

/** The same bucket must recover after failed protection, then protect the independent run-6 fall. */
async function runSourceLossReplay(context: MineAiScenarioContext, runtime: Runtime, shared: FootingRecovery, fixture: Prelude) {
  const { bot, signal, log } = context;
  const prelude = await runSourceLossPrelude(context, runtime, fixture);
  const full = bot.inventory.items().some(item => item.name === "water_bucket");
  using second = observeLaunch(context, runtime, shared, () => true);
  log("SOURCE_LOSS_RUN6_IMPULSE " + JSON.stringify({ age: bot.time.age, velocity: RUN6_VELOCITY, full }));
  bot._client.emit("entity_velocity", { entityId: bot.entity.id, velocity: RUN6_VELOCITY });
  await waitForScenarioFact(context, second.settled, "second run6 landing and hand-back", 400);
  const confirmation = await waitServerTicks(bot, 40, { signal });
  assert.equal(confirmation, "moved", `Second fall confirmation ${confirmation}`);
  const result = second.result();
  log("SOURCE_LOSS_RESULT " + JSON.stringify({ prelude, fullBeforeSecond: full, second: result }));
  assert.ok(full && prelude.result.waterRecovered && result.fallHits === 0 && result.full === 1 && !result.died && result.landed,
    "failed settlement must reclaim its accessible issued source and protect the second fall: " + JSON.stringify({ prelude, fullBeforeSecond: full, second: result }));
  return result;
}

/** Record server packets and every descent prediction without driving or equipping the body. */
function observeLaunch(context: MineAiScenarioContext, runtime: Runtime, shared: FootingRecovery, combatActive: () => boolean) {
  const { bot, log, navigation } = context;
  const sources = new Set<string>(), removed = new Set<string>();
  let impulses = 0, fallHits = 0, airborne = false, landed = false, died = false;
  let descentSamples = 0, nullPredictions = 0, refusedPredictions = 0, pendingCombatSamples = 0;
  let peakY = bot.entity.position.y;
  const velocity = (packet: { entityId: number; velocity: unknown }) => {
    if (packet.entityId !== bot.entity.id) return;
    impulses++;
    log("LAUNCH_PACKET " + JSON.stringify({ ...packet, position: bot.entity.position, bucket: bot.inventory.items().map(i => i.name) }));
  };
  const damage = (packet: { entityId: number; sourceTypeId: number }) => {
    if (packet.entityId === bot.entity.id && damageSourceName(bot, packet.sourceTypeId) === "minecraft:fall") fallHits++;
  };
  const change = (_before: ReturnType<typeof bot.blockAt>, after: ReturnType<typeof bot.blockAt>) => {
    if (!after) return;
    const key = after.position.toString();
    const source = after.name === "water" && Number(after.getProperties().level) === 0;
    if (source) sources.add(key);
    if (sources.has(key) && !source) removed.add(key);
  };
  const death = () => { died = true; };
  const tick = () => {
    peakY = Math.max(peakY, bot.entity.position.y);
    airborne ||= !bot.entity.onGround;
    landed ||= airborne && bot.entity.onGround && bot.entity.position.y < 70;
    if (!airborne || bot.entity.velocity.y >= 0 || bot.entity.onGround) return;
    const prediction = predictWaterLanding(bot.entity.position, bot.entity.velocity, navigation.world);
    const accepted = prediction ? waterableLanding(navigation.world, prediction.cell) : null;
    descentSamples++;
    if (!prediction) nullPredictions++;
    if (accepted === false) refusedPredictions++;
    if (combatActive() && shared.snapshot()?.phase === "pending") pendingCombatSamples++;
    log("LAUNCH_DESCENT " + JSON.stringify({ age: bot.time.age, position: bot.entity.position,
      velocity: bot.entity.velocity, prediction, accepted, bucketNeeded: shared.bucketNeeded,
      footing: shared.snapshot(), combatActive: combatActive(), owner: runtime.status().owner }));
  };
  bot._client.on("entity_velocity", velocity).on("damage_event", damage);
  bot.on("physicsTick", tick).on("blockUpdate", change).on("death", death);
  return {
    settled: () => died || landed && !runtime.status().busy,
    result: () => ({ impulses, fallHits, airborne, landed, died, peakY, descentSamples, nullPredictions,
      refusedPredictions, pendingCombatSamples,
      full: bot.inventory.items().filter(i => i.name === "water_bucket").reduce((n, i) => n + i.count, 0),
      sources: [...sources], removed: [...removed], footing: shared.snapshot(), position: bot.entity.position.clone() }),
    [Symbol.dispose]() {
      bot._client.off("entity_velocity", velocity).off("damage_event", damage);
      bot.off("physicsTick", tick).off("blockUpdate", change).off("death", death);
    },
  };
}

export const run: MineAiScenario = async context => {
  await recordSourceIdentity();
  const { bot, signal, log, navigation } = context;
  await declaredEntitiesArranged(context);
  const launch = context.scenario.params.launch ?? "native";
  assert.ok(launch === "native" || launch === "replay", "launch must be native or replay");
  // Synthetic engagement keeps the real combat controller idle; this cannot
  // prove a native dragon impulse or resumption of an interrupted End phase.
  let combatActive = true;
  let shared!: FootingRecovery;
  let controller!: CombatController;
  await using runtime = await openRuntime(context, "footing-launch-bucket", {
    createCombatController(...args) {
      shared = args[3];
      controller = createCombatController(...args);
      return { ...controller, activeEngagement: () => combatActive
        ? { kind: "end", targetId: bot.entity.id } : controller.activeEngagement() };
    },
  });
  // Runtime physics listeners run first: absence here cannot exclude a
  // pending state that those listeners already consumed in this same tick.
  using observation = observeLaunch(context, runtime, shared, () => combatActive);
  try {
    if (context.scenario.params.prelude) {
      const result = await runSourceLossReplay(context, runtime, shared, preludeSchema.parse(context.scenario.params.prelude));
      await runtime.captureIncident();
      combatActive = false;
      const next = await controller.runEnd({ kind: "evade" }, signal);
      assert.equal(next.outcome, "evaded", "a fresh End call must finish after the second fall");
      return { status: "succeeded", detail: JSON.stringify({ ...result, next }) };
    }
    const floor = bot.blockAt(new Vec3(28, 62, -29));
    assert.ok(floor, "T10 landing floor must be loaded");
    assert.equal(waterableLanding(navigation.world, { x: 28, y: 63, z: -29 }), true);
    log("LAUNCH_FIXTURE " + JSON.stringify({ launch, engagement: "synthetic", floor: floor.name }));
    if (launch === "replay")
      bot._client.emit("entity_velocity", { entityId: bot.entity.id, velocity: RUN6_VELOCITY });
    else bot.chat(`/damage ${bot.username} 1 minecraft:mob_attack by @e[tag=footing_launcher,limit=1]`);
    await waitForScenarioFact(context, observation.settled,
      `${launch} launch, lower landing and footing hand-back`, 400);
    const ageResult = await waitServerTicks(bot, 40, { signal });
    assert.equal(ageResult, "moved", `Final landing confirmation ${ageResult}`);
    const result = observation.result();
    log("LAUNCH_RESULT " + JSON.stringify(result));
    assert.ok(result.impulses > 0 && result.descentSamples > 0, "launch packet and descending predictor must be exercised");
    assert.ok(!result.died && result.landed && result.fallHits === 0 && result.full === 1 && result.sources.length > 0 && result.removed.length === result.sources.length,
      "water placement, protected landing and bucket recovery required: " + JSON.stringify(result));
    await runtime.captureIncident();
    combatActive = false;
    const next = await controller.runEnd({ kind: "evade" }, signal);
    log("LAUNCH_FRESH_END " + JSON.stringify(next));
    assert.equal(next.outcome, "evaded", "a fresh End call must finish on the recovered footing");
    return { status: "succeeded", detail: JSON.stringify({ ...result, next }) };
  } catch (error) {
    try { log("LAUNCH_FAILURE " + JSON.stringify({ error: String(error), ...observation.result() })); }
    finally {
      try { await runtime.captureIncident(); }
      catch (captureError) { log("LAUNCH_CAPTURE_FAILED " + String(captureError)); }
      finally { throw error; }
    }
  } finally {
    combatActive = false;
  }
};
