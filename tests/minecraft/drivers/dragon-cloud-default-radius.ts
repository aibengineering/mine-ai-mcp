// Observe the native omitted-radius window without starting the runtime.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Entity } from "prismarine-entity";
import { entityMetadata } from "../../../src/world/end-fight.ts";
import { dragonDanger, readDragonCloudHazards, readDragonClouds } from "../../../src/world/dragon-hazards.ts";
import { waitForServerAnswer, waitForWorldAge } from "../../../src/world/world-age.ts";
import type { ScenarioContext } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

const OBSERVATION_TICKS = 80;
const waitOptions = { wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS };

/** Remove only this attempt's cloud and await the server's private confirmation. */
async function cleanup(context: ScenarioContext, tag: string, disconnected: () => boolean): Promise<void> {
  const { bot } = context;
  const message = `${tag}_cleared`;
  let answered = false;
  const onMessage = (text: string, kind: string) => { if (kind === "system" && text === message) answered = true; };
  bot.on("messagestr", onMessage);
  try {
    const sentAt = bot.time?.age;
    bot.chat(`/kill @e[tag=${tag}]`);
    bot.chat(`/execute unless entity @e[tag=${tag}] run tellraw @s {"text":"${message}"}`);
    const result = await waitForServerAnswer(bot, sentAt, { ...waitOptions, until: () => answered || disconnected() });
    if (!answered) throw new Error(`cleanup not acknowledged: ${disconnected() ? "disconnected" : result}`);
  } finally { bot.off("messagestr", onMessage); }
}

/** Capture one newly spawned cloud and its first typed breath metadata. */
export async function run(context: ScenarioContext) {
  const { bot, signal } = context;
  const tag = `cloud_${randomUUID().replaceAll("-", "")}`;
  const existing = new Set(Object.keys(bot.entities));
  let cloud: Entity | undefined;
  let disconnected = false;
  const onEntity = (entity: Entity) => {
    if (!existing.has(String(entity.id)) && entity.name === "area_effect_cloud") cloud ??= entity;
  };
  const onEnd = () => { disconnected = true; };
  bot.on("entitySpawn", onEntity);
  bot.on("entityUpdate", onEntity);
  bot.on("end", onEnd);
  let primary: unknown;
  try {
    signal?.throwIfAborted();
    const start = bot.time.age;
    const { x, y, z } = bot.entity.position;
    bot.chat(`/summon minecraft:area_effect_cloud ${x} ${y} ${z} {Tags:["${tag}"],Radius:3.0f,RadiusPerTick:0.006666667f,WaitTime:100,Duration:200,Particle:{type:"minecraft:dragon_breath"},effects:[{id:"minecraft:instant_damage",amplifier:1b,duration:1}]}`);
    const result = await waitForWorldAge(bot, OBSERVATION_TICKS, { ...waitOptions, signal, until: () => {
      const particle = cloud && entityMetadata(bot, cloud, "particle");
      return disconnected || (bot.time.age - start < OBSERVATION_TICKS && typeof particle === "object" && particle !== null && "type" in particle && particle.type === "dragon_breath");
    } });
    signal?.throwIfAborted();
    if (disconnected) throw new Error("disconnected before cloud metadata");
    if (result !== "until" || bot.time.age - start >= OBSERVATION_TICKS || !cloud) throw new Error(`cloud metadata not observed before deadline: ${result}`);
    context.log?.(`cloud-default ${JSON.stringify({ start, age: bot.time.age, id: cloud.id, metadata: cloud.metadata,
      raw: readDragonClouds(bot), hazards: readDragonCloudHazards(bot), danger: dragonDanger(bot), health: bot.health })}`);
    assert.equal(entityMetadata(bot, cloud, "radius"), undefined, "explicit radius arrived before the sparse observation");
    assert.equal(bot.health, 20, "cloud observation must precede damage");
    assert.deepEqual(readDragonClouds(bot), []);
    assert.equal(dragonDanger(bot), true, "known dragon-breath particle with omitted native radius must warn before damage");
    assert.ok(readDragonCloudHazards(bot).some(hazard => hazard.id === cloud!.id), "hazard retains the observed cloud identity");
    return { status: "succeeded" as const, detail: `Sparse cloud ${cloud.id} observed at age ${bot.time.age}, sent at ${start}` };
  } catch (error) { primary = error; throw error; }
  finally {
    bot.off("entitySpawn", onEntity);
    bot.off("entityUpdate", onEntity);
    try { await cleanup(context, tag, () => disconnected); }
    catch (error) { if (primary !== undefined) context.log?.(`cloud cleanup failed: ${String(error)}`); else throw error; }
    finally { bot.off("end", onEnd); }
  }
}
