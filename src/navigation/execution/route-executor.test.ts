/**
 * The route executor: one plan, its steps, their effects, and how it hands the
 * body from one movement to the next or gives it back on cancellation.
 *
 * Every test constructs a `RouteExecutor`. The Mineflayer actuator the
 * executor drives in production has its own tests in `../mineflayer/bot.test.ts`;
 * shared physics here exercises the executor's preparation and ownership races.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  FakeNavigationBot,
  STILL,
  flatWorld,
  gapStep,
  movementStep,
  observation,
  routePlan,
  stepUpStep,
} from "../../test-support/navigation.js";
import { watch } from "../../test-support/pending.js";
import type { MovementPreparation } from "../bot.js";
import type { PlannedStep } from "../movements/movement.js";
import type { NavigationObservation, Position3 } from "../world/world.js";
import {
  createMovementController,
  type MovementControlIntent,
  type MovementExecution,
  type MovementSnapshot,
} from "./movement-controller.js";
import { monotonicNow } from "../../utils/monotonic-clock.js";
import { ExpectedMutationLedger } from "./mutations.js";
import { OpenedPassages } from "./opened-passages.js";
import { RouteExecutor, type RouteExecutionRequest } from "./route-executor.js";
import { createFakeBot, createFakeClock, flush } from "../../test-support/fake-bot/index.js";
import { NO_TICK_CANCEL_MS } from "./no-tick-cancel.js";
import { Vec3 } from "vec3";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { MineflayerWorldView } from "../mineflayer/world.js";
import { listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { createNavigator } from "../orchestration/navigator.js";
import { exactBlockGoal } from "../goals/index.js";
import { createMovementPolicy } from "../movements/policy.js";

/** Real actuator with a deferred preparation seam; the shared fake supplies physics and server time. */
function hurtingExecutor(rate = 20) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(0.5, 63, 0.5), groundY: 56,
    cells: { "0,62,0": "stone", "-1,62,0": "stone" }, server: { ticksPerSecond: rate, startAge: 0 } });
  const world = new MineflayerWorldView(harness.bot);
  const port = mineflayerBotSurface(harness.bot);
  const actuator = new MineflayerBot(port, world);
  const added = listenersAddedSince(harness.bot);
  let live = { health: 20, criticalHealth: 8, budget: 12 as number | null, rule: { safe: 3, multiplier: 1 } };
  let onRead = () => {};
  const receipts: { blocks: number; damage: number }[] = [];
  const drop = { ...movementStep("drop", { x: 0, y: 63, z: 0 }, { x: 1, y: 57, z: 0 }), hurtingDrop: { blocks: 6, damage: 3 } };
  const control = new AbortController();
  const start = (steps: PlannedStep[] = [drop], passages = new OpenedPassages(world, "overworld")) => {
    const executor = new RouteExecutor({ context: { world, bot: actuator, signal: control.signal, ledger: new ExpectedMutationLedger(), runId: "hurting" },
      passages, allowDoors: true, plan: routePlan(steps), stepStarted() {}, phase() {}, effectConfirmed() {}, stepCompleted: () => "continue",
      hurtingDropNow: () => { onRead(); return live; }, hurtingDropLanded: receipt => receipts.push(receipt) });
    return { executor, pending: executor.execute() };
  };
  return { ...harness, world, port, actuator, added, receipts, drop, control, start,
    onRead: (read: () => void) => { onRead = read; },
    setLive: (patch: Partial<typeof live>) => { live = { ...live, ...patch }; } };
}

