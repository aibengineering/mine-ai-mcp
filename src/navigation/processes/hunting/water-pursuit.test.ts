/** Request-owned water allowance: server packets, productive receipts and independent leg stops. */
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, itemOf, listenersAddedSince, type FakeCell } from "../../../test-support/fake-bot/index.js";
import { serverPacedWallMs } from "../../../world/world-age.js";
import { WaterPursuitAllowance } from "./water-pursuit.js";

/** Two water quarry and a dry quarry; the requested gain reads the real fake inventory over its original count. */
function fixture(rate: number, cell: FakeCell = "water", clock = createFakeClock({ mode: "mocked" })) {
  const harness = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 0 },
    position: new Vec3(0, 64, 0), carried: { cod: 2 },
    cells: { "8,64,0": cell, "9,64,0": "water", "0,64,0": "air" },
    entities: { 7: { name: "cod", position: new Vec3(8.5, 64, 0.5) },
      8: { name: "cod", position: new Vec3(9.5, 64, 0.5) },
      9: { name: "cow", position: new Vec3(10, 64, 0) } },
  });
  const lifetime = new AbortController();
  let limit = 60;
  const gain = () => harness.bot.inventory.count(harness.bot.registry.itemsByName.cod!.id, null) - 2;
  const create = (signal = lifetime.signal) => new WaterPursuitAllowance(harness.bot, { limit: () => limit, requestedGain: gain, signal });
  const setCount = (count: number, name = "cod") => harness.inventory.updateSlot(name === "cod" ? 36 : 37,
    itemOf(harness.bot.registry, name, count));
  return { ...harness, lifetime, create, setCount, setLimit: (value: number) => { limit = value; } };
}

test("the last-observed line prints a water target's position to one decimal", async () => {
  const harness = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: 20, startAge: 0 },
    position: new Vec3(0, 64, 0), carried: { cod: 2 }, cells: { "-1213,58,184": "water" },
    entities: { 7: { name: "cod", position: new Vec3(-1212.6604197289541, 58.317138671875, 184.0905557320328) } } });
  using _timers = harness.clock.install();
  using allowance = new WaterPursuitAllowance(harness.bot, { limit: () => 60, requestedGain: () => 0, signal: new AbortController().signal });
  using leg = allowance.start(7, "route");
  await harness.clock.advance(3_950);
  assert.equal(leg.signal.aborted, false);
  await harness.clock.advance(50);
  assert.equal(leg.signal.aborted, true, "the expired water leg must stop");
  assert.match(leg.reason(), /last observed at -1212\.7,58\.3,184\.1, \d+(\.\d)? blocks away/u);
});

