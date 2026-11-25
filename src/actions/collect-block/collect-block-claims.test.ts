// collect_block passes over blocks inside others' sign claims unless asked otherwise (plan 2026-11-25-sign-claims T4, spec D6).
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { parseCollectBlockRequest } from "./index.js";
import { collectBlock } from "./collect-block.js";
import { mine } from "../../navigation/processes/mining/mine-process.js";
import { scanMineTargets } from "../../navigation/processes/mining/mine-target-scan.js";
import { SignMemory } from "../../bot-data/sign-claims.js";
import type { SignClaim } from "../../world/sign-claim.js";
import type { SignObservation } from "../../bot-data/sign-observations.js";
import { setSignClaimsProvider } from "../../world/claim-provider.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { CarriedCounts } from "../../test-support/carried-counts.js";
import { type MineRun, shoreNavigation } from "../../test-support/collection-navigation.js";
import { type FakeHarness, createFakeBot } from "../../test-support/fake-bot/index.js";

/** The plank inside the claimed room, nearer the bot than the one outside: the scan's nearest-first order would pick it. */
const INSIDE = new Vec3(1, 64, 0);
const OUTSIDE = new Vec3(-2, 64, 0);
const SEEN = new Date("2026-11-25T10:00:00.000Z");

const tomSign: SignObservation = {
  dimension: "overworld", position: { x: 0, y: 65, z: -2 }, block: "oak_sign",
  front: ["Tom", "", "", ""], back: ["", "", "", ""],
};
const tomRoom = (owner: string): SignClaim => ({
  owner, kind: "structure", pending: false, min: { x: 0, y: 63, z: -1 }, max: { x: 2, y: 66, z: 1 }, door: { x: 0, y: 64, z: -1 },
});

/**
 * Navigation is never asked for a route (`shoreNavigation`): the real target scan with the request's own `canMine`, then the nearest block target broken as the server would
 * answer (cell air, one plank carried); no target left: the real mine process settles the run (its rejection text).
 */
const breakNearestScanned = (harness: FakeHarness): MineRun => async (bot, mining) => {
  const scan = scanMineTargets(bot, mining, { blockCells: new Set(), blockStances: new Map(), stanceRefusals: new Map(), dropEntities: new Set() });
  const target = scan.targets.find((candidate) => candidate.kind === "block");
  if (target === undefined) return mine(bot, mining);
  harness.world.setCell(new Vec3(target.position.x, target.position.y, target.position.z), "air");
  new CarriedCounts(harness.inventory, bot.registry).set(bot.registry.itemsByName.oak_planks!.id, 1);
  return { status: "satisfied", broken: [target.position], reason: null };
};

/** A bot beside Tom's claimed room, with the planks named, reading claims from a `SignMemory` that holds `owner`'s room. */
function besideClaimedRoom(t: test.TestContext, planks: readonly Vec3[], owner = "Tom", provider = true) {
  const cells = Object.fromEntries(planks.map((cell) => [`${cell.x},${cell.y},${cell.z}`, "oak_planks"]));
  const harness = createFakeBot({ groundY: 63, cells, position: new Vec3(0.5, 64, 0.5) });
  const memory = new SignMemory(temporaryBotData({ closeAfter: t }), harness.bot.username);
  memory.record(tomSign, tomRoom(owner === "self" ? harness.bot.username : owner), SEEN);
  if (provider) setSignClaimsProvider(harness.bot, () => memory);
  const collect = (input: Record<string, unknown>) =>
    collectBlock(harness.bot, shoreNavigation(harness), parseCollectBlockRequest({ block_name: "oak_planks", ...input }), {}, undefined, breakNearestScanned(harness));
  const blockAt = (cell: Vec3) => harness.bot.blockAt(cell)?.name;
  return { harness, collect, blockAt };
}

test("a block inside an others' claim is passed over for one outside", async (t) => {
  const { collect, blockAt } = besideClaimedRoom(t, [INSIDE, OUTSIDE]);
  const result = await collect({});
  assert.equal(result.status, "succeeded");
  assert.equal(blockAt(OUTSIDE), "air");
  assert.equal(blockAt(INSIDE), "oak_planks");
});

test("only claimed blocks: failed, the text names the claim and ignore_claims; the same ask with ignore_claims collects", async (t) => {
  const { collect, blockAt } = besideClaimedRoom(t, [INSIDE]);
  const refused = await collect({});
  assert.equal(refused.status, "failed");
  assert.ok(refused.error?.includes('inside a place claimed by a sign ("Tom")'), refused.error);
  assert.ok(refused.error?.includes("set ignore_claims: true to take them anyway, or look elsewhere"), refused.error);
  assert.equal(blockAt(INSIDE), "oak_planks");
  const taken = await collect({ ignore_claims: true });
  assert.equal(taken.status, "succeeded");
  assert.equal(blockAt(INSIDE), "air");
});

// Guards of what keep-off leaves alone: each takes the nearer, claimed plank and leaves the one outside.
for (const [name, owner, provider, input] of [
  ["an exact target inside a claim is collected", "Tom", true, { x: INSIDE.x, y: INSIDE.y, z: INSIDE.z }],
  ["own claims are not passed over", "self", true, {}],
  ["no provider: the nearest block is taken as before", "Tom", false, {}],
] as const) {
  test(name, async (t) => {
    const { collect, blockAt } = besideClaimedRoom(t, [INSIDE, OUTSIDE], owner, provider);
    assert.equal((await collect(input)).status, "succeeded");
    assert.deepEqual([blockAt(INSIDE), blockAt(OUTSIDE)], ["air", "oak_planks"]);
  });
}