test("hurting takeoff rechecks admission after preparation and releases a stale or cancelled step", async () => {
  for (const change of ["before", "health", "null", "safe", "multiplier", "critical", "cancel", "admission_cancel", "terminate", "stall"] as const) for (const rate of [20, 10]) {
    const f = hurtingExecutor(rate);
    using _timers = f.clock.install();
    let looked!: () => void;
    const looking = new Promise<void>(resolve => { looked = resolve; });
    let release!: () => void;
    const look = f.port.lookAt;
    f.port.lookAt = async () => { looked(); await new Promise<void>(resolve => { release = resolve; }); };
    if (change === "before") f.setLive({ health: 9, budget: 1 });
    const run = f.start();
    if (change !== "before") await looking;
    assert.equal(f.actuator.ownedControlCount, 0, "preparation keeps neutral controls");
    if (change === "health") f.setLive({ health: 9, budget: 1 });
    if (change === "null") f.setLive({ health: 8, budget: null });
    if (change === "safe") f.setLive({ rule: { safe: -10, multiplier: 1 } });
    if (change === "multiplier") f.setLive({ rule: { safe: 3, multiplier: 4 } });
    if (change === "critical") f.setLive({ criticalHealth: 18, budget: 2 });
    if (change === "cancel") f.control.abort("cancel during look");
    if (change === "admission_cancel") f.onRead(() => { f.control.abort("cancel during admission"); f.setLive({ budget: null }); });
    if (change === "terminate") { run.executor.terminate(); f.bot.setControlState("sneak", true); }
    const age = f.bot.time.age;
    if (change === "stall") f.server.stop();
    else if (change !== "before" && change !== "cancel" && change !== "terminate") release();
    const result = await f.clock.settle(run.pending, 21_000).catch(cause => { throw new Error(`${change}/${rate}`, { cause }); });
    assert.equal(result.kind, change === "cancel" || change === "admission_cancel" ? "cancelled" : change === "terminate" ? "invalidated" : "failed");
    if (result.kind === "failed") assert.equal(result.failure.kind, "precondition_changed");
    assert.deepEqual(f.receipts, []);
    assert.equal(f.bot.entity.position.y, 63);
    if (change === "stall") assert.equal(f.bot.time.age, age);
    release?.();
    f.port.lookAt = look;
    f.server.resume();
    await f.clock.advance(21_000);
    assert.ok(f.bot.time.age - age >= rate * 20);
    assert.equal(f.added("physicsTick"), 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
    assert.equal(f.bot.controlState.sneak, change === "terminate");
    f.bot.setControlState("sneak", false); // The reflex releases its own key before the successor takes ownership.
    const next = createNavigator({ world: f.world, bot: f.actuator }).startRun({
      goal: exactBlockGoal({ x: -1, y: 63, z: 0 }), policy: createMovementPolicy() });
    assert.equal(next.kind, "started");
    if (next.kind === "started") assert.equal((await f.clock.settle(next.handle.outcome, 10_000)).kind, "completed");
    assert.equal(f.added("physicsTick"), 0);
    f.world.close();
  }
});

test("the walk before a hurting drop settles before pending preparation can reprice admission", async () => {
  const f = hurtingExecutor();
  using _timers = f.clock.install();
  f.bot.entity.position.x = -0.5;
  const look = f.port.lookAt;
  let release!: () => void;
  let looked!: () => void;
  const looking = new Promise<void>(resolve => { looked = resolve; });
  f.port.lookAt = async (target, force) => {
    if (target.y >= 63) return look(target, force);
    looked(); await new Promise<void>(resolve => { release = resolve; });
  };
  const run = f.start([movementStep("walk", { x: -1, y: 63, z: 0 }, f.drop.from), f.drop]);
  await f.clock.settle(looking, 10_000);
  assert.equal(f.actuator.ownedControlCount, 0);
  assert.ok(Math.abs(f.bot.entity.velocity.x) <= 0.03);
  f.setLive({ health: 9, budget: 1 });
  release();
  const result = await f.clock.settle(run.pending, 10_000);
  assert.equal(result.kind, "failed");
  if (result.kind === "failed") assert.equal(result.failure.kind, "precondition_changed");
  assert.deepEqual(f.receipts, []);
  assert.equal(f.bot.entity.position.y, 63);
  await f.clock.advance(21_000);
  assert.equal(f.added("physicsTick"), 0);
  f.world.close();
});

test("hurting landing receipt survives airborne cancellation and restoration failure but never termination", async () => {
  for (const stop of ["none", "airborne", "restore", "terminate"] as const) {
    const f = hurtingExecutor();
    using _timers = f.clock.install();
    // Same admissible fall, different live attributes: the receipt must use takeoff damage, not the plan's 3.
    f.setLive({ rule: { safe: 4, multiplier: 1 } });
    const passages = new OpenedPassages(f.world, "overworld");
    const run = f.start([f.drop], passages);
    let stopped = false;
    const sample = () => {
      if (stopped || f.bot.entity.onGround || f.bot.entity.position.y >= 63) return;
      stopped = true;
      if (stop === "airborne") f.control.abort("cancel airborne");
      if (stop === "terminate") { run.executor.terminate(); f.bot.setControlState("sneak", true); }
      if (stop === "restore") { Object.defineProperty(passages, "hasOpened", { get: () => true }); passages.clearanceCell = () => { throw new Error("restoration failed"); }; }
    };
    f.bot.on("physicsTick", sample);
    const result = run.pending.catch(error => ({ kind: "restoration_failed", error }));
    const outcome = await f.clock.settle(result, 10_000);
    assert.equal(outcome.kind, { none: "exhausted", airborne: "cancelled", restore: "restoration_failed", terminate: "invalidated" }[stop]);
    f.bot.off("physicsTick", sample);
    assert.deepEqual(f.receipts, stop === "terminate" ? [] : [{ blocks: 6, damage: 2 }], JSON.stringify({ stop, outcome, position: f.bot.entity.position }));
    await f.clock.advance(21_000);
    assert.equal(f.receipts.length, stop === "terminate" ? 0 : 1);
    assert.equal(f.added("physicsTick"), 0);
    assert.equal(f.actuator.ownedControlCount, 0);
    assert.equal(f.clock.pendingGlobalTimers(), 0);
    assert.equal(f.bot.controlState.sneak, stop === "terminate");
    f.bot.setControlState("sneak", false);
    const next = createNavigator({ world: f.world, bot: f.actuator }).startRun({
      goal: exactBlockGoal({ x: 2, y: 57, z: 0 }), policy: createMovementPolicy() });
    assert.equal(next.kind, "started");
    if (next.kind === "started") assert.equal((await f.clock.settle(next.handle.outcome, 10_000)).kind, "completed");
    f.world.close();
  }
});

/** Let the executor's pending microtasks and immediates run. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const walkStep = (id: string, fromX: number, toX: number) =>
  movementStep("walk", { x: fromX, y: 63, z: 0 }, { x: toX, y: 63, z: 0 }, { id, expectedTicks: 4 });

function routeExecutor(request: Omit<RouteExecutionRequest, "passages" | "effectConfirmed" | "allowDoors">): RouteExecutor {
  return new RouteExecutor({
    ...request,
    allowDoors: true,
    passages: new OpenedPassages(request.context.world, request.context.bot.observe().dimension),
    effectConfirmed: () => undefined,
  });
}

function executeSingleStep(options: {
  readonly step: PlannedStep;
  readonly world: ReturnType<typeof flatWorld>;
  readonly bot: FakeNavigationBot;
  readonly ledger?: ExpectedMutationLedger;
  readonly signal?: AbortSignal;
}) {
  return routeExecutor({
    context: {
      runId: "run",
      world: options.world,
      bot: options.bot,
      ledger: options.ledger ?? new ExpectedMutationLedger(),
      signal: options.signal ?? new AbortController().signal,
    },
    plan: routePlan([options.step]),
    stepStarted: () => undefined,
    phase: () => undefined,
    stepCompleted: () => "continue",
  }).execute();
}

/**
 * A fake bot that drives the real movement controllers, one injected physics
 * tick at a time, and counts what the executor asks of it.
 */
class TickDrivenBot extends FakeNavigationBot {
  preparations = 0;
  controls = 0;
  nextVelocity: Position3 = STILL;
  lastIntent: MovementControlIntent | null = null;
  readonly preparedVelocities: Position3[] = [];
  readonly executions: MovementExecution[] = [];
  readonly steeringTargets: Position3[] = [];
  override movementSnapshot() {
    const velocity = this.nextVelocity;
    this.nextVelocity = STILL;
    return {
      position: this.current.position,
      velocity,
      onGround: this.current.stance === "supported",
      isInWater: false,
      climbing: false,
      yaw: 0,
    };
  }
  override get ownedControlCount() {
    return this.controls;
  }
  override clearOwnedControls() {
    this.controls = 0;
  }
  override async prepareMovement(
    step: PlannedStep,
    _token: unknown,
    _signal: AbortSignal,
    execution: MovementExecution,
    snapshot: () => MovementSnapshot,
  ): Promise<MovementPreparation> {
    this.preparations += 1;
    this.executions.push(execution);
    const start = snapshot();
    this.preparedVelocities.push(start.velocity);
    return { kind: "ready", controller: createMovementController(step, start, execution, 0.6) } as const;
  }
  override applyMovementControls(intent: MovementControlIntent) {
    this.lastIntent = intent;
    this.controls = Object.values(intent).filter(Boolean).length;
  }
  override applyMovementSteering(target: Position3) {
    this.steeringTargets.push(target);
  }
  /** One physics tick with the body supported at `x`, carrying `velocity` into it. */
  tickAt(x: number, velocity: Position3 = STILL) {
    this.current = observation(x);
    this.nextVelocity = velocity;
    for (const tick of [...this.ticks]) tick();
  }
  /** One physics tick with the body thrown airborne to `(x, y)` at `velocity`, as a hit would. */
  knockback(x: number, y: number, velocity: Position3) {
    this.current = { ...observation(x, y), stance: "airborne" };
    this.nextVelocity = velocity;
    for (const tick of [...this.ticks]) tick();
  }
}

// ── Effects and their confirmation ───────────────────────────────────────────

test("support-refused route invalidates without movement-failure evidence and a safe next route completes", async () => {
  const world = flatWorld();
  const bot = new FakeNavigationBot();
  const ledger = new ExpectedMutationLedger();
  const position = { x: 1, y: 62, z: 0 };
  world.load(position, { stateId: 2 });
  bot.startEffect = () => ({
    issued: false, cancel() {},
    completion: Promise.resolve({ kind: "failed", observation: "Move onto the bank.", cause: "support" }),
  });
  const step: PlannedStep = {
    ...walkStep("unsafe-edge", 0, 1),
    operations: [{ kind: "break", position, expectedStateId: 2, toolType: null, brings: [] }],
  };
  assert.deepEqual(await executeSingleStep({ step, world, bot, ledger }), { kind: "invalidated" });
  assert.equal(ledger.activeCount, 0);
  assert.equal(ledger.receiptCount, 0);
  assert.equal(bot.ownedControlCount, 0);
  assert.equal(bot.ticks.size, 0);
  bot.prepareMovement = async (next) => ({ kind: "completed", arrival: next.to });
  assert.equal((await executeSingleStep({ step: walkStep("safe-bank", 0, -1), world, bot, ledger })).kind, "exhausted");
});

/**
 * A break followed by a move. Each row is one stance the bot may be in when
 * the world confirms the break, and whether the executor must settle the body
 * before moving on: never for a downward step, whose fall is its own.
 */
const CONFIRMATIONS = [
  { name: "a supported walk", kind: "walk", stance: "supported", airborneAfterBreak: false, stabilizes: false },
  { name: "an airborne walk", kind: "walk", stance: "airborne", airborneAfterBreak: false, stabilizes: true },
  { name: "a direct-down step", kind: "downward", stance: "supported", airborneAfterBreak: true, stabilizes: null },
] as const;

test("movement waits for the effect and its observed world confirmation, and settles the body only when a walk needs it", async () => {
  for (const row of CONFIRMATIONS) {
    const world = flatWorld();
    const ledger = new ExpectedMutationLedger();
    const position = row.kind === "downward" ? { x: 0, y: 62, z: 0 } : { x: 1, y: 63, z: 0 };
    world.load(position, { stateId: 2 });
    let stance: NavigationObservation["stance"] = row.stance;
    let stabilized = false;
    let movementStarted = false;
    let controlsReleased = false;
    let finishEffect!: () => void;
    const effectIssued = new Promise<void>((resolve) => {
      finishEffect = resolve;
    });
    const bot = new FakeNavigationBot();
    bot.observe = () => ({ ...observation(), stance });
    bot.clearOwnedControls = () => {
      controlsReleased = true;
    };
    bot.startEffect = () => {
      assert.equal(controlsReleased, true, row.name);
      if (row.airborneAfterBreak) stance = "airborne";
      return {
        issued: true,
        completion: effectIssued.then(() => ({ kind: "accepted" }) as const),
        cancel: () => undefined,
      };
    };
    bot.stabilize = async () => {
      if (row.stabilizes === null) throw new Error("downward movement must own its expected fall");
      stabilized = true;
      stance = "supported";
      return { kind: "stable" };
    };
    bot.prepareMovement = async (movement) => {
      if (row.stabilizes) assert.equal(stabilized, true, row.name);
      movementStarted = true;
      return { kind: "completed", arrival: movement.to };
    };
    const step: PlannedStep = {
      ...movementStep(row.kind, { x: 0, y: 63, z: 0 }, position),
      operations: [
        { kind: "break", position, expectedStateId: 2, toolType: null, brings: [] },
        { kind: "move", movement: row.kind, target: { x: position.x + 0.5, y: position.y, z: position.z + 0.5 } },
      ],
    };
    const execution = executeSingleStep({ step, world, bot, ledger });
    await nextTurn();
    assert.equal(movementStarted, false, `${row.name}: the move waits for the break`);

    const before = world.blockAt(position.x, position.y, position.z);
    world.load(position, { stateId: 0 });
    ledger.classify(
      { position, before, after: world.blockAt(position.x, position.y, position.z), worldRevision: world.revision },
      new Set(),
      monotonicNow(),
    );
    finishEffect();
    assert.equal((await execution).kind, "exhausted", row.name);
    assert.equal(movementStarted, true, row.name);
    assert.equal(stabilized, row.stabilizes === true, row.name);
  }
});

test("a replanned step enters its owned open doorway before restoration", async () => {
  const world = flatWorld();
  const position = { x: 1, y: 63, z: 0 };
  const traits = { activationGroup: "birch_door", openable: true };
  world.load(position, { stateId: 2, traits: { ...traits, open: false } });
  const passages = new OpenedPassages(world, "overworld");
  passages.remember(passages.closedAt(position));
  world.load(position, { stateId: 3, traits: { ...traits, open: true } });
  const step: PlannedStep = {
    ...walkStep("replanned-door-entry", 0, 1),
    preconditions: [
      {
        position,
        expected: {
          description: "open door state 3",
          matches: (block) => block.kind === "loaded" && block.stateId === 3,
        },
      },
    ],
  };
  const bot = new FakeNavigationBot();
  const result = await new RouteExecutor({
    context: {
      runId: "replan",
      world,
      bot,
      ledger: new ExpectedMutationLedger(),
      signal: new AbortController().signal,
    },
    passages,
    allowDoors: true,
    plan: routePlan([step], { id: "replanned" }),
    stepStarted: () => undefined,
    phase: () => undefined,
    effectConfirmed: () => undefined,
    stepCompleted: () => "continue",
  }).execute();
  assert.equal(result.kind, "exhausted");
  assert.equal(bot.observe().position.x, 1.5);
});

/** Walks one step out of a closed two-block door the body stands in; the fake bot toggles the door when activated. */
async function leaveClosedDoorway(allowDoors: boolean) {
  const world = flatWorld();
  const ledger = new ExpectedMutationLedger();
  const lower = { x: 0, y: 63, z: 0 };
  const upper = { x: 0, y: 64, z: 0 };
  const setDoor = (open: boolean) => {
    for (const position of [lower, upper]) {
      const before = world.blockAt(position.x, position.y, position.z);
      world.load(position, {
        stateId: open ? 3 : 2,
        traits: { activationGroup: "oak_door", openable: true, open, upperHalf: position === upper },
      });
      ledger.classify(
        { position, before, after: world.blockAt(position.x, position.y, position.z), worldRevision: world.revision },
        new Set(),
        monotonicNow(),
      );
    }
  };
  setDoor(false);
  const doorOpen = () => {
    const block = world.blockAt(lower.x, lower.y, lower.z);
    return block.kind === "loaded" && block.traits.open;
  };
  const order: string[] = [];
  const bot = new FakeNavigationBot();
  bot.startEffect = (operation) => {
    const open = !doorOpen();
    order.push(`${operation.kind} ${open ? "open" : "close"}`);
    return {
      issued: true,
      completion: Promise.resolve().then(() => {
        setDoor(open);
        return { kind: "accepted" } as const;
      }),
      cancel: () => undefined,
    };
  };
  const walk = bot.prepareMovement.bind(bot);
  bot.prepareMovement = async (step, ...rest) => {
    order.push("move");
    return walk(step, ...rest);
  };
  const passages = new OpenedPassages(world, "overworld");
  const result = await new RouteExecutor({
    context: { runId: "doorway", world, bot, ledger, signal: new AbortController().signal },
    passages,
    allowDoors,
    plan: routePlan([walkStep("out-of-doorway", 0, 1)]),
    stepStarted: () => undefined,
    phase: () => undefined,
    effectConfirmed: () => undefined,
    stepCompleted: () => "continue",
  }).execute();
  return { result, order, open: doorOpen(), pending: passages.pending(bot.observe()) };
}

test("a step out of a closed doorway the body stands in opens it first and closes it behind; never without doors allowed", async () => {
  const allowed = await leaveClosedDoorway(true);
  assert.equal(allowed.result.kind, "exhausted");
  assert.deepEqual(allowed.order, ["activate open", "move", "activate close"]);
  assert.equal(allowed.open, false);
  assert.deepEqual(allowed.pending, []);
  const refused = await leaveClosedDoorway(false);
  assert.deepEqual(refused.order, ["move"]);
  assert.deepEqual(refused.pending, []);
});

test("route cancellation waits for an active physical effect to settle", async () => {
  let settleEffect!: () => void;
  let cancelCalled = false;
  const completion = new Promise<{ readonly kind: "failed"; readonly observation: string }>((resolve) => {
    settleEffect = () => resolve({ kind: "failed", observation: "Digging aborted" });
  });
  const bot = new FakeNavigationBot();
  bot.startEffect = () => ({
    issued: true,
    completion,
    cancel: () => {
      cancelCalled = true;
    },
  });
  const controller = new AbortController();
  const step: PlannedStep = {
    ...walkStep("cancelled-break", 0, 1),
    operations: [
      { kind: "break", position: { x: 1, y: 63, z: 0 }, expectedStateId: 1, toolType: null, brings: [] },
      { kind: "move", movement: "walk", target: { x: 1.5, y: 63, z: 0.5 } },
    ],
  };
  const execution = executeSingleStep({ step, world: flatWorld(), bot, signal: controller.signal });
  await nextTurn();

  controller.abort();
  await nextTurn();
  assert.equal(cancelCalled, true);

  const routeSettled = watch(execution);
  await nextTurn();
  assert.equal(routeSettled.over, false);

  settleEffect();
  assert.equal((await execution).kind, "cancelled");
});

// ── Ticks, handoffs, and steering ────────────────────────────────────────────

test("one physics-tick subscription advances a complete movement-only route", async () => {
  const bot = new TickDrivenBot();
  const steps = [walkStep("first", 0, 1), walkStep("second", 1, 2)];
  const result = routeExecutor({
    context: {
      runId: "run",
      world: flatWorld(),
      bot,
      ledger: new ExpectedMutationLedger(),
      signal: new AbortController().signal,
    },
    plan: routePlan(steps, { id: "continuous-route", totalCost: 8 }),
    stepStarted: () => undefined,
    phase: () => undefined,
    stepCompleted: () => "continue",
  }).execute();
  await nextTurn();
  bot.tickAt(1);
  while (bot.preparations < 2) await nextTurn();
  bot.tickAt(2);
  bot.tickAt(2);
  assert.equal((await result).kind, "exhausted");
  assert.equal(bot.ticks.size, 0);
  assert.equal(bot.ownedControlCount, 0);
  assert.deepEqual(bot.executions, [{ end: "continuous" }, { end: "settled" }]);
});

test("a mixed-kind continuous handoff reuses the route tick's velocity snapshot", async () => {
  const bot = new TickDrivenBot();
  const controller = new AbortController();
  const approach = walkStep("approach", 0, 1);
  const next = stepUpStep("next", 1, 2);
  const result = routeExecutor({
    context: { runId: "run", world: flatWorld(), bot, ledger: new ExpectedMutationLedger(), signal: controller.signal },
    plan: routePlan([approach, next], { id: "snapshot-handoff", totalCost: 16 }),
    stepStarted: () => undefined,
    phase: () => undefined,
    stepCompleted: () => "continue",
  }).execute();
  await nextTurn();

  bot.tickAt(1.1, { x: 0.3, y: 0, z: 0 });
  while (bot.preparations < 2) await nextTurn();

  assert.deepEqual(bot.preparedVelocities, [STILL, { x: 0.3, y: 0, z: 0 }]);
  controller.abort();
  bot.tickAt(1.1);
  assert.equal((await result).kind, "cancelled");
});

test("a failed continuous handoff clears the controls it inherited", async () => {
  class FailedHandoffBot extends TickDrivenBot {
    inheritedControlsAtFailure = 0;
    override async prepareMovement(
      step: PlannedStep,
      token: unknown,
      signal: AbortSignal,
      execution: MovementExecution,
      snapshot: () => MovementSnapshot,
    ) {
      if (this.preparations === 1) {
        this.preparations += 1;
        this.executions.push(execution);
        this.inheritedControlsAtFailure = this.controls;
        return { kind: "failed", observation: "The next controller could not be prepared." } as const;
      }
      return super.prepareMovement(step, token, signal, execution, snapshot);
    }
  }
  const bot = new FailedHandoffBot();
  const result = routeExecutor({
    context: {
      runId: "run",
      world: flatWorld(),
      bot,
      ledger: new ExpectedMutationLedger(),
      signal: new AbortController().signal,
    },
    plan: routePlan([walkStep("first", 0, 1), walkStep("second", 1, 2)], { id: "failed-handoff", totalCost: 8 }),
    stepStarted: () => undefined,
    phase: () => undefined,
    stepCompleted: () => "continue",
  }).execute();
  await nextTurn();
  bot.tickAt(1);

  assert.equal((await result).kind, "failed");
  assert.equal(bot.inheritedControlsAtFailure > 0, true);
  assert.equal(bot.ownedControlCount, 0);
});

test("the route applies a gap controller's per-tick landing steering", async () => {
  const bot = new TickDrivenBot();
  const cancellation = new AbortController();
  const result = routeExecutor({
    context: {
      runId: "run",
      world: flatWorld(),
      bot,
      ledger: new ExpectedMutationLedger(),
      signal: cancellation.signal,
    },
    plan: routePlan([gapStep("parkour", 3, 1)], { id: "steered-gap", totalCost: 20 }),
    stepStarted: () => undefined,
    phase: () => undefined,
    stepCompleted: () => "continue",
  }).execute();
  await nextTurn();

  bot.tickAt(0.3, { x: 0.1, y: 0, z: 0 });

  assert.deepEqual(bot.steeringTargets, [{ x: 3.5, y: 64, z: 0.5 }]);
  cancellation.abort();
  bot.tickAt(0.3);
  assert.equal((await result).kind, "cancelled");
});

// ── Giving the body back ─────────────────────────────────────────────────────

test("route invalidation interrupts movement at a cleaned physical checkpoint", async () => {
  for (const stop of ["abort", "invalidate"] as const) {
    const bot = new TickDrivenBot();
    const control = new AbortController();
    const executor = routeExecutor({
      context: { runId: "ground-stop", world: flatWorld(), bot, ledger: new ExpectedMutationLedger(), signal: control.signal },
      plan: routePlan([walkStep("grounded", 0, 3)]),
      stepStarted: () => undefined, phase: () => undefined, stepCompleted: () => "continue",
    });
    const completion = executor.execute();
    await flush();
    if (stop === "abort") { control.abort(); bot.tickAt(0); }
    else executor.invalidate();
    assert.equal((await completion).kind, stop === "abort" ? "cancelled" : "invalidated");
    assert.equal(bot.ticks.size, 0);
    assert.equal(bot.ownedControlCount, 0);
  }
});

/** Invalidation at either side of takeoff keeps the same committed hop through its safe landing. */
async function invalidatedParkour(ticksPerSecond: number, invalidateAtTick: number) {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond } });
  const bot = new TickDrivenBot();
  const world = flatWorld();
  for (const x of [1, 2, 3]) world.load({ x, y: 62, z: 0 }, { stateId: 0 });
  const executor = routeExecutor({
    context: { runId: "stale-gap", world, bot, ledger: new ExpectedMutationLedger(), signal: new AbortController().signal },
    plan: routePlan([gapStep("parkour", 4)]),
    stepStarted: () => undefined, phase: () => undefined, stepCompleted: () => "continue",
  });
  const completion = executor.execute();
  const pending = watch(completion);
  await flush();
  let ticks = 0;
  const detach = harness.server.onTick(() => {
    ticks += 1;
    if (ticks === 1) bot.tickAt(0.45, { x: 0.3, y: 0, z: 0 });
    else if (ticks === 2) bot.knockback(1, 64, { x: 0.25, y: 0.2, z: 0 });
    else if (ticks === 3) bot.knockback(2.5, 64, { x: 0.25, y: -0.2, z: 0 });
    else bot.tickAt(4);
  });
  try {
    await clock.advance(invalidateAtTick * 1_000 / ticksPerSecond);
    assert.equal(harness.server.gameTime, 24_000 + invalidateAtTick);
    executor.invalidate();
    await flush();
    assert.equal(pending.over, false, invalidateAtTick === 1
      ? "invalidation must retain the unsafe moving takeoff" : "invalidating must retain the airborne step");
    assert.ok(bot.ownedControlCount > 0, "the committed step still owns controls");
    await clock.advance((3 - invalidateAtTick) * 1_000 / ticksPerSecond);
    assert.equal(pending.over, false, "later airborne ticks must keep steering");
    assert.equal(bot.lastIntent?.forward, true);
    await clock.advance(1_000 / ticksPerSecond);
    assert.deepEqual(await completion, { kind: "invalidated" });
    assert.equal(harness.server.gameTime, 24_004);
    assert.equal(bot.current.position.x, 4.5);
    assert.equal(bot.current.stance, "supported");
    assert.equal(bot.ownedControlCount, 0);
    assert.equal(bot.ticks.size, 0);
  } finally { detach(); }
  const next = executeSingleStep({ step: walkStep("after-invalidated-landing", 4, 5), world, bot });
  await flush();
  bot.tickAt(5);
  assert.equal((await next).kind, "exhausted");
  assert.equal(bot.current.position.x, 5.5);
  assert.equal(bot.ticks.size, 0);
  await clock.advance(NO_TICK_CANCEL_MS * 2);
  assert.equal(bot.ownedControlCount, 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
}

