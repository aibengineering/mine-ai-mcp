// A hide the bot dies in keeps its evidence (plan 2026-12-11-l5-hurt-no-food Task 2, D4): the reflex aborts the response
// with `BodyAbort({ kind: "death" })` (`control/driver.ts` `#death`), the hide never returns its result, and the hostile
// outcome used to say `hide: null`. The real hostile reflex, driver and hide run on the shared fake; each case ends the
// hide at one phase and reads the outcome the reflex published.
import assert from "node:assert/strict";
import test from "node:test";
import { enclosedInPlace } from "./hide.js";
import { HIDE_FROM, knockedHide, knockedReflexes, type KnockedHide } from "./hide-knock-fixture.test.js";

/** Too few blocks to wall in, so the hide digs its shaft first (as `hide-knocks-p426.test.ts`). */
const SHAFT = { carried: { dirt: 5, iron_pickaxe: 1 } };
/** Enough blocks to wall in where the bot stands, with more than `WALL_IN_BLOCKS` left over for the margin pass. */
const RING = { carried: { cobblestone: 32 } };
/** Food the cases start with: the receipt keeps the food at the death, not at the end of the unwinding. */
const FOOD = 4;

interface DiedHide {
  readonly kind: string; readonly error?: string; readonly dug: number; readonly walled: number; readonly capped: boolean;
  readonly swings: number; readonly knocks: number; readonly healthAfter: number; readonly hungerAfter: number;
}
type Rate = 20 | 10 | "stopped";
/** Calls `end` at the moment of the phase under test. */
type Arm = (f: KnockedHide, end: () => void) => void;

const rateName = (rate: Rate) => rate === "stopped" ? "a stopped server" : `${rate} tps`;

/** The second shaft dig starts: the first cell is broken and landed in, the second is being dug. */
const secondDig: Arm = (f, end) => {
  let starts = 0;
  const release = f.server.onPacket("block_dig", (data) => {
    if ((data as { status: number }).status !== 0 || ++starts < 2) return;
    release();
    f.clock.after(100, end);
  });
};

/**
 * A knock lands 150 ms into the first dig (the footing recovery's own phase), and the bot dies as the third dig starts: the
 * second start retries the knocked cell, the third is the next cell, so one cell is broken and one knock was recovered.
 */
const knockedThenThirdDig: Arm = (f, end) => {
  let starts = 0;
  const release = f.server.onPacket("block_dig", (data) => {
    if ((data as { status: number }).status !== 0) return;
    starts += 1;
    if (starts === 1) f.clock.after(150, f.knock);
    if (starts < 3) return;
    release();
    f.clock.after(100, end);
  });
};

/** The shell stands (the cap is placed), then `afterShellMs` of fake time pass: the margin pass or the hold is under way. */
const shellStands = (afterShellMs: number): Arm => (f, end) => {
  const watch = () => {
    if (!enclosedInPlace(f.bot)) return;
    f.bot.off("physicsTick", watch);
    f.clock.after(afterShellMs, end);
  };
  f.bot.on("physicsTick", watch);
};

/** The first block the hide places once the shell stands: a margin pass placement (the shell is whole, so no other pass places). */
const firstMarginPlacement: Arm = (f, end) => {
  const watch = () => {
    if (!enclosedInPlace(f.bot)) return;
    f.bot.off("physicsTick", watch);
    const release = f.server.onPacket("block_place", () => { release(); end(); });
  };
  f.bot.on("physicsTick", watch);
};

/** The response's own preparation (`prepareBotForMovement`) runs: the hide has not begun. */
const inPreparation: Arm = (f, end) => {
  const cancel = f.navigation.cancel.bind(f.navigation);
  f.navigation.cancel = (reason) => {
    cancel(reason);
    if (reason === "foreground action preparation") end();
  };
};

/**
 * Run the hide under the real reflexes, end it where `arm` says (the bot dies as the server sent it, or a higher reflex takes
 * the body), and read the outcome the hostile reflex published. At the end nothing of the hide is left (T6).
 */
