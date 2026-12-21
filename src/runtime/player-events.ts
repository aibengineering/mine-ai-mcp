import type { Bot, BotEvents } from "mineflayer";
import { guardObservedWrite, recordEvent, type PlayerDeathContext, type SqlBotData } from "../bot-data/index.js";
import { describeDeathContext } from "../bot-data/death-context-text.js";
import { isChatCommandLine, type ChatCommandRing } from "./chat-commands.js";
import { damageSourceEntity } from "./damage-source.js";
import { aliveReading, readDeathContext, type LastAliveReading } from "./death-context.js";
import { recordWake, retainRespawnKnowledge } from "../actions/portal-entry/respawn-knowledge.js";
import { isHostile } from "../survival/perception/combat/threats.js";
import { registryNameSchema } from "../actions/registry-name.js";
import { damageSourceName } from "../world/damage-registry.js";

type PlayerMessageListener = BotEvents["chat"];
type DeathListener = BotEvents["death"];
type ChatMessageLoader = (registry: unknown) => { fromNotch(message: unknown): { toString(): string } };

// prismarine-chat is the CommonJS loader Mineflayer itself renders chat with;
// its typings declare a default export the module does not actually make.
// A literal `require`: the setup's bundle follows it (see `src/world/crafting.ts`).
const loadChatMessage = require("prismarine-chat") as ChatMessageLoader;

/**
 * The server names what killed the player in the combat-death packet, which
 * arrives a moment before the death itself. Rendered through the client's
 * own language table so it reads as the chat line does: "drowned", "was
 * slain by Zombie", "tried to swim in lava".
 */
