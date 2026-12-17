/**
 * A planned drop with two valid arrivals lands where its route said (plan 2026-12-13-l6fix-long-drop Task 1).
 *
 * Held `forward` keeps about 0.2 block a tick all the way down, so a 31-block fall lands 5 to 7 blocks past the
 * landing cell. Cases (a), (b), (c), (e) run the real actuator (`MineflayerBot`) and `RouteExecutor` on a fake bot
 * with the game's own physics; (d) and (f) hand snapshots to the controller.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { STILL, facing, movementStep, routePlan } from "../../test-support/navigation.js";
import { MineflayerBot, mineflayerBotSurface } from "../mineflayer/bot.js";
import { MineflayerWorldView } from "../mineflayer/world.js";
import type { PlannedStep } from "../movements/movement.js";
import { createMovementController, type MovementSnapshot } from "./movement-controller.js";
import { ExpectedMutationLedger } from "./mutations.js";
import { OpenedPassages } from "./opened-passages.js";
import { RouteExecutor } from "./route-executor.js";

const GROUND = 62;
/** The farthest arrival's centre (x 2.5) + 0.5 - the body's half width: a body centred past it left the arrivals. */
const ARRIVALS_LIMIT_X = 2.7;

type TickRecord = { x: number; onGround: boolean; forward: boolean };

/** A stone cliff of `height` over a flat floor, a walk-walk-drop route onto it, two arrivals, a still body at x -1.5. */
async function fall(height: number, rate: number, arrivals: "near-first" | "far-first" = "near-first", secondWalk = "walk") {
  const top = GROUND + 1 + height;
  const cells: Record<string, string> = {};
  for (let y = GROUND + 1; y < top; y++) for (const x of [-3, -2, -1, 0]) for (const z of [-1, 0, 1]) cells[`${x},${y},${z}`] = "stone";
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({ clock, simulatePhysics: true, position: new Vec3(-1.5, top, 0.5), groundY: GROUND, cells,
    server: { ticksPerSecond: rate, startAge: 0 } });
  const world = new MineflayerWorldView(harness.bot);
  const actuator = new MineflayerBot(mineflayerBotSurface(harness.bot), world);
  const near = { x: 1, y: GROUND + 1, z: 0 };
  const far = { x: 2, y: GROUND + 1, z: 0 };
  const steps: PlannedStep[] = [
    movementStep("walk", { x: -2, y: top, z: 0 }, { x: -1, y: top, z: 0 }),
    movementStep(secondWalk as "walk" | "sprint", { x: -1, y: top, z: 0 }, { x: 0, y: top, z: 0 }),
    movementStep("drop", { x: 0, y: top, z: 0 }, near, { validArrivals: arrivals === "near-first" ? [near, far] : [far, near], expectedTicks: 60 }),
    // A drop that ends the route runs `end: "settled"` and brakes at the edge; in a live route a step follows it.
    // Two long enough that the route is still running when the body lands: a continuous drop hands over in the air.
    movementStep("walk", near, far),
    movementStep("walk", far, { x: 3, y: GROUND + 1, z: 0 }),
    movementStep("walk", { x: 3, y: GROUND + 1, z: 0 }, { x: 4, y: GROUND + 1, z: 0 }),
  ];
  const records: TickRecord[] = [];
  harness.bot.on("physicsTick", () => {
    records.push({ x: harness.bot.entity.position.x, onGround: harness.bot.entity.onGround, forward: harness.bot.controlState.forward });
  });
  using _timers = clock.install();
  const executor = new RouteExecutor({ context: { world, bot: actuator, signal: new AbortController().signal, ledger: new ExpectedMutationLedger(), runId: "drop-landing" },
    passages: new OpenedPassages(world, "overworld"), allowDoors: true, plan: routePlan(steps), stepStarted() {}, phase() {}, effectConfirmed() {},
    stepCompleted: () => "continue" });
  const result = await clock.settle(executor.execute(), 30_000);
  world.close();
  // The first tick of the run is airborne before the fake sets `onGround`: the drop starts at the cell's far edge.
  const airborne = records.findIndex((r) => !r.onGround && r.x > 1);
  const landed = airborne < 0 ? -1 : records.findIndex((r, i) => i > airborne && r.onGround);
  return { result, records, airborne: records.slice(airborne, landed), landingX: records[landed]?.x };
}

/** The next action after the landing: the body, released or not, walked the three steps on and the route ended at its last cell. */
function assertWalkedOn(result: Awaited<ReturnType<typeof fall>>["result"]) {
  assert.equal(result.kind, "exhausted", "the route ended without a failure");
  if (result.kind === "exhausted") assert.equal(result.arrival.x, 4, "at the last cell of the walks after the drop");
}

