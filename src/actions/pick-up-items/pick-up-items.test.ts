import assert from "node:assert/strict";
import test from "node:test";
import { type PlayerDeathContext, readDeathStatus, recordEvent, recordLastDeath } from "../../bot-data/index.js";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { countedTurnYield } from "../../test-support/counted-turn-yield.js";
import type { TurnYieldOptions } from "../../utils/turn-yield.js";
import { Vec3 } from "vec3";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { ITEM_GONE_SETTLE_TICKS } from "../../world/item-pickup.js";
import { AGE_PACKET_TICKS, MS_PER_ON_TIME_TICK, SERVER_ANSWER_TICKS, SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { ActionRunner } from "../../session/action-runner.js";
import { createPickUpItemsAction } from "./pick-up-items.js";

for (const cause of ["whole take", "silent removal", "partial take then silent removal"] as const) {
  test(`pickup reports ${cause} with only confirmed collector evidence`, async (t) => {
    const { bot, clock, entities } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
    using _timers = clock.install();
    const position = new Vec3(3, 64, 0);
    const drop = entities.spawn({ name: "item", position, item: { name: "gold_ingot", count: 2 }, pickupDelayTicks: 0 });
    const mob = entities.spawn({ name: "piglin", position });
    const action = createPickUpItemsAction(bot, { navigate: async () => {
      if (cause !== "silent removal") entities.takenBy(mob, drop, 1);
      if (cause === "whole take") entities.takenBy(mob, drop, 1);
      if (cause !== "whole take") entities.remove(drop.id);
      return { status: "stopped", reason: "item removed", elapsedMs: 0 };
    } } as never, temporaryBotData({ closeAfter: t }), createDiscardedItems());
    const lifetime = new AbortController();
    t.after(() => lifetime.abort());

    // item-pickup.ts's settleOnServerTicks needs the tick budget plus world-age.ts's packet margin/metadata grace;
    // two packet intervals cover packet rounding and the final look/read on this fake's default 20-tps clock (T4, 2026-11-18).
    const metadataWaitMs = 2 * AGE_PACKET_TICKS * MS_PER_ON_TIME_TICK;
    const settleBoundMs = ITEM_GONE_SETTLE_TICKS * MS_PER_ON_TIME_TICK + metadataWaitMs;
    const result = await clock.settle(
      action.begin({ radius: 8, recoverDeathItems: false }, lifetime.signal, () => {})({}),
      cause === "whole take" ? 1_500 : settleBoundMs,
    );
    assert.equal(result.pickup.sightings[0]?.outcome, cause === "whole take" ? "taken_by_other" : "gone_unconfirmed");
    assert.equal(result.pickup.sightings[0]?.takenBy, cause === "whole take" ? "piglin" : null);
    assert.doesNotThrow(() => action.resultSchema.parse(result));
  });
}

test("death recovery returns its named no-record refusal with schema-valid current position", async (t) => {
  const { bot } = createFakeBot();
  const data = temporaryBotData({ closeAfter: t });
  const action = createPickUpItemsAction(bot, {} as never, data, createDiscardedItems());
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());

  const result = await action.begin(
    { radius: 8, recoverDeathItems: true }, lifetime.signal, () => {},
  )({});

  assert.equal(result.status, "failed");
  assert.match("error" in result ? result.error : "", /NO_RECORDED_DEATH/);
  assert.deepEqual(result.pickup.center, {
    x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z,
  });
  assert.doesNotThrow(() => action.resultSchema.parse(result));
});

test("death recovery refuses another dimension before asking navigation to move", async (t) => {
  const { bot } = createFakeBot();
  const data = temporaryBotData({ closeAfter: t });
  recordLastDeath(data, {
    botId: bot.username,
    dimension: "the_nether",
    position: { x: 30.5, y: 70, z: -4.5 },
    observedAt: new Date().toISOString(),
    cause: "fell from a high place",
  });
  let navigated = false;
  const action = createPickUpItemsAction(
    bot, { navigate: async () => { navigated = true; return { status: "completed", elapsedMs: 0 }; } } as never,
    data, createDiscardedItems(),
  );
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());

  const result = await action.begin(
    { radius: 8, recoverDeathItems: true }, lifetime.signal, () => {},
  )({});

  assert.equal(navigated, false);
  assert.match("error" in result ? result.error : "", /DEATH_DIMENSION_MISMATCH/);
  assert.deepEqual(result.pickup.center, { x: 30.5, y: 70, z: -4.5 });
  assert.doesNotThrow(() => action.resultSchema.parse(result));
});

