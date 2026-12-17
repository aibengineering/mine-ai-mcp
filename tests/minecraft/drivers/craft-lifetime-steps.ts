// Steps the native craft lifetime drivers share: server-tick waits, the successor craft and the hostile reflex's receipts.
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { z } from "zod";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import type { Hold, Seams } from "./craft-lifetime-seams.ts";
import { waitServerTicks } from "./server-ticks.ts";

// Empty equipment keeps the measured contact the same adult, unarmed zombie every time (combat-margin.ts `EMPTY_MOB`, not exported there).
const EMPTY_ZOMBIE = "{PersistenceRequired:1b,IsBaby:0b,HandItems:[{},{}],ArmorItems:[{},{},{},{}]}";
/** A server's answer to one packet or command of ours (a close, a slot update, a kill): the plain answer bound. */
export const SETTLE_TICKS = SERVER_ANSWER_TICKS;
/** A claim of the body (worst measured 20 ticks), a call's own end or a reflex outcome: 20 times the worst claim. */
export const ACTION_TICKS = 400;
/** A whole fight (worst measured 100 ticks): 12 times that. */
export const FIGHT_TICKS = 1200;

/** What each wait took, in ticks of world age, for the run's log (the bounds above come from these). One run per client process. */
export const waited: string[] = [];

export const craftItem = (context: ScenarioContext, item: string, count: number, signal?: AbortSignal) =>
  context.call("craft_item", { items: [{ item_name: item, count }] }, { signal });
export const cancelCraft = (context: ScenarioContext) => context.call("cancel_foreground_action", { reason: "r52 T4 cancel" });
export const carried = (bot: Bot, name: string) => bot.inventory.count(bot.registry.itemsByName[name]!.id, null);
export const totalReceipts = (seams: Seams) => seams.crafts.reduce((sum, { receipts }) => sum + receipts, 0);
export const contactAlive = (bot: Bot) => Object.values(bot.entities).some((entity) => entity.name === "zombie");
/** Kills this lane's contacts only: the lanes of a shared server are 512 blocks apart. */
export const KILL_CONTACTS = "/kill @e[type=minecraft:zombie,distance=..48]";

/** Server ticks until `until` holds; the failure names what never came. */
export async function becomes(bot: Bot, label: string, until: () => boolean, ticks = SETTLE_TICKS): Promise<void> {
  const started = bot.time.age;
  const seen = await waitServerTicks(bot, ticks, { until });
  waited.push(`${label}: ${bot.time.age - started}`);
  assert.ok(until(), `${label} did not come within ${ticks} ticks (${seen})`);
}

export const settle = (bot: Bot) => waitServerTicks(bot, SETTLE_TICKS);

export function tableIn(bot: Bot): Block {
  const found = bot.findBlock({ matching: bot.registry.blocksByName.crafting_table!.id, maxDistance: 4 });
  assert.ok(found, "no crafting table in reach");
  return found;
}

/** The window a hold parked at, or a failure naming the action's own end when it ended before it was parked (no hang to the goal timeout). */
export async function parkedBefore<T>(held: { reached: Promise<T> }, ending: Promise<unknown>, what: string): Promise<T> {
  const ended = ending.then(
    (result) => { throw new Error(`${what} ended before it was parked: ${(result as Partial<ScenarioCall>)?.summary ?? "resolved"}`); },
    (error: unknown) => { throw new Error(`${what} failed before it was parked: ${String(error)}`); },
  );
  return Promise.race([held.reached, ended]);
}

/**
 * The old call goes on; it must end having written no window click (and the caller may check the closes). Counts are read
 * the moment the abandoned native call settles: the resumed attempt waits for that call before it plans
 * (`settlePendingNativeCrafts`), so every write up to then is the old call's.
 */
export async function releaseHeldCall(bot: Bot, seams: Seams, held: Hold): Promise<NonNullable<Seams["crafts"][number]["atEnd"]>> {
  const call = seams.crafts.at(-1);
  assert.ok(call, "no native craft call is held");
  seams.writes.reset(100);
  held.release();
  await held.ended;
  await becomes(bot, "end of the abandoned native call", () => call.done, ACTION_TICKS);
  assert.ok(call.atEnd);
  assert.equal(call.atEnd.clicks, 0, `the abandoned call wrote window clicks after its end: ${call.atEnd.detail}`);
  return call.atEnd;
}

export async function successorCrafts(context: ScenarioContext, item = "spruce_stairs", count = 4): Promise<void> {
  const next = await craftItem(context, item, count);
  assert.equal(next.result.status, "succeeded", `successor craft: ${next.summary}`);
}

const outcomeSchema = z.object({ outcome: z.object({ response: z.string(), outcome: z.string() }) });

/** Hostile reflex receipts: whether it claimed the body, each settled outcome, and who holds the body now. */
export function watchReflex(context: ScenarioContext, seams: Seams) {
  assert.ok(context.onSurvivalReceipt, "the scenario host gives no survival receipts");
  // `callsWhenReleased`: how many native craft calls existed when the body first left the reflex (the request must not craft before).
  const state = { claimed: false, outcomes: [] as string[], bodyOwner: null as string | null, callsWhenReleased: null as number | null };
  seams.defer(context.onSurvivalReceipt((receipt) => {
    const owner = receipt.status.owner.current;
    if (state.bodyOwner === "hostile_reflex" && owner !== "hostile_reflex") state.callsWhenReleased ??= seams.crafts.length;
    state.bodyOwner = owner;
    if (receipt.source !== "hostile_reflex") return;
    if (receipt.kind === "claim") state.claimed = true;
    const outcome = receipt.kind === "outcome" ? outcomeSchema.safeParse(receipt.evidence) : null;
    if (outcome?.success) state.outcomes.push(`${outcome.data.outcome.response}/${outcome.data.outcome.outcome}`);
  }));
  return state;
}

/** At the held store: a zombie three blocks away, the reflex's claim, then the attempt's table closed. */
export async function reflexTakesBody(context: ScenarioContext, seams: Seams, held: Hold, crafting: Promise<ScenarioCall>) {
  const { bot } = context;
  const reflex = watchReflex(context, seams);
  const window = await parkedBefore(held, crafting, "the craft");
  bot.chat(`/execute at @s run summon minecraft:zombie ~3 ~ ~ ${EMPTY_ZOMBIE}`);
  // A contact that never appears is the summon's failure; one that appears and is never answered is the reflex's.
  await becomes(bot, "summoned contact in view", () => contactAlive(bot));
  await becomes(bot, "reflex claim of the body", () => reflex.claimed, ACTION_TICKS)
    .catch((error: Error) => { throw new Error(`${error.message}; contact ${contactAlive(bot) ? "present" : "absent"}`); });
  await becomes(bot, "close of the preempted attempt's table", () => bot.currentWindow !== window);
  return reflex;
}
