/** One production runtime per scenario bot, with queryable receipts retained in run artifacts. */
import {
  createMinecraftRuntime,
  type MinecraftRuntimeOptions,
} from "@aibengineering/mine-ai-mcp";

import type { MineAiScenarioContext } from "./scenario-client.ts";
import path from "node:path";
import { Vec3 } from "vec3";
import { waitForWorldAge } from "../../src/world/world-age.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "../../tests/minecraft/drivers/server-ticks.ts";
import { startFreezeWatch, type FreezeWatch, type FreezeWatchOptions } from "../../src/diagnostics/freeze-watch.ts";

export type Runtime = Awaited<ReturnType<typeof createMinecraftRuntime>>;

/** What a scenario closes: its runtime's `close`, and its disposal (`await using`). */
export interface RuntimeHandle extends AsyncDisposable {
  close(): Promise<void>;
}

export type RuntimeOptions = Pick<MinecraftRuntimeOptions, "stepFieldProvider" | "createCombatController" | "incidents">;

/** The two things `openRuntimeWith` builds outside itself: the runtime and its freeze watch. Tests inject stubs. */
export interface RuntimeDeps<R extends RuntimeHandle, B extends { readonly username: string }> {
  createRuntime(bot: B, options: MinecraftRuntimeOptions): Promise<R>;
  startWatch(options: FreezeWatchOptions): FreezeWatch;
}

/** One runtime per scenario, named after the behaviour under test. */
// @function-metrics size=1 branches=0 fan-out=1 depth=2 interface=2 fan-in=2
export function openRuntime(
  context: MineAiScenarioContext,
  worldId: string,
  options: RuntimeOptions = {},
): Promise<Runtime> {
  return openRuntimeWith(
    { createRuntime: createMinecraftRuntime, startWatch: startFreezeWatch },
    context.bot,
    worldId,
    options,
    process.env.MINE_LABS_ARTIFACTS_DIR,
  );
}

/**
 * Open the runtime of `bot`. With an artifacts folder, also start a freeze watch beside the bot's records: a
 * main thread that never yields then leaves a record naming its last phase markers. The watch starts only once the
 * runtime exists, so a failed creation starts none.
 */
export async function openRuntimeWith<R extends RuntimeHandle, B extends { readonly username: string }>(
  deps: RuntimeDeps<R, B>,
  bot: B,
  worldId: string,
  options: RuntimeOptions,
  artifacts: string | undefined,
): Promise<R> {
  const runtime = await deps.createRuntime(bot, {
    ...options,
    ...(artifacts
      ? { incidents: { ...options.incidents, directory: path.join(artifacts, bot.username, "incidents") } }
      : {}),
    botData: {
      // Failed collection runs need the complete semantic chronology after
      // the client closes; incident files only retain bounded physical windows.
      storage: artifacts ? { kind: "persistent", root: path.join(artifacts, "bot-data") } : { kind: "temporary" },
      identity: { worldId, scope: { kind: "bot", botId: bot.username } },
    },
  });
  if (artifacts) {
    const watch = deps.startWatch({ dir: path.join(artifacts, bot.username, "freezes"), botName: bot.username });
    disposeWatchOnClose(runtime, watch);
  }
  return runtime;
}

/**
 * Dispose `watch` exactly once, after the runtime's `close` resolves or throws, whichever of `close` and
 * `asyncDispose` runs first. Both are wrapped on the runtime itself: the class's own `asyncDispose` calls `this.close()`,
 * so it reaches the wrapper and the flag keeps the second call from disposing again.
 */
function disposeWatchOnClose(runtime: RuntimeHandle, watch: FreezeWatch): void {
  let disposed = false;
  const releaseWatch = () => {
    if (disposed) return;
    disposed = true;
    watch[Symbol.dispose]();
  };
  const close = runtime.close.bind(runtime);
  const asyncDispose = runtime[Symbol.asyncDispose].bind(runtime);
  runtime.close = async () => {
    try {
      await close();
    } finally {
      releaseWatch();
    }
  };
  runtime[Symbol.asyncDispose] = async () => {
    try {
      await asyncDispose();
    } finally {
      releaseWatch();
    }
  };
}

/** How long to give a bot to land on its pinned column before the fixture gives up on it. */
const SETTLE_TIMEOUT_TICKS = 200;
/** Consecutive still ticks that count as landed rather than momentarily level. */
const STILL_TICKS = 10;

/**
 * Wait until the bot is on the ground, not moving, and its vitals are known.
 *
 * A seeded default world pins a spawn column to the block, and the generator
 * does not always agree: `waitForChunksToLoad` returns while the bot is still
 * on the way down, so anything measured or placed then is beside a cell the
 * bot is about to leave. `bot.food` is zero until the first health packet
 * arrives, which reads as a starving bot with no health at all.
 */
// @function-metrics size=8 branches=3 fan-out=5 depth=2 interface=1 fan-in=2
export async function standStill(context: Pick<MineAiScenarioContext, "bot" | "signal">): Promise<boolean> {
  const { bot } = context;
  let lastY = bot.entity.position.y;
  let still = 0;
  for (let waited = 0; waited < SETTLE_TIMEOUT_TICKS; waited += 1) {
    context.signal.throwIfAborted();
    await bot.waitForTicks(1);
    const landed = bot.entity.onGround && Math.abs(bot.entity.position.y - lastY) < 1e-3;
    still = landed ? still + 1 : 0;
    lastY = bot.entity.position.y;
    if (still >= STILL_TICKS && bot.food > 0) return true;
  }
  return false;
}