/** What a recovery scene varies beyond its timing: the deaths' contexts, a held stack, a pickup race, an unreachable site. */
interface RecoveryOptions {
  /** The last death's context; omitted when the cause packet did not record one. */
  readonly context?: PlayerDeathContext;
  /** One death recorded before the last one: its site and its context. */
  readonly earlier?: { readonly site: { readonly x: number; readonly y: number; readonly z: number }; readonly context?: PlayerDeathContext };
  /** Item name to the number the bot holds when the request starts. */
  readonly held?: Readonly<Record<string, number>>;
  /** Runs when the navigation has arrived at the pile, before the item packets are answered. */
  readonly beforeArrival?: () => void;
  /** The navigation finds no route and does not move the bot. */
  readonly unreachable?: boolean;
  /** The last death's dimension, when it is not the bot's (the nether cases). */
  readonly lastDimension?: string;
}

/** A death's context as the cause packet records it; `carried` omitted means the packet did not record the stacks. */
function deathContext(carried?: { item: string; count: number }[]): PlayerDeathContext {
  return {
    lastAlive: null, food: 20, held: null, armour: { head: null, chest: null, legs: null, feet: null },
    carriesWeapon: false, bestMelee: null, enclosed: false, respawn: null, ...(carried && { carried }),
  };
}

/** Durable death evidence and the measured fake's item packets, without a despawn model. */
function recoveryScene(t: test.TestContext, rate: number, age: number | undefined = 800, distant = false, missingColumn = false,
  death?: { readonly x: number; readonly y: number; readonly z: number }, options: RecoveryOptions = {}) {
  const clock = createFakeClock({ mode: "mocked", startMs: 1_000_000 });
  // The default loaded chunks are centred on the bot's start, so a death placed far away starts the bot there too.
  const scene = createFakeBot({ clock, server: { ticksPerSecond: rate, startAge: 1000 },
    ...(death && { position: new Vec3(death.x, death.y, death.z) }),
    ...(options.held && { carried: options.held }),
    ...(missingColumn && { loadedColumns: [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 0], [0, 1], [1, -1], [1, 1]] as const }) });
  const data = temporaryBotData({ closeAfter: t });
  const site = death ?? { x: distant ? 32 : 0, y: 64, z: 0 };
  // The pile a trip goes to: the earlier death when the scene has one, else the last death's site.
  const pile = options.earlier?.site ?? site;
  const dimension = scene.bot.game.dimension;
  // An earlier death is recorded first: the newest event is the last death, as the game records them.
  if (options.earlier) recordEvent(data, scene.bot.username, { type: "player_death", observedAt: new Date(560_000).toISOString(), summary: "died",
    payload: { dimension, position: options.earlier.site, cause: null, ...(age !== undefined && { worldAge: age }),
      ...(options.earlier.context && { context: options.earlier.context }) } });
  recordEvent(data, scene.bot.username, { type: "player_death", observedAt: new Date(640_000).toISOString(), summary: "died",
    payload: { dimension: options.lastDimension ?? dimension, position: site, cause: null, ...(age !== undefined && { worldAge: age }),
      ...(options.context && { context: options.context }) } });
  // The fixture's context is the one the recovery reads back: a dropped context would make the walk guards vacuous.
  if (options.context) assert.deepEqual(readDeathStatus(data, scene.bot.username, undefined).lastDeath?.carried, options.context.carried);
  const discarded = createDiscardedItems();
  const added = listenersAddedSince(scene.bot);
  const arrivals: number[] = [];
  const calls = { navigations: 0 };
  const action = createPickUpItemsAction(scene.bot, { cancel: () => {}, navigate: async () => {
    calls.navigations++;
    if (options.unreachable) return { status: "stopped", reason: "no route", elapsedMs: 0 };
    options.beforeArrival?.();
    scene.server.sendPosition(new Vec3(pile.x + 3, pile.y, pile.z));
    await clock.advance(100);
    arrivals.push(scene.bot.inventory.items().reduce((sum, item) => sum + item.count, 0));
    return { status: "completed", elapsedMs: 100 };
  } } as never, data, discarded);
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  const start = (signal?: AbortSignal) => action.begin({ radius: 8, recoverDeathItems: true }, lifetime.signal, () => {})({ signal });
  const drop = () => scene.entities.spawn({ name: "item", position: new Vec3(pile.x + 3, 64, 0), item: { name: "stone", count: 64 }, pickupDelayTicks: 0 });
  return { ...scene, data, site, pile, action, lifetime, start, drop, discarded, added, arrivals, calls };
}