for (const rate of [20, 10]) {
  const packetMs = 20_000 / rate;
  for (const kind of ["route", "fight"] as const) test(`${rate} tps: an in-flight water ${kind} stops at the packet-origin boundary`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using leg = allowance.start(7, kind);
    const remove = kind === "fight" ? leg.observeActivity(() => true) : () => {};
    let joins = 0;
    const joined = new Promise<void>((resolve) => leg.signal.addEventListener("abort", () => { joins++; resolve(); }, { once: true }));
    await f.clock.advance(4 * packetMs - 50);
    assert.equal(f.bot.time.age, 60);
    assert.equal(leg.signal.aborted, false, "not before the fourth packet");
    await f.clock.advance(50);
    assert.equal(leg.signal.aborted, true, "water pursuit must stop the in-flight leg");
    await f.clock.settle(joined, 0);
    assert.equal(f.bot.time.age, 80);
    assert.equal(joins, 1);
    assert.equal(f.lifetime.signal.aborted, false);
    assert.match(leg.reason(), /60 active server ticks or 12 s of active wall time.*targets in water are excluded/);
    assert.match(leg.reason(), /8\.5,64\.0,0\.5.*8\.5 blocks away/);
    remove();
  });

  test(`${rate} tps: water id turnover, returning ids and short arrived routes retain the packet baseline`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    for (let turn = 0; turn < 15; turn++) {
      using leg = allowance.start(turn % 2 === 0 ? 7 : 8, "route");
      allowance.recordStop(turn === 0 ? "one failed leg" : "arrived and closing");
      await f.clock.advance(packetMs / 4);
      assert.equal(leg.signal.aborted, false);
    }
    using last = allowance.start(7, "route");
    await f.clock.advance(packetMs / 4);
    assert.equal(last.signal.aborted, true, "retargeting cannot postpone expiry");
    assert.match(allowance.reason(), /arrived and closing/);
  });

  for (const phase of ["land route", "reflex", "requested pickup", "other-drop sweep", "drop observation", "quarry observation", "camp observation", "handoff", "guard", "recovery", "defence", "footing", "blast clearance", "release"]) {
    test(`${rate} tps: ${phase} pauses both clocks without renewing spent work`, async () => {
      const f = fixture(rate);
      using _timers = f.clock.install();
      using allowance = f.create();
      using _first = allowance.start(7, "route");
      await f.clock.advance(2 * packetMs);
      allowance.pause();
      using paused = allowance.start(phase === "land route" ? 9 : 7, "fight");
      let active = false;
      const remove = paused.observeActivity(() => active);
      await f.clock.advance(serverPacedWallMs(60) + 2 * packetMs);
      assert.equal(allowance.exhausted(), false, `${phase} must not expire`);
      if (phase === "land route") { allowance.pause(); allowance.start(7, "route"); }
      else active = true;
      await f.clock.advance(3 * packetMs - 50);
      assert.equal(allowance.exhausted(), false, "retain 20 ticks; discard the interval crossing resume");
      await f.clock.advance(50);
      assert.equal(allowance.exhausted(), true, "only 40 active ticks remain");
      remove();
    });
  }

  for (const cell of ["water", "kelp", "seagrass", { name: "oak_stairs", properties: { waterlogged: true } }, "air", "void"] satisfies FakeCell[]) {
    test(`${rate} tps: observed quarry feet classify ${JSON.stringify(cell)} independently of bot water`, async () => {
      const f = fixture(rate, cell);
      using _timers = f.clock.install();
      using allowance = f.create();
      f.world.setCell(new Vec3(0, 64, 0), cell === "water" ? "air" : "water");
      using leg = allowance.start(7, "route");
      await f.clock.advance(4 * packetMs);
      assert.equal(leg.signal.aborted, cell !== "air" && cell !== "void");
    });
  }

  test(`${rate} tps: water-land-water pauses and expired dry/unknown fallbacks get fresh stops`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using first = allowance.start(7, "route");
    await f.clock.advance(2 * packetMs);
    f.world.setCell(new Vec3(8, 64, 0), "air");
    await f.clock.advance(serverPacedWallMs(60) + 2 * packetMs);
    assert.equal(first.signal.aborted, false);
    f.world.setCell(new Vec3(8, 64, 0), "water");
    await f.clock.advance(3 * packetMs);
    assert.equal(first.signal.aborted, true);
    allowance.pause();
    f.setCount(3);
    assert.equal(allowance.exhausted(), true, "resume gain cannot erase a latched exclusion");
    for (const initial of ["air", "void"] as const) {
      f.world.setCell(new Vec3(8, 64, 0), initial);
      using fallback = allowance.start(7, "route");
      assert.equal(fallback.signal.aborted, false, "previously wet id is eligible while dry/unknown");
      await f.clock.advance(packetMs);
      f.world.setCell(new Vec3(8, 64, 0), "water");
      assert.equal(fallback.signal.aborted, true, "watching continues after exclusion latches");
    }
    using dry = allowance.start(9, "route");
    await f.clock.advance(serverPacedWallMs(60));
    assert.equal(dry.signal.aborted, false, "old aborted legs cannot poison dry fallback");
  });

  test(`${rate} tps: movement and polled observations reclassify loaded target feet`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using _first = allowance.start(7, "route");
    await f.clock.advance(4 * packetMs);
    using dry = allowance.start(9, "route");
    f.bot.entities[9]!.position.set(8.5, 64, 0.5);
    f.bot.emit("entityMoved", f.bot.entities[9]!);
    assert.equal(dry.signal.aborted, true);
    using polled = allowance.start(9, "route");
    assert.equal(polled.signal.aborted, true);
    f.bot.entities[9]!.position.set(10, 64, 0);
    using next = allowance.start(9, "route");
    f.bot.entities[9]!.position.set(8.5, 64, 0.5);
    await f.clock.advance(25);
    assert.equal(next.signal.aborted, true, "no physics event is needed");
  });

  for (const progress of ["selected damage", "land damage", "pickup gain", "resume gain"]) test(`${rate} tps: ${progress} refreshes both clocks before expiry`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using _first = allowance.start(7, "route");
    await f.clock.advance(3 * packetMs);
    if (progress.endsWith("damage")) {
      using fight = allowance.start(progress === "land damage" ? 9 : 7, "fight");
      const remove = fight.observeActivity(() => true);
      fight.confirmedDamage();
      remove();
    } else {
      allowance.pause();
      if (progress === "resume gain") await f.clock.advance(2 * packetMs);
      f.setCount(3);
    }
    using renewed = allowance.start(8, "route");
    await f.clock.advance(4 * packetMs - 50);
    assert.equal(renewed.signal.aborted, false, "a full allowance follows productive progress");
    await f.clock.advance(50);
    assert.equal(renewed.signal.aborted, true);
  });

  test(`${rate} tps: only new requested gain high-water marks refresh; unrelated and reacquired loot do not`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using leg = allowance.start(7, "route");
    await f.clock.advance(2 * packetMs);
    f.setCount(3); allowance.exhausted();
    await f.clock.advance(2 * packetMs);
    f.setCount(2); allowance.exhausted();
    f.setCount(3); f.setCount(1, "leather"); allowance.exhausted();
    await f.clock.advance(2 * packetMs - 50);
    assert.equal(leg.signal.aborted, false);
    await f.clock.advance(50);
    assert.equal(leg.signal.aborted, true, "same gain must not renew");
    f.setCount(4); allowance.exhausted();
    using stillExcluded = allowance.start(8, "route");
    assert.equal(stillExcluded.signal.aborted, true, "later progress cannot reopen latched exclusion");
  });

  test(`${rate} tps: a higher requested gain refreshes after a lower prior gain`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using leg = allowance.start(7, "route");
    await f.clock.advance(2 * packetMs);
    f.setCount(3); allowance.exhausted();
    await f.clock.advance(3 * packetMs);
    f.setCount(4); allowance.exhausted();
    await f.clock.advance(4 * packetMs - 50);
    assert.equal(leg.signal.aborted, false);
    await f.clock.advance(50);
    assert.equal(leg.signal.aborted, true);
  });

  test(`${rate} tps: swings, foreign/defensive damage, stale controls and reflex work never refresh`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using old = allowance.start(7, "fight");
    const remove = old.observeActivity(() => true);
    await f.clock.advance(2 * packetMs);
    using leg = allowance.start(8, "route");
    old.confirmedDamage(); leg.confirmedDamage();
    f.combat.hurt(8, 9, 1);
    f.combat.hurt(9, f.bot.entity.id, 1);
    f.combat.kill(7);
    f.bot.swingArm("right");
    f.bot.entities[8]!.position.x -= 0.1;
    await f.clock.advance(2 * packetMs);
    assert.equal(leg.signal.aborted, true);
    remove();
  });

  test(`${rate} tps: policy edits change limits while retaining spent ticks and wall time`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using leg = allowance.start(7, "route");
    await f.clock.advance(2 * packetMs);
    f.setLimit(100);
    await f.clock.advance(2 * packetMs);
    assert.equal(leg.signal.aborted, false);
    f.setLimit(60);
    assert.equal(allowance.exhausted(), true);
    assert.match(allowance.reason(), /60 active server ticks/);
  });

  test(`${rate} tps: removing an old activity reader cannot pause the current fight`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using old = allowance.start(7, "fight");
    const removeOld = old.observeActivity(() => true);
    await f.clock.advance(2 * packetMs);
    using current = allowance.start(8, "fight");
    current.observeActivity(() => true);
    removeOld(); old[Symbol.dispose]();
    await f.clock.advance(2 * packetMs);
    assert.equal(current.signal.aborted, true);
  });

  test(`${rate} tps: a released combat observer cannot report new selected damage`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using fight = allowance.start(7, "fight");
    const remove = fight.observeActivity(() => true);
    await f.clock.advance(3 * packetMs);
    remove();
    fight.confirmedDamage();
    using route = allowance.start(8, "route");
    await f.clock.advance(packetMs);
    assert.equal(route.signal.aborted, true, "a callback after physical release must not renew");
  });

  test(`${rate} tps: request abort at the expiry packet wins without stopping a leg as water-exhausted`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using leg = allowance.start(7, "route");
    f.clock.after(4 * packetMs, () => f.lifetime.abort("request cancelled"));
    await f.clock.advance(4 * packetMs);
    assert.equal(f.lifetime.signal.aborted, true);
    assert.equal(leg.signal.aborted, false);
    assert.equal(allowance.exhausted(), false);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
  });

  for (const start of ["start", "refresh", "resume"]) test(`${rate} tps: stopped server and physics expire on active wall after ${start}`, async () => {
    const f = fixture(rate);
    using _timers = f.clock.install();
    using allowance = f.create();
    using first = allowance.start(7, "fight");
    first.observeActivity(() => true);
    if (start !== "start") {
      await f.clock.advance(2 * packetMs);
      if (start === "refresh") first.confirmedDamage();
      else { allowance.pause(); await f.clock.advance(serverPacedWallMs(60)); }
    }
    using leg = start === "resume" ? allowance.start(8, "route") : first;
    const spentMs = start === "resume" ? 2 * packetMs : 0;
    f.server.stop(); f.bot.physicsEnabled = false;
    const age = f.bot.time.age;
    await f.clock.advance(serverPacedWallMs(60) - spentMs - 25);
    assert.equal(leg.signal.aborted, false, "no early wall expiry");
    await f.clock.advance(25);
    assert.equal(leg.signal.aborted, true);
    assert.equal(f.bot.time.age, age);
  });
}

