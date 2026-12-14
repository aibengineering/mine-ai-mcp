// A body displaced after the shaft cell broke restarts the shaft in its new column (plan 2026-12-11-l5-hurt-no-food-a1
// Task 1c, D5). A skeleton arrow's knockback moves the body 0.9 block sideways onto the next stone cell after the dig
// opened the cell below; the footing reflex releases such an impulse at once (its landing is observed ground), so no knock
// is pending and the cell reads "broke". The fake runs no physics, so a scripted `dig` breaks the cell and places the
// body, as `hide.test.ts` "crossing into the dug cell while airborne" does.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { combatTestContext } from "../../test-support/combat.js";
import { createFakeBot, createFakeClock, listenersAddedSince, type FakeBot, type FakeBotOptions } from "../../test-support/fake-bot/index.js";
import { DEFAULT_COMBAT_POLICY } from "../policy/combat/contract.js";
import { hideInPlace, HIDE_DEPTH, noHideProgress, type HideProgress } from "./hide.js";
import { HORIZONTAL, knockedHide, knockWhen, leave, steering, type KnockedHide } from "./hide-knock-fixture.test.js";

type Harness = ReturnType<typeof createFakeBot>;
type DigBlock = Parameters<FakeBot["dig"]>[0];
/** What the scripted dig does with the body after the cell broke: `dig` counts from 1. */
type Push = (dig: number, harness: Harness, block: DigBlock) => void;
/** A horizontal control pressed while the hide ran: the dig it followed, the fake clock then, the body's x. */
type Press = { readonly dig: number; readonly control: string; readonly at: number; readonly x: number };
/**
 * What the fake does with a horizontal press (the fake runs no physics here): `script` is the walk back measured in
 * `e2-walk-10tps`, a press while the body is east of column 0 over the open dug cell `(0, 63, 0)` puts it in that cell, middle,
 * grounded (x 0.45 measured); `record` only records the presses and moves nothing.
 */
type Walk = "script" | "record";

/**
 * The measured push: trace `b4/trace` of `shell-stone-pick-bare` `impulse {"x":0.218,"y":0.275}`, landing x 1.695 released,
 * final x 1.3978 from x 0.5 (the body ends 0.9 block east, on the next cell, grounded).
 */
const PUSH_X = 0.9;
/** The clock a hide may take before the test calls it stuck. */
const HIDE_LIMIT_MS = 150_000;
/** One carried block is the cap: with `WALL_IN_BLOCKS` carried the ring goes up instead of the shaft. */
const CAP_ONLY = { cobblestone: 1 };
/** The scene's feet cell: stone at y 63 and below, sky above. */
const ORIGIN = new Vec3(0, 64, 0);

/** A hide on stone whose every dig breaks the cell below the body, then `push` places the body. */
function displacedScene(push: Push, options: Omit<FakeBotOptions, "clock" | "overrides"> & { readonly mockedClock?: boolean; readonly walk?: Walk } = {}) {
  const { mockedClock, walk, ...bot } = options;
  const calls = { digs: 0, firstDigEndedAt: -1, presses: [] as Press[], held: new Set<string>() };
  const holder: { harness?: Harness } = {};
  const press = (control: string, state: boolean) => {
    const { bot: self, clock } = holder.harness!;
    if (!(HORIZONTAL as readonly string[]).includes(control)) return;
    if (!state) calls.held.delete(control);
    if (!state) return;
    calls.held.add(control);
    calls.presses.push({ dig: calls.digs, control, at: clock.now(), x: self.entity.position.x });
    if (walk !== "script" || self.entity.position.x < 1 || !airAt(self, 0, 63, 0)) return;
    self.entity.position.set(0.5, 63, 0.5);
    self.entity.onGround = true;
  };
  const harness = createFakeBot({
    health: 20,
    carried: CAP_ONLY,
    ...bot,
    clock: createFakeClock({ mode: mockedClock ? "mocked" : "manual" }),
    overrides: {
      dig: async (block: DigBlock) => {
        calls.digs += 1;
        holder.harness!.world.setCell(block.position, "air");
        push(calls.digs, holder.harness!, block);
        if (calls.digs === 1) calls.firstDigEndedAt = holder.harness!.clock.now();
      },
      ...(walk ? { setControlState: press } : {}),
    },
  });
  holder.harness = harness;
  const added = listenersAddedSince(harness.bot);
  /** The hide to its end, then (T6) none of the listeners it used is left on the bot. */
  const hide = async (maximumMs?: number, progress?: HideProgress) => {
    const result = await harness.clock.settle(hideFor(harness.bot, maximumMs, progress), HIDE_LIMIT_MS);
    for (const event of ["physicsTick", "death", "entityGone"]) assert.equal(added(event), 0, `${event} listener left by the hide`);
    assert.deepEqual([...calls.held], [], "a steering control the hide pressed is still held at its end");
    return result;
  };
  return { ...harness, calls, hide };
}

