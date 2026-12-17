import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { HEAD_OFFSETS, bedCells, type Facing } from "./sleep-fixtures.test.js";
import { bedCells as bedCellsOf, forgetOwnBed, ownBedAt, rememberOwnBed } from "./own-beds.js";

const FOOT = new Vec3(2, 64, 0);

test("bedCells gives the same head and foot from the head block and from the foot block, for each facing", () => {
  for (const facing of Object.keys(HEAD_OFFSETS) as Facing[]) {
    const expected = { foot: FOOT, head: FOOT.plus(HEAD_OFFSETS[facing]) };
    const { bot } = createFakeBot({ cells: bedCells("red_bed", FOOT, { facing }) });
    const foot = bot.blockAt(FOOT)!;
    const head = bot.blockAt(expected.head)!;
    assert.deepEqual(bedCellsOf(foot), expected, `facing ${facing}, from the foot block`);
    assert.deepEqual(bedCellsOf(head), expected, `facing ${facing}, from the head block`);
  }
});

test("ownBedAt matches the head and the foot of a remembered bed, and not a bed of another name in the same cells", () => {
  const { bot } = createFakeBot({ cells: bedCells("red_bed", FOOT, { facing: "east" }) });
  const head = FOOT.offset(1, 0, 0);
  rememberOwnBed(bot, bot.blockAt(head)!);

  assert.equal(ownBedAt(bot, FOOT, "red_bed")?.name, "red_bed");
  assert.equal(ownBedAt(bot, head, "red_bed")?.name, "red_bed");
  assert.equal(ownBedAt(bot, FOOT, "blue_bed"), null, "a bed of another name in the same cells is not ours");
  assert.equal(ownBedAt(bot, head, "blue_bed"), null);
  assert.equal(ownBedAt(bot, FOOT.offset(5, 0, 0), "red_bed"), null, "a cell outside the bed matches nothing");

  forgetOwnBed(bot, ownBedAt(bot, FOOT, "red_bed")!);
  assert.equal(ownBedAt(bot, FOOT, "red_bed"), null, "a forgotten bed matches nothing, from either cell");
  assert.equal(ownBedAt(bot, head, "red_bed"), null);
});

test("ownBedAt is per bot: a bed remembered by one bot is not another bot's", () => {
  const first = createFakeBot({ cells: bedCells("red_bed", FOOT) }).bot;
  const second = createFakeBot({ cells: bedCells("red_bed", FOOT) }).bot;
  rememberOwnBed(first, first.blockAt(FOOT)!);
  assert.equal(ownBedAt(second, FOOT, "red_bed"), null);
});