/** The `death_pile_checked` events of a bot, as their payloads. */
function pileVisits(scene: ReturnType<typeof recoveryScene>): unknown[] {
  return scene.data.read("SELECT payload_json FROM events WHERE bot_id = ? AND event_type = ? ORDER BY event_id", scene.bot.username, "death_pile_checked")
    .map(row => JSON.parse(String(row.payload_json)));
}

/** Every event a pickup request, its recovery wait or its pursuit of one item may listen to. */
const PICKUP_EVENTS = ["entitySpawn", "entityUpdate", "itemDrop", "playerCollect", "entityGone", "physicsTick", "time", "death", "respawn", "end"];

/** After a request's lifetime ended: no listener or timer is left, and the retired wait's deadline revives none. */
async function assertNothingLeft(scene: ReturnType<typeof recoveryScene>) {
  const check = () => {
    for (const event of PICKUP_EVENTS) assert.equal(scene.added(event), 0, event);
    assert.equal(scene.clock.pendingGlobalTimers(), 0);
  };
  scene.lifetime.abort();
  check();
  await scene.clock.advance(SERVER_CLOCK_STOPPED_MS + 100);
  check();
}

for (const rate of [20, 10]) {
  test(`a death 6 real minutes old is recovered, items taken on the approach credited (${rate} tps)`, async t => {
    const scene = recoveryScene(t, rate, 800, true);
    using _timers = scene.clock.install();
    scene.drop();
    const result = await scene.clock.settle(scene.start(), 6_000);
    assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
    assert.deepEqual(scene.arrivals, [64], "the stack was in the inventory before the approach returned");
    assert.equal(result.pickup.collected, 1);
    assert.deepEqual(result.pickup.gainedByItem, { stone: 64 });
    assert.equal(result.pickup.recovery?.worldTicksAgo, 240);
    assert.deepEqual(pileVisits(scene), [{ deathObservedAt: new Date(640_000).toISOString(), outcome: "collected" }]);
    assert.doesNotThrow(() => scene.action.resultSchema.parse(result));
    await assertNothingLeft(scene);
  });

  test(`item packets 30 ticks after arrival are collected (${rate} tps)`, async t => {
    const scene = recoveryScene(t, rate);
    using _timers = scene.clock.install();
    scene.clock.after(30 * 1000 / rate, scene.drop);
    const result = await scene.clock.settle(scene.start(), 6_000);
    assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
    assert.deepEqual(result.pickup.gainedByItem, { stone: 64 });
    assert.ok(scene.bot.time.age >= 1040);
    await assertNothingLeft(scene);
  });

  test(`empty recovery waits for both world age and every column (${rate} tps)`, async t => {
    const scene = recoveryScene(t, rate, 800, false, true);
    using _timers = scene.clock.install();
    let settled = false;
    const pending = scene.start().then(result => { settled = true; return result; });
    await scene.clock.advance(4_000);
    assert.equal(settled, false, "one missing edge column must keep the observation open");
    scene.world.setCell(new Vec3(16, 63, 0), "stone");
    const result = await scene.clock.settle(pending, 100);
    assert.equal(result.status, "failed");
    assert.match("error" in result ? result.error : "", /\[DEATH_ITEMS_NOT_SEEN\].*within 16 blocks.*while their place is loaded, and 0\.2 game minutes have passed/u);
    assert.equal(scene.bot.time.age, rate === 20 ? 1080 : 1040);
    assert.equal(scene.clock.now(), 1_004_050);
    assert.equal(scene.clock.pendingGlobalTimers(), 0);
    await assertNothingLeft(scene);
  });

  test(`the not-seen line prints the death position in whole blocks (${rate} tps)`, async t => {
    const scene = recoveryScene(t, rate, 800, false, false, { x: 977.3000000001, y: 87, z: -8.69999 });
    using _timers = scene.clock.install();
    const result = await scene.clock.settle(scene.start(), 5_000);
    assert.match("error" in result ? result.error : "", /DEATH_ITEMS_NOT_SEEN\] No dropped item is seen within 16 blocks of your death at 977 87 -9 after arriving/u);
    await assertNothingLeft(scene);
  });

  for (const age of [undefined, 1200]) test(`unknown or reversed death age omits elapsed minutes (${rate} tps, ${age})`, async t => {
    // Explicit undefined is passed through a retained legacy row, without a world-age event.
    const scene = recoveryScene(t, rate, age);
    if (age === undefined) scene.data.transaction(db => db.prepare("DELETE FROM events").run());
    using _timers = scene.clock.install();
    const result = await scene.clock.settle(scene.start(), 5_000);
    assert.match("error" in result ? result.error : "", /DEATH_ITEMS_NOT_SEEN/u);
    assert.doesNotMatch("error" in result ? result.error : "", /have passed/u);
    assert.equal(result.pickup.recovery?.worldTicksAgo, null);
    await assertNothingLeft(scene);
  });

  test(`stopped recovery keeps the old unknown result and releases its timer (${rate} tps)`, async t => {
    const scene = recoveryScene(t, rate);
    using _timers = scene.clock.install();
    scene.server.stop();
    const result = await scene.clock.settle(scene.start(), SERVER_CLOCK_STOPPED_MS + 100);
    assert.equal("error" in result ? result.error : "", "[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.");
    assert.equal(scene.bot.time.age, 1000);
    assert.equal(scene.clock.now(), 1_020_000);
    assert.deepEqual(pileVisits(scene), [], "a stopped recovery marks nothing");
    await assertNothingLeft(scene);
  });

  for (const exit of ["request cancel", "active cancel", "death", "reflex resume", "reflex return", "cancel while a reflex holds"] as const) {
    test(`recovery wait under the runner: ${exit}, then the next pickup works (${rate} tps)`, async t => {
      const scene = recoveryScene(t, rate);
      using _timers = scene.clock.install();
      const runner = new ActionRunner({ clock: scene.clock });
      const pending = runner.run(scene.action, { recover_death_items: true });
      await scene.clock.advance(500);
      assert.equal(runner.status().owner, "foreground", "the request is waiting at the death site");
      let releasedAtAge = 0;
      if (exit === "request cancel") runner.cancelRequest(runner.request()!.id, "cancel recovery");
      else if (exit === "active cancel") runner.cancelActive("cancel recovery");
      else if (exit === "death") {
        scene.bot.once("death", () => { runner.cancelActive("bot died", { kind: "death" }); });
        scene.combat.setHealth(0);
      } else {
        let release!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; });
        let reflexSignal: AbortSignal | undefined;
        const claim = runner.claim("hunger_reflex", "food handoff", async signal => {
          reflexSignal = signal;
          await gate;
          return { value: "ate", continuation: exit === "reflex return" ? { kind: "return" as const, reason: null } : { kind: "resume" as const } };
        });
        assert.equal(claim.kind, "claimed");
        if (exit === "cancel while a reflex holds") runner.cancelRequest(runner.request()!.id, "cancel while eating");
        // Longer than the wall backstop of the wait the reflex interrupted: re-entry needs a budget of its own.
        await scene.clock.advance(SERVER_CLOCK_STOPPED_MS + 5_000);
        assert.equal(scene.clock.pendingGlobalTimers(), 0, "no recovery waiter survives the handoff");
        assert.equal(reflexSignal?.aborted, false, "the reflex is untouched");
        releasedAtAge = scene.bot.time.age;
        release();
        if (claim.kind === "claimed") assert.equal(await scene.clock.settle(claim.outcome, 100), "ate");
      }
      const output = await scene.clock.settle(pending, 6_000);
      if (exit === "reflex resume") {
        assert.match("error" in output.result ? output.result.error ?? "" : "", /DEATH_ITEMS_NOT_SEEN/u);
        assert.ok(scene.bot.time.age - releasedAtAge >= SERVER_ANSWER_TICKS, "the resumed wait observes the site again");
      } else assert.equal(output.result.status, "cancelled");
      assert.equal(runner.status().busy, false);
      await assertNothingLeft(scene);

      scene.drop();
      // After a resumed wait the site was seen empty, so the death is checked and a recovery is refused (spec D2): the
      // next pickup is a plain one at the bot's place, which is the pickup this exit must leave working.
      const next = await scene.clock.settle(runner.run(scene.action, { recover_death_items: exit !== "reflex resume" }), 6_000);
      assert.equal(next.result.status, "succeeded", "error" in next.result ? next.result.error : "");
      await assertNothingLeft(scene);
    });
  }

  for (const exclusion of ["filter", "discard"] as const) test(`excluded recovery does not claim that a visible pile is absent (${rate} tps, ${exclusion})`, async t => {
    const scene = recoveryScene(t, rate);
    using _timers = scene.clock.install();
    const drop = scene.drop();
    if (exclusion === "discard") scene.discarded.remember([drop.id]);
    const pending = scene.action.begin({ ...(exclusion === "filter" && {item: "gold_ingot"}), radius: 8, recoverDeathItems: true }, scene.lifetime.signal, () => {})({});
    const result = await scene.clock.settle(pending, 5_000);
    assert.equal("error" in result ? result.error : "", "[NO_MATCHING_ITEMS] No matching loaded dropped items were observed in the area.");
    assert.equal(result.pickup.observed, 0);
    assert.equal(scene.bot.entities[drop.id]?.getDroppedItem()?.count, 64);
    assert.deepEqual(pileVisits(scene), [], "a recovery that saw nothing to take marks nothing");
    await assertNothingLeft(scene);
  });

  test(`a partial pickup of the pile leaves the death unchecked (${rate} tps)`, async t => {
    const removal: { id?: number } = {};
    const scene = recoveryScene(t, rate, 800, false, false, undefined, {
      beforeArrival: () => { if (removal.id !== undefined) scene.entities.remove(removal.id); },
    });
    using _timers = scene.clock.install();
    scene.drop();
    removal.id = scene.entities.spawn({ name: "item", position: new Vec3(3, 64, 0), item: { name: "gold_ingot", count: 1 }, pickupDelayTicks: 0 }).id;
    const result = await scene.clock.settle(scene.start(), 6_000);
    assert.match("error" in result ? result.error : "", /^\[PICKUP_INCOMPLETE\]/u);
    assert.deepEqual(result.pickup.gainedByItem, { stone: 64 }, "the stone was taken; the silent gold was not confirmed");
    assert.deepEqual(pileVisits(scene), []);
    await assertNothingLeft(scene);
  });

  test(`an unreachable pile leaves the death unchecked (${rate} tps)`, async t => {
    // Far enough that the approach must navigate: a site within 8 blocks of the bot never asks navigation to move.
    const scene = recoveryScene(t, rate, 800, true, false, undefined, { unreachable: true });
    using _timers = scene.clock.install();
    const result = await scene.clock.settle(scene.start(), 100);
    assert.match("error" in result ? result.error : "", /^\[RECOVERY_SITE_UNREACHABLE\]/u);
    assert.equal(scene.calls.navigations, 1);
    assert.deepEqual(pileVisits(scene), []);
    await assertNothingLeft(scene);
  });

  test(`a visit that finds the pile empty marks the death checked once, and a second recovery is refused without a walk (${rate} tps)`, async t => {
    const scene = recoveryScene(t, rate);
    using _timers = scene.clock.install();
    const first = await scene.clock.settle(scene.start(), 5_000);
    assert.match("error" in first ? first.error : "", /DEATH_ITEMS_NOT_SEEN/u);
    assert.deepEqual(pileVisits(scene), [{ deathObservedAt: new Date(640_000).toISOString(), outcome: "empty" }]);
    assert.equal(readDeathStatus(scene.data, scene.bot.username, scene.bot.time.age).lastDeath?.pileChecked, true);
    const walksBefore = scene.calls.navigations;
    const second = await scene.clock.settle(scene.start(), 100);
    assert.equal("error" in second ? second.error : "", "[NOTHING_LOST] You lost nothing at your death at 0 64 0 (its site was already looked for); there is nothing to recover.");
    assert.equal(scene.calls.navigations, walksBefore, "the second request does not walk");
    assert.doesNotThrow(() => scene.action.resultSchema.parse(second));
    await assertNothingLeft(scene);
  });
}

