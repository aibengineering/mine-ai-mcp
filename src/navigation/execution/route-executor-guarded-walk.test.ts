/** Supported walks through the real route executor and Mineflayer actuator on the shared fake. */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, flush, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { flatWorld, movementStep, routePlan, stepUpStep } from "../../test-support/navigation.js";
import { watch } from "../../test-support/pending.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import type { PlannedStep } from "../movements/movement.js";
import { LANDING_WALL_MS } from "../orchestration/landing-wait.js";
import { ExpectedMutationLedger } from "./mutations.js";
import { NO_TICK_CANCEL_MS } from "./no-tick-cancel.js";
import { OpenedPassages } from "./opened-passages.js";
import { RouteExecutor } from "./route-executor.js";

const outsideArc = "The proposed heading leaves the shield arc.";
const lostProtection = "The shield is no longer raised.";
const east = -Math.PI / 2;
const from = { x: 0, y: 63, z: 0 };
const to = { x: 2, y: 63, z: 0 };
const walk = movementStep("walk", from, to, { id: "east" });
const checkArc = (yaw: number) => Math.abs(yaw - east) < 0.1 ? null : outsideArc;

/** Observe writes at the actuator boundary while the fake handles forced look and control state. */
function guardedWalk(ticksPerSecond = 20) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, server: { ticksPerSecond }, position: new Vec3(0.5, 63, 0.5) });
  const { bot } = harness;
  bot.entity.onGround = true;
  const world = flatWorld();
  const surface = mineflayerBotSurface(bot);
  const writes: string[] = [];
  const port = {
    ...surface,
    lookAt: (...args: Parameters<typeof surface.lookAt>) => {
      writes.push("prepare look");
      return surface.lookAt(...args);
    },
    look: (yaw: number, pitch: number, force?: boolean) => {
      writes.push("steering look");
      return surface.look!(yaw, pitch, force);
    },
    setControlState: (...args: Parameters<typeof surface.setControlState>) => {
      if (args[1]) writes.push(args[0]);
      surface.setControlState(...args);
    },
  };
  const actuator = new MineflayerBot(port, world);
  const startEffect = actuator.startEffect.bind(actuator);
  actuator.startEffect = (...args) => {
    writes.push(args[0].kind);
    return startEffect(...args);
  };
  const left = listenersAddedSince(bot);
  const start = (step: PlannedStep, supportedWalkGuard?: (yaw: number) => string | null) => {
    const control = new AbortController();
    const ledger = new ExpectedMutationLedger();
    const guarded = { supportedWalkGuard };
    const executor = new RouteExecutor({
      context: { world, bot: actuator, signal: control.signal, ledger, runId: "walk" },
      passages: new OpenedPassages(world, actuator.observe().dimension),
      allowDoors: true,
      plan: routePlan([step]),
      stepStarted() {},
      phase() {},
      effectConfirmed() {},
      stepCompleted: () => "continue",
      ...guarded,
    });
    return { completion: executor.execute(), control, executor, ledger };
  };
  const tick = (x: number, z = 0.5, onGround = true) => {
    bot.entity.onGround = onGround;
    bot.entity.position.set(x, onGround ? 63 : 63.4, z);
    return clock.advance(50);
  };
  const assertReleased = () => {
    assert.equal(left("physicsTick"), 0);
    assert.equal(actuator.ownedControlCount, 0);
    assert.equal(clock.pendingGlobalTimers(), 0);
  };
  return { ...harness, world, port, writes, start, tick, assertReleased };
}

/** Start a new owner from the released stance and advance beyond the old route's deadline. */
async function completeOrdinaryWalk(run: ReturnType<typeof guardedWalk>) {
  run.bot.physicsEnabled = true;
  await run.tick(0.5);
  const next = run.start(walk);
  await flush();
  await run.tick(2.5);
  await run.tick(2.5);
  assert.equal((await next.completion).kind, "exhausted");
  await run.clock.advance(LANDING_WALL_MS);
  run.assertReleased();
}

test("a supported walk outside the arc stops before the preparation look or the initial controls", async () => {
  const run = guardedWalk();
  using _clock = run.clock.install();
  run.bot.entity.yaw = 0;
  const southArc = (yaw: number) => yaw === 0 ? null : outsideArc;
  const rejected = run.start(walk, southArc);
  await flush();
  assert.deepEqual(run.writes, [], "an outside-arc movement must not send its preparation look");
  assert.deepEqual(await rejected.completion, { kind: "refused", observation: outsideArc });
  run.assertReleased();
});

test("a supported walk checks the held heading when preparation has no look to send", async () => {
  const run = guardedWalk();
  using _clock = run.clock.install();
  run.bot.entity.position.x = 0.75;
  const close = movementStep("walk", from, { ...from, x: 1 }, { id: "close", target: { x: 0.75, y: 63, z: 0.5 } });
  run.bot.entity.yaw = 0;
  const execution = run.start(close, checkArc);
  await flush();
  assert.deepEqual(run.writes, [], "a zero-length look must not bypass protection before forward");
  assert.deepEqual(await execution.completion, { kind: "refused", observation: outsideArc });
  run.assertReleased();
});

test("losing protection after the preparation look stops before initial forward controls", async () => {
  const run = guardedWalk();
  using _clock = run.clock.install();
  let raised = true;
  const lookAt = run.port.lookAt;
  run.port.lookAt = async (...args) => {
    await lookAt(...args);
    raised = false;
  };
  const execution = run.start(walk, () => raised ? null : lostProtection);
  await flush();
  assert.deepEqual(run.writes, ["prepare look"], "no initial forward may follow loss of protection");
  assert.deepEqual(await execution.completion, { kind: "refused", observation: lostProtection });
  run.assertReleased();
});

