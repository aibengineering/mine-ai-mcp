// Constructed poses isolate failed settlement; bucket answers are the bucket-pour-and-fill contract.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, flush, itemOf, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { bucketDropTotals, saveWaterLanding, waterLandingActive, type WaterLandingEvidence } from "./water-landing.js";
import { waterLandingAimActive } from "../../world/water-landing-aim.js";

const cell = new Vec3(1, -60, 0);
function fixture(rate: number) {
  const h = createFakeBot({ position: new Vec3(1.5, -58.9, .5), groundY: -61,
    slots: { 36: { name: "water_bucket" } }, clock: createFakeClock({ mode: "mocked" }),
    server: { ticksPerSecond: rate, startAge: 24000 } });
  return { ...h, evidence: [] as WaterLandingEvidence[] };
}
type Harness = ReturnType<typeof fixture>;
/** Deliver the independent measured bucket receipts, including their deliberately split ordering. */
function slot(h: Harness, full = true) {
  h.inventory.updateSlot(36, itemOf(h.bot.registry, full ? "water_bucket" : "bucket", 1));
}
/** Deliver scoop receipts explicitly, so resuming the fake cannot answer that same use twice. */
function splitScoop(h: Harness) {
  const activate = h.bot.activateItem.bind(h.bot), answer = h.server.answer;
  let uses = 0;
  h.bot.activateItem = () => {
    if (++uses !== 2) { activate(); return; }
    h.server.answer = () => {};
    try { activate(); } finally { h.server.answer = answer; }
  };
}
function launch(h: Harness) {
  // Mineflayer's velocity receipt precedes the next physics step clearing onGround.
  h.bot.entity.velocity.y = 1.91175;
  h.bot._client.emit("entity_velocity", { entityId: h.bot.entity.id, velocity: { y: 15294 } });
}
/** The original diagnostic's acknowledged pour followed by reachable dry higher ground. */
async function dry(h: Harness, rate: number) {
  await h.clock.advance(1000 / rate);
  assert.equal(h.bot.heldItem?.name, "bucket");
  assert.equal(h.bot.blockAt(cell)?.name, "water");
  h.world.setCell(new Vec3(2, -60, 0), "stone");
  h.bot.entity.position.set(2.1, -59, .5);
  h.bot.entity.onGround = true;
  Object.assign(h.bot.entity, { isInWater: false });
}
/** Exercise a bounded next save after every exit, and expose any old callback past its deadline. */
async function cleaned(h: Harness, abort: AbortController, added: ReturnType<typeof listenersAddedSince>,
  packets: ReturnType<typeof listenersAddedSince>, inventory: ReturnType<typeof listenersAddedSince>) {
  assert.equal(waterLandingActive(h.bot), false);
  assert.equal(waterLandingAimActive(h.bot), false);
  assert.equal(h.bot.usingHeldItem, false, "cleanup must release item use even when controls throw");
  const uses = h.server.packets.filter(p => p.name === "use_item").length;
  const selected = h.bot.quickBarSlot;
  const published = h.evidence.length;
  await h.clock.advance(15001);
  assert.equal(h.server.packets.filter(p => p.name === "use_item").length, uses);
  assert.equal(h.bot.quickBarSlot, selected, "old deadlines cannot select an item");
  assert.equal(h.clock.pendingGlobalTimers(), 0);
  for (const name of ["death", "respawn", "forcedMove", "end", "game", "physicsTick", "blockUpdate", "heldItemChanged", `blockUpdate:${cell}`])
    assert.equal(added(name), 0, name);
  assert.equal(packets("entity_velocity"), 0);
  assert.equal(inventory("updateSlot"), 0);
  assert.equal(getEventListeners(abort.signal, "abort").length, 0);
  for (const control of ["forward", "back", "left", "right", "jump", "sprint", "sneak"] as const)
    assert.equal(h.bot.getControlState(control), false, control);
  // Ask again from the exact retained source, slot, support and lifecycle state.
  // A stopped/dead/disconnected body may truthfully refuse; no new supply is arranged.
  const position = h.bot.entity.position.clone(), source = h.bot.blockAt(cell)?.stateId;
  const bucket = h.bot.inventory.slots[36];
  const next = saveWaterLanding(h.bot, { signal: new AbortController().signal, permitted: () => true });
  const nextResult = await h.clock.settle(next, 15000);
  assert.equal(nextResult.phase, "failed", JSON.stringify(nextResult));
  assert.equal(nextResult.waterRecovered, false);
  assert.ok(nextResult.reason);
  assert.equal(h.server.packets.filter(p => p.name === "use_item").length, uses);
  assert.equal(h.evidence.length, published, "the obsolete request cannot publish into its successor");
  assert.equal(h.bot.blockAt(cell)?.stateId, source);
  assert.equal(h.bot.inventory.slots[36], bucket);
  assert.deepEqual(h.bot.entity.position, position);
  assert.equal(waterLandingActive(h.bot), false);
  assert.equal(h.clock.pendingGlobalTimers(), 0);
}

