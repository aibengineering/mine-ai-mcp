// The bot dies while its hostile reflex holds the body: the real Agent's running step must send no further walk.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { arenaCell } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";
import type { BrainEvent } from "../../../brain/src/brain-log.ts";
import { newWork } from "../../../brain/src/agent/work.ts";
import { createBedtimeAgent } from "./agent.ts";
import { waitForSceneObservation } from "./driver.ts";

// Ten times the longest wait measured, 20 ticks (8 runs at 20 tps, 8 at 10 tps, 2026-12-11): the step's own waits are
// wall time, so a loaded machine counts more ticks for them.
const SCENE_TICKS = 200;
const HUSK_TAG = "death_during_reflex";
const HUSK = `@e[type=minecraft:husk,tag=${HUSK_TAG}`;
/** A husk does not burn at noon; unarmed, the bot's reflex takes the body from it. */
const SUMMON_HUSK = `/execute at @s run summon minecraft:husk ~2 ~ ~ {Tags:["${HUSK_TAG}"],PersistenceRequired:1b,CanPickUpLoot:0b,IsBaby:0b}`;
const KILL_BOT = `/damage @s 1000 minecraft:mob_attack by ${HUSK},limit=1]`;
/** Sent behind the kill: with no mob left, nothing holds the body in the new life, so a walk still being sent is accepted. */
const REMOVE_HUSK = `/kill ${HUSK}]`;

interface RecordedCall { readonly request: unknown; readonly response?: unknown; readonly error?: unknown }

const walkSchema = z.object({ name: z.literal("navigate") });
const answerSchema = z.object({ structuredContent: z.object({ response: z.object({ data: z.object({
  state: z.string(), code: z.string().optional(), activeActionId: z.string().nullish(),
}) }) }) });
/** A call of `navigate`, the walk of the scene's `go_to` step. */
const isWalk = (call: RecordedCall) => walkSchema.safeParse(call.request).success;
/** The runtime's answer to the call; undefined while it has none and after a throw. */
const answerOf = (call: RecordedCall) => answerSchema.safeParse(call.response).data?.structuredContent.response.data;
/** The runtime refused the call: no action was started. */
const isRefused = (call: RecordedCall) => answerOf(call)?.state === "refused";
/** The call has ended, with an answer or a throw. */
const isAnswered = (call: RecordedCall) => call.response !== undefined || call.error !== undefined;
/** A walk refused because a reflex holds the body: busy, with no action to wait for. */
export function isRefusedForReflex(call: RecordedCall): boolean {
  const answer = answerOf(call);
  return isWalk(call) && answer?.state === "refused" && answer.code === "ACTION_BUSY" && !answer.activeActionId;
}
/** The calls' answers, for a failure's one line. */
const shown = (calls: readonly RecordedCall[]) => JSON.stringify(calls.map(call => answerOf(call) ?? String(call.error ?? "no answer")));

/**
 * Judges a scene whose bot died after the first `sentBeforeDeath` calls: every walk before the death was refused (else
 * the reflex did not hold the body), none sent after it was anything but refused, and `step` records the death.
 */
export function assertNoWalkAfterDeath(calls: readonly RecordedCall[], sentBeforeDeath: number, step: BrainEvent | undefined): void {
  const before = calls.slice(0, sentBeforeDeath).filter(isWalk), after = calls.slice(sentBeforeDeath).filter(isWalk);
  assert.ok(before.length > 0, "scene: no walk was refused before the death");
  const walked = before.filter(call => !isRefused(call));
  assert.ok(walked.length === 0, `scene: a walk before the death was not refused, so the reflex did not hold the body: ${shown(walked)}`);
  const late = after.filter(call => !isRefused(call));
  assert.ok(late.length === 0, `a walk of the step that was running was sent after the death and not refused: ${shown(late)}`);
  assert.ok(step?.kind === "step" && step.outcome === "interrupted" && step.detail.startsWith("you died during this step"),
    `the step is not recorded as ended by the death: ${JSON.stringify(step)}`);
}

type Scene = Awaited<ReturnType<typeof createBedtimeAgent>>;

/** Hold the step's answer until the reflex has the body, let the step's walk be refused, then have the husk kill the bot. */
export async function run(context: ScenarioContext, probe?: { beforeWait(label: string, scene: Scene): void }): Promise<ClientCompletion> {
  const { bot, signal } = context;
  const { far } = z.object({ far: arenaCell(context.arena) }).parse(context.scenario.params);
  const scene = await createBedtimeAgent(bot, process.env.MINE_LABS_ARTIFACTS_DIR ?? tmpdir(), signal, {}, { quitBot: false });
  let sentBeforeDeath: number | undefined;
  const onDeath = () => { sentBeforeDeath ??= scene.calls.length; };
  bot.on("death", onDeath);
  const wait = async (label: string, observed: () => boolean) => {
    probe?.beforeWait(label, scene);
    const from = bot.time.age;
    await waitForSceneObservation(bot, label, SCENE_TICKS, observed, { signal });
    context.log?.(`${label} after ${bot.time.age - from} ticks`);
  };
  const stepRecord = () => scene.events.find(event => event.kind === "step");
  try {
    const release = scene.hold();
    scene.action.reply({ step: { skill: "go_to", ...far } }, { done: "carry on" }, { give_up: "the step is over" });
    scene.agent["stack"].push(newWork({ text: "walk to the far point", requester: "Player", purpose: null }));
    void scene.start();
    await wait("held answer", () => scene.action.requests.length > 0);
    bot.chat(SUMMON_HUSK);
    await wait("reflex owns the body", () => scene.minecraft.status().survival.owner.current === "hostile_reflex");
    release();
    await wait("refused walk", () => scene.calls.some(isRefusedForReflex));
    bot.chat(KILL_BOT);
    bot.chat(REMOVE_HUSK);
    await wait("death", () => sentBeforeDeath !== undefined);
    // A walk accepted in the new life ends the wait at once: the step record would come only after its walk.
    await wait("step record", () => stepRecord() !== undefined ||
      scene.calls.slice(sentBeforeDeath).some(call => isWalk(call) && isAnswered(call) && !isRefused(call)));
    assertNoWalkAfterDeath(scene.calls, sentBeforeDeath!, stepRecord());
    return { status: "succeeded", detail: `no walk accepted after the death (${scene.calls.slice(0, sentBeforeDeath).filter(isWalk).length} refused before it); step: ${JSON.stringify(stepRecord())}` };
  } catch (error) {
    return { status: "failed", detail: `${String(error)}; walks=${shown(scene.calls.filter(isWalk))}; events=${JSON.stringify(scene.events)}; logs=${JSON.stringify(scene.logs)}` };
  } finally {
    bot.off("death", onDeath);
    bot.chat(REMOVE_HUSK);
    await scene.close();
  }
}