function hideFor(bot: FakeBot, maximumMs: number = DEFAULT_COMBAT_POLICY.recovery_timeout_ms, progress?: HideProgress) {
  return hideInPlace(bot, {
    threatContext: { ...combatTestContext(bot), resolvedIds: new Set(), attackerIds: new Set() },
    signal: new AbortController().signal,
    recoverTo: 18,
    maximumMs,
    progress,
  });
}

/** The body ends `PUSH_X` east of the centre of the cell it was digging in (no physics runs here to centre it between digs). */
const pushedEast = (bot: FakeBot, block: DigBlock) => {
  bot.entity.position.x = block.position.x + 0.5 + PUSH_X;
};
/** The first dig pushes the body one cell east, grounded; each later dig drops it into the cell it broke. */
const pushThenDrop: Push = (dig, { bot }, block) => {
  if (dig === 1) pushedEast(bot, block);
  else bot.entity.position.y = block.position.y;
};
/** Every dig pushes the body one cell east, grounded. */
const pushEveryDig: Push = (_dig, { bot }, block) => pushedEast(bot, block);

const airAt = (bot: FakeBot, x: number, y: number, z: number) => bot.blockAt(new Vec3(x, y, z))?.name === "air";

for (const rate of [20, 10]) {
  const options = { server: { ticksPerSecond: rate } };

  // The fallback of the walk back (the body cannot get over the open cell): the restart in the column it stands in.
  test(`a body pushed onto the next cell that cannot walk back digs its shaft in that column and caps it at ${rate} tps`, async () => {
    const { bot, calls, hide } = displacedScene(pushThenDrop, options);
    const result = await hide();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.dug, 4, "the abandoned cell counts with the shaft's three");
    assert.equal(result.capped, true);
    assert.equal(result.knocks, 0);
    assert.equal(calls.digs, 4);
    assert.deepEqual(bot.entity.position.floored(), ORIGIN.offset(1, -3, 0));
    assert.equal(airAt(bot, 0, 63, 0), true, "the abandoned cell stays open beside the cap");
  });

  test(`a body displaced by every dig ends after ${HIDE_DEPTH} cells with today's failure, the walk tried at each, at ${rate} tps`, async () => {
    const { calls, hide } = displacedScene(pushEveryDig, { ...options, walk: "record" });
    const result = await hide();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /^Dug at .*, but the bot did not land below the shaft opening$/);
    assert.equal(result.dug, HIDE_DEPTH);
    assert.equal(calls.digs, HIDE_DEPTH);
    // The walk does not share the restart's `dug` bound: the third displaced cell is walked too (digs 1, 2 and 3 each pressed).
    assert.deepEqual([...new Set(calls.presses.map((press) => press.dig))], [1, 2, 3], "the walk back was tried once per displaced cell");
  });

  test(`a body displaced and walked back into the cell it dug lands there, digs two more and caps the shaft at ${rate} tps`, async () => {
    const { bot, calls, hide } = displacedScene(pushThenDrop, { ...options, walk: "script" });
    const result = await hide();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.dug, HIDE_DEPTH, "the cell the body walked back into is the shaft's first");
    assert.equal(result.capped, true);
    assert.equal(result.knocks, 0);
    assert.equal(calls.digs, HIDE_DEPTH);
    assert.deepEqual(bot.entity.position.floored(), ORIGIN.offset(0, -3, 0));
    assert.equal(bot.blockAt(new Vec3(1, 63, 0))?.name, "stone", "column 1 is never dug");
    // The body is already grounded off its column: the walk starts at the next tick, not after the 20-tick landing wait (1 000 ms).
    const gapMs = calls.presses[0]!.at - calls.firstDigEndedAt;
    assert.ok(gapMs >= 0 && gapMs <= 50, `the first press came ${gapMs} ms after the dig`);
  });

  // The record a fatal hide's receipt keeps (D4) counts the abandoned cell too: it equals the result's counts after a restart and a walk back.
  for (const [name, walk, dug] of [["restart", undefined, HIDE_DEPTH + 1], ["walk back", "script", HIDE_DEPTH]] as const) {
    test(`the progress record of a displaced hide counts every cell broken after a ${name} at ${rate} tps`, async () => {
      const { hide } = displacedScene(pushThenDrop, { ...options, walk });
      const progress = noHideProgress();
      const result = await hide(undefined, progress);
      assert.equal(result.dug, dug);
      assert.deepEqual(progress, { started: true, dug: result.dug, walled: result.walled, capped: result.capped,
        swings: result.swings, knocks: result.knocks });
    });
  }

  test(`a body displaced after a first cell it walked back into keeps today's failure on the second cell at ${rate} tps`, async () => {
    const { calls, hide } = displacedScene(pushEveryDig, { ...options, walk: "script" });
    const result = await hide();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /did not land/);
    assert.equal(result.dug, 2, "the first cell landed by the walk, the second displaced the body: no walk, no restart");
    assert.equal(calls.digs, 2);
    assert.deepEqual([...new Set(calls.presses.map((press) => press.dig))], [1], "a shaft record exists: the second cell is not walked");
  });
}