async function hideThatEnds(rate: Rate, arm: Arm, options: { readonly exit?: "death" | "fire"; readonly supplies?: typeof SHAFT | typeof RING } = {}) {
  await using f = knockedHide({ ...(options.supplies ?? SHAFT), health: 6, food: FOOD, entities: HIDE_FROM, rate: rate === "stopped" ? 20 : rate });
  await using reflexes = await knockedReflexes(f);
  const clean = f.leavesNothing();
  let ended = false;
  arm(f, () => {
    ended = true;
    if (options.exit === "fire") reflexes.setFire();
    else f.combat.setHealth(0);
    // A death is a server packet: the server stops after the client has heard it, never before.
    if (rate === "stopped") f.server.stop();
  });
  await reflexes.until(() => ended, "the exit must happen inside the response");
  await reflexes.until(() => reflexes.outcomes().length > 0, "the response must settle");
  const outcomes = reflexes.outcomes();
  assert.equal(outcomes.length, 1, JSON.stringify(outcomes));
  await clean();
  return outcomes[0]! as typeof outcomes[number] & { readonly hide?: DiedHide | null };
}

const diedFields = ({ hide }: { readonly hide?: DiedHide | null }) => {
  const { kind, error, dug, walled, capped, swings, knocks, healthAfter, hungerAfter } = hide ?? {};
  return { kind, error, dug, walled, capped, swings, knocks, healthAfter, hungerAfter };
};
const DIED = { kind: "failed", error: "The bot died during the hide", walled: 0, swings: 0, knocks: 0, healthAfter: 0, hungerAfter: FOOD };

for (const rate of [20, 10, "stopped"] as const) {
  test(`a death during the shaft dig keeps the cells dug in the outcome's hide at ${rateName(rate)}`, async () => {
    const outcome = await hideThatEnds(rate, secondDig);
    assert.equal(outcome.outcome, "bot_died");
    assert.deepEqual(diedFields(outcome), { ...DIED, dug: 1, capped: false });
  });

  for (const [phase, arm] of [["as the shell closes", shellStands(0)], ["in the recovery hold", shellStands(2_000)]] as const) {
    test(`a death ${phase} keeps the capped shaft in the outcome's hide at ${rateName(rate)}`, async () => {
      const outcome = await hideThatEnds(rate, arm);
      assert.equal(outcome.outcome, "bot_died");
      assert.deepEqual(diedFields(outcome), { ...DIED, dug: 3, capped: true });
    });
  }

  test(`a death in the margin pass keeps the walled ring in the outcome's hide at ${rateName(rate)}`, async () => {
    const outcome = await hideThatEnds(rate, firstMarginPlacement, { supplies: RING });
    assert.equal(outcome.outcome, "bot_died");
    const fields = diedFields(outcome);
    assert.deepEqual(fields, { ...DIED, dug: 0, capped: true, walled: fields.walled });
    assert.ok((fields.walled ?? 0) > 0, "the ring's walls are counted");
  });

  test(`a hide a higher reflex takes over with the bot alive keeps hide: null in the cancelled outcome at ${rateName(rate)}`, async () => {
    const outcome = await hideThatEnds(rate, secondDig, { exit: "fire" });
    assert.equal(outcome.outcome, "cancelled");
    assert.equal(outcome.hide ?? null, null);
  });
}

test("a death after a footing recovery keeps the knock in the outcome's hide", async () => {
  const outcome = await hideThatEnds(20, knockedThenThirdDig);
  assert.equal(outcome.outcome, "bot_died");
  assert.deepEqual(diedFields(outcome), { ...DIED, dug: 1, capped: false, knocks: 1 });
});

test("a death before the hide began, in the response's preparation, keeps hide: null", async () => {
  const outcome = await hideThatEnds(20, inPreparation);
  assert.equal(outcome.outcome, "bot_died");
  assert.equal(outcome.hide ?? null, null);
});
