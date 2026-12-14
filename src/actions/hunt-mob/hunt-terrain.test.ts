// Hunt pickup permissions are exercised through the production dependency factory.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { Navigate, NavigateOptions, NavigationResult, NavigationRuntime } from "../../navigation/index.js";
import { engagingCombat, unexpectedEngage } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, flush, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createCollectMobDropAction, huntMobDependencies, type HuntDropCollection } from "./hunt-mob.js";
import { withHuntTerrain } from "./hunt-terrain.js";
import { ActionRunner } from "../../session/action-runner.js";
import { stubAction } from "../../session/action-runner-fixtures.test.js";
import { createDiscardedItems } from "../../world/discarded-items.js";

/** Use real policy edits, so movement defaults cannot hide an unwired pickup caller. */
async function terrain(combat: ReturnType<typeof engagingCombat>, dig: boolean, place: boolean) {
  return combat.policy.edit({ operation: "set", expected_revision: combat.policy.snapshot().revision,
    changes: { combat: { terrain: { dig, place } } }, lifetime: { kind: "session" }, reason: "Test hunt terrain." });
}

for (const path of ["requested", "sweep", "loaded"] as const) for (const [dig, place] of [[false, false], [true, false], [false, true], [true, true]]) {
  test(`${path} pickup independently honors dig=${dig} place=${place}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const harness = createFakeBot({ clock, carried: { cobblestone: 8 } });
    const { bot } = harness, combat = engagingCombat(bot, unexpectedEngage);
    await terrain(combat, dig!, place!);
    harness.entities.spawn({ name: "item", id: 20, position: new Vec3(4, 64, 0), item: { name: "cod", count: 1 } });
    let routes = 0;
    const navigate: Navigate = async request => {
      routes++;
      assert.equal(request.movements.allowDigging, dig, "pickup route must honor combat digging");
      assert.equal(request.movements.allowPlacing, place, "pickup route must honor combat placing");
      assert.equal(request.movements.scaffold?.itemType ?? null, place ? bot.registry.itemsByName.cobblestone!.id : null);
      return { status: "stopped", elapsedMs: 0, reason: "Injected unreachable route.", routeFailed: true };
    };
    const deps = huntMobDependencies(bot, { navigate } as NavigationRuntime, combat);
    const observation = { entityBaseline: new Set<number>(), deathPosition: { x: 4, y: 64, z: 0 } };
    const pickup = path === "requested"
      ? deps.collectDropAfterDeath({ ...observation, dropName: "cod", dropId: bot.registry.itemsByName.cod!.id, inventoryBefore: 0 }, {})
      : path === "sweep" ? deps.sweepDropsAfterDeath(observation, {})
      : deps.gatherLoadedDrops({ name: "cod", id: bot.registry.itemsByName.cod!.id }, {});
    const collected = await clock.settle<number | HuntDropCollection>(pickup, 10_000);
    assert.equal(routes, 1);
    assert.equal(typeof collected === "number" ? collected : collected.kind === "collected" ? 1 : 0, 0);
  });
}

/** Count subscriptions through the existing policy seam, not a second fake policy. */
function scopedFixture() {
  const clock = createFakeClock({ mode: "mocked" }), harness = createFakeBot({ clock });
  const combat = engagingCombat(harness.bot, unexpectedEngage), subscribe = combat.policy.onChange.bind(combat.policy);
  let listeners = 0;
  combat.policy.onChange = callback => {
    listeners++;
    const remove = subscribe(callback);
    return () => { listeners--; remove(); };
  };
  return { ...harness, combat, listeners: () => listeners };
}

/** Hold route cleanup until the test releases it; only Navigate outcomes are injected. */
function heldNavigation() {
  let request!: NavigateOptions, stopped = 0, cleaned = 0;
  let resolve!: (result: NavigationResult) => void, reject!: (error: unknown) => void;
  const completion = new Promise<NavigationResult>((yes, no) => { resolve = yes; reject = no; });
  const navigate: Navigate = input => {
    request = input;
    const stop = () => { stopped++; };
    input.stopSignal?.addEventListener("abort", stop, { once: true });
    if (input.stopSignal?.aborted) stop();
    return completion.finally(() => { input.stopSignal?.removeEventListener("abort", stop); cleaned++; });
  };
  return { navigation: { navigate } as NavigationRuntime, request: () => request,
    stopped: () => stopped, cleaned: () => cleaned,
    finish: () => resolve({ status: "stopped", elapsedMs: 0, reason: "Route released." }), reject };
}

for (const permission of ["dig", "place"] as const) test(`revoking ${permission} stops the route and joins cleanup before policy settles`, async () => {
  const fixture = scopedFixture(), route = heldNavigation();
  using _timers = fixture.clock.install();
  let edited = false;
  const pending = withHuntTerrain(fixture.bot, route.navigation, fixture.combat,
    ({ movements, navigate }) => navigate({ movements, goal: {} as NavigateOptions["goal"] }));
  const edit = terrain(fixture.combat, permission !== "dig", permission !== "place").then(() => { edited = true; });
  await flush();
  assert.equal(route.stopped(), 1, "terrain change must stop its route");
  assert.equal(edited, false, "policy change must wait for route cleanup");
  route.finish(); await Promise.all([pending, edit]);
  assert.equal(route.cleaned(), 1); assert.equal(fixture.listeners(), 0, "terrain listener must be removed");
  await fixture.clock.advance(60_000);
  assert.equal(route.cleaned(), 1); assert.equal(fixture.clock.pendingGlobalTimers(), 0);
});

for (const first of ["caller", "terrain"] as const) test(`${first} stop wins and every navigation option survives wrapping`, async () => {
  const fixture = scopedFixture(), route = heldNavigation(), caller = new AbortController(), logical = new AbortController();
  using _timers = fixture.clock.install();
  const onArrival = async () => ({ kind: "completed" as const });
  const onCalculationFailure = async () => ({ kind: "completed" as const });
  const onToolSelected = () => {}, onPlacement = () => {};
  let original!: NavigateOptions;
  const pending = withHuntTerrain(fixture.bot, route.navigation, fixture.combat, ({ movements, navigate }) => {
    original = { movements, goal: {} as NavigateOptions["goal"], signal: logical.signal, stopSignal: caller.signal,
      onArrival, onCalculationFailure, searchLimits: { primaryTimeoutMs: 123 }, timeoutMs: 500,
      onToolSelected, onPlacement, escape: true, stepField: null };
    return navigate(original);
  });
  const { stopSignal, ...forwarded } = route.request();
  const { stopSignal: _old, ...expected } = original;
  assert.deepEqual(forwarded, expected, "navigation options must be forwarded intact");
  let edit: Promise<unknown>;
  if (first === "caller") { caller.abort("caller stop"); edit = terrain(fixture.combat, false, false); }
  else { edit = terrain(fixture.combat, false, false); await flush(); caller.abort("caller stop"); }
  assert.equal(stopSignal?.aborted, true, "both stop sources must reach navigation");
  assert.equal(first === "caller" ? stopSignal?.reason === "caller stop" : stopSignal?.reason !== "caller stop", true);
  assert.equal(logical.signal.aborted, false, "terrain change must leave collect request alive");
  route.finish(); await Promise.all([pending, edit]);
  assert.equal(route.cleaned(), 1); assert.equal(fixture.listeners(), 0);
});

for (const cleanupFails of [false, true]) test(`callback exception stops a live route before joining; cleanup rejects=${cleanupFails}`, async () => {
  const fixture = scopedFixture(), route = heldNavigation(), original = new Error("callback failed");
  using _timers = fixture.clock.install();
  const pending = withHuntTerrain(fixture.bot, route.navigation, fixture.combat, async ({ movements, navigate }) => {
    void navigate({ movements, goal: {} as NavigateOptions["goal"] }).catch(() => {});
    throw original;
  });
  const checked = assert.rejects(pending, error => error === original);
  await flush();
  assert.equal(route.stopped(), 1, "abnormal exit must stop before joining a live route");
  if (cleanupFails) route.reject(new Error("cleanup failed")); else route.finish();
  await checked;
  assert.equal(route.cleaned(), 1); assert.equal(fixture.listeners(), 0, "listener removal survives cleanup rejection");
});

test("cleanup failure alone propagates and a thrown navigation still removes the listener", async () => {
  const fixture = scopedFixture(), failure = new Error("navigation failed");
  using _timers = fixture.clock.install();
  for (const synchronously of [false, true]) {
    const navigate: Navigate = () => { if (synchronously) throw failure; return Promise.reject(failure); };
    const pending = withHuntTerrain(fixture.bot, { navigate } as NavigationRuntime, fixture.combat, async scope => {
      if (synchronously) await scope.navigate({ movements: scope.movements, goal: {} as NavigateOptions["goal"] });
      else void scope.navigate({ movements: scope.movements, goal: {} as NavigateOptions["goal"] }).catch(() => {});
      return 1;
    });
    await assert.rejects(pending, error => error === failure);
    assert.equal(fixture.listeners(), 0);
  }
});

test("unrelated edits leave the route active and the next invocation reads fresh terrain", async () => {
  const fixture = scopedFixture(), route = heldNavigation();
  using _timers = fixture.clock.install();
  const pending = withHuntTerrain(fixture.bot, route.navigation, fixture.combat,
    ({ movements, navigate }) => navigate({ movements, goal: {} as NavigateOptions["goal"] }));
  await fixture.combat.policy.edit({ operation: "set", expected_revision: fixture.combat.policy.snapshot().revision,
    changes: { combat: { shield: false } }, lifetime: { kind: "session" }, reason: "An unrelated edit." });
  assert.equal(route.stopped(), 0);
  route.finish(); await pending;
  await terrain(fixture.combat, false, false);
  await withHuntTerrain(fixture.bot, route.navigation, fixture.combat, async ({ movements }) => {
    assert.equal(movements.allowDigging, false); assert.equal(movements.allowPlacing, false);
  });
  assert.equal(fixture.listeners(), 0);
});

for (const ticksPerSecond of [20, 10, 0]) test(`inventory answers decide pickup and pending route cleanup is joined (${ticksPerSecond} tps)`, async () => {
  const fixture = scopedFixture(), route = heldNavigation();
  using _timers = fixture.clock.install();
  fixture.server.setTickRate(ticksPerSecond || 20);
  if (!ticksPerSecond) fixture.server.stop();
  // createMovements initializes the connection's shared break-plan cache once (movement-policy.ts).
  await withHuntTerrain(fixture.bot, route.navigation, fixture.combat, async () => {});
  const added = listenersAddedSince(fixture.bot), inventoryAdded = listenersAddedSince(fixture.bot.inventory);
  fixture.entities.spawn({ name: "item", id: 20, position: new Vec3(4, 64, 0), item: { name: "cod", count: 1 }, pickupDelayTicks: 0 });
  const deps = huntMobDependencies(fixture.bot, route.navigation, fixture.combat);
  let settled = false;
  const pending = deps.gatherLoadedDrops({ name: "cod", id: fixture.bot.registry.itemsByName.cod!.id }, {}).finally(() => { settled = true; });
  const age = fixture.bot.time.age;
  await flush(); assert.equal(settled, false);
  fixture.bot.entity.position.set(4, 64, 0);
  await fixture.clock.advance(2_000);
  if (ticksPerSecond) {
    assert.ok(fixture.bot.time.age > age, "server age must advance before an inventory answer");
    assert.equal(fixture.bot.inventory.count(fixture.bot.registry.itemsByName.cod!.id, null), 1);
    assert.equal(route.stopped(), 1, "inventory winner must stop pickup navigation");
    assert.equal(settled, false, "inventory cannot skip pending route cleanup");
  } else {
    assert.equal(fixture.bot.time.age, age);
    assert.equal(fixture.bot.inventory.count(fixture.bot.registry.itemsByName.cod!.id, null), 0);
  }
  route.finish();
  assert.equal(await fixture.clock.settle(pending, 60_000), ticksPerSecond ? 1 : 0);
  assert.equal(fixture.listeners(), 0); assert.equal(route.cleaned(), 1);
  for (const event of ["entitySpawn", "entityUpdate", "itemDrop", "entityGone", "playerCollect"]) assert.equal(added(event), 0);
  assert.equal(inventoryAdded("updateSlot"), 0);
});

for (const duringRoute of [true, false]) test(`factory pursuit joins the entire old-policy pursuit when terrain changes ${duringRoute ? "during route" : "at route settlement"}`, async () => {
  const fixture = scopedFixture(), route = heldNavigation(), logical = new AbortController();
  using _timers = fixture.clock.install();
  fixture.entities.spawn({ name: "cod", id: 21, position: new Vec3(8, 64, 0) });
  let routes = 0, engagements = 0, edited = false, edit: Promise<unknown> | undefined;
  const change = () => { edit = terrain(fixture.combat, false, false).then(() => { edited = true; }); };
  const navigate: Navigate = async request => {
    routes++;
    const pending = route.navigation.navigate(request);
    if (!duringRoute) { change(); route.finish(); }
    return await pending;
  };
  const deps = huntMobDependencies(fixture.bot, { navigate } as NavigationRuntime, fixture.combat);
  const pending = deps.pursue({ matches: entity => entity.name === "cod", contactRange: 1,
    isSatisfied: () => false, signal: logical.signal, engage: async () => { engagements++; return { kind: "target_lost" }; } });
  const checked = assert.rejects(pending);
  await flush();
  if (duringRoute) {
    change(); await flush();
    assert.equal(route.stopped(), 1); assert.equal(edited, false, "policy waits for the entire old pursuit");
    route.finish();
  }
  await checked; await edit;
  assert.equal(edited, true); assert.equal(routes, 1, "old pursuit must not select another route");
  assert.equal(engagements, 0, "old pursuit must not engage while policy is reconciling");
  assert.equal(logical.signal.aborted, false); assert.equal(fixture.listeners(), 0);
});

for (const terminalCancel of [false, true]) test(`pickup handoff leaves the reflex untouched and ${terminalCancel ? "terminal cancellation admits a fresh request" : "resumes only after reflex release"}`, async () => {
  const fixture = scopedFixture(), runner = new ActionRunner(), caller = new AbortController();
  using _timers = fixture.clock.install();
  fixture.entities.spawn({ name: "item", id: 20, position: new Vec3(4, 64, 0), item: { name: "cod", count: 1 }, pickupDelayTicks: 0 });
  let routes = 0, releaseReflex!: () => void, reflexSignal: AbortSignal | undefined;
  const navigate: Navigate = request => {
    routes++;
    return new Promise(resolve => {
      const release = () => {
        request.signal?.removeEventListener("abort", release);
        request.stopSignal?.removeEventListener("abort", release);
        resolve({ status: "stopped", elapsedMs: 0, reason: "Body handed over." });
      };
      request.signal?.addEventListener("abort", release, { once: true });
      request.stopSignal?.addEventListener("abort", release, { once: true });
    });
  };
  const action = createCollectMobDropAction(fixture.bot, { navigate, cancel: () => {} } as NavigationRuntime, fixture.combat, createDiscardedItems());
  const pending = runner.run(action, { mob_name: "cod", drop_name: "cod", count: 1 }, caller.signal);
  await flush(); assert.equal(routes, 1);
  const claim = runner.claim("hunger_reflex", "Fixture body handoff", async signal => {
    reflexSignal = signal;
    await new Promise<void>(resolve => { releaseReflex = resolve; });
    return { value: null, continuation: { kind: "resume" as const } };
  });
  assert.equal(claim.kind, "claimed"); await flush();
  assert.ok(reflexSignal); assert.equal(fixture.listeners(), 0, "suspended pickup must release its policy listener");
  if (terminalCancel) {
    const request = runner.request();
    assert.ok(request);
    assert.equal(runner.cancelRequest(request.id, "terminal request cancellation").kind, "cancellation_requested");
  }
  await flush();
  assert.equal(reflexSignal.aborted, false, "request cancellation must leave reflex untouched");
  assert.equal(routes, 1, "pickup cannot resume while reflex owns the body");
  fixture.bot.entity.position.set(4, 64, 0);
  await fixture.clock.advance(100);
  releaseReflex();
  const output = await fixture.clock.settle(pending, 10_000);
  if (claim.kind === "claimed") await claim.outcome;
  assert.equal(output.result.status, terminalCancel ? "failed" : "succeeded", JSON.stringify(output));
  if (terminalCancel) {
    assert.ok("termination" in output.result);
    assert.equal(output.result.termination, "interrupted"); assert.equal(routes, 1);
  }
  assert.equal((await runner.run(stubAction(async () => ({ status: "succeeded" })), { block_name: "stone" })).result.status, "succeeded");
  assert.equal(fixture.listeners(), 0);
});

test("caller abort during a pickup joins its route once and removes the terrain listener", async () => {
  const fixture = scopedFixture(), route = heldNavigation(), caller = new AbortController();
  using _timers = fixture.clock.install();
  fixture.entities.spawn({ name: "item", id: 20, position: new Vec3(4, 64, 0), item: { name: "cod", count: 1 } });
  const deps = huntMobDependencies(fixture.bot, route.navigation, fixture.combat);
  const pending = deps.gatherLoadedDrops({ name: "cod", id: fixture.bot.registry.itemsByName.cod!.id }, { signal: caller.signal });
  const checked = assert.rejects(pending);
  await flush(); caller.abort(new Error("request cancelled")); await flush();
  assert.equal(route.stopped(), 1, "caller abort must stop a live route even before navigation settles");
  route.finish(); await checked;
  assert.equal(route.cleaned(), 1); assert.equal(fixture.listeners(), 0);
  await fixture.clock.advance(60_000); assert.equal(route.cleaned(), 1);
});
