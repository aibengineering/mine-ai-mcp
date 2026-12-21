import assert from "node:assert/strict";
import test from "node:test";
import { type FakeBotOptions, type FakeHarness, createFakeBot, createFakeClock } from "../test-support/fake-bot/index.js";
import { setProtectedRegionsProvider } from "../world/protected-regions.js";
import { createPinnedEscape } from "./pinned-escape.js";

type Stance = "supported" | "swimming" | "airborne" | "climbing";

/**
 * The bot at (3.5, y, 4.5) over open air in each stance a pinned watch can find it in; the harness's server records
 * what the escape writes. `answer` makes the server resend the clicked cell, as run 10 and 16 showed it does
 * (`cell-resync.ts`); the clock is mocked, so the answer's wait runs on it.
 */
function pinnedFixture(stance: Stance, options: { y?: number; cells?: FakeBotOptions["cells"]; offHand?: { name: string }; answer?: boolean; server?: FakeBotOptions["server"] } = {}) {
  const harness = createFakeBot({
    clock: createFakeClock({ mode: "mocked" }),
    position: { x: 3.5, y: options.y ?? 64, z: 4.5 },
    groundY: null,
    cells: options.cells ?? (stance === "climbing" ? { "3,64,4": "ladder" } : {}),
    slots: { 45: options.offHand ?? null },
    server: options.server,
  });
  const { bot, server } = harness;
  if (options.answer !== false) {
    server.onPacket("block_place", (packet) => {
      const { location } = packet as { location: unknown };
      server.answer(() => bot._client.emit("block_change", { location, type: 1 }));
    });
  }
  Object.assign(bot.entity, { onGround: stance === "supported", isInWater: stance === "swimming" });
  const written = () => server.packets.map(({ name, data }) => ({ name, packet: data as Record<string, unknown> }));
  return { harness, bot, written, uses: () => written().filter((entry) => entry.name === "block_place") };
}

/** The escape's `leave`, run while `ms` of clock pass: long enough for the server's answer, or its 40 ticks without one. */
async function leave({ bot, clock }: FakeHarness, ms = 200): Promise<void> {
  using _timers = clock.install();
  const leaving = createPinnedEscape(bot, () => ({ [Symbol.dispose]: () => undefined })).leave(new AbortController().signal);
  await clock.advance(ms);
  await leaving;
}

/** What a `[PINNED]` refusal says of building blocks, for a bot standing at (0.5, 64, 0.5). */
function factsOf(options: FakeBotOptions): { harness: FakeHarness; facts: () => string } {
  const harness = createFakeBot({ position: { x: 0.5, y: 64, z: 0.5 }, groundY: null, ...options });
  const escape = createPinnedEscape(harness.bot, () => ({ [Symbol.dispose]: () => undefined }));
  return { harness, facts: () => escape.facts() };
}

const NOTHING_CARRIED = "No block carried to build with.";
const NOTHING_IN_REACH = "In reach for collect_block: no block to build with.";

/** A three-plank bridge over open air, the bot on its middle, and `extra` cells beside it. */
function bridge(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return { "-1,63,0": "oak_planks", "0,63,0": "oak_planks", "1,63,0": "oak_planks", ...extra };
}

/** Three planks beside the bridge at feet height, each resting on a block that drops nothing: no walkway over the drop. */
const PLANK_WALL = {
  "-1,63,1": "barrier", "0,63,1": "barrier", "1,63,1": "barrier",
  "-1,64,1": "oak_planks", "0,64,1": "oak_planks", "1,64,1": "oak_planks",
};