/** Both stop causes expire on silence, ignore late ticks, and leave the next route free to move. */
async function silentRouteStop(ticksPerSecond: number, stop: "abort" | "invalidate") {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({ clock, server: { ticksPerSecond } });
  const bot = new TickDrivenBot();
  const control = new AbortController();
  const executor = routeExecutor({
    context: { runId: "silent-stale-gap", world: flatWorld(), bot, ledger: new ExpectedMutationLedger(), signal: control.signal },
    plan: routePlan([gapStep("parkour", 4)]),
    stepStarted: () => undefined, phase: () => undefined, stepCompleted: () => "continue",
  });
  const completion = executor.execute();
  const pending = watch(completion);
  await flush();
  bot.tickAt(0.1, { x: 0.25, y: 0, z: 0 });
  bot.knockback(1, 64, { x: 0.25, y: 0.2, z: 0 });
  assert.ok(bot.ownedControlCount > 0);
  const lateTick = [...bot.ticks];
  if (stop === "abort") control.abort();
  else executor.invalidate();
  harness.server.stop();
  await clock.advance(NO_TICK_CANCEL_MS - 1);
  assert.equal(pending.over, false, "the no-tick bound has not elapsed");
  await clock.advance(1);
  assert.deepEqual(await completion, { kind: "cancelled" });
  assert.equal(harness.server.gameTime, 24_000);
  assert.equal(bot.ownedControlCount, 0);
  assert.equal(bot.ticks.size, 0);
  bot.lastIntent = null;
  for (const tick of lateTick) tick();
  assert.equal(bot.lastIntent, null);
  const next = executeSingleStep({ step: walkStep("after-silent-stop", 0, 3), world: flatWorld(), bot });
  await flush();
  bot.tickAt(0);
  bot.tickAt(3);
  assert.equal((await next).kind, "exhausted");
  assert.equal(bot.current.position.x, 3.5);
  assert.equal(bot.ticks.size, 0);
  await clock.advance(NO_TICK_CANCEL_MS * 2);
  assert.equal(bot.ownedControlCount, 0);
  assert.equal(clock.pendingGlobalTimers(), 0);
}

