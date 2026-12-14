// The shelter's knock boundaries (P4-26 D1): the nested wall and margin transactions stay unclaimed, so the footing reflex
// takes a knock there and the partial shell is left as built.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createMovements, exactBlockGoal } from "../../navigation/index.js";
import { SEALED_BOX } from "../../test-support/shelter-shell.js";
import { HIDE_FROM, knockedHide, knockedReflexes, type KnockedHide } from "./hide-knock-fixture.test.js";

/** How long a held placement takes before the server's answer; the knock comes inside it. */
const HELD_PLACEMENT_MS = 600;
const KNOCK_INTO_PLACEMENT_MS = 100;

type Placement = (...args: unknown[]) => Promise<void>;

/**
 * Hold every placement open, and knock inside the `at`th one; `refuse` ends that one as an unanswered placement ends
 * (the message of `mineflayer/lib/plugins/place_block.js:81`). Returns the count of placements still held.
 */
function knockDuringPlacement(f: KnockedHide, at: number, refuse: boolean, knock: () => void): () => number {
  const place = (Reflect.get(f.bot, "_placeBlockWithOptions") as Placement).bind(f.bot);
  let placements = 0;
  let held = 0;
  Reflect.set(f.bot, "_placeBlockWithOptions", async (...args: unknown[]) => {
    const ordinal = ++placements;
    if (ordinal === at) f.clock.after(KNOCK_INTO_PLACEMENT_MS, knock);
    held++;
    try {
      await f.clock.sleep(HELD_PLACEMENT_MS);
      if (ordinal === at && refuse) throw new Error("Event blockUpdate did not fire within timeout of 5000ms");
      await place(...args);
    } finally {
      held--;
    }
  });
  return () => held;
}

/** The cells around the shelter feet that hold `name`: what the hide has built so far. */
function built(f: KnockedHide, name: string): string[] {
  const cells: string[] = [];
  for (let x = -2; x <= 2; x++) for (let y = 64; y <= 67; y++) for (let z = -2; z <= 2; z++)
    if (f.bot.blockAt(new Vec3(x, y, z))?.name === name) cells.push(`${x},${y},${z}`);
  return cells;
}

const carried = (f: KnockedHide, name: string) =>
  f.bot.inventory.items().filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0);

const UNCLAIMED = ["wall-clearance dig", "delayed placement", "refused placement", "margin placement"] as const;

/** A shell one block short on the threat's side: the hide places that block, then its margin pass begins. */
const OPEN_TOWARD_THREAT = Object.fromEntries(Object.entries(SEALED_BOX).filter(([cell]) => cell !== "-1,65,0"));

/** Server ticks the navigate out of each partial shell may take: twice the worst measured span (48 at 20 tps, 34 at 10). */
const LEAVE_TICKS = 96;

for (const rate of [20, 10]) for (const phase of UNCLAIMED) {
  test(`the footing reflex takes a knock in a ${phase} and a fresh navigate leaves the partial shell at ${rate} tps`, async () => {
    const dirt = { carried: { cobblestone: 32, iron_pickaxe: 1 } };
    await using f = knockedHide({ ...dirt, rate, health: 6, food: 4, entities: HIDE_FROM,
      ...(phase === "wall-clearance dig" ? { cells: { "1,65,0": "nether_brick_fence" } } : {}),
      ...(phase === "margin placement" ? { cells: OPEN_TOWARD_THREAT } : {}) });
    await using reflexes = await knockedReflexes(f);
    const standing = built(f, "cobblestone").length;
    let claimedAtKnock: boolean | undefined;
    const knock = () => { claimedAtKnock = f.footingClaim.owned(); f.knock(); };
    let held = () => 0;
    if (phase === "wall-clearance dig") {
      const release = f.server.onPacket("block_dig", (data) => {
        if ((data as { status: number }).status !== 0) return;
        release();
        f.clock.after(KNOCK_INTO_PLACEMENT_MS, knock);
      });
    } else held = knockDuringPlacement(f, phase === "margin placement" ? 2 : 3, phase === "refused placement", knock);
    await reflexes.until(() => claimedAtKnock !== undefined, `the ${phase} must be reached`);
    assert.equal(claimedAtKnock, false, "the nested transaction is not an owned phase");
    await reflexes.until(() => reflexes.footingTakeovers() > 0, "the footing reflex must take this knock");
    f.entities.remove(7);
    await reflexes.until(() => reflexes.outcomes().length > 0, "the interrupted hide must settle");
    await reflexes.until(() => !f.footingRecovery.needed && !f.footingRecovery.active && held() === 0,
      "the footing reflex must land and the held placement settle");
    const walls = built(f, "cobblestone");
    assert.equal(walls.length - standing, 32 - carried(f, "cobblestone"), "every spent block stands: nothing is lost or reserved twice");
    if (phase !== "margin placement") assert.ok(walls.length > 0, "the blocks placed before the knock stay");
    await f.clock.advance(60_000);
    assert.deepEqual(reflexes.outcomes().map((outcome) => outcome.outcome), ["cancelled"], "one settlement");
    assert.equal(reflexes.driver.answered.snapshot().filter((entry) => entry.response === "hide").length, 0);
    assert.equal(f.recoveries.length, 1, "one recovery, the footing reflex's own");
    assert.equal(f.footingClaim.owned(), false);
    const start = f.server.gameTime;
    let arrivedAt = 0;
    const next = await f.clock.settle(f.navigation.navigate({ movements: createMovements(f.bot), goal: exactBlockGoal({ x: 4, y: 64, z: 3 }) })
      .then((route) => { arrivedAt = f.server.gameTime; return route; }), 60_000);
    assert.equal(next.status, "completed", JSON.stringify(next));
    assert.ok(arrivedAt - start <= LEAVE_TICKS, `left the partial shell in ${arrivedAt - start} server ticks`);
  });
}
