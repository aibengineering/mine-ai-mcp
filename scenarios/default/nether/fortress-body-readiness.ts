// Full-health admission lifetime for collection fixtures, independent of runtime attachment.
import type { Bot } from "mineflayer";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { SERVER_ANSWER_TICKS, waitForWorldAge } from "../../../src/world/world-age.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "../../../tests/minecraft/drivers/server-ticks.ts";
import { attributeCommand, attributeOf, createMeasureReader } from "../../../tests/minecraft/contract/checks/combat-data-measure.ts";
import type { MineAiScenarioContext } from "../../src/scenario-client.ts";
import { declaredStart } from "../../src/runtime.ts";

// T22i measured 58 ticks worst, doubled/rounded to age packets before proof (2026-11-29).
export const FORTRESS_BODY_WITHIN_TICKS = 120;
export const fortressRestoreSchema = z.strictObject({
  effect: z.string().regex(/^minecraft:[a-z_]+$/u),
  seconds: z.number().int().positive(), amplifier: z.number().int().nonnegative(),
});

export interface BodyEvidence {
  readonly kind: string;
  readonly sequence: number;
  readonly age: number;
  readonly health: number;
  readonly token?: string;
}
export interface BodyReadiness {
  readonly signal: AbortSignal;
  readonly maximumHealth: number;
  readonly evidence: readonly BodyEvidence[];
  assertReady(): void;
  close(): void;
}

/** Retain death and post-send damage permanently, even when automatic respawn/regeneration follows. */
export function observeFortressBody(bot: Bot, signal: AbortSignal, record: (row: BodyEvidence) => void) {
  signal.throwIfAborted();
  if (!(bot.health > 0)) throw new Error("Fortress initial actor is dead.");
  const lifetime = new AbortController();
  const evidence: BodyEvidence[] = [];
  let maximumHealth = NaN, lastHealth = bot.health;
  let token: string | undefined, answered = false, closed = false;
  let failure: unknown;
  const fail = (cause: unknown) => { failure ??= cause; lifetime.abort(failure); };
  const close = () => {
    if (closed) return;
    closed = true;
    lifetime.abort(failure ?? new Error("Fortress body observation closed."));
    bot._client.off("update_health", health);
    bot._client.off("damage_event", damage);
    bot.off("death", death); bot.off("end", end);
    signal.removeEventListener("abort", abort);
  };
  const emit = (kind: string, extra: { token?: string; health?: number } = {}) => {
    const row = { kind, sequence: evidence.length, age: bot.time.age, health: bot.health, ...extra };
    evidence.push(row);
    try { record(row); } catch (cause) { fail(cause); close(); throw cause; }
  };
  const assertAlive = () => {
    if (failure !== undefined) throw failure;
    signal.throwIfAborted();
    if (closed || !(bot.health > 0)) throw new Error("Fortress body observation closed or actor dead.");
  };
  const health = (packet: { health: number }) => {
    if (token && packet.health < lastHealth) fail(new Error("Fortress post-restore health decrease."));
    lastHealth = packet.health;
    emit("health", { health: packet.health });
  };
  const damage = (packet: { entityId: number }) => {
    if (packet.entityId !== bot.entity.id) return;
    if (token) fail(new Error("Fortress post-restore damage packet."));
    emit("damage");
  };
  const death = () => { fail(new Error("Fortress actor died during preparation.")); try { emit("death"); } finally { close(); } };
  const end = () => { fail(new Error("Fortress actor disconnected during preparation.")); try { emit("disconnect"); } finally { close(); } };
  const abort = () => { fail(signal.reason); close(); };
  bot._client.prependListener("update_health", health); bot._client.prependListener("damage_event", damage);
  bot.on("death", death); bot.on("end", end); signal.addEventListener("abort", abort, { once: true });
  emit("initial");
  return {
    get maximumHealth() { return maximumHealth; }, evidence, signal: lifetime.signal, assertAlive, close,
    setMaximumHealth(maximum: number) {
      if (!(maximum > 0) || !Number.isFinite(maximum) || Math.fround(Number(maximum.toFixed(4))) !== maximum)
        throw new Error(`Fortress maximum health is unavailable or unrepresentable: ${maximum}`);
      maximumHealth = maximum;
    },
    beginRestore(freshToken: string) {
      assertAlive();
      if (token) throw new Error("Fortress restoration already sent.");
      token = freshToken; answered = false; emit("body_restore_sent", { token });
    },
    acceptAnswer(text: string) {
      if (token && text === token && !answered) { answered = true; emit("server_answer", { token }); }
    },
    assertReady() {
      assertAlive();
      if (!token || !answered) throw new Error("Fortress fresh full-health answer missing.");
      if (bot.health !== maximumHealth) throw new Error(`Fortress health ${bot.health} differs from maximum ${maximumHealth}.`);
    },
    async wait(ticks: number, until: () => boolean) {
      try {
        assertAlive();
        const end = await waitForWorldAge(bot, ticks, { signal: lifetime.signal, wallMs: Infinity,
          stallMs: DRIVER_CLOCK_STOPPED_MS, until: () => { assertAlive(); return until(); } });
        if (end !== "until") throw new Error(`Fortress body answer missing: ${end}`);
        assertAlive();
      } catch (cause) { close(); throw cause; }
    },
  };
}