for (const refusal of [
  { name: "carried nothing", context: deathContext([]), held: undefined, words: "you carried nothing" },
  { name: "all back", context: deathContext([{ item: "stone", count: 3 }]), held: { stone: 3 }, words: "everything you carried is with you again" },
]) test(`a last death whose stacks are not lost (${refusal.name}) is refused without a walk`, async (t) => {
  const scene = recoveryScene(t, 20, 800, true, false, undefined, { context: refusal.context, held: refusal.held });
  using _timers = scene.clock.install();
  const result = await scene.clock.settle(scene.start(), 100);
  assert.equal("error" in result ? result.error : "", `[NOTHING_LOST] You lost nothing at your death at 32 64 0 (${refusal.words}); there is nothing to recover.`);
  assert.equal(scene.calls.navigations, 0);
  assert.doesNotThrow(() => scene.action.resultSchema.parse(result));
  await assertNothingLeft(scene);
});

test("a last death with nothing carried goes to the newest earlier pile", async (t) => {
  const scene = recoveryScene(t, 20, 800, true, false, undefined, {
    context: deathContext([]),
    earlier: { site: { x: 64, y: 64, z: 0 }, context: deathContext([{ item: "stone", count: 64 }]) },
  });
  using _timers = scene.clock.install();
  scene.drop();
  const result = await scene.clock.settle(scene.start(), 6_000);
  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.equal(scene.calls.navigations, 1);
  assert.deepEqual(result.pickup.recovery?.position, { x: 64, y: 64, z: 0 });
  assert.deepEqual(result.pickup.gainedByItem, { stone: 64 });
  await assertNothingLeft(scene);
});