for (const ticksPerSecond of [20, 10]) {
  test(`a stale airborne parkour lands before invalidation and the next route completes (${ticksPerSecond} tps)`, async () => {
    for (const invalidateAtTick of [1, 2]) await invalidatedParkour(ticksPerSecond, invalidateAtTick);
  });
  test(`an invalidated airborne step cancels when physics stops (${ticksPerSecond} tps)`, async () => {
    for (const stop of ["abort", "invalidate"] as const) await silentRouteStop(ticksPerSecond, stop);
  });
}

test("a terminal world invalidation releases a cancelled jump without another physics tick", async () => {
  const bot = new TickDrivenBot();
  const control = new AbortController();
  const executor = routeExecutor({
    context: {
      runId: "terminated-gap",
      world: flatWorld(),
      bot,
      ledger: new ExpectedMutationLedger(),
      signal: control.signal,
    },
    plan: routePlan([gapStep("parkour", 4)], { id: "gap" }),
    stepStarted: () => undefined,
    phase: () => undefined,
    stepCompleted: () => "continue",
  });
  let settled = false;
  const completion = executor.execute().then((result) => {
    settled = true;
    return result;
  });
  await nextTurn();
  bot.tickAt(0.6, { x: 0.25, y: 0, z: 0 });
  control.abort("takeover");
  await Promise.resolve();
  assert.equal(settled, false, "Committed jump must retain ownership during ordinary cancellation.");
  assert.ok(bot.ownedControlCount > 0);
  executor.terminate();
  assert.equal((await completion).kind, "cancelled");
  assert.equal(bot.ownedControlCount, 0);
  assert.equal(bot.ticks.size, 0);
});