test("live drift during a supported walk is checked against the actual steering target", async () => {
  const run = guardedWalk();
  using _clock = run.clock.install();
  const execution = run.start(walk, checkArc);
  await flush();
  assert.deepEqual(run.writes, ["prepare look", "forward"]);
  run.writes.length = 0;
  await run.tick(0.7, 0.82);
  assert.deepEqual(run.writes, [], "drift outside the arc must stop before the tick's steering look");
  assert.deepEqual(await execution.completion, { kind: "refused", observation: outsideArc });
  run.assertReleased();
});

const dig: PlannedStep = {
  ...walk,
  operations: [
    { kind: "break", position: { ...from, x: 1 }, expectedStateId: 1, toolType: null, brings: [] },
    ...walk.operations,
  ],
};

for (const [name, step] of [["step-up", stepUpStep("up", 0, 1)], ["dig", dig], ["occupied door", walk]] as const) {
  test(`a guarded walk issues no command for a ${name}`, async () => {
    const run = guardedWalk();
    using _clock = run.clock.install();
    if (name === "occupied door")
      run.world.load(from, { stateId: 2, traits: { activationGroup: "door", openable: true, open: false } });
    const execution = run.start(step, () => null);
    await flush();
    assert.deepEqual(run.writes, [], `no commands may be issued for ${name}`);
    assert.equal((await execution.completion).kind, "refused");
    assert.equal(execution.ledger.activeCount, 0);
    run.assertReleased();
  });
}

test("an aligned supported walk reaches its planned cell without sprinting", async () => {
  const run = guardedWalk();
  using _clock = run.clock.install();
  const execution = run.start(walk, checkArc);
  await flush();
  await run.tick(1);
  await run.tick(2.5);
  await run.tick(2.5);
  assert.deepEqual(await execution.completion, { kind: "exhausted", arrival: to, reason: "segment_continuation" });
  assert.ok(run.writes.includes("steering look"));
  assert.ok(!run.writes.includes("sprint"));
  run.assertReleased();
});

for (const ticksPerSecond of [20, 10]) {
  for (const stop of ["land", "silence", "stall"] as const) {
    test(`a knocked-back guarded walk settles after ${stop} at ${ticksPerSecond} tps`, async () => {
      const run = guardedWalk(ticksPerSecond);
      using _clock = run.clock.install();
      const execution = run.start(walk, checkArc);
      const pending = watch(execution.completion);
      let settlements = 0;
      void execution.completion.then(() => { settlements++; });
      await flush();
      run.writes.length = 0;
      await run.tick(0.7, 0.5, false);
      assert.deepEqual(run.writes, [], "an airborne impulse must not continue the guarded steering");
      assert.equal(run.bot.getControlState("forward"), false);
      assert.equal(pending.over, false, "an airborne impulse must still land or hit the silence backstop");
      if (stop === "land") {
        await run.tick(0.5);
      } else if (stop === "silence") {
        run.bot.physicsEnabled = false;
        run.server.stop();
        const age = run.server.gameTime;
        await run.clock.advance(NO_TICK_CANCEL_MS - 1);
        assert.equal(pending.over, false);
        await run.clock.advance(1);
        assert.equal(run.server.gameTime, age);
      } else {
        await run.clock.advance(LANDING_WALL_MS - 1);
        assert.equal(pending.over, false);
        await run.clock.advance(1);
        assert.equal(pending.over, true, "ticking physics must not retain the body past the landing backstop");
      }
      assert.equal((await execution.completion).kind, "refused");
      run.assertReleased();
      await completeOrdinaryWalk(run);
      assert.equal(settlements, 1);
    });
  }
}

for (const stop of ["abort", "invalidate", "death/takeover"] as const) {
  /** Report a stop at the same control boundary at which the route receives it in production. */
  const cancel = ({ control, executor }: ReturnType<ReturnType<typeof guardedWalk>["start"]>) => {
    if (stop === "invalidate") executor.invalidate();
    else {
      control.abort(stop);
      if (stop === "death/takeover") executor.terminate();
    }
  };
  const outcome = stop === "invalidate" ? "invalidated" : "cancelled";

  test(`${stop} settles guarded preparation before a late look completion`, async () => {
    const run = guardedWalk();
    using _clock = run.clock.install();
    let finishLook!: () => void;
    const gate = new Promise<void>((resolve) => { finishLook = resolve; });
    const lookAt = run.port.lookAt;
    run.port.lookAt = async (...args) => {
      await lookAt(...args);
      await gate;
    };
    const execution = run.start(walk, checkArc);
    const pending = watch(execution.completion);
    try {
      await flush();
      assert.deepEqual(run.writes, ["prepare look"]);
      cancel(execution);
      await flush();
      assert.equal(pending.over, true, "owned preparation must stop while the look acknowledgment is pending");
      assert.equal((await execution.completion).kind, outcome);
      run.assertReleased();
    } finally {
      finishLook();
      await flush();
    }
    assert.deepEqual(run.writes, ["prepare look"], "late preparation must not enable forward");
    await completeOrdinaryWalk(run);
  });

  test(`${stop} during a steering decision wins over the guarded refusal`, async () => {
    const run = guardedWalk();
    using _clock = run.clock.install();
    let decideStop = false;
    const execution = run.start(walk, () => {
      if (!decideStop) return null;
      cancel(execution);
      return lostProtection;
    });
    await flush();
    assert.deepEqual(run.writes, ["prepare look", "forward"]);
    run.writes.length = 0;
    decideStop = true;
    await run.tick(0.7);
    assert.deepEqual(run.writes, [], "a decision after the owner's stop must not steer");
    assert.equal((await execution.completion).kind, outcome);
    run.assertReleased();
    await completeOrdinaryWalk(run);
  });
}