test("an earlier pile beyond the 800-block trip limit is named in the refusal", async (t) => {
  const scene = recoveryScene(t, 20, 800, true, false, undefined, {
    context: deathContext([]),
    earlier: { site: { x: 801, y: 64, z: 0 }, context: deathContext([{ item: "stone", count: 64 }]) },
  });
  using _timers = scene.clock.install();
  const result = await scene.clock.settle(scene.start(), 100);
  assert.equal("error" in result ? result.error : "", "[NOTHING_LOST] You lost nothing at your death at 32 64 0 (you carried nothing); there is nothing to recover. Your things from an earlier death lie at 801 64 0, 801 blocks away (over the 800-block trip limit).");
  assert.equal(scene.calls.navigations, 0);
  await assertNothingLeft(scene);
});

test("a loss of one stack still walks to the last death", async (t) => {
  const scene = recoveryScene(t, 20, 800, true, false, undefined, {
    context: deathContext([{ item: "stone", count: 2 }]), held: { stone: 1 },
  });
  using _timers = scene.clock.install();
  scene.drop();
  const result = await scene.clock.settle(scene.start(), 6_000);
  assert.equal(scene.calls.navigations, 1);
  assert.doesNotMatch("error" in result ? result.error : "", /NOTHING_LOST/u);
  await assertNothingLeft(scene);
});

