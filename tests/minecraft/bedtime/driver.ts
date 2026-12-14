// Server-paced observations for the exclusive real-Agent bedtime scenes.
import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import type { BrainEvent } from "../../../brain/src/brain-log.ts";
import { isBedItem } from "../../../src/actions/sleep/bed-placement.ts";
import { sleepMetadataOf } from "../contract/checks/bed-scene.ts";
import { createBedtimeAgent } from "./agent.ts";
import { waitServerTicks } from "../drivers/server-ticks.ts";
// Twice the longest measured wait of the bedtime scenes: release to sleep in shelter-to-bed, 540 ticks at 20 tps (n=3), 280 at 10 tps (n=3).
const SCENE_TICKS = 1080;
function stepSkill(event: BrainEvent): string | undefined {
  if (event.kind !== "step" || typeof event.input !== "object" || event.input === null) return undefined;
  const skill = Reflect.get(event.input, "skill");
  return typeof skill === "string" ? skill : undefined;
}

type StepRecord = Extract<BrainEvent, { kind: "step" }>;
function assertSheltering(step: StepRecord): void {
  const spans = step.times?.filter(span => span.activity === "sheltering") ?? [];
  assert.ok(spans.some(span => span.ms > 0) && spans.every(span => span.purpose === "sheltering"), "sheltering spans retain their own purpose");
  assert.equal(step.purpose, null);
}
/** Require the completed, attributed shelter to have left the bot at its measured upper exit. */
export function assertShelterHandoff(dig: StepRecord | undefined, y: number): void {
  assert.ok(dig?.outcome === "done" && y >= -60, "shelter completed its climb before sleep dispatch");
  assertSheltering(dig);
}
/** Await a scene observation without allowing a stopped world to hang the trial. */
export async function waitForSceneObservation(
  bot: Bot, label: string, ticks: number, observed: () => boolean,
  options: { signal?: AbortSignal; now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const result = await waitServerTicks(bot, ticks, { ...options, until: observed });
  if (result !== "until") throw new Error(`${label}: ${result}`);
}

/** Keep the answer held while the server advances; do not proceed after a stall. */
export async function waitForShelterHold(bot: Bot, options: { signal?: AbortSignal; now?: () => number; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const result = await waitServerTicks(bot, 20, options);
  if (result !== "moved") throw new Error(`shelter hold: ${result}`);
}

function assertSleepOutcome(scene: Awaited<ReturnType<typeof createBedtimeAgent>>, bot: Bot, shelter: boolean, dispatches: { dig: StepRecord | undefined; y: number }[]): void {
  const steps = scene.events.filter(event => event.kind === "step");
  const sleep = steps.find(event => stepSkill(event) === "sleep");
  if (shelter) {
    const dig = steps.findIndex(event => stepSkill(event) === "dig_shelter");
    assert.ok(dig >= 0 && dig < steps.indexOf(sleep!), "shelter finishes before sleep");
    // The climb-out's sleep is refused (the hole is no safe zone), then the sleep in the bed shelter the skill digs (sleep.ts).
    const sleepCalls = scene.calls.filter(isSleepCall);
    assert.equal(dispatches.length, 2, "a refused sleep after the climb, then the sleep in the bed shelter");
    assert.ok(JSON.stringify([sleepCalls[0]?.response, sleepCalls[0]?.error]).includes("BED_NO_SAFE_ZONE"), "the climb-out's sleep is refused");
    assertShelterHandoff(dispatches[0]?.dig, dispatches[0]?.y ?? -Infinity);
  }
  assert.ok(sleep?.kind === "step" && sleep.outcome === "done");
  assertSheltering(sleep);
  assert.ok(scene.calls.some(call => JSON.stringify(call.response).includes('"placedBed":true')), "real sleep reports placedBed");
  const beds = bot.findBlocks({ matching: block => bot.isABed(block), maxDistance: 16, count: 2 }).map(position => bot.blockAt(position));
  const carried = bot.inventory.items().filter(item => isBedItem(bot, item.name)).reduce((sum, item) => sum + item.count, 0);
  if (shelter) {
    // The bed placed in the sleep's own shelter lies outside every protected region: taken back at morning (plan 2026-12-07-l4b-bed-take-back).
    assert.deepEqual(beds.map(block => block?.getProperties().part), []);
    assert.equal(carried, 1);
  } else {
    assert.deepEqual(beds.map(block => block?.getProperties().part).sort(), ["foot", "head"]);
    assert.equal(carried, 0);
  }
  assert.equal(scene.events.filter(event => event.kind === "situation" && event.event === "raised" && String(event.situation) === "bedtime").length, 1);
  assert.equal(steps.filter(event => stepSkill(event) === "sleep").length, 1);
}

/** A recorded tool call that is the `sleep` action. */
function isSleepCall(call: { request: unknown }): boolean {
  return typeof call.request === "object" && call.request !== null && Reflect.get(call.request, "name") === "sleep";
}

/** Records each sleep the Agent dispatches, with the dig it followed and the height it stands at; `restore` puts `scene.calls` back. */
function recordSleepDispatches(scene: Awaited<ReturnType<typeof createBedtimeAgent>>, bot: Bot): { dispatches: { dig: StepRecord | undefined; y: number }[]; restore(): void } {
  const dispatches: { dig: StepRecord | undefined; y: number }[] = [];
  const appendCall = scene.calls.push.bind(scene.calls);
  scene.calls.push = (...calls) => {
    for (const call of calls) if (isSleepCall(call)) {
      dispatches.push({ dig: scene.events.findLast((event): event is StepRecord => event.kind === "step" && stepSkill(event) === "dig_shelter"), y: bot.entity.position.y });
    }
    return appendCall(...calls);
  };
  return { dispatches, restore: () => { scene.calls.push = appendCall; } };
}

/** Run the actual Agent, and witness the watch, body and server through a complete night. */
export async function run(context: ScenarioContext, probe?: { beforeWait(label: string, scene: Awaited<ReturnType<typeof createBedtimeAgent>>, observed: (number | null)[]): void }): Promise<ClientCompletion> {
  const { bot, signal } = context;
  if (context.arena.offset.x !== 0 || context.arena.offset.z !== 0) return { status: "failed", detail: "bedtime requires zero lane offset" };
  const params = z.object({
    protect: z.strictObject({ corner_a: arenaCell(context.arena), corner_b: arenaCell(context.arena), label: z.string() }).optional(),
  }).parse(context.scenario.params);
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  const decisions = scene.agent["situations"], originalObserved = decisions.observed.bind(decisions);
  const observed: (number | null)[] = [];
  const observedAges: { time: number | null; age: number }[] = [];
  decisions.observed = snapshot => { const time = snapshot.clock?.timeOfDay ?? null; observed.push(time); observedAges.push({ time, age: bot.time.age }); originalObserved(snapshot); };
  const sleeps: unknown[] = [], wakes: number[] = [];
  const sleepDispatches = recordSleepDispatches(scene, bot);
  const onSleep = () => { sleeps.push(sleepMetadataOf(bot)); };
  const onWake = () => { wakes.push(bot.time.age); };
  bot.on("sleep", onSleep); bot.on("wake", onWake);
  const wait = (label: string, condition: () => boolean) => {
    probe?.beforeWait(label, scene, observed);
    return waitForSceneObservation(bot, label, SCENE_TICKS, condition, { signal });
  };
  const raised = (kind: string) => scene.events.filter(event => event.kind === "situation" && event.event === "raised" && String(event.situation) === kind);
  try {
    if (params.protect) {
      const area = await scene.runtime.protectRegion({ min: params.protect.corner_a, max: params.protect.corner_b, label: params.protect.label, reason: "The bedtime scene keeps its carried bed inside this region." });
      if (area.status !== "succeeded") throw new Error(`protect region: ${area.error}`);
    }
    const shelter = context.scenario.params.mode === "shelter";
    scene.action.reply(shelter ? { step: { skill: "dig_shelter" } } : { done: "carry on" });
    void scene.start();
    await wait("initial watch observation", () => observed.includes(shelter ? 12099 : 12541));
    await wait("dusk decision", () => scene.events.some(event => event.kind === "situation" && event.event === "decided" && event.situation === "night"));
    if (shelter) await wait("roofed shelter", () => bot.entity.position.y < -60 && bot.blockAt(bot.entity.position.offset(0, 2, 0))?.boundingBox === "block");
    assert.equal(raised("bedtime").length, 0, "no bedtime before 12542");
    context.log?.(`pre-bedtime mode=${shelter ? "shelter" : "carried"} position=${bot.entity.position} time=${bot.time.timeOfDay}`);
    const release = scene.hold();
    scene.action.reply({ step: { skill: "sleep" } });
    const before = observed.length;
    const crossingAge = bot.time.age;
    bot.chat("/time set 12542");
    await wait("bedtime watch observation", () => observed.slice(before).includes(12542));
    context.log?.(`bedtime watch crossing age ${crossingAge} -> ${bot.time.age}`);
    const bedtime = raised("bedtime");
    assert.equal(bedtime.length, 1, "bedtime raised at 12542");
    const menu = bedtime[0];
    assert.ok(menu?.kind === "situation" && menu.options?.includes("sleep") && menu.options.some(option => option.startsWith("carry on") || option.startsWith("go back to your own goals")), `bedtime menu: ${JSON.stringify(menu)}`);
    context.log?.(`bedtime menu ${JSON.stringify(menu.options)}`);
    await wait("held answer", () => scene.action.requests.length >= 2);
    const prompt = scene.action.requests.at(-1)?.map(turn => turn.content).join("\n") ?? "";
    assert.ok(prompt.includes('{"done":"carry on"}') && prompt.includes('{"skill":"sleep"}'), `offered forms: ${prompt}`);
    context.log?.(`bedtime forms ${prompt}`);
    if (shelter) {
      probe?.beforeWait("shelter hold", scene, observed);
      await waitForShelterHold(bot, { signal });
      assert.ok(bot.entity.position.y < -60 && !scene.events.some(event => stepSkill(event) === "dig_shelter"), "shelter continues while the bedtime answer is held");
    }
    release();
    bot.chat("/gamerule doDaylightCycle true");
    await wait("sleep metadata", () => sleeps.length > 0);
    assert.equal((sleeps[0] as { pose: unknown }).pose, 2, "server sleeping pose");
    assert.ok((sleeps[0] as { sleepingPos: unknown }).sleepingPos != null, "server sleeping position");
    await wait("wake metadata", () => wakes.length > 0 && bot.time.timeOfDay < 12000);
    await wait("sleep step", () => scene.events.some(event => stepSkill(event) === "sleep"));
    assertSleepOutcome(scene, bot, shelter, sleepDispatches.dispatches);
    scene.action.reply({ step: { skill: "go_to", x: 4, y: -59, z: 0 } }, { done: "arrived" });
    scene.agent["take"]({ text: "walk to the checkpoint", requester: "Player", purpose: null });
    await wait("ordinary checkpoint", () => scene.events.some(event => event.kind === "step" && stepSkill(event) === "go_to" && event.outcome === "done"));
    return { status: "succeeded", detail: "bedtime, sleep, wake and next action observed" };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; observations=${JSON.stringify(observedAges)}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    decisions.observed = originalObserved;
    sleepDispatches.restore();
    bot.off("sleep", onSleep); bot.off("wake", onWake);
    await scene.close();
  }
}
