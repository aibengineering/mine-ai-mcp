// A refused cap over a completed shaft is retried from the same cell inside the same construction (plan 2026-12-04-combat-a3 T4).
// The refusal is the measured one (`tests/minecraft/contract/checks/refused-shaft-cap-a3.ts`, fake answer in
// `fake-bot-placement.ts`): in Adventure the plain cobblestone placement is answered with unchanged air and the stack
// kept; the same placement succeeds once the server is back in Survival. The mode change is delivered as the contract's
// `fakeGameActions` does; no bot method is overridden. A block the server changes arrives as its packet.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { itemOf } from "../../test-support/fake-bot/index.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { DEFAULT_COMBAT_POLICY } from "../policy/combat/contract.js";
import { CombatItemUse } from "../weapons/item-use.js";
import { enclosedInPlace } from "./hide.js";
import { knockedHide, type KnockedHide } from "./hide-knock-fixture.test.js";
import type { ShelterBuild, ShelterShaft } from "./shelter-build.js";
import { constructShelterPass } from "./shelter-construction.js";

/** Too few blocks to wall in, so the hide digs its shaft first; the pickaxe makes each cell quick. */
const SHAFT = { carried: { cobblestone: 5, iron_pickaxe: 1 } };
/** The cap of a shaft of three cells dug from feet y 64: two above the bot's feet at the bottom (y 61). */
const CAP = new Vec3(0, 63, 0);
/** The shaft's bottom cell, where the bot stands once the third cell is dug. */
const BOTTOM = new Vec3(0, 61, 0);
/** The deadline of the hide when a test ends it by the deadline: more than three dig answers and several refusals. */
const SHORT_HIDE_MS = 20_000;

const carried = (f: KnockedHide) => f.bot.inventory.count(f.bot.registry.itemsByName.cobblestone!.id, null);

/** The server's mode change as the measured contract delivers it (`fakeGameActions`): the field, then the packet. */
function setMode(f: KnockedHide, mode: "adventure" | "survival"): void {
  f.bot.game.gameMode = mode;
  f.bot._client.emit("game_state_change", { reason: "change_game_mode", gameMode: mode === "adventure" ? 2 : 0 });
}

/** The carried cobblestone becomes `count`, or leaves with 0: the window's own slot update, as the fake's placement applies the stack it takes (`fake-bot-placement.ts`). */
function serverCobblestone(f: KnockedHide, count: number): void {
  const slot = f.bot.inventory.items().find((item) => item.name === "cobblestone")!.slot;
  f.bot.inventory.updateSlot(slot, (count > 0 ? itemOf(f.bot.registry, "cobblestone", count) : null) as never);
}

/**
 * Adventure from the start; Survival again after `refusals` refused cap placements (each ends with its acknowledgement).
 * `afterRefusal` runs at each refusal, after the answer. `placed` counts block_place packets, `digs` dig starts.
 */
function refuseCap(f: KnockedHide, refusals: number, afterRefusal: (count: number) => void = () => {}) {
  setMode(f, "adventure");
  const count = { refused: 0, placed: 0, digs: 0 };
  f.server.onPacket("block_dig", (data) => { if ((data as { status: number }).status === 0) count.digs++; });
  f.server.onPacket("block_place", () => { count.placed++; });
  f.bot._client.on("acknowledge_player_digging", () => {
    if (f.bot.game.gameMode !== "adventure" || f.bot.blockAt(CAP)?.name !== "air") return;
    count.refused++;
    afterRefusal(count.refused);
    if (count.refused >= refusals) setMode(f, "survival");
  });
  return count;
}

/** A server-sent block: the world cell and the packet the client hears (a closed cap, a removed wall, water). */
function sendBlock(f: KnockedHide, cell: Vec3, block: "air" | "cobblestone" | "water"): void {
  f.world.setCell(cell, block);
  f.bot._client.emit("block_change", { location: { x: cell.x, y: cell.y, z: cell.z }, type: f.bot.blockAt(cell)!.stateId });
}