test("a nothing-lost death in another dimension is refused as a dimension mismatch before anything else", async (t) => {
  const scene = recoveryScene(t, 20, 800, true, false, undefined, { context: deathContext([]), lastDimension: "the_nether" });
  using _timers = scene.clock.install();
  const result = await scene.clock.settle(scene.start(), 100);
  assert.match("error" in result ? result.error : "", /^\[DEATH_DIMENSION_MISMATCH\] Last death was in the_nether; bot is in overworld\./u);
  assert.equal(scene.calls.navigations, 0);
  assert.doesNotThrow(() => scene.action.resultSchema.parse(result));
  await assertNothingLeft(scene);
});

test("a nothing-lost nether death does not block a reachable earlier pile in the bot's dimension", async (t) => {
  const scene = recoveryScene(t, 20, 800, true, false, undefined, {
    context: deathContext([]), lastDimension: "the_nether",
    earlier: { site: { x: 64, y: 64, z: 0 }, context: deathContext([{ item: "stone", count: 64 }]) },
  });
  using _timers = scene.clock.install();
  scene.drop();
  const result = await scene.clock.settle(scene.start(), 6_000);
  assert.equal(result.status, "succeeded", "error" in result ? result.error : "");
  assert.deepEqual(result.pickup.recovery?.position, { x: 64, y: 64, z: 0 });
  assert.deepEqual(result.pickup.gainedByItem, { stone: 64 });
  await assertNothingLeft(scene);
});

