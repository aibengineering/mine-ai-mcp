// The bamboo driver: its cell search, and its run in a lane on the shared fake, whose scripted server answers its commands.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadScenario, scenarioDefinitionSchema } from "mine-labs";
import { Vec3 } from "vec3";
import { shiftedShapes } from "../../../src/world/block-offset.ts";
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";
import { arenaFrame } from "../arena/frame.ts";
import { scenarioTestContext } from "../scenario-test-context.ts";
import { findBambooStance, run } from "./bamboo-offset-stance.ts";

// minecraft-data 1.21.4: bamboo's one collision box, given at the offset of block 0,0,0; the player is 0.6 wide.
const DATA_BOX = [0.15625, 0, 0.15625, 0.34375, 1, 0.34375];
const BODY_WIDTH = 0.6;
const search = (x: number, z: number, max = 0.25) => findBambooStance({ origin: { x, z }, max, dataBox: DATA_BOX, bodyWidth: BODY_WIDTH });

/** How far the body at `feet` and a box of the cell overlap on x and z (negative: the gap between them). */
function overlaps(box: readonly number[], cell: { x: number; z: number }, feet: { x: number; z: number }) {
  const along = (low: number, high: number, centre: number) => Math.min(high, centre + BODY_WIDTH / 2) - Math.max(low, centre - BODY_WIDTH / 2);
  return { x: along(cell.x + box[0]!, cell.x + box[3]!, feet.x), z: along(cell.z + box[2]!, cell.z + box[5]!, feet.z) };
}

function assertStanceOnlyTheShiftedBoxHolds(stance: NonNullable<ReturnType<typeof search>>) {
  const { cell, feet } = stance;
  const data = overlaps(DATA_BOX, cell, feet);
  const held = overlaps(shiftedShapes([DATA_BOX], cell.x, cell.z, 0.25)[0]!, cell, feet);
  assert.ok(Math.min(data.x, data.z) <= -0.02, `the data box is not 0.02 off the body: ${JSON.stringify(data)}`);
  assert.ok(held.x >= 0.1 && held.z >= 0.1, `the shifted box does not carry the body by 0.1 on both axes: ${JSON.stringify(held)}`);
  assert.deepEqual([Math.floor(feet.x), Math.floor(feet.z)], [cell.x, cell.z], "the body's centre stays over the bamboo's cell");
}

interface SearchCase {
  readonly name: string;
  readonly origin: readonly [number, number];
  /** The cell found is at most this many blocks from the origin along x and z (0: the origin's own cell). */
  readonly within: number;
  readonly passesOverOrigin?: boolean;
  readonly feet?: readonly [number, number];
}

// Offsets step by 1/30 block: a box moved 4 steps (0.133) can leave the 0.02 gap and keep the 0.1 overlap, 3 steps (0.1)
// cannot. Block 0,0,0 has the data box's own offset.
const SEARCHES: readonly SearchCase[] = [
  { name: "r52f's bamboo", origin: [1451, 290], within: 0, feet: [1451.317, 290.733] },
  { name: "a box moved four steps along x", origin: [1440, 282], within: 0 },
  { name: "a box moved four steps along z", origin: [1440, 292], within: 0 },
  { name: "a box moved three steps on both axes", origin: [1443, 295], within: 8, passesOverOrigin: true },
  { name: "a box that did not move, next to one that did", origin: [0, 0], within: 1, passesOverOrigin: true },
  ...([[512, 0], [-1536, 2048], [100_000, -100_000]] as const).map((origin): SearchCase => ({ name: "a lane's origin", origin, within: 8 })),
];

for (const { name, origin: [x, z], within, passesOverOrigin, feet } of SEARCHES) {
  test(`the stance found from ${name} (${x}, ${z}) rests on the shifted box only`, () => {
    const stance = search(x, z)!;
    assert.ok(Math.max(Math.abs(stance.cell.x - x), Math.abs(stance.cell.z - z)) <= within, JSON.stringify(stance.cell));
    if (passesOverOrigin) assert.notDeepEqual(stance.cell, { x, z });
    if (feet) assert.deepEqual([Number(stance.feet.x.toFixed(3)), Number(stance.feet.z.toFixed(3))], feet);
    assertStanceOnlyTheShiftedBoxHolds(stance);
  });
}

test("a block that never moves has no stance", () => {
  assert.equal(search(1451, 290, 0), null);
});

const SCENARIO = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scenarios/pathfinder/bamboo-offset-stance.yaml");
const LANE = arenaFrame({ x: 64, z: 1536 });

/** What the scripted server and client do; the stance itself is measured by the scenario, here it is given. */
interface Scene {
  readonly rate: number;
  /** The bamboo's block update never comes, or the teleport is never answered. */
  readonly silent?: "setblock" | "tp";
  /** What the client reads once teleported: on the ground at the top (default), or airborne there. */
  readonly airborne?: boolean;
  /** Blocks the grounded body sinks below the top during the hold. */
  readonly sinks?: number;
  readonly walk?: "refused";
  /** The server stops, or the trial is aborted, this many ms after the teleport was answered. */
  readonly stopAfterMs?: number;
  readonly abortAfterMs?: number;
}