for (const rate of [20, 10]) {
  for (const [carriedAtStart, refusals] of [[5, 1], [5, 2], [1, 1]] as const) {
    test(`a cap refused ${refusals} time(s) with ${carriedAtStart} block(s) carried is retried from the same cell and closes at ${rate} tps`, async () => {
      await using f = knockedHide({ carried: { cobblestone: carriedAtStart, iron_pickaxe: 1 }, rate });
      const clean = f.leavesNothing();
      const seen = refuseCap(f, refusals);
      const result = await f.run();
      assert.equal(seen.refused, refusals);
      assert.equal(seen.placed, refusals + 1, "the refusals and the closing placement");
      assert.equal(result.dug, 3, "no digging after the refusal: the shaft keeps its three cells");
      assert.equal(seen.digs, 3, "three dig starts in all, none beneath the failed cap");
      assert.equal(f.bot.blockAt(new Vec3(0, 60, 0))?.name, "stone");
      assert.ok(f.bot.entity.position.floored().equals(BOTTOM), `the bot stays at the shaft bottom: ${f.bot.entity.position}`);
      assert.equal(result.capped, true);
      assert.equal(result.kind, "recovered", result.error ?? "");
      assert.equal(enclosedInPlace(f.bot), true);
      assert.equal(carried(f), carriedAtStart - 1, "one block spent: a refused placement keeps its stack");
      assert.deepEqual(result.firstPlacementRefusal?.cell, { x: 0, y: 63, z: 0 }, "the result keeps the first refused placement after the closure");
      assert.match(result.firstPlacementRefusal?.reason ?? "", /still air/);
      assert.equal("refusal" in result, false, "the terminal refusal stays distinct: a closed shelter has none");
      await clean();
    });
  }

  test(`a repeated refusal ends at the original deadline with the shaft untouched at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, Infinity);
    const started = f.clock.now();
    const result = await f.run({ maximumMs: SHORT_HIDE_MS });
    assert.equal(result.kind, "failed");
    assert.equal(result.kind === "failed" && result.refusal?.cause, "deadline");
    assert.ok(seen.refused >= 2, `the cap was retried: ${seen.refused} refusals`);
    assert.equal(seen.digs, 3, "no extra dig under the failed cap");
    assert.equal(result.dug, 3);
    assert.equal(carried(f), 5, "no refused placement was charged");
    assert.equal(result.capped, false);
    assert.ok(f.clock.now() - started <= SHORT_HIDE_MS + 6_000, "the original deadline ends it, one placement wait late at most");
    assert.deepEqual(result.firstPlacementRefusal?.cell, { x: 0, y: 63, z: 0 });
    await clean();
  });

  test(`a server that stops at the first refusal ends bounded at the deadline, the world age still, never built, at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, Infinity);
    let ageAtStop = -1;
    f.server.onPacket("block_place", () => { if (seen.placed === 1) { ageAtStop = f.server.gameTime; f.server.stop(); } });
    const started = f.clock.now();
    const result = await f.run({ maximumMs: SHORT_HIDE_MS });
    assert.equal(f.server.gameTime, ageAtStop, "the world age stood still from the stop to the end");
    assert.equal(result.kind, "failed");
    assert.equal(result.capped, false);
    assert.equal(seen.digs, 3);
    // The placement in flight when the server stopped ends at its own stall bound; nothing new starts after the deadline.
    assert.ok(f.clock.now() - started <= SHORT_HIDE_MS + SERVER_CLOCK_STOPPED_MS + 1_000, `took ${f.clock.now() - started} ms`);
    assert.equal(result.kind === "failed" && result.refusal?.cause, "deadline");
    await clean();
  });

  test(`an already closed cap is enclosed with no extra block charged at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    refuseCap(f, Infinity, () => sendBlock(f, CAP, "cobblestone"));
    const result = await f.run();
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(enclosedInPlace(f.bot), true);
    assert.equal(carried(f), 5, "the block that closed the cap was not ours: nothing charged");
    await clean();
  });

  test(`a partial descent that is knocked and then refused at the cap digs no cell beyond three at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, 1);
    let started = 0;
    const release = f.server.onPacket("block_dig", (data) => {
      if ((data as { status: number }).status === 0 && ++started === 2) f.clock.after(150, f.knock);
    });
    const result = await f.run();
    release();
    assert.equal(result.knocks, 1);
    assert.equal(result.dug, 3, "the total descent from the original floor is three, not three per pass");
    assert.equal(f.bot.blockAt(new Vec3(0, 60, 0))?.name, "stone", "no cell beneath the third");
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(enclosedInPlace(f.bot), true);
    assert.ok(seen.digs <= 4, `three cells and the one restarted after the knock: ${seen.digs} dig starts`);
    await clean();
  });

  test(`a footing knock between two refusals leaves the shaft whole and the cap closes at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, 2, (count) => { if (count === 1) f.knock(); });
    const result = await f.run();
    assert.equal(seen.digs, 3);
    assert.equal(result.dug, 3);
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(enclosedInPlace(f.bot), true);
    await clean();
  });

  test(`a body displaced during the cap placement and back at the bottom keeps the shaft and closes the cap at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, 1, () => { f.bot.entity.position = BOTTOM.offset(0.5, 0, 0.5); });
    f.server.onPacket("block_place", () => { if (seen.placed === 1) f.bot.entity.position = new Vec3(0.5, 64, 0.5); });
    const result = await f.run();
    assert.equal(seen.digs, 3);
    assert.equal(result.dug, 3);
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(enclosedInPlace(f.bot), true);
    await clean();
  });

  test(`a body that cannot be reconciled with its shaft ends the hide naming the cells and digs no new shaft at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, 1, () => { f.bot.entity.position = new Vec3(3.5, 64, 3.5); });
    const result = await f.run();
    assert.equal(result.kind, "failed");
    assert.match(result.error ?? "", /shaft geometry changed/);
    assert.match(result.error ?? "", /3 shaft cells dug from 0,64,0 down to 0,61,0/);
    assert.equal(seen.digs, 3, "no fresh shaft in this attempt");
    assert.equal(f.bot.blockAt(new Vec3(3, 63, 3))?.name, "stone");
    await clean();
  });

  // An unloaded cap cell is not here: the shared fake's `setCell(cell, "void")` announces a null block to the navigation world and throws.
  for (const cause of ["no block left", "support removed", "placement banned", "hazard", "liquid", "death"] as const) {
    test(`a retry whose premise fails (${cause}) ends with its concrete failure, not at the deadline, at ${rate} tps`, async () => {
      await using f = knockedHide({ ...SHAFT, rate });
      const clean = f.leavesNothing();
      let hazard: string | null = null;
      const policy = { ...DEFAULT_COMBAT_POLICY, terrain: { dig: true, place: cause !== "placement banned" } };
      const seen = refuseCap(f, Infinity, () => {
        if (cause === "no block left") serverCobblestone(f, 0);
        if (cause === "support removed") for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) sendBlock(f, CAP.offset(x!, 0, z!), "air");
        if (cause === "hazard") hazard = "danger";
        if (cause === "liquid") sendBlock(f, BOTTOM, "water");
        if (cause === "death") f.bot.health = 0;
      });
      const started = f.clock.now();
      const result = await f.run({ maximumMs: SHORT_HIDE_MS * 3, unsafe: () => hazard, threatContext: { ...f.context, policy } });
      assert.equal(result.kind, "failed");
      assert.notEqual(result.kind === "failed" && result.refusal?.cause, "deadline");
      assert.ok(f.clock.now() - started < SHORT_HIDE_MS, `ended after ${f.clock.now() - started} ms, not at the deadline`);
      assert.ok(seen.placed <= 2, `${seen.placed} placements`);
      assert.equal(seen.digs, 3);
      if (cause === "placement banned") assert.equal(result.firstPlacementRefusal, undefined, "no placement was tried: nothing refused");
      await clean();
    });
  }

  test(`a dig ban that starts after the shaft is complete does not stop the cap retry at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    let banned = false;
    const threatContext = { ...f.context, get policy() { return { ...DEFAULT_COMBAT_POLICY, terrain: { dig: !banned, place: true } }; } };
    const seen = refuseCap(f, 2, () => { banned = true; });
    const result = await f.run({ threatContext });
    assert.equal(result.kind, "recovered", result.error ?? "");
    assert.equal(seen.digs, 3);
    assert.equal(seen.placed, 3);
    await clean();
  });

  test(`blocks the dig brought to ten do not turn the finished shaft into a ring; the cap goes on at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, Infinity, (count) => { if (count === 1) serverCobblestone(f, 12); });
    const started = f.clock.now();
    const result = await f.run({ maximumMs: SHORT_HIDE_MS });
    assert.equal(result.kind, "failed");
    assert.equal(result.kind === "failed" && result.refusal?.cause, "deadline", result.error ?? "");
    assert.doesNotMatch(result.error ?? "", /Nothing below the bot could be dug/);
    assert.ok(seen.refused >= 3, `the cap was retried to the deadline: ${seen.refused} refusals`);
    assert.equal(seen.digs, 3);
    assert.ok(f.clock.now() - started >= SHORT_HIDE_MS - 1_000, "the deadline, not an early end, closed the attempt");
    await clean();
  });

  test(`a shaft that stopped at one cell has no cap to retry and ends at once at ${rate} tps`, async () => {
    // Bedrock under the second cell ends the shaft at one; a solid block beside the cap cell gives it a face to place against.
    await using f = knockedHide({ ...SHAFT, rate, cells: { "0,62,0": "bedrock", "1,65,0": "stone" } });
    const clean = f.leavesNothing();
    const seen = refuseCap(f, Infinity);
    const started = f.clock.now();
    const result = await f.run({ maximumMs: SHORT_HIDE_MS * 3 });
    assert.equal(result.kind, "failed");
    assert.equal(result.dug, 1);
    assert.notEqual(result.kind === "failed" && result.refusal?.cause, "deadline");
    assert.ok(f.clock.now() - started < SHORT_HIDE_MS, `ended after ${f.clock.now() - started} ms`);
    assert.equal(seen.placed, 0, "the pass never tried a cap, so nothing is tried again");
    await clean();
  });

  test(`a cancel during the retry wait stops it, leaves nothing and places nothing more at ${rate} tps`, async () => {
    await using f = knockedHide({ ...SHAFT, rate });
    const clean = f.leavesNothing();
    const abort = new AbortController();
    const seen = refuseCap(f, Infinity, () => f.clock.after(20, () => abort.abort(new Error("cancelled"))));
    await assert.rejects(f.run({ signal: abort.signal }), /cancelled/);
    const placed = seen.placed;
    await clean();
    assert.equal(seen.placed, placed, "nothing is placed after the cancel");
    assert.equal(seen.digs, 3);
  });
}

/** A build over a shaft the test dug by hand: the column from `cells` down to `floorY` + 1 is air, the body stands at `feetY`, the record says `shaft`. */
async function shaftBuild(f: KnockedHide, airFrom: number, airTo: number, feetY: number, shaft: ShelterShaft): Promise<ShelterBuild> {
  for (let y = airFrom; y <= airTo; y++) f.world.setCell(new Vec3(0, y, 0), "air");
  f.bot.entity.position = new Vec3(0.5, feetY, 0.5);
  await f.clock.advance(300);
  assert.equal(f.bot.entity.onGround, true, `the bot is grounded at ${f.bot.entity.position}`);
  return {
    bot: f.bot, options: f.hideOptions(), itemUse: new CombatItemUse(f.bot, (ticks) => f.clock.sleep(ticks * 50)),
    constructionDeadline: f.clock.now() + 90_000, enclosed: false, dug: shaft.descended, walled: 0, capped: false, ate: null,
    swings: 0, recovery: null, refusal: null, pass: 0, blockedCells: new Map(), shaft,
  };
}

const at = (y: number) => new Vec3(0, y, 0);

for (const rate of [20, 10]) {
  // The recorded shaft is from y 64; a body grounded in its column at depth `feetDepth` is kept when the depth is
  // between the cells landed in and HIDE_DEPTH, and ends the hide on either side of that.
  for (const [what, feetY, airFrom, record, kept] of [
    ["above the cells it landed in (depth 0 of 3)", 64, 64, { bottom: at(61), descended: 3, complete: true }, false],
    ["one cell above the cells it landed in (depth 2 of 3)", 62, 62, { bottom: at(61), descended: 3, complete: true }, false],
    ["at the original depth below the recorded bottom (depth 3, 2 landed)", 61, 61, { bottom: at(62), descended: 2, complete: false }, true],
    ["one cell below the original depth (depth 4)", 60, 60, { bottom: at(61), descended: 3, complete: true }, false],
  ] as const) {
    test(`a grounded body ${what} is ${kept ? "kept in its shaft" : "a geometry failure"} at ${rate} tps`, async () => {
      await using f = knockedHide({ ...SHAFT, rate });
      let digs = 0;
      f.server.onPacket("block_dig", (data) => { if ((data as { status: number }).status === 0) digs++; });
      const build = await shaftBuild(f, airFrom, 63, feetY, { origin: at(64), ...record });
      const pass = await f.clock.settle(constructShelterPass(build), 20_000);
      if (kept) {
        assert.notEqual(typeof pass === "object" && pass.kind, "failed", JSON.stringify(pass));
        assert.equal(build.shaft?.descended, 3);
        assert.ok(build.shaft?.bottom.equals(at(61)), "the recorded bottom follows the body");
        assert.equal(digs, 0, "the original depth is reached: nothing more is dug");
      } else {
        assert.equal(typeof pass === "object" && pass.kind, "failed");
        assert.match(typeof pass === "object" ? pass.error : "", /shaft geometry changed/);
        assert.equal(digs, 0, "no new shaft");
      }
    });
  }
}