test("starting partway through a time packet never charges its pre-start ticks", async () => {
  const f = fixture(20);
  using _timers = f.clock.install();
  await f.clock.advance(950);
  using allowance = f.create();
  using leg = allowance.start(7, "route");
  await f.clock.advance(3_000);
  assert.equal(leg.signal.aborted, false, "cached pre-start age must not expire at +60");
  await f.clock.advance(50);
  assert.equal(f.bot.time.age, 80);
  assert.equal(leg.signal.aborted, true);
});

for (const exit of ["completion", "request abort", "death", "disconnect", "throwing cleanup"]) test(`${exit}: cleanup is idempotent and old deadlines cannot touch a new request`, async () => {
  const f = fixture(20);
  using _timers = f.clock.install();
  const added = listenersAddedSince(f.bot);
  const before = f.clock.pendingGlobalTimers();
  const allowance = f.create();
  const leg = allowance.start(7, "route");
  await f.clock.advance(1_000);
  if (exit === "completion" || exit === "throwing cleanup") {
    try { if (exit === "throwing cleanup") throw new Error("caller cleanup failed"); }
    catch { /* The owning request still disposes its allowance in finally. */ }
    finally { allowance[Symbol.dispose](); }
  } else f.lifetime.abort(exit);
  allowance[Symbol.dispose](); leg[Symbol.dispose]();
  assert.equal(f.clock.pendingGlobalTimers(), before);
  for (const event of ["time", "entityMoved", "blockUpdate"]) assert.equal(added(event), 0, event);
  assert.equal(getEventListeners(f.lifetime.signal, "abort").length, 0);
  assert.equal(leg.signal.aborted, false, "request cancellation must not fabricate water exhaustion");
  const other = fixture(20, "water", f.clock);
  using fresh = other.create();
  using next = fresh.start(9, "route");
  await f.clock.advance(serverPacedWallMs(60) + 25);
  assert.equal(leg.signal.aborted, false);
  assert.equal(next.signal.aborted, false, "another bot's dry leg is unaffected");
  using sameBot = f.create(new AbortController().signal);
  using sameLeg = sameBot.start(7, "route");
  using otherLeg = fresh.start(7, "route");
  await f.clock.advance(3_950);
  assert.equal(sameLeg.signal.aborted, false);
  assert.equal(otherLeg.signal.aborted, false, "new requests on both bots receive a full allowance");
  await f.clock.advance(50);
  assert.equal(sameLeg.signal.aborted, true);
  assert.equal(otherLeg.signal.aborted, true);
});