async function drive(scene: Scene) {
  const { client: _launch, ...definition } = await loadScenario(SCENARIO);
  const clock = createFakeClock({ mode: "mocked" });
  const { bot, server, world } = createFakeBot({ clock, position: new Vec3(...LANE.world([-12.5, -60, -12.5])),
    groundY: -61, server: { ticksPerSecond: scene.rate, startAge: 1_000 } });
  const cancel = new AbortController();
  const commands: string[] = [];
  const calls: { input: Record<string, unknown>; heldTicks: number }[] = [];
  let stoodAt = 0;
  const stand = (x: number, y: number, z: number) => {
    server.sendPosition(new Vec3(x, y, z));
    bot.entity.onGround = !scene.airborne;
    stoodAt = server.gameTime;
    if (scene.sinks !== undefined) clock.after(300, () => void (bot.entity.position.y = y - scene.sinks!));
    if (scene.stopAfterMs !== undefined) clock.after(scene.stopAfterMs, () => server.stop());
    if (scene.abortAfterMs !== undefined) clock.after(scene.abortAfterMs, () => cancel.abort(new Error("trial cancelled")));
  };
  bot.chat = (command) => {
    commands.push(command);
    const [verb, ...words] = command.split(" ");
    if (verb === "/setblock" && scene.silent !== "setblock")
      server.answer(() => world.setCell(new Vec3(Number(words[0]), Number(words[1]), Number(words[2])), words[3]!.replace(/\[.*\]$/, "")));
    if (verb === "/tp" && scene.silent !== "tp") server.answer(() => stand(Number(words[1]), Number(words[2]), Number(words[3])));
  };
  const context = { ...scenarioTestContext({ bot, arena: LANE, scenario: scenarioDefinitionSchema.parse(definition),
    call: async (action, input) => {
      calls.push({ input, heldTicks: server.gameTime - stoodAt });
      const result = scene.walk === "refused" ? { status: "failed" as const, error: "no path found" } : { status: "succeeded" as const };
      return { action, durationMs: 0, result, summary: scene.walk === "refused" ? "no path found" : "arrived" };
    } }), signal: cancel.signal };
  const { cell, feet } = search(LANE.offset.x, LANE.offset.z)!;
  const place = [`/setblock ${cell.x} -60 ${cell.z} dirt`, `/setblock ${cell.x} -59 ${cell.z} bamboo[age=0]`];
  const teleport = `/tp @s ${feet.x} -58 ${feet.z}`;
  const cleanup = [`/setblock ${cell.x} -59 ${cell.z} air`, `/setblock ${cell.x} -60 ${cell.z} air`];
  /** The pillar is removed once, last, and nothing the driver started outlives it. */
  async function released() {
    assert.deepEqual(commands.slice(-2), cleanup);
    assert.equal(getEventListeners(cancel.signal, "abort").length, 0, "no abort listener is left");
    const sent = commands.length;
    await clock.advance(61_000, 1_000);
    assert.equal(commands.length, sent, "nothing is sent after the driver settled");
    assert.equal(clock.pendingGlobalTimers(), 0);
  }
  return { clock, commands, calls, cell, place, teleport, cleanup, released, run: () => run(context), cancel };
}

for (const rate of [20, 10]) {
  // A body up to 0.05 under the top still stands on it.
  for (const sinks of [0, 0.04]) {
    test(`in a lane the bot stands on that lane's bamboo, ${sinks} under its top, for the hold's server ticks, then walks east of it (${rate} tps)`, async () => {
      const f = await drive({ rate, sinks });
      using _timers = f.clock.install();
      const completion = await f.clock.settle(f.run(), 90_000);
      assert.equal(completion.status, "succeeded", completion.detail ?? "");
      assert.deepEqual(f.commands, [...f.place, f.teleport, ...f.cleanup]);
      assert.deepEqual(f.calls.map(({ input }) => input), [{ x: f.cell.x + 5, y: -60, z: f.cell.z, range: 0, dig: false }]);
      assert.ok(f.calls[0]!.heldTicks >= 20, `held ${f.calls[0]!.heldTicks} server ticks`);
      await f.released();
    });
  }

  const failures: readonly (readonly [string, Omit<Scene, "rate">, RegExp, number])[] = [
    ["a bamboo the client never reads", { silent: "setblock" }, /never read the bamboo/, 0],
    ["a teleport never answered", { silent: "tp" }, /teleport onto the bamboo never reached/, 0],
    ["a client airborne where the server holds it", { airborne: true }, /does not stand where the server holds the body.*onGround false/, 0],
    ["a grounded body that sank off the top during the hold", { sinks: 0.06 }, /does not stand where the server holds the body.*onGround true/, 0],
    ["a server that stops during the hold", { stopAfterMs: 100 }, /server clock stopped while the body stood/, 0],
    ["a next navigate that fails", { walk: "refused" }, /next navigate read failed.*no path found/, 1],
  ];
  for (const [name, scene, detail, navigates] of failures) {
    test(`${name} fails the trial and removes the pillar (${rate} tps)`, async () => {
      const f = await drive({ ...scene, rate });
      using _timers = f.clock.install();
      const completion = await f.clock.settle(f.run(), 90_000);
      assert.equal(completion.status, "failed");
      assert.match(completion.detail!, detail);
      assert.equal(f.calls.length, navigates);
      await f.released();
    });
  }

  test(`a trial aborted during the hold rejects and removes the pillar (${rate} tps)`, async () => {
    const f = await drive({ rate, abortAfterMs: 100 });
    using _timers = f.clock.install();
    await assert.rejects(f.clock.settle(f.run(), 90_000), /trial cancelled/);
    assert.equal(f.calls.length, 0);
    await f.released();
  });
}