for (const rate of [20, 10]) {
  test(`failed settlement reclaims its accessible issued source at ${rate} tps`, async () => {
    const h = fixture(rate);
    using _timers = h.clock.install();
    const abort = new AbortController(), added = listenersAddedSince(h.bot), packets = listenersAddedSince(h.bot._client), inventory = listenersAddedSince(h.inventory);
    h.bot.entity.onGround = false; h.bot.entity.velocity.y = -.65;
    const work = saveWaterLanding(h.bot, { signal: abort.signal, permitted: () => true, target: cell, observe: e => h.evidence.push(e) });
    await dry(h, rate);
    const result = await h.clock.settle(work, 1000);
    assert.equal(result.phase, "failed");
    assert.match(result.reason ?? "", /did not confirm water protection/);
    assert.equal(result.waterRecovered, true, "failed settlement must reclaim its accessible issued source");
    assert.deepEqual(bucketDropTotals(h.bot), { count: 1, waterRecovered: 1 });
    assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 2);
    assert.equal(h.bot.heldItem?.name, "water_bucket");
    assert.equal(h.bot.blockAt(cell)?.name, "air");
    await cleaned(h, abort, added, packets, inventory);
  });

  test(`dry scoop transfers unsent, pending and completed receipts once at ${rate} tps`, async () => {
    for (const answer of ["unsent", "none", "slot", "cell", "both"] as const) {
      const h = fixture(rate);
      splitScoop(h);
      using _timers = h.clock.install();
      const abort = new AbortController(), added = listenersAddedSince(h.bot), packets = listenersAddedSince(h.bot._client), inventory = listenersAddedSince(h.inventory);
      const evidence = h.evidence;
      let aims = 0, finish!: () => void;
      const look = h.bot.lookAt.bind(h.bot);
      h.bot.lookAt = async (point, force) => {
        await look(point, force);
        if (++aims === 2 && answer === "unsent") await new Promise<void>(resolve => { finish = resolve; });
      };
      h.bot.entity.onGround = false; h.bot.entity.velocity.y = -.65;
      const work = saveWaterLanding(h.bot, { signal: abort.signal, permitted: () => true, target: cell, observe: e => evidence.push(e) });
      const settled = work.then(value => ({ value }), error => ({ error }));
      await dry(h, rate); h.server.stop();
      for (let tick = 0; tick < 10 && aims < 2; tick++) await h.clock.advance(50);
      assert.equal(aims, 2, "dry recovery must acquire an aim before release");
      await flush();
      const afterScoop = h.server.packets.filter(p => p.name === "use_item");
      assert.equal(afterScoop.length, answer === "unsent" ? 1 : 2);
      if (answer === "slot" || answer === "both") slot(h);
      if (answer === "cell" || answer === "both") h.world.setCell(cell, "air");
      launch(h);
      await flush();
      if (answer === "unsent") { finish(); await flush(); }
      assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 2, "launch must not repeat a sent scoop");
      if (answer !== "both") {
        launch(h); await flush();
        assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 2, "second launch shares the outstanding receipt");
        if (answer === "unsent" || answer === "none" || answer === "cell") slot(h);
        if (answer === "unsent" || answer === "none" || answer === "slot") h.world.setCell(cell, "air");
      }
      for (let tick = 0; tick < 5 && !evidence.some(e => e.relaunchRecoveries); tick++) await h.clock.advance(50);
      const recovered = evidence.find(e => e.relaunchRecoveries === 1)!;
      assert.ok(recovered, answer);
      assert.equal(recovered.phase, "armed");
      assert.equal(recovered.waterRecovered, false);
      for (const key of ["cell", "pouredTick", "impactTick", "predictedImpactTick"] as const) assert.equal(recovered[key], null, key);
      assert.equal(evidence.some(e => e.phase === "failed" || e.phase === "recovered"), false, "obsolete dry epoch cannot publish an outcome");
      // The recovered supply must power a genuinely new damaging fall, with its own ledger.
      h.server.resume();
      h.bot.entity.position.set(10.5, -58.9, .5); h.bot.entity.velocity.set(0, -.65, 0);
      h.bot.entity.onGround = false;
      await h.clock.advance(1000 / rate + 100);
      assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 3);
      assert.equal(h.bot.heldItem?.name, "bucket");
      h.bot.entity.position.y = -60; h.bot.entity.onGround = true;
      Object.assign(h.bot.entity, { isInWater: true });
      const result = await h.clock.settle(settled, 1000);
      assert.ok("value" in result);
      assert.equal(result.value.phase, "recovered");
      assert.equal(result.value.relaunchRecoveries, 1);
      assert.deepEqual(bucketDropTotals(h.bot), { count: 2, waterRecovered: 2 });
      assert.equal(h.server.packets.filter(p => p.name === "use_item").length, 4);
      await cleaned(h, abort, added, packets, inventory);
    }
  });

  test(`dry recovery cancellation and unavailable receipts release the parent at ${rate} tps`, async () => {
    for (const stage of ["aim", "sent", "handoff"] as const) {
      const exits = ["abort", "permission", "death", "forcedMove", "dimension", "end", "stopped", "no-physics", "cleanup-throw",
        ...(stage === "aim" ? [] : ["slot-only", "cell-only", "corrected"] as const)] as const;
      for (const exit of exits) {
        const h = fixture(rate);
        using _timers = h.clock.install();
        const abort = new AbortController(), added = listenersAddedSince(h.bot), packets = listenersAddedSince(h.bot._client), inventory = listenersAddedSince(h.inventory);
        let allowed = true, aims = 0, finish = () => {}, restores = 0;
        const look = h.bot.lookAt.bind(h.bot), clear = h.bot.clearControlStates.bind(h.bot);
        h.bot.lookAt = async (point, force) => {
          await look(point, force);
          if (++aims === 2 && stage === "aim") await new Promise<void>(resolve => { finish = resolve; });
        };
        h.bot.entity.onGround = false; h.bot.entity.velocity.y = -.65;
        const work = saveWaterLanding(h.bot, { signal: abort.signal, permitted: () => allowed, target: cell, observe: e => h.evidence.push(e) });
        const settled = work.then(value => ({ value }), error => ({ error }));
        await dry(h, rate); h.server.stop();
        for (let tick = 0; tick < 10 && aims < 2; tick++) await h.clock.advance(50);
        assert.equal(aims, 2);
        await flush();
        if (stage === "handoff") { launch(h); await flush(); }
        if (exit === "cleanup-throw") h.bot.clearControlStates = () => { restores++; clear(); throw new Error("cleanup failed"); };
        if (exit === "abort" || exit === "cleanup-throw") abort.abort(new Error("cancel dry recovery"));
        if (exit === "permission") allowed = false;
        if (exit === "death" || exit === "forcedMove") h.bot.emit(exit);
        if (exit === "end") h.bot.emit("end", "test disconnect");
        if (exit === "dimension") { h.bot.game.dimension = "the_end"; h.bot.emit("game"); }
        if (exit === "no-physics") h.bot.physicsEnabled = false;
        if (stage !== "aim") {
          if (exit === "slot-only" || exit === "corrected") slot(h);
          if (exit === "cell-only" || exit === "corrected") h.world.setCell(cell, "air");
          if (exit === "corrected") slot(h, false);
        }
        const result = await h.clock.settle(settled, 15000);
        assert.ok(h.clock.now() <= 15000, "handoff retains the original parent deadline");
        assert.equal(h.bot.time.age, 24000, "stopped server never advances its world age");
        assert.ok("error" in result || result.value.phase === "failed" && !result.value.waterRecovered, `${stage}/${exit}`);
        if (exit === "cleanup-throw") assert.equal(restores, 1);
        assert.deepEqual(bucketDropTotals(h.bot), { count: 1, waterRecovered: 0 }, `${stage}/${exit}: issued pours count even if cleanup throws`);
        h.bot.clearControlStates = clear;
        finish(); await flush();
        await cleaned(h, abort, added, packets, inventory);
      }
    }
  });
}