type BodyObservation = ReturnType<typeof observeFortressBody>;

/** Listener-before-send private pose/health predicate, bounded on server age and last advance. */
export async function queryFortressBody(context: Pick<MineAiScenarioContext, "bot">, body: BodyObservation,
  ticks: number, command: (token: string) => string, token = `fortress_body_${randomUUID()}`) {
  let answered = false;
  const hear = (text: string) => { if (text === token) { answered = true; body.acceptAnswer(text); } };
  context.bot.on("messagestr", hear);
  try {
    body.assertAlive(); context.bot.chat(command(token));
    await body.wait(ticks, () => answered);
  } finally { context.bot.off("messagestr", hear); }
}

/** Current effective maximum comes from the measured server attribute reader, never a species default. */
export async function readFortressMaximum(context: Pick<MineAiScenarioContext, "bot">, body: BodyObservation, ticks: number) {
  const reader = createMeasureReader(context, { responseWithinTicks: ticks, stallMs: DRIVER_CLOCK_STOPPED_MS });
  const [reading] = await reader.read([attributeCommand("@s", "minecraft:max_health", "total")], body.signal);
  body.setMaximumHealth(reading ? attributeOf(reading) ?? NaN : NaN);
}

/** Validate the declared measured restoration against the loaded version's effect registry. */
function restoration(context: MineAiScenarioContext) {
  const params = context.scenario.params as { restoration?: unknown };
  const spec = fortressRestoreSchema.parse(params.restoration);
  const resource = spec.effect.split(":").at(-1);
  const effect = Object.values(context.bot.registry.effectsByName).find(effect =>
    effect.name.replace(/[A-Z]/gu, (letter, index) => `${index ? "_" : ""}${letter.toLowerCase()}`) === resource);
  if (!effect) throw new Error(`Fortress declared restoration absent from registry: ${spec.effect}`);
  return { command: `/effect give @s ${spec.effect} ${spec.seconds} ${spec.amplifier} true`, effectId: effect.id };
}

/** Restore once at the declared start, then retain the same observation through admission. */
export async function restoreFortressBody(context: MineAiScenarioContext,
  options: { readonly withinTicks: number; readonly record: (row: BodyEvidence) => void }, signal: AbortSignal): Promise<BodyReadiness> {
  const { bot } = context;
  const body = observeFortressBody(bot, signal, options.record);
  try {
    const { x, y, z } = declaredStart(context);
    await queryFortressBody(context, body, options.withinTicks, token =>
      `/execute if entity @s[x=${x},y=${y},z=${z},distance=..0.49] run tellraw @s ${JSON.stringify(token)}`);
    await readFortressMaximum(context, body, options.withinTicks);
    const restore = restoration(context);
    const token = `fortress_body_${randomUUID()}`;
    const sentAge = bot.time.age;
    const remaining = () => Math.max(0, options.withinTicks - (bot.time.age - sentAge));
    body.beginRestore(token);
    bot.chat(restore.command);
    await body.wait(remaining(), () => bot.health === body.maximumHealth && bot.time.age - sentAge >= SERVER_ANSWER_TICKS
      && bot.entity.effects[restore.effectId] === undefined);
    await queryFortressBody(context, body, remaining(), value =>
      `/execute if entity @s[nbt={Health:${body.maximumHealth.toFixed(4)}f}] run tellraw @s ${JSON.stringify(value)}`, token);
    await body.wait(remaining(), () => bot.health === body.maximumHealth);
    body.assertReady();
    return body;
  } catch (cause) { body.close(); throw cause; }
}