/**
 * Put on any armor the fixture handed the bot.
 *
 * Mine Labs grants inventory, not equipment, and nothing in the runtime dresses
 * a bot. Fixtures that put the bot in a crowd need it: two zombies hitting at
 * once cost ten to twelve and a half health for a single kill unarmored, which
 * straddles the ten-health fight threshold and turns a policy test into a
 * damage-roll test. Armor is also simply what a bot heading out at night would
 * be wearing.
 */
// @function-metrics size=4 branches=2 fan-out=4 depth=2 interface=1 fan-in=2
export async function wearArmor(context: MineAiScenarioContext): Promise<void> {
  const destinations = [
    ["_helmet", "head"],
    ["_chestplate", "torso"],
    ["_leggings", "legs"],
    ["_boots", "feet"],
  ] as const;
  for (const [suffix, destination] of destinations) {
    const piece = context.bot.inventory.items().find((item) => item.name.endsWith(suffix));
    if (piece) await context.bot.equip(piece, destination);
    context.signal.throwIfAborted();
  }
}

/**
 * Where the scenario file put this bot. Mine Labs teleports the player there,
 * in the declared dimension, before the driver runs; a driver that needs the
 * coordinate later (to return home, say) reads the same declaration rather
 * than repeating it in its params.
 */
export function declaredStart(context: MineAiScenarioContext): Vec3 {
  const player = context.scenario.players.find(({ name }) => name === context.bot.username);
  const pos = player?.pos;
  if (!Array.isArray(pos)) throw new Error(`scenario declares no absolute pos for player '${context.bot.username}'`);
  return new Vec3(pos[0], pos[1], pos[2]);
}

export interface DeclaredEntity {
  /** Bare entity name as Mineflayer reports it, e.g. `blaze`. */
  name: string;
  position: Vec3;
  nbt: string;
}

/** Every entity the scenario file declares, as the client will see it. */
export function declaredEntities(context: MineAiScenarioContext): DeclaredEntity[] {
  return context.scenario.entities.map((entity) => {
    if (!Array.isArray(entity.pos)) throw new Error(`scenario entity '${entity.type}' needs an absolute pos`);
    return {
      name: entity.type.replace(/^minecraft:/u, ""),
      position: new Vec3(entity.pos[0], entity.pos[1], entity.pos[2]),
      nbt: entity.nbt ?? "",
    };
  });
}

/** A fixture predicate owns its cancellable poll, including death/end with no later physics or time packet. */
export async function waitForScenarioFact(context: Pick<MineAiScenarioContext, "bot" | "signal">,
  fact: () => boolean, label: string, ticks = 400): Promise<void> {
  const { bot, signal } = context;
  signal.throwIfAborted();
  if (!(bot.health > 0)) throw new Error(`Actor died while waiting for ${label}.`);
  const stopped = new AbortController();
  const abort = () => stopped.abort(signal.reason);
  const death = () => stopped.abort(new Error(`Actor died while waiting for ${label}.`));
  const end = () => stopped.abort(new Error(`Actor disconnected while waiting for ${label}.`));
  bot.on("death", death); bot.on("end", end);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const outcome = await waitForWorldAge(bot, ticks, { signal: stopped.signal, until: fact,
      wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS });
    if (outcome !== "until") throw new Error(`Did not observe ${label}: ${outcome} after ${ticks} server ticks.`);
  } finally {
    bot.off("death", death); bot.off("end", end);
    signal.removeEventListener("abort", abort);
  }
}

/** Mineflayer blocks.js's 5x5 loaded-column predicate, with its existing 200-tick budget and an owned cancel. */
export async function waitForScenarioChunks(context: Pick<MineAiScenarioContext, "bot" | "signal">): Promise<void> {
  const { bot } = context;
  let columns: Vec3[] | undefined;
  // blocks.js:70-104 uses radius 2 and 10,000ms; retain its on-time ticks at slower rates (T22j).
  await waitForScenarioFact(context, () => {
    if (!bot.entity.height) return false;
    if (!columns) {
      const center = bot.entity.position.floored().scaled(1 / 16).floored().scaled(16);
      columns = Array.from({ length: 25 }, (_, i) => center.offset((i % 5 - 2) * 16, 0, (Math.floor(i / 5) - 2) * 16));
    }
    return columns.every(pos => bot.world.getColumnAt(pos) != null);
  }, "scenario chunks", 200);
}

/**
 * Wait until every declared entity is loaded. Mine Labs summons them after
 * the client reports `prepared`, so a driver that needs them on its first
 * tick confirms their arrival here. Presence is counted by type rather than
 * position: a mob summoned with its AI on may already have taken a step.
 */
export async function declaredEntitiesArranged(context: MineAiScenarioContext): Promise<void> {
  const { bot } = context;
  const expected = new Map<string, number>();
  for (const { name } of declaredEntities(context)) expected.set(name, (expected.get(name) ?? 0) + 1);
  const arrived = () => {
    const loaded = Object.values(bot.entities).filter((entity) => entity.isValid);
    return [...expected].every(([name, count]) => loaded.filter((entity) => entity.name === name).length >= count);
  };
  await waitForScenarioFact(context, arrived, `declared entities ${JSON.stringify([...expected])}`);
}
