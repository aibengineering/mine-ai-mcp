// Helpers shared by the bed shelter tests: the night rig on the fake runtime, canned outcomes, one flow run.
import assert from "node:assert/strict";
import { sleepOutcomes, type SleepEvidence } from "#src/actions/sleep/contract.ts";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { Body, INSTANT_TYPING, type ActOutcome } from "../body.ts";
import type { Position } from "../runtime-client.ts";
import { FakeRuntime } from "../testing.ts";
import { bedShelterFlow } from "./bed-shelter.ts";
import type { ShelterContext } from "./resume.ts";

/** Quick clocks for a night in the fake: the landing and the wait slices last milliseconds. */
const FAST = { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 };
/** The middle of cell 0 64 0: the bot stands over its hole. */
const SURFACE = { x: 0.5, y: 64, z: 0.5 };
/** The shaft floor of the hole dug at 0 64 0, and its bed pocket east of it, in dig order. */
export const FLOOR = { x: 0, y: 61, z: 0 };
export const POCKET = [{ x: 1, y: 61, z: 0 }, { x: 1, y: 62, z: 0 }, { x: 2, y: 61, z: 0 }, { x: 2, y: 62, z: 0 }];
/** The game's bed window opens at this time of day (`BEDTIME_START_TICK`). */
export const BEDTIME = 12_542;

const BED = { x: 1, y: 61, z: 0 };
export const TAKEN = `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.taken("white_bed", BED)}`;
export const takeBack = (outcome: "taken" | "gone" | "failed") => ({ outcome, position: BED });

/** A `sleep` action result as the runtime's contract shapes it. */
export function sleepEvidence(overrides: Partial<SleepEvidence>): SleepEvidence {
  return { asleep: false, morning: true, respawnSet: true, timeOfDay: 0, placedBed: true, bedPosition: BED, observation: TAKEN, ...overrides };
}

/**
 * A fake bot at night on flat dirt: a dig under its feet moves it down into the dug cell, a dig of a cell already air
 * fails (`raw-action.ts`: the block did not change), a placed block appears beside its support, a `navigate` puts it on
 * its target (a range-1 climb one cell under it, on its scaffold: facts `houses-night-shelter-end-state.md` "Mine
 * Labs"), and the day comes with the answer of a `sleep` that reaches the morning.
 * `lateFallAt`: a dig at that y does not move the bot, as a client that shows the fall late; assumed, not measured
 * (unverified: run 54 shows only the 3 s unseen fall and a `navigate` that succeeded later).
 * `placeFails`: the first N `place` calls are refused as run 54's were and change nothing.
 */
export function rig(options: { readonly timeOfDay?: number; readonly lateFallAt?: number; readonly placeFails?: number } = {}) {
  const runtime = new FakeRuntime();
  const faults = { placeFails: options.placeFails ?? 0 };
  const night = { over: false };
  const controller = new AbortController();
  const moveTo = (x: number, y: number, z: number) => { runtime.snapshot = { ...runtime.snapshot, position: { x, y, z } }; };
  const setTime = (timeOfDay: number) => { runtime.snapshot = { ...runtime.snapshot, clock: { phase: "night", minutesUntilChange: null, timeOfDay } }; };
  runtime.snapshot = { ...runtime.snapshot, position: SURFACE, inventory: [{ name: "dirt", count: 4 }, { name: "white_bed", count: 1 }] };
  setTime(options.timeOfDay ?? BEDTIME);
  runtime.succeedEffects.raw_action = (input) => {
    const [x, y, z] = [Number(input.x), Number(input.y), Number(input.z)];
    const here = runtime.snapshot.position;
    if (input.operation === "dig") {
      runtime.world.set(`${x},${y},${z}`, "air");
      if (x === Math.floor(here.x) && z === Math.floor(here.z) && y < here.y && y !== options.lateFallAt) moveTo(x + 0.5, y, z + 0.5);
    }
    // The roof goes on the support's west face (the support is the hole's east neighbour).
    if (input.operation === "place") runtime.world.set(`${x - 1},${y},${z}`, String(input.block_name));
  };
  runtime.succeedEffects.navigate = (input) => {
    const [x, y, z] = [Number(input.x), Number(input.y), Number(input.z)];
    if (input.range === 0) return moveTo(x + 0.5, y, z + 0.5);
    for (const under of [y - 3, y - 2]) runtime.world.set(`${x},${under},${z}`, "dirt");
    moveTo(x + 0.5, y - 1, z + 0.5);
  };
  const body = new Body(runtime, () => undefined, INSTANT_TYPING);
  const act = body.act.bind(body);
  /** Every tool asked of the body, those it never submits after a stop included. */
  const asked: string[] = [];
  body.act = async (tool, input, reason, actOptions) => {
    asked.push(tool);
    if (tool === "raw_action" && input.operation === "place" && faults.placeFails > 0) {
      faults.placeFails -= 1;
      const cell = `(${Number(input.x) - 1}, ${String(input.y)}, ${String(input.z)})`;
      runtime.failNext.raw_action = { error: `[RAW_ACTION_FAILED] Server processed placement, but block at ${cell} is still air` };
    }
    const isAir = tool === "raw_action" && input.operation === "dig" && runtime.world.get(`${String(input.x)},${String(input.y)},${String(input.z)}`) === "air";
    return isAir ? NOT_OBSERVED : act(tool, input, reason, actOptions);
  };
  const context: ShelterContext = {
    runtime,
    body,
    signal: controller.signal,
    areas: [],
    dayCame: async () => night.over,
    timings: FAST,
  };
  /** The next `sleep` call settles as `status` with this evidence; the day comes with a morning answer. */
  const answerSleep = (evidence: SleepEvidence = sleepEvidence({ bedTakeBack: takeBack("taken") })) => {
    runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: evidence }, effect: () => { night.over = evidence.morning; } };
  };
  /** A refusal after the bed went down carries the bed's evidence (`sleep.ts` `hostileSleepFailure`). */
  const refuseSleep = (error: string, effect?: () => void) => {
    runtime.failNext.sleep = { error, ...(effect !== undefined && { effect }), result: { status: "failed", error, sleep: sleepEvidence({ morning: false, respawnSet: false, observation: error }) } };
  };
  /** The two cells a placed bed takes in the pocket, with the game's `beds` tag; she carries it no more. */
  const placeBed = () => {
    runtime.blockTags = { ...runtime.blockTags, white_bed: ["beds"] };
    runtime.snapshot = { ...runtime.snapshot, inventory: runtime.snapshot.inventory.filter((stack) => stack.name !== "white_bed") };
    for (const x of [1, 2]) runtime.world.set(`${x},61,0`, "white_bed");
  };
  /** The next `sleep` call is a day use: the respawn is set and the bed stays (`sleep.ts` `setRespawnAtBed`). */
  const answerDayUse = () => {
    runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence({ morning: false, placedBed: false, observation: sleepOutcomes.daytimeRespawnSet(100) }) } };
  };
  const calls = (tool: string) => runtime.submitted.filter((call) => call.tool === tool).map((call) => call.input);
  const raw = (operation: string) => calls("raw_action").filter((input) => input.operation === operation);
  const digs = () => raw("dig").map(({ x, y, z }) => ({ x, y, z }));
  /** Every body call as one word, in order. */
  const order = () => runtime.submitted.map((call) => (call.tool === "raw_action" ? String(call.input.operation) : call.tool));
  /** Runs `then` after the first body call `matches` names. */
  const after = (matches: (input: Readonly<Record<string, unknown>>) => boolean, then: () => void) => {
    const effect = runtime.succeedEffects.raw_action!;
    let done = false;
    runtime.succeedEffects.raw_action = (input) => { effect(input); if (!done && matches(input)) { done = true; then(); } };
  };
  return { runtime, context, controller, night, faults, moveTo, setTime, answerSleep, answerDayUse, refuseSleep, placeBed, asked, calls, raw, digs, order, after };
}