test("a contact cancellation before the route tick still launches and lands a committed run-up", async () => {
  const bot = new TickDrivenBot();
  const controller = new AbortController();
  const world = flatWorld();
  world.load({ x: 1, y: 62, z: 0 }, { stateId: 0 });
  const execution = executeSingleStep({ step: gapStep("jump", 2), world, bot, signal: controller.signal });
  await nextTurn();
  bot.tickAt(0.4, { x: 0.2, y: 0, z: 0 });
  controller.abort("hostile in reach");
  bot.tickAt(0.61, { x: 0.21, y: 0, z: 0 });
  assert.equal(bot.lastIntent?.jump, true);
  assert.equal(bot.lastIntent?.forward, true);
  bot.knockback(1.2, 64, { x: 0.2, y: 0.1, z: 0 });
  bot.tickAt(2, { x: 0.02, y: 0, z: 0 });
  assert.equal((await execution).kind, "cancelled");
  assert.equal(bot.ownedControlCount, 0);
  assert.equal(bot.ticks.size, 0);
});

test("a cancelled step-up releases after knockback lands on another safe cell", async () => {
  const bot = new TickDrivenBot();
  const controller = new AbortController();
  const execution = executeSingleStep({
    step: stepUpStep("knocked-off-ascent", 0, 1),
    world: flatWorld(),
    bot,
    signal: controller.signal,
  });
  await nextTurn();
  controller.abort("hostile contact during ascent");
  bot.knockback(-1, 64, { x: -0.2, y: -0.2, z: 0 });
  assert.ok(bot.ownedControlCount > 0, "airborne handoff still retains steering");
  bot.tickAt(-1, { x: -0.03, y: 0, z: 0 });
  assert.equal((await execution).kind, "cancelled");
  assert.equal(bot.ownedControlCount, 0, "do not jump back toward the cancelled destination");
});

