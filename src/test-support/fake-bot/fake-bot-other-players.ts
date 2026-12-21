/**
 * Other players on the fake server. The server lists a player to the bot (the tab list) the moment they join, but sends their
 * entity, and so a position, only while it tracks them to the bot: contract check `far-player-position` (Mine Labs 1.21.4,
 * `view-distance` 8, 2026-11-01) measured a survival player tracked at 40, 85, 121 and 128 blocks and not at 135 or farther, and a
 * spectator not at all, at every distance (the bot being in survival). Mineflayer's side is `entities.js:215-218` (the entity
 * filed under the player) and `entities.js:309-320` (cleared when the entity is destroyed). Limits: the range is checked when the
 * player joins, moves or changes mode, not when the bot moves (the server checks every tick); it is the 3D distance, measured only
 * along x at the bot's height (whether vanilla measures it horizontally is unmeasured).
 */
import { Vec3 } from "vec3";
import type { Entity } from "prismarine-entity";
import type { FakeBot } from "./fake-bot.js";
import type { ServerEntities } from "./fake-bot-entities.js";
import { onServerTick } from "./fake-bot-server-ticks.js";
import type { FakeServer } from "./fake-server.js";

/** The farthest a survival player is tracked to a bot (blocks): the view distance of 8 chunks. */
export const PLAYER_TRACKING_BLOCKS = 128;
/**
 * A hit on a player pushes it this far sideways, in blocks, and it is there `PLAYER_KNOCKBACK_TICKS` server ticks after the hit
 * (contract check `player-hits-seen`, Mine Labs 1.21.4, 20 tps: 1.988 and 1.989 blocks in 4 runs). The curve between the hit and
 * that point is unmeasured: the fake moves the player once, at the tick.
 */
export const PLAYER_KNOCKBACK_BLOCKS = 1.99;
export const PLAYER_KNOCKBACK_TICKS = 10;
/** A player's health at a spawn (the `health` metadata, full), which a hit takes down (`player-hits-seen`). */
const PLAYER_FULL_HEALTH = 20;
/**
 * The ticks a killed player takes to come back with the same entity id. Unmeasured: the fake's answer is a stand-in, and a test
 * waits for it within a bound, never for these ticks.
 */
const RESPAWN_TICKS = 20;
/** The `entity_status` a death sends (`killCreature` in `fake-bot-combat.ts`). */
const STATUS_DEAD = 3;

export type OtherPlayerGameMode = "survival" | "spectator";
/** The game mode number the server's player_info update carries, which Mineflayer files on the tab list entry (`bot.players[name].gamemode`). */
const GAMEMODE_NUMBER: Readonly<Record<OtherPlayerGameMode, number>> = { survival: 0, spectator: 3 };

/** A player the server controls: where they stand and their game mode. */
export interface FakeOtherPlayer {
  /** The server moves the player; the bot hears of it (a spawn, or the entity destroyed) on the next tick. */
  moveTo(position: Vec3): void;
  setGameMode(mode: OtherPlayerGameMode): void;
  /** The player's entity as the bot holds it; null while the server does not track the player to the bot. */
  entity(): Entity | null;
  /**
   * The player dies (`/kill`): `entity_status` 3 and `entityDead` at the bot, then the entity gone (`entityGone`). It is back
   * with the same entity id after `RESPAWN_TICKS` (measured in the order only: contract check `player-hits-seen`).
   */
  kill(): void;
  /** The player logs out: the tab list entry and the entity go. */
  leave(): void;
}

export interface FakeOtherPlayers {
  /** A player named `name` joins at `position` in survival: listed to the bot at once, tracked to it by the rule above. */
  join(name: string, position: Vec3): FakeOtherPlayer;
  /** Whether the entity `entityId` on the bot is a tracked other player (not the bot, not a creature). */
  isTracked(entityId: number): boolean;
  /** A hit pushed the tracked player `entityId` along `away` (from the bot, its height ignored): it is moved `PLAYER_KNOCKBACK_BLOCKS` that way. */
  knockedBack(entityId: number, away: Vec3): void;
  /** A hit killed the tracked player `entityId`: the same death and respawn as `FakeOtherPlayer.kill`. */
  killed(entityId: number): void;
}

/** What the combat side does to one tracked player. */
interface TrackedPlayer {
  pushed(away: Vec3): void;
  killed(): void;
}

interface OtherPlayerParts {
  readonly server: FakeServer;
  readonly entities: ServerEntities;
}

/** The tab list entry Mineflayer files under `bot.players[name]`. */
interface ListedPlayer {
  username: string;
  uuid: string;
  ping: number;
  gamemode: number;
  displayName: undefined;
  entity: Entity | undefined;
}

/** One other player's state on the fake server. */
interface OtherPlayerState {
  position: Vec3;
  mode: OtherPlayerGameMode;
  /** The entity id the bot holds the player under, null while the server does not track it to the bot. */
  tracked: number | null;
  /** The id the player died with: its next entity gets it back. */
  respawnId: number | null;
  /** The server tick the player comes back at, null while it lives. */
  respawnAt: number | null;
}

/** The bot-side handles one other player's functions share. */
interface OtherPlayerContext {
  readonly bot: FakeBot;
  readonly parts: OtherPlayerParts;
  readonly name: string;
  readonly trackedBy: Map<number, TrackedPlayer>;
  readonly healthKey: number;
  readonly listed: ListedPlayer;
}