/** The first dig pushes the body east and up (it grounds on the next cell 3 ticks later); each later dig drops it into the cell it broke. */
const pushAirborneThenDrop: Push = (dig, harness, block) => {
  if (dig > 1) return pushThenDrop(dig, harness, block);
  const { bot } = harness;
  // The measured apex: y -59.4 over the floor top -60, the vertical impulse 0.275 of the trace.
  pushedEast(bot, block);
  bot.entity.position.y = 64.6;
  bot.entity.onGround = false;
  let ticks = 0;
  bot.on("physicsTick", function ground() {
    if (++ticks < 3) return;
    bot.off("physicsTick", ground);
    bot.entity.position.y = 64;
    bot.entity.onGround = true;
  });
};

// A push that leaves the body airborne: the landing wait ends at the grounding (3 physics ticks, 150 ms after the dig), then the
// walk back lands it in the dug cell; a walk that cannot move the body restarts the shaft in the column it stands in.
for (const [name, walk, dug, column] of [["walks back into the dug cell and caps the shaft there", "script", HIDE_DEPTH, 0],
  ["restarts the shaft in the new column when it cannot walk back", undefined, HIDE_DEPTH + 1, 1]] as const) {
  test(`a push that leaves the body airborne waits for the ground, then ${name}`, async () => {
    const { bot, calls, hide } = displacedScene(pushAirborneThenDrop, { walk });
    const result = await hide();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.dug, dug);
    assert.equal(calls.digs, dug);
    assert.deepEqual(bot.entity.position.floored(), ORIGIN.offset(column, -3, 0));
    if (!walk) return;
    assert.equal(result.capped, true);
    assert.equal(bot.blockAt(new Vec3(1, 63, 0))?.name, "stone", "column 1 is never dug");
    const gapMs = calls.presses[0]!.at - calls.firstDigEndedAt;
    assert.ok(gapMs >= 150 && gapMs <= 200, `the first press came ${gapMs} ms after the dig, the grounding came at 150`);
  });
}