export type Rig = ReturnType<typeof rig>;
/** A slab floor under every hole the search reads: it holds a shaft but no bed. */
export function slabFloors(r: Rig) {
  for (let x = -9; x <= 9; x += 1) for (let z = -9; z <= 9; z += 1) r.runtime.world.set(`${x},60,${z}`, "oak_slab");
}
export const detailOf = (result: { readonly status: string; readonly detail?: string }) => result.detail ?? "";
export const failure = (error: string): ActOutcome => ({ status: "failed", error, code: null, preempted: false });
const NOT_OBSERVED: ActOutcome = { status: "failed", error: "[RAW_DIG_NOT_OBSERVED] the target block did not change", code: "RAW_DIG_NOT_OBSERVED", preempted: false };
export const BUSY: ActOutcome = { status: "refused", error: "ACTION_BUSY: a reflex holds the body", code: "ACTION_BUSY", preempted: false };
export const isCell = (input: Readonly<Record<string, unknown>>, cell: Position) => input.x === cell.x && input.y === cell.y && input.z === cell.z;

/** Replaces the outcome of body calls the hook answers, as a reflex taking the body does. */
export function intercept(r: Rig, hook: (tool: string, input: Readonly<Record<string, unknown>>) => ActOutcome | null) {
  const original = r.context.body.act.bind(r.context.body);
  r.context.body.act = async (tool, input, reason, options) => hook(tool, input) ?? original(tool, input, reason, options);
}

/** Runs one flow on the mocked clock. */
export async function run(context: ShelterContext, shouldFinish?: () => boolean) {
  const clock = createFakeClock({ mode: "mocked" });
  using _installed = clock.install();
  const result = await clock.settle(bedShelterFlow(context, shouldFinish), 2_000, 5);
  assert.equal(clock.pendingGlobalTimers(), 0, "no timer left behind");
  return result;
}

/**
 * A `sleep` that settles as `status` with these words; `morning` is what the client's clock showed. With `bed`, the
 * bed it placed stands and the answer names it, and the call after it is a day use; without, no evidence is sent
 * (`sleep.ts` `executeSleep`: no bed to use).
 */
export function answerNoMorning(r: Rig, status: "succeeded" | "partial" | "failed", words: string, { morning = false, bed = true } = {}) {
  const sleep = sleepEvidence({ morning, observation: words });
  const effect = bed ? () => { r.placeBed(); r.answerDayUse(); } : undefined;
  if (status === "succeeded") r.runtime.succeedNext.sleep = { result: { status, sleep }, ...(effect && { effect }) };
  else r.runtime.failNext.sleep = { status, error: words, result: { status, error: words, ...(bed && { sleep }) }, ...(effect && { effect }) };
}