function untrack(ctx: OtherPlayerContext, state: OtherPlayerState): void {
  if (state.tracked === null) return;
  ctx.trackedBy.delete(state.tracked);
  ctx.parts.entities.remove(state.tracked);
  ctx.listed.entity = undefined;
  state.tracked = null;
}

/** A hit pushes the player sideways: moved at once, the entity follows as a move (`entityMoved`). */
function pushed(ctx: OtherPlayerContext, state: OtherPlayerState, away: Vec3): void {
  const sideways = new Vec3(away.x, 0, away.z);
  if (state.tracked === null || sideways.norm() === 0) return;
  state.position = state.position.plus(sideways.normalize().scaled(PLAYER_KNOCKBACK_BLOCKS));
  follow(ctx, state);
}

/** The bot gets the player's entity the moment the server tracks it to the bot, with full health and its id after a death. */
function spawnTracked(ctx: OtherPlayerContext, state: OtherPlayerState): void {
  const entity = ctx.parts.entities.spawn({ id: state.respawnId ?? undefined, name: "player", position: state.position, username: ctx.name });
  state.respawnId = null;
  Reflect.set(entity.metadata, ctx.healthKey, PLAYER_FULL_HEALTH);
  state.tracked = entity.id;
  ctx.listed.entity = entity;
  ctx.trackedBy.set(entity.id, { pushed: (away) => pushed(ctx, state, away), killed: () => killPlayer(ctx, state) });
}

/** Whether the server tracks the player to the bot now, and the entity follows: spawned, moved or destroyed. */
function follow(ctx: OtherPlayerContext, state: OtherPlayerState): void {
  const { bot } = ctx;
  const shouldTrack = state.respawnAt === null && state.mode === "survival" && state.position.distanceTo(bot.entity.position) <= PLAYER_TRACKING_BLOCKS;
  if (!shouldTrack) return untrack(ctx, state);
  if (state.tracked === null) return spawnTracked(ctx, state);
  const entity = bot.entities[state.tracked]!;
  entity.position.set(state.position.x, state.position.y, state.position.z);
  bot.emit("entityMoved", entity);
}

/** The player dies: `entity_status` 3 and `entityDead` at the bot, then the entity goes; it comes back with the same id later. */
function killPlayer(ctx: OtherPlayerContext, state: OtherPlayerState): void {
  if (state.tracked === null) return;
  const entity = ctx.bot.entities[state.tracked]!;
  ctx.bot._client.emit("entity_status", { entityId: entity.id, entityStatus: STATUS_DEAD });
  ctx.bot.emit("entityDead", entity);
  state.respawnId = entity.id;
  state.respawnAt = ctx.parts.server.gameTime + RESPAWN_TICKS;
  untrack(ctx, state);
}

/** One other player on the bot: its tracking, its push by a hit, its death and respawn (`FakeOtherPlayers.join`). */
function joinOther(bot: FakeBot, parts: OtherPlayerParts, trackedBy: Map<number, TrackedPlayer>, healthKey: number, name: string, startPosition: Vec3): FakeOtherPlayer {
  const state: OtherPlayerState = { position: startPosition, mode: "survival", tracked: null, respawnId: null, respawnAt: null };
  const listed: ListedPlayer = { username: name, uuid: "", ping: 0, gamemode: 0, displayName: undefined, entity: undefined };
  Object.assign(bot.players, { [name]: listed });
  const ctx: OtherPlayerContext = { bot, parts, name, trackedBy, healthKey, listed };
  const change = (apply: () => void) => parts.server.answer(() => (apply(), follow(ctx, state)));
  const stopTicks = onServerTick(parts.server, () => {
    if (state.respawnAt === null || parts.server.gameTime < state.respawnAt) return;
    state.respawnAt = null;
    follow(ctx, state);
  });
  follow(ctx, state);
  return {
    moveTo: (to) => change(() => void (state.position = to)),
    setGameMode: (to) => change(() => void ((state.mode = to), (listed.gamemode = GAMEMODE_NUMBER[to]))),
    entity: () => (state.tracked === null ? null : (bot.entities[state.tracked] ?? null)),
    kill: () => parts.server.answer(() => killPlayer(ctx, state)),
    leave: () =>
      parts.server.answer(() => {
        stopTicks();
        state.respawnAt = null;
        untrack(ctx, state);
        delete bot.players[name];
      }),
  };
}

/** Give the harness the controls of other players. */
export function attachFakeOtherPlayers(bot: FakeBot, parts: OtherPlayerParts): FakeOtherPlayers {
  /** The tracked players on the bot by entity id. */
  const trackedBy = new Map<number, TrackedPlayer>();
  const healthKey = bot.registry.entitiesByName.player?.metadataKeys?.indexOf("health") ?? -1;
  return {
    join: (name, startPosition) => joinOther(bot, parts, trackedBy, healthKey, name, startPosition),
    isTracked: (entityId) => trackedBy.has(entityId),
    knockedBack(entityId, away) {
      trackedBy.get(entityId)?.pushed(away);
    },
    killed(entityId) {
      trackedBy.get(entityId)?.killed();
    },
  };
}