test("a cancelled landing brakes knockback before it carries the bot off its new ledge", async () => {
  const bot = new TickDrivenBot();
  const controller = new AbortController();
  const world = flatWorld();
  world.load({ x: 3, y: 62, z: 0 }, { stateId: 0 });
  const execution = executeSingleStep({
    step: stepUpStep("knocked-onto-ledge", 0, 1),
    world,
    bot,
    signal: controller.signal,
  });
  await nextTurn();
  controller.abort("hostile contact during ascent");
  bot.knockback(2.3, 64, { x: 0.3, y: -0.2, z: 0 });
  bot.tickAt(2.3, { x: 0.3, y: 0, z: 0 });
  const landingIntent = bot.lastIntent;
  // Its centre has crossed the edge, but the 0.6-wide body still rests on it.
  bot.tickAt(2.6, { x: 0.1, y: 0, z: 0 });
  const edgeIntent = bot.lastIntent;
  bot.tickAt(2.3);
  assert.equal((await execution).kind, "cancelled");
  assert.equal(landingIntent?.sneak, true, "retain the safe ledge while the knockback dissipates");
  assert.equal(landingIntent?.left, true, "crouch back toward the supporting block, strafing against the held heading");
  assert.deepEqual(bot.steeringTargets, [], "a landing correction never turns the head");
  assert.equal(landingIntent?.jump, false, "do not restart the cancelled ascent");
  assert.equal(edgeIntent?.sneak, true, "air under the centre does not mean the whole body lost support");
});