export function deathMessage(bot: Bot, message: unknown): string | null {
  try {
    const text = loadChatMessage(bot.registry).fromNotch(message).toString().trim();
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

const LOCAL_CHAT_PATTERN_NAME = "localChat";
/** The Localized Chat mod's wire format for talk heard from `distance` blocks away; matches nothing on vanilla. */
const LOCAL_CHAT_PATTERN = /^\[From ([\d.]+) blocks away\] <([A-Za-z0-9_]{1,16})> (.*)$/u;
/** Mineflayer emits `chat:<pattern name>`; its typings only list the built-in events. */
const LOCAL_CHAT_EVENT = `chat:${LOCAL_CHAT_PATTERN_NAME}` as keyof BotEvents;
type CancelForegroundAction = (reason: string) => unknown;
type GuardedWrite = ReturnType<typeof guardObservedWrite>;

/** The launcher's command lines: their prefix and the ring the host serves them from. */
type ChatCommands = { readonly prefix: string; readonly ring: ChatCommandRing };

/**
 * Persist queryable player events for the lifetime of one connected runtime. With `commands`, an incoming chat,
 * whisper or Localized Chat line that is a command line goes to its ring instead and is never recorded, so no brain
 * reads it as chat.
 */
export function observePlayerEvents(
  bot: Bot,
  data: SqlBotData,
  cancelForegroundAction: CancelForegroundAction,
  commands?: ChatCommands,
): () => void {
  const guarded = guardObservedWrite("player-events");
  const releaseRespawn = retainRespawnKnowledge(bot);
  const stopObservingChat = observeChat(bot, data, guarded, commands);
  const stopObservingHurts = observeHurts(bot, data, guarded);
  const { onHealth, onCombatDeath, onDeath, onSpawn } = deathListeners(bot, data, cancelForegroundAction, guarded);

  // Respawn updates the dimension before the destination position packet.
  // Record arrival only when forcedMove observes that new position.
  let dimension = bot.game.dimension;
  let crossing: { from: string; to: string } | null = null;
  const onRespawn = () => {
    if (bot.game.dimension === dimension) return;
    crossing = { from: dimension, to: bot.game.dimension };
    dimension = bot.game.dimension;
  };
  const onForcedMove = () => {
    if (crossing === null) return;
    const { from, to } = crossing;
    crossing = null;
    recordDimensionArrival(bot, data, from, to, guarded);
  };

  bot.on("death", onDeath);
  bot.on("spawn", onSpawn);
  bot.on("health", onHealth);
  bot.on("respawn", onRespawn);
  bot.on("forcedMove", onForcedMove);
  bot._client?.on("death_combat_event", onCombatDeath);

  return () => {
    releaseRespawn();
    bot._client?.removeListener("death_combat_event", onCombatDeath);
    bot.off("health", onHealth);
    bot.off("respawn", onRespawn);
    bot.off("forcedMove", onForcedMove);
    bot.off("death", onDeath);
    bot.off("spawn", onSpawn);
    stopObservingChat();
    stopObservingHurts();
  };
}

/** Records public talk and whispers, the bot's own included, heard by vanilla chat or Localized Chat; returns the stop. */
function observeChat(bot: Bot, data: SqlBotData, guarded: GuardedWrite, commands: ChatCommands | undefined): () => void {
  const recordMessage = (channel: "chat" | "whisper", username: string, message: string, distance?: number) => {
    const direction = username.toLowerCase() === bot.username.toLowerCase() ? "outgoing" : "incoming";
    if (direction === "incoming" && commands && isChatCommandLine(message, commands.prefix)) {
      commands.ring.push({ username, channel, message });
      return;
    }
    guarded(() =>
      recordEvent(data, bot.username, {
        type: "player_message",
        observedAt: new Date().toISOString(),
        summary: `${username}: ${message}`,
        payload: {
          username,
          channel,
          direction,
          message,
          addressed: direction === "incoming" && addressesUsername(message, bot.username),
          ...(distance === undefined ? {} : { distance }),
        },
      }),
    );
  };
  const observeMessage =
    (channel: "chat" | "whisper"): PlayerMessageListener =>
    (username, message) => recordMessage(channel, username, message);

  const onChat = observeMessage("chat");
  const onWhisper = observeMessage("whisper");
  // Localized Chat delivers talk as a system line, so `chat` never fires for it.
  const onLocalChat = (matches: readonly (readonly string[])[]) => {
    for (const [distance, username, message] of matches) {
      if (distance !== undefined && username !== undefined && message !== undefined) {
        recordMessage("chat", username, message, Number(distance));
      }
    }
  };

  bot.addChatPattern(LOCAL_CHAT_PATTERN_NAME, LOCAL_CHAT_PATTERN, { repeat: true, parse: true });
  bot.on(LOCAL_CHAT_EVENT, onLocalChat as never);
  bot.on("chat", onChat);
  bot.on("whisper", onWhisper);
  return () => {
    bot.off("whisper", onWhisper);
    bot.off("chat", onChat);
    bot.off(LOCAL_CHAT_EVENT, onLocalChat as never);
    bot.removeChatPattern(LOCAL_CHAT_PATTERN_NAME);
  };
}

type DamagePacket = { entityId?: number; sourceTypeId?: number; sourceCauseId?: number; sourceDirectId?: number };

/** A hostile within this many blocks of the bot when it is hit is named in `near`. */
const NEAR_HOSTILE_BLOCKS = 4;

/** The damage type's registry name without `minecraft:` (`player_attack`); `unknown` when the packet gives no type or the registry lacks it. */
function damageKindOf(bot: Bot, typeId: number | undefined): string {
  const name = typeId === undefined ? null : damageSourceName(bot, typeId);
  const kind = name === null ? null : registryNameSchema.safeParse(name);
  return kind?.success ? kind.data : "unknown";
}

/** The hostiles within 4 blocks of the bot now: their registry names, sorted, each once. */
function hostilesBeside(bot: Bot): string[] {
  const names = new Set<string>();
  for (const entity of Object.values(bot.entities)) {
    if (!isHostile(entity) || entity.position.distanceTo(bot.entity.position) > NEAR_HOSTILE_BLOCKS) continue;
    names.add(entity.name ?? "unknown");
  }
  return [...names].sort();
}

/** Records each hit a player (by hand or by arrow) lands on the bot as `hurt_by`; mobs, the environment and self-damage record nothing; returns the stop. */
function observeHurts(bot: Bot, data: SqlBotData, guarded: GuardedWrite): () => void {
  const onDamage = (packet: DamagePacket) => {
    if (packet.entityId !== bot.entity?.id) return;
    const cause = damageSourceEntity(bot, packet.sourceCauseId ?? 0)?.entity;
    if (cause === undefined || cause.id === bot.entity.id || cause.type !== "player" || !cause.username) return;
    const direct = damageSourceEntity(bot, packet.sourceDirectId ?? 0)?.entity;
    const attacker = cause.username;
    const kind = damageKindOf(bot, packet.sourceTypeId);
    const near = hostilesBeside(bot);
    guarded(() =>
      recordEvent(data, bot.username, {
        type: "hurt_by",
        observedAt: new Date().toISOString(),
        summary: `${attacker} hurt ${bot.username} (${kind}).`,
        payload: {
          attacker,
          direct: direct === undefined || direct.id === cause.id ? null : (direct.name ?? null),
          kind,
          near,
          at: Date.now(),
        },
      }),
    );
  };
  bot._client?.on("damage_event", onDamage);
  return () => void bot._client?.removeListener("damage_event", onDamage);
}

/**
 * The three listeners of one death: `health` keeps the last alive reading, the cause packet (which arrives while the gear
 * is still on) names the cause and reads the state, and `death` records both and cancels the foreground action.
 */
function deathListeners(bot: Bot, data: SqlBotData, cancelForegroundAction: CancelForegroundAction, guarded: GuardedWrite) {
  let lastDeathMessage: string | null = null;
  let lastAlive: LastAliveReading | null = null;
  let contextAtCause: PlayerDeathContext | undefined;
  let ageAtCause: number | undefined;
  let hasCausePacket = false;
  let awaitingWake = false;
  const onSpawn = () => {
    if (!awaitingWake) return;
    awaitingWake = false;
    recordWake(bot, bot.entity.position, bot.game.dimension);
  };
  const onHealth = () => {
    const alive = aliveReading(bot);
    if (!alive) return;
    lastAlive = alive;
    // A cause packet that no `death` followed belonged to a life that is over: it must not describe the next death.
    contextAtCause = undefined;
    ageAtCause = undefined;
    hasCausePacket = false;
  };
  const onCombatDeath = (packet: { playerId?: number; message?: unknown }) => {
    if (packet.playerId !== undefined && packet.playerId !== bot.entity?.id) return;
    lastDeathMessage = deathMessage(bot, packet.message);
    contextAtCause = readDeathContextSafely(bot, lastAlive);
    ageAtCause = deathWorldAge(bot);
    hasCausePacket = true;
  };
  const onDeath: DeathListener = () => {
    awaitingWake = true;
    const cause = lastDeathMessage;
    // No cause packet came: the death handler reads what is left (the server may have cleared the gear).
    const context = contextAtCause ?? readDeathContextSafely(bot, lastAlive);
    const worldAge = hasCausePacket ? ageAtCause : deathWorldAge(bot);
    lastDeathMessage = null;
    contextAtCause = undefined;
    ageAtCause = undefined;
    hasCausePacket = false;
    lastAlive = null;
    recordPlayerDeath(bot, data, cause, context, worldAge, cancelForegroundAction, guarded);
  };
  return { onHealth, onCombatDeath, onDeath, onSpawn };
}

/** A world age is unknown until a valid time packet has arrived. */
function deathWorldAge(bot: Bot): number | undefined {
  const age = bot.time?.age;
  return typeof age === "number" && Number.isSafeInteger(age) && age >= 0 ? age : undefined;
}

/** A failing read of the death's state must not stop the death from cancelling the action and being recorded. */
function readDeathContextSafely(bot: Bot, lastAlive: LastAliveReading | null): PlayerDeathContext | undefined {
  try {
    return readDeathContext(bot, lastAlive);
  } catch (error) {
    process.stderr.write(`[player-events] death context not read: ${String(error)}\n`);
    return undefined;
  }
}

/** The context is read by the caller before this cancels; the action is cancelled before the event is written, so a failing write cannot keep the dead bot working. */
function recordPlayerDeath(
  bot: Bot,
  data: SqlBotData,
  cause: string | null,
  context: PlayerDeathContext | undefined,
  worldAge: number | undefined,
  cancelForegroundAction: CancelForegroundAction,
  guarded: GuardedWrite,
): void {
  const position = {
    x: bot.entity.position.x,
    y: bot.entity.position.y,
    z: bot.entity.position.z,
  };
  const dimension = bot.game.dimension;
  const observedAt = new Date().toISOString();
  const died = `${bot.username} died at ${position.x}, ${position.y}, ${position.z} in ${dimension}${cause ? `: ${cause}` : ""}.`;
  const summary = context ? `${died}\nState at death: ${describeDeathContext(context, position.y)}` : died;

  cancelForegroundAction(`${bot.username} died${cause ? `: ${cause}` : ""}.`);
  guarded(() =>
    recordEvent(data, bot.username, {
      type: "player_death",
      observedAt,
      summary,
      payload: { dimension, position, cause, ...(context && { context }), ...(worldAge !== undefined && { worldAge }) },
    }),
  );
}

function recordDimensionArrival(bot: Bot, data: SqlBotData, from: string, to: string, guarded: GuardedWrite): void {
  const position = {
    x: bot.entity.position.x,
    y: bot.entity.position.y,
    z: bot.entity.position.z,
  };
  guarded(() =>
    recordEvent(data, bot.username, {
      type: "player_dimension_change",
      observedAt: new Date().toISOString(),
      summary: `${bot.username} arrived in ${to} from ${from}.`,
      payload: { from, to, position },
    }),
  );
}

function addressesUsername(message: string, username: string): boolean {
  const words = message.toLowerCase().split(/[^a-z0-9_]+/u);
  return words.includes(username.toLowerCase());
}
