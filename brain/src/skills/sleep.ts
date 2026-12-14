// The `sleep` skill: one runtime sleep; after an evening day use, a wait for the bed window and one more; and at night
// where a carried bed has no safe zone, the shelter dug for it.
import { sleepResultSchema } from "#src/actions/sleep/contract.js";
import { SERVER_CLOCK_STOPPED_MS } from "#src/world/world-age.js";
import type { Step } from "../actions.ts";
import { BEDTIME_START_TICK, bedtimeActive } from "../agent/situations.ts";
import type { ActOutcome } from "../body.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import { bedShelterFlow } from "../shelter/bed-shelter.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { sleepMs } from "../wall-timers.ts";
import { shelterNight } from "./dig-shelter.ts";
import { resultOf } from "./single-action.ts";

/** How often the wait for the bed window reads the status. */
const BED_WINDOW_POLL_MS = 1_000;

/**
 * Sleeps. An evening day use is not yet the night the step was chosen for: it waits for the bed window and calls once
 * more (review 2026-12-08 shelter-2 S1). A night `[BED_NO_SAFE_ZONE]` digs the bed shelter (owner 2026-12-07), by day it
 * is the step's failure. A take-back other than `taken` in the first answer stays ahead of the second answer's words.
 */
export async function sleep(context: SkillContext, _step: Extract<Step, { skill: "sleep" }>, why: string): Promise<SkillResult> {
  const useBed = () => context.body.act("sleep", {}, why, { signal: context.signal });
  const outcome = await useBed();
  const evening = context.signal.aborted ? null : await eveningDayUseStatus(context.runtime, outcome);
  if (evening === null) return await answerOf(context, outcome);
  const window = await awaitBedWindow(context, evening);
  if (window === "stopped") return { status: "stopped" };
  if (window === "ended") return await answerOf(context, outcome);
  // A take-back that did not take the bed back is the bed's news: the second answer's words come after it.
  const left = takeBackLeft(outcome);
  const result = await answerOf(context, await useBed());
  if (left === null || result.status === "stopped") return result;
  return { ...result, detail: `${left} ${result.detail}` };
}

/**
 * The words of an evening day take-back that did not take the bed back (`failed`, `gone`, `kept_*`), as the runtime
 * sent them; null for `taken` or an answer with no take-back.
 */
function takeBackLeft(outcome: ActOutcome): string | null {
  const use = sleepResultSchema.safeParse(outcome.result).data?.sleep;
  return use?.bedTakeBack && use.bedTakeBack.outcome !== "taken" ? use.observation : null;
}

/** Said after a day `[BED_NO_SAFE_ZONE]`: what this step does about it at night (`answerOf`). */
const NIGHT_DIGS_POCKET = "At night, sleep digs a pocket for your carried bed itself where the ground allows.";

/** The step's answer to one settled `sleep` call: the bed shelter for a night no safe zone, else the call's own words. */
async function answerOf(context: SkillContext, outcome: ActOutcome): Promise<SkillResult> {
  if (context.signal.aborted) return { status: "stopped" };
  if (outcome.code === "BED_NO_SAFE_ZONE") {
    if (await shelterNight(context.runtime)) return await shelterWithBed(context);
    return { status: "failed", detail: `${outcome.error ?? `sleep ${outcome.status}`} ${NIGHT_DIGS_POCKET}` };
  }
  // A night call answers only once the bot is out of bed, and a day call sets the respawn point or takes the bed back: the
  // detail is what the action observed, "slept" only for an unreadable answer (report 2026-11-29-p410sc-sleep-answer-analysis).
  return resultOf("sleep", outcome, (result) => sleepResultSchema.safeParse(result).data?.sleep?.observation ?? "slept");
}

/** {@link shelterNight} of a status already read, so that one look at the clock is one read. */
const isShelterNight = (snapshot: BotSnapshot) => shelterNight({ status: () => Promise.resolve(snapshot) });

/**
 * The status to wait from when the bed was only used by day (respawn point set, or the bed taken back) in an evening,
 * else null. The hour is the answer's own, at which the runtime chose the day use: a use that ran past the window's
 * start still owes its night.
 */
async function eveningDayUseStatus(runtime: BotRuntime, outcome: ActOutcome): Promise<BotSnapshot | null> {
  if (outcome.status !== "succeeded") return null;
  const use = sleepResultSchema.safeParse(outcome.result).data?.sleep;
  if (!use || use.asleep || use.morning || !(use.respawnSet || use.bedTakeBack) || use.timeOfDay >= BEDTIME_START_TICK) return null;
  // A status that cannot be read starts no wait: the day use stays the step's answer.
  const snapshot = await runtime.status().catch(() => null);
  return snapshot !== null && await isShelterNight(snapshot) ? snapshot : null;
}

/**
 * Waits where she stands for the bed window: no shelter phase, so another choice ends the step as any `sleep`. `stopped`:
 * the step was aborted, or she died since `before` (no action runs here to be cancelled by it). `ended`: no night to wait
 * for any more (another dimension, a skipped night), no status to read, or a time of day that stood still for
 * {@link SERVER_CLOCK_STOPPED_MS}. Only a time of day that moved shows the step alive.
 */
async function awaitBedWindow(context: SkillContext, before: BotSnapshot): Promise<"open" | "ended" | "stopped"> {
  let timeOfDay: number | undefined;
  let movedAt = monotonicNow();
  for (;;) {
    const snapshot = await sleepMs(BED_WINDOW_POLL_MS, context.signal).then(() => context.runtime.status()).catch(() => null);
    if (context.signal.aborted) return "stopped";
    if (snapshot === null) return "ended";
    // A respawn restores health before the next read: the durable death record tells of it too.
    if (snapshot.health <= 0 || (snapshot.lastDeath != null && snapshot.lastDeath.observedAt !== before.lastDeath?.observedAt)) return "stopped";
    if (bedtimeActive(snapshot)) return "open";
    if (!await isShelterNight(snapshot)) return "ended";
    const read = snapshot.clock?.timeOfDay;
    if (read !== timeOfDay) {
      if (timeOfDay !== undefined) context.alive?.();
      timeOfDay = read;
      movedAt = monotonicNow();
    } else if (monotonicNow() - movedAt >= SERVER_CLOCK_STOPPED_MS) return "ended";
  }
}

/** The bed shelter with what a `dig_shelter` step gets, and the hook that tells the host she is sheltering. */
async function shelterWithBed(context: SkillContext): Promise<SkillResult> {
  const snapshot = await context.runtime.status();
  return await bedShelterFlow({
    runtime: context.runtime,
    body: context.body,
    signal: context.signal,
    areas: context.areas ?? [],
    needed: context.needed?.(snapshot),
    alive: context.alive,
    dayCame: async () => !(await shelterNight(context.runtime)),
    onHole: context.rememberShelter,
    shelterPhase: context.shelterPhase,
  }, context.shelterExitRequested);
}