test("a filtered recovery marks no visit, so the other stacks of the pile are still offered", async (t) => {
  const scene = recoveryScene(t, 20);
  using _timers = scene.clock.install();
  scene.drop();
  const filtered = await scene.clock.settle(scene.action.begin({ item: "stone", radius: 8, recoverDeathItems: true },
    scene.lifetime.signal, () => {})({}), 6_000);
  assert.equal(filtered.status, "succeeded", "error" in filtered ? filtered.error : "");
  assert.deepEqual(pileVisits(scene), [], "a filtered success saw one kind only: the pile is not marked");
  // The unfiltered recovery is offered the pile again: it is not refused as checked (the old mark refused it NOTHING_LOST).
  const rest = await scene.clock.settle(scene.start(), 6_000);
  assert.doesNotMatch("error" in rest ? rest.error : "", /NOTHING_LOST/u);
  assert.match("error" in rest ? rest.error : "", /^\[DEATH_ITEMS_NOT_SEEN\]/u);
  assert.deepEqual(pileVisits(scene), [{ deathObservedAt: new Date(640_000).toISOString(), outcome: "empty" }]);
  await assertNothingLeft(scene);
});

/** Forty observed drops that are all gone by the first walk's end: every later one is settled without any wait. */
function dropsGoneAtTheFirstWalk(t: test.TestContext, turnYield: TurnYieldOptions) {
  const { bot, clock, entities } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }) });
  const drops = Array.from({ length: 40 }, () =>
    entities.spawn({ name: "item", position: new Vec3(3, 64, 0), item: { name: "gold_ingot", count: 1 }, pickupDelayTicks: 0 }));
  const action = createPickUpItemsAction(bot, { navigate: async () => {
    for (const drop of drops) entities.remove(drop.id);
    return { status: "stopped", reason: "item removed", elapsedMs: 0 };
  } } as never, temporaryBotData({ closeAfter: t }), createDiscardedItems(), turnYield);
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  return { clock, action, lifetime };
}

test("pickup of many drops already gone takes turns", async (t) => {
  const yields = countedTurnYield();
  const { clock, action, lifetime } = dropsGoneAtTheFirstWalk(t, yields.options);
  using _timers = clock.install();
  const result = await clock.settle(action.begin({ radius: 8, recoverDeathItems: false }, lifetime.signal, () => {})({}), 6_000);
  assert.deepEqual(result.pickup.sightings.map((sighting) => sighting.outcome), Array(40).fill("gone_unconfirmed"));
  assert.ok(yields.turns() >= 5, `${yields.turns()} turns for 40 iterations`);
});

test("a cancel landing during a pickup turn ends it before the next drop", async (t) => {
  const cancel = new AbortController();
  const { clock, action, lifetime } = dropsGoneAtTheFirstWalk(t,
    { budgetMs: 0, turn: async () => cancel.abort(new Error("cancelled during the turn")) });
  using _timers = clock.install();
  let read: (() => { checkpoint: unknown }) | undefined;
  const run = action.begin({ radius: 8, recoverDeathItems: false }, lifetime.signal, (observed) => { read = observed; });
  await assert.rejects(clock.settle(run({ signal: cancel.signal }), 6_000), /cancelled during the turn/);
  const { currentTargetId } = read!().checkpoint as { currentTargetId: number | null };
  assert.equal(currentTargetId, null, "no drop was selected after the cancel");
});