test("on a bridge with a plank wall beside it, the wall's planks are in reach and the bridge the body needs is not", () => {
  assert.equal(factsOf({ cells: bridge() }).facts(), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`, "the floor over the drop is no block to take");
  assert.equal(
    factsOf({ cells: bridge(PLANK_WALL) }).facts(),
    `${NOTHING_CARRIED} In reach for collect_block: 3 oak_planks (nearest 0 64 1).`,
  );
});

test("the one block that carries the body is not in reach; the same block beside the body is", () => {
  const under = { "0,62,0": "barrier", "0,63,0": "oak_planks" };
  assert.equal(factsOf({ cells: under }).facts(), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
  assert.equal(
    factsOf({ cells: { "0,63,0": "barrier", "1,62,0": "barrier", "1,63,0": "oak_planks" } }).facts(),
    `${NOTHING_CARRIED} In reach for collect_block: 1 oak_planks (nearest 1 63 0).`,
  );
});

test("a plank behind a wall is not in reach; the same plank with the wall gone is", () => {
  const plank = { "0,63,0": "barrier", "0,64,2": "oak_planks", "0,63,2": "barrier" };
  const screen: Record<string, string> = {};
  for (let x = -3; x <= 3; x++) for (let y = 62; y <= 68; y++) screen[`${x},${y},1`] = "barrier";
  assert.equal(factsOf({ cells: { ...plank, ...screen } }).facts(), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
  assert.equal(factsOf({ cells: plank }).facts(), `${NOTHING_CARRIED} In reach for collect_block: 1 oak_planks (nearest 0 64 2).`);
});

test("a plank with water beside it is broken from a cell next to it, so it is in reach only from there", () => {
  const plankAt = (x: number, water: boolean): Record<string, string> => ({
    "0,63,0": "barrier", "1,63,0": "barrier", "2,63,0": "barrier", [`${x},63,0`]: "barrier", [`${x},64,0`]: "oak_planks",
    [`${x + 1},63,0`]: "barrier", [`${x + 1},64,1`]: "barrier", [`${x + 1},64,-1`]: "barrier", [`${x + 2},64,0`]: "barrier",
    ...(water && { [`${x + 1},64,0`]: "water" }),
  });
  const carried = { 36: { name: "cobblestone", count: 4 } };
  const listed = (x: number) => `Carried to build with: 4 cobblestone. In reach for collect_block: 1 oak_planks (nearest ${x} 64 0).`;
  assert.equal(factsOf({ cells: plankAt(1, true), slots: carried }).facts(), listed(1));
  assert.equal(factsOf({ cells: plankAt(2, false), slots: carried }).facts(), listed(2), "two cells off, dry: the dig reaches it");
  assert.equal(factsOf({ cells: plankAt(2, true), slots: carried }).facts(), `Carried to build with: 4 cobblestone. ${NOTHING_IN_REACH}`);
});

test("a protected region's planks are not in reach", () => {
  const { harness, facts } = factsOf({ cells: bridge(PLANK_WALL) });
  setProtectedRegionsProvider(harness.bot, () => [
    { regionId: 1, dimension: "overworld", min: { x: -1, y: 64, z: 1 }, max: { x: 1, y: 64, z: 1 }, owner: "Other", label: "house", heldBy: "TestBot", peer: false },
  ]);
  assert.equal(facts(), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
});

test("a plank five cells off is listed; one whose face is seen past the dig reach, or six cells off, is not", () => {
  const plankAt = (x: number, y: number) => factsOf({ cells: { "0,63,0": "barrier", [`${x},${y - 1},0`]: "barrier", [`${x},${y},0`]: "oak_planks" } }).facts();
  assert.equal(plankAt(5, 65), `${NOTHING_CARRIED} In reach for collect_block: 1 oak_planks (nearest 5 65 0).`);
  assert.equal(plankAt(5, 67), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`, "a face in sight, the block's centre past the dig reach");
  assert.equal(plankAt(6, 65), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
});

test("a plank collect_block would need the carried planks to seal is not in reach: they are reserved for the request", () => {
  const cells = {
    "0,63,0": "barrier", "1,63,0": "barrier", "1,64,0": "oak_planks",
    "2,64,0": "lava", "2,63,0": "barrier", "3,64,0": "barrier", "2,64,1": "barrier", "2,64,-1": "barrier",
  };
  const facts = (name: string) => factsOf({ cells, slots: { 36: { name, count: 4 } } }).facts();
  assert.equal(facts("oak_planks"), `Carried to build with: 4 oak_planks. ${NOTHING_IN_REACH}`);
  assert.equal(facts("cobblestone"), "Carried to build with: 4 cobblestone. In reach for collect_block: 1 oak_planks (nearest 1 64 0).");
});

test("from water that is no mining stance, a dry plank two cells off is not in reach", () => {
  const cells = {
    "0,63,0": "barrier", "0,64,0": "water", "0,67,0": "barrier", "-1,64,0": "barrier",
    "0,64,1": "barrier", "0,64,-1": "barrier", "2,63,0": "barrier", "2,64,0": "oak_planks",
  };
  assert.equal(factsOf({ cells }).facts(), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
});

test("a plank broken only in place is not in reach of a body held in the air", () => {
  const cells = {
    "0,63,0": "barrier", "1,63,0": "barrier", "1,64,0": "oak_planks", "2,63,0": "barrier", "2,64,0": "water",
    "3,64,0": "barrier", "2,64,1": "barrier", "2,64,-1": "barrier",
  };
  const { harness, facts } = factsOf({ cells, slots: { 36: { name: "cobblestone", count: 4 } } });
  assert.equal(facts(), "Carried to build with: 4 cobblestone. In reach for collect_block: 1 oak_planks (nearest 1 64 0).");
  harness.bot.entity.onGround = false;
  assert.equal(facts(), `Carried to build with: 4 cobblestone. ${NOTHING_IN_REACH}`);
});

test("at most three block names are listed, the nearest first, each with its count", () => {
  const cells = {
    "0,63,0": "barrier",
    "1,63,0": "barrier", "1,64,0": "spruce_planks",
    "-2,63,0": "barrier", "-2,64,0": "dirt",
    "0,63,3": "barrier", "0,64,3": "oak_planks", "1,63,3": "barrier", "1,64,3": "oak_planks",
    "0,63,-4": "barrier", "0,64,-4": "birch_planks",
  };
  assert.equal(
    factsOf({ cells }).facts(),
    `${NOTHING_CARRIED} In reach for collect_block: 1 spruce_planks (nearest 1 64 0), 1 dirt (nearest -2 64 0), 2 oak_planks (nearest 0 64 3).`,
  );
});

test("stone counts only with a tool that gets its drop, which the scaffold list spends", () => {
  const cells = { "0,63,0": "barrier", "1,63,0": "barrier", "1,64,0": "stone" };
  assert.equal(factsOf({ cells }).facts(), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
  assert.equal(
    factsOf({ cells, slots: { 36: { name: "wooden_pickaxe" } } }).facts(),
    `${NOTHING_CARRIED} In reach for collect_block: 1 stone (nearest 1 64 0).`,
  );
});

test("a full inventory with no room for the drop leaves it out of reach, as collect_block would refuse it", () => {
  const slots = (first: { name: string; count: number }) => Object.fromEntries(
    Array.from({ length: 36 }, (_, index) => [9 + index, index === 0 ? first : { name: "oak_log", count: 64 }]),
  );
  const cells = bridge(PLANK_WALL);
  assert.equal(factsOf({ cells, slots: slots({ name: "oak_log", count: 64 }) }).facts(), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
  assert.equal(
    factsOf({ cells, slots: slots({ name: "oak_planks", count: 10 }) }).facts(),
    "Carried to build with: 10 oak_planks. In reach for collect_block: 3 oak_planks (nearest 0 64 1).",
  );
});

test("the carried build block is named with its whole count, the scaffold list first, a log never", () => {
  const carried = (slots: FakeBotOptions["slots"]) => factsOf({ cells: { "0,63,0": "barrier" }, slots }).facts();
  assert.equal(
    carried({ 36: { name: "cobblestone", count: 8 }, 37: { name: "cobblestone", count: 4 }, 38: { name: "oak_planks", count: 30 } }),
    `Carried to build with: 12 cobblestone. ${NOTHING_IN_REACH}`,
  );
  assert.equal(carried({ 36: { name: "oak_planks", count: 3 } }), `Carried to build with: 3 oak_planks. ${NOTHING_IN_REACH}`);
  assert.equal(carried({ 36: { name: "oak_log", count: 5 } }), `${NOTHING_CARRIED} ${NOTHING_IN_REACH}`);
});

test("the escape's first move runs from a supported stance: nothing to leave, nothing sent", async () => {
  const { harness, written } = pinnedFixture("supported");
  await leave(harness);
  assert.deepEqual(written(), []);
});

test("the escape's first move runs from a swimming stance: the swim, and no resend of a cell", async () => {
  const { harness, bot, written } = pinnedFixture("swimming");
  await leave(harness);
  assert.equal(written().filter((entry) => entry.name === "block_place").length, 0);
  assert.ok(Object.values(bot.controlState).every((held) => !held), "the swim returned with every control released");
});

test("the escape's first move runs from an airborne stance held by the server: it asks for the cell under the feet once", async () => {
  const { harness, uses, written } = pinnedFixture("airborne");
  await leave(harness);
  assert.equal(uses().length, 1);
  const packet = uses()[0]!.packet;
  assert.deepEqual({ ...(packet.location as object) }, { x: 3, y: 63, z: 4 }, "the cell under the feet");
  assert.equal(packet.direction, 1);
  assert.equal(packet.hand, 1, "the empty off hand: no item of the bot's is used");
  // Mineflayer's sneak control sends its own `player_input` on a 1.21.4 server (`physics.js:245-275`), beside our shift.
  assert.deepEqual(
    written().map((entry) => entry.name),
    ["player_input", "entity_action", "block_place", "player_input", "entity_action"],
    "crouched for the use, standing after",
  );
});

test("the same cell is asked for when the body sits 0.08 into it, as the ghost-air cycle does", async () => {
  const { harness, uses } = pinnedFixture("airborne", { y: 63.92 });
  await leave(harness);
  assert.deepEqual({ ...(uses()[0]!.packet.location as object) }, { x: 3, y: 63, z: 4 });
});

test("an airborne stance over a cell the client sees solid asks for nothing: the server holds nothing the client lacks", async () => {
  const { harness, written } = pinnedFixture("airborne", { cells: { "3,63,4": "stone" } });
  await leave(harness);
  assert.deepEqual(written(), []);
});

test("the escape's first move runs from a climbing stance: the ladder is the support, nothing is asked", async () => {
  const { harness, written } = pinnedFixture("climbing");
  await leave(harness);
  assert.deepEqual(written(), []);
});

test("a held off-hand item ends the airborne escape without a throw and without a packet", async () => {
  const { harness, written } = pinnedFixture("airborne", { offHand: { name: "shield" } });
  await leave(harness);
  assert.deepEqual(written(), []);
});

test("a server that never answers lets the escape go on: leave resolves, the routes start as escapes", { timeout: 5_000 }, async () => {
  // Its first time packet half a second in: 40 ticks of world age pass at 1.5 s, before the 2 s wall bound.
  const { harness, uses } = pinnedFixture("airborne", { answer: false, server: { phaseMs: 500 } });
  // The server runs on (its world age moves) but never sends the cell: the wait ends on its 40 ticks.
  await leave(harness, 1_600);
  assert.equal(uses().length, 1, "asked once, not retried in a loop");
});