for (const rate of [20, 10]) {
  for (const [name, height, arrivals] of [
    ["a 31-block drop lands inside its landing cell", 31, "near-first"],
    ["a 49-block drop lands inside its landing cell", 49, "near-first"],
    ["the arrivals listed far cell first make no difference (e)", 31, "far-first"],
  ] as const) {
    test(`${name} at ${rate} tps`, async () => {
      const run = await fall(height, rate, arrivals);
      assert.ok(run.landingX !== undefined, "the body landed");
      assert.ok(run.landingX >= 1 && run.landingX < 2, `landed at x ${run.landingX}`);
      assertWalkedOn(run.result);
    });
  }

  // Only the 2-block drops can show a wrong latch: a 1-block drop has arrived as soon as the feet leave the takeoff height (**unverified**),
  // so a watch that latches on every air tick passes its forward check too. The 1-block cases keep the landing check only.
  for (const height of [1, 2]) {
    for (const secondWalk of ["walk", "sprint"]) {
      const holds = height === 2 ? "holds forward in the air and " : "";
      test(`a ${height}-block drop after a ${secondWalk} ${holds}lands inside the arrivals at ${rate} tps`, async () => {
        const run = await fall(height, rate, "near-first", secondWalk);
        assert.ok(run.airborne.length > 0, "the body left the edge");
        if (height === 2) assert.deepEqual(run.airborne.filter((r) => !r.forward), [], "forward held on every airborne record");
        assert.ok(run.landingX !== undefined && run.landingX < ARRIVALS_LIMIT_X, `landed at x ${run.landingX}`);
        assertWalkedOn(run.result);
      });
    }
  }
}

/** A drop of 37 blocks onto two arrivals one cell apart, run along +x from cell 0 (centre x 0.5); the limit is projected 2.2. */
const LONG: PlannedStep = movementStep("drop", { x: 0, y: 100, z: 0 }, { x: 1, y: 63, z: 0 }, {
  validArrivals: [{ x: 1, y: 63, z: 0 }, { x: 2, y: 63, z: 0 }], expectedTicks: 60 });

function flight(x: number, y: number, vx: number, vy: number, fields: Partial<MovementSnapshot> = {}): MovementSnapshot {
  return { position: { x, y, z: 0.5 }, velocity: { x: vx, y: vy, z: 0 }, onGround: false, isInWater: false, climbing: false, yaw: facing(1, 0), ...fields };
}

function forwardOf(tick: ReturnType<ReturnType<typeof createMovementController>["advance"]>): boolean {
  assert.equal(tick.kind, "running");
  return tick.kind === "running" && tick.controls.forward;
}

test("a drop leaving a climbable asks the forecast only once it is off the climbable (d)", () => {
  const start: MovementSnapshot = { ...flight(0.5, 100, 0, 0), onGround: true, velocity: STILL };
  const controller = createMovementController(LONG, start, { end: "continuous" }, 0.6);
  assert.equal(forwardOf(controller.advance(flight(1.4, 90, 0.05, -0.4))), true, "first air tick: nothing asked");
  // Climbing with a fast move: its forecast is far past the limit, but a climbable's own handling owns the body.
  const climbing = controller.advance(flight(2, 85, 0.3, -0.15, { climbing: true }));
  assert.equal(climbing.kind, "running");
  assert.equal(forwardOf(controller.advance(flight(2, 66, 0, -0.5))), true, "off the climbable 3 blocks up, the forecast is inside");
});

test("a drop handed over still above its takeoff cell holds forward until the body is past the edge (f)", () => {
  const start = flight(0.2, 100.6, 0.2, -0.1);
  const controller = createMovementController(LONG, start, { end: "continuous" }, 0.6);
  assert.equal(forwardOf(controller.advance(flight(0.3, 100.6, 0.2, -0.1))), true);
  assert.equal(forwardOf(controller.advance(flight(0.5, 100.2, 0.2, -0.3))), true);
  // Past the edge (0.9 along the run) but 0.3 above the takeoff height: the forecast is far past the limit, yet no latch.
  // A latch would recentre a body 0.4 past the landing centre by strafing back, so forward would drop.
  assert.equal(forwardOf(controller.advance(flight(1.4, 100.3, 0.2, -0.2))), true, "above the takeoff height");
  // Below the takeoff height but 0.2 along the run: not yet over the edge (0.8), whatever the forecast says. The move is 0.4:
  // the recentring that a latch would start coasts it onto the landing centre and releases forward, so a latch shows.
  assert.equal(forwardOf(controller.advance(flight(0.7, 99.7, 0.4, -0.5))), true, "short of the edge");
});

test("a body past the edge whose forward-held landing leaves the arrivals is steered back, and stays steered", () => {
  const controller = createMovementController(LONG, flight(1.4, 99, 0.2, -0.5), { end: "continuous" }, 0.6);
  assert.equal(forwardOf(controller.advance(flight(1.6, 98.4, 0.2, -0.6))), true, "first air tick: nothing asked");
  assert.equal(forwardOf(controller.advance(flight(1.8, 97.7, 0.2, -0.7))), false, "forecast past the arrivals' limit: released");
  assert.equal(forwardOf(controller.advance(flight(1.9, 96.9, 0.08, -0.8))), false, "stays released while falling");
});