// The adjacency bound of the walk (T10): one column away walks back, two columns away restarts where the body stands.
// The diagonal is one column (`Math.max` of the two axes).
const TWO_COLUMNS = (bot: FakeBot, block: DigBlock) => { bot.entity.position.x = block.position.x + 0.5 + 1.9; };
const DIAGONAL = (bot: FakeBot, block: DigBlock) => { bot.entity.position.set(block.position.x + 0.5 + PUSH_X, 64, block.position.z + 0.5 + PUSH_X); };
for (const [name, firstPush, presses, dug, column] of [["two columns away does not walk back: the shaft restarts where it stands", TWO_COLUMNS, false, HIDE_DEPTH + 1, 2],
  ["diagonally (one column in each axis) walks back into the dug cell", DIAGONAL, true, HIDE_DEPTH, 0]] as const) {
  test(`a body pushed ${name}`, async () => {
    const { bot, calls, hide } = displacedScene((dig, harness, block) => {
      if (dig === 1) firstPush(harness.bot, block);
      else pushThenDrop(dig, harness, block);
    }, { walk: "script" });
    const result = await hide();
    assert.equal(calls.presses.length > 0, presses, "a control is pressed exactly when the body is one column from the dug cell");
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.dug, dug);
    assert.equal(calls.digs, dug);
    assert.deepEqual(bot.entity.position.floored(), ORIGIN.offset(column, -3, 0));
  });
}

/**
 * Where the body ends after the first dig, in x, with today's failure kept: 0.5 (not moved, did not fall: also
 * `hide.test.ts` "breaking a block without falling into its cell") and 0.65. `shelterFeet` names the cell the body's box
 * rests on: past x 0.7 the box (half width 0.3) touches the next cell's ground and that cell answers (a body at x 0.85 is a
 * displaced body and restarts); at 0.65 only the dug cell lies under it.
 */
for (const x of [0.5, 0.65]) {
  test(`a body whose box stays over the dug cell (x ${x}) keeps today's failure`, async () => {
    const { calls, hide } = displacedScene((_dig, { bot: pushed }) => {
      pushed.entity.position.x = x;
    });
    const result = await hide();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /did not land/);
    assert.equal(result.dug, 1);
    assert.equal(calls.digs, 1);
  });
}

test("a body displaced after a cell landed (a shaft record exists) keeps today's failure, not a second shaft", async () => {
  const { calls, hide } = displacedScene((dig, harness, block) => {
    if (dig === 1) harness.bot.entity.position.y = block.position.y;
    else pushedEast(harness.bot, block);
  });
  const result = await hide();
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /did not land/);
  assert.equal(result.dug, 2);
  assert.equal(calls.digs, 2);
});

test("a restarted column whose first cell is too slow names no cell the bot does not stand in", async () => {
  const { hide } = displacedScene((dig, harness, block) => {
    pushThenDrop(dig, harness, block);
    // Bare hand on obsidian: the game's own dig time is far over the time the hide has left.
    if (dig === 1) harness.world.setCell(new Vec3(1, 63, 0), "obsidian");
  });
  const result = await hide();
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /^shaft cell obsidian digs in /);
  assert.doesNotMatch(result.error ?? "", /already dug/, "the abandoned cell is not one the bot stands in");
  assert.equal(result.dug, 1);
});

test("after a restart and one landed cell a too slow next cell names the one cell the bot stands in, not the abandoned one", async () => {
  const { hide } = displacedScene((dig, harness, block) => {
    pushThenDrop(dig, harness, block);
    if (dig === 1) harness.world.setCell(new Vec3(1, 62, 0), "obsidian");
  });
  const result = await hide();
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /^shaft cell obsidian digs in .*; 1 shaft cell already dug, the bot stands in them\./);
  assert.equal(result.dug, 2, "the abandoned cell counts in dug, the text names only the landed one");
});

test("with the server stopped after the push the walk back stalls and the hide ends at its own deadline", async () => {
  const { calls, clock, hide } = displacedScene((dig, harness, block) => {
    pushThenDrop(dig, harness, block);
    harness.bot.physicsEnabled = false;
  }, { mockedClock: true, walk: "record", carried: { ...CAP_ONLY, iron_pickaxe: 1 } }); // an iron pickaxe digs the cell inside the 3 s
  using _installed = clock.install();
  const started = clock.now();
  const result = await hide(3_000);
  assert.ok(calls.presses.length > 0, "the stopped server stalled the walk back, which had started");
  assert.equal(result.kind, "failed");
  assert.match(result.error ?? "", /The shelter was not finished within 3 s/);
  const tookMs = clock.now() - started;
  assert.ok(tookMs >= 3_000 && tookMs < 3_200, `the hide ended after ${tookMs} ms of clock, not at its 3000 ms deadline`);
  assert.equal(clock.pendingGlobalTimers(), 0, "no deadline timer outlives the hide");
  await clock.advance(HIDE_LIMIT_MS);
  assert.equal(clock.pendingGlobalTimers(), 0);
});

// The next action from the new end states (`code-changes.md`): the walked-back shaft capped (a plain capped shaft), and the two
// states only the fallback reaches now (the bot on the surface beside the open cells of a hide that ended after `HIDE_DEPTH`
// displaced digs, a capped shaft with an abandoned cell beside its cap). Each leaves through the public navigation runtime and
// ends in its documented result within a bound. Real physics and native digging (the `knockedHide` fixture), the push applied
// the tick the cell opens, before the body can fall into it.
/**
 * Server ticks the navigate out may take: twice the worst span measured in the fake over 10 runs at each rate (20 tps / 10 tps,
 * all runs equal): the surface 16 / 8, the capped shaft 62 / 36, the walked-back capped shaft 59 / 34; one bound per state at
 * the worse rate, the factor of `LEAVE_SHAFT_TICKS` (`hide-cap-next-a3.test.ts`).
 */
const LEAVE_SURFACE_TICKS = 32;
const LEAVE_CAPPED_SHAFT_TICKS = 124;
const LEAVE_WALKED_SHAFT_TICKS = 118;

/** Drop every horizontal control press, so the walk back cannot move the body; the returned function puts the real method back. */
function blockWalking(f: KnockedHide): () => void {
  const original = f.bot.setControlState;
  f.bot.setControlState = ((control: Parameters<FakeBot["setControlState"]>[0], state: boolean) => {
    if (!(HORIZONTAL as readonly string[]).includes(control)) original.call(f.bot, control, state);
  }) as FakeBot["setControlState"];
  return () => { f.bot.setControlState = original; };
}

/** The body is pushed one cell east the tick the cell of each dig `when` names opens. */
function pushWhenCellOpens(f: KnockedHide, when: (dig: number) => boolean): void {
  const dig = f.bot.dig.bind(f.bot);
  let digs = 0;
  f.bot.dig = (async (block: DigBlock, look?: boolean | "ignore") => {
    digs += 1;
    if (when(digs)) f.bot.once("diggingCompleted", () => pushedEast(f.bot, block));
    await dig(block, look);
  }) as FakeBot["dig"];
}

/** One carried cobblestone is the cap; the iron pickaxe digs each cell fast. */
const SHAFT_SUPPLIES = { cobblestone: 5, iron_pickaxe: 1 };

for (const rate of [20, 10]) {
  test(`after ${HIDE_DEPTH} displaced digs that could not walk back a navigate out of the open cells ends in its documented result, owning nothing, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: SHAFT_SUPPLIES, rate });
    const clean = f.leavesNothing();
    pushWhenCellOpens(f, () => true);
    const restore = blockWalking(f);
    const result = await f.run();
    restore();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /did not land below the shaft opening/);
    for (const x of [0, 1, 2]) assert.equal(airAt(f.bot, x, 63, 0), true, `cell ${x} stays open`);
    assert.equal(f.bot.entity.position.floored().y, 64, "the hide ends on the surface");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_SURFACE_TICKS, `left the surface beside the open cells in ${ticks} server ticks`);
    await clean();
  });

  test(`after a restarted shaft that could not walk back was capped a navigate out beside the abandoned cell ends in its documented result, owning nothing, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: SHAFT_SUPPLIES, rate });
    const clean = f.leavesNothing();
    pushWhenCellOpens(f, (dig) => dig === 1);
    const restore = blockWalking(f);
    const result = await f.run();
    restore();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.capped, true);
    assert.equal(airAt(f.bot, 0, 63, 0), true, "the abandoned cell stays open beside the cap");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_CAPPED_SHAFT_TICKS, `left the capped shaft in ${ticks} server ticks`);
    await clean();
  });

  test(`after the body walked back into the dug cell and the shaft was capped a navigate out ends in its documented result, owning nothing, at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: SHAFT_SUPPLIES, rate });
    const clean = f.leavesNothing();
    pushWhenCellOpens(f, (dig) => dig === 1);
    const result = await f.run();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.capped, true);
    assert.equal(result.dug, HIDE_DEPTH, "no cell was abandoned: the walked-back cell is the shaft's first");
    assert.equal(f.bot.blockAt(new Vec3(0, 63, 0))?.name !== "air", true, "the cap closes the cell the body walked back into");
    assert.equal(f.bot.blockAt(new Vec3(1, 63, 0))?.name, "stone", "column 1 is never dug");
    const { route, ticks } = await leave(f);
    assert.equal(route.status, "completed", JSON.stringify(route));
    assert.ok(ticks <= LEAVE_WALKED_SHAFT_TICKS, `left the capped shaft in ${ticks} server ticks`);
    await clean();
  });

  // A knock the hide meets while it walks back: the walk is an owned footing phase, as the centring before the dig.
  const knockDuringWalk = (f: KnockedHide) => {
    pushWhenCellOpens(f, (dig) => dig === 1);
    let completed = 0;
    f.bot.on("diggingCompleted", () => { completed += 1; });
    knockWhen(f, () => completed >= 1 && steering(f));
  };

  test(`a knock during the walk back whose recovery fails ends the hide with that failure at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: SHAFT_SUPPLIES, rate });
    const clean = f.leavesNothing();
    knockDuringWalk(f);
    const recover = f.footingRecovery.recover;
    f.footingRecovery.recover = async (signal, guard) => { await recover(signal, guard); return "failed"; };
    const result = await f.run();
    assert.equal(result.kind, "failed");
    assert.equal(result.kind === "failed" && result.refusal?.cause, "hazard");
    assert.match(result.error ?? "", /footing recovery failed/);
    assert.equal(result.dug, 1);
    assert.equal(result.knocks, 1);
    assert.deepEqual(f.recoveries, [{ claimed: true }]);
    await clean();
  });

  test(`a knock during the walk back is recovered under the hide's claim and the hide ends in a documented result at ${rate} tps`, async () => {
    await using f = knockedHide({ carried: SHAFT_SUPPLIES, rate });
    const clean = f.leavesNothing();
    knockDuringWalk(f);
    const result = await f.run();
    // Measured in 10 runs at each rate, all equal: the recovery lands the body displaced again, so the restart caps the shaft.
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(result.knocks, 1);
    assert.deepEqual(f.recoveries, [{ claimed: true }]);
    assert.equal(result.dug, HIDE_DEPTH + 1, "the abandoned cell counts with the shaft's three");
    await clean();
  });
}
