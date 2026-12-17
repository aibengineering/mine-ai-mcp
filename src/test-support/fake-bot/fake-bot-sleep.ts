/**
 * The fake bot's beds and weather: Mineflayer's own `bed.js` and `rain.js` run on the bot (so `sleep`, `wake`,
 * `isSleeping`, the refusals thrown before any packet, `isRaining`, `thunderState` and `rainState` are the library's code,
 * not a copy of it), `activateBlock` writes the use packet as `inventory.js:207-260` does, and the server answers a bed use
 * as measured by the contract checks `bed-sleep-and-wake`, `bed-wake-at-dawn` (the wake at the window's end with the share above 100), `bed-refused-monster-near` and `rain-and-thunder-state`
 * (Mine Labs 2026-10-23): accepted at night or under a dark sky, refused with an action-bar message by day or with a monster
 * near, the sleeper's pose and bed in her metadata, the bed shown occupied, and the night skipped once every player has slept
 * 100 ticks, which wakes her at the dawn (never, with the `playersSleepingPercentage` gamerule above 100: `fake-server.ts`). The wake at the window's end
 * also sends a `position` (`bed-wake-position`, `bed-wake-position-pocket`); the night skip and `bot.wake()` send none: unmeasured. Not measured (the contract driver runs one bot): the other players' sleep, which
 * the server reads from their metadata here; a bed another player sleeps in. Day uses are measured by `bed-day-respawn`
 * (2026-12-05, 20/10 tps): a changed spawn sends `block.minecraft.set_spawn` before the daytime refusal, a repeated use
 * only the refusal, an out-of-reach use nothing, and solid blocks above both halves the obstruction refusal. Other obstruction shapes are unmeasured.
 */
import { createRequire } from "node:module";
import type { Bot, Player } from "mineflayer";
import type { Block } from "prismarine-block";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { MineflayerBlock } from "../../navigation/mineflayer/world.js";
import type { FakeBot } from "./fake-bot.js";
import type { FakeCombat } from "./fake-bot-combat.js";
import type { FakeEntities } from "./fake-bot-items.js";
import { sendBlockChange } from "./fake-bot-placement.js";
import { sendCellStates } from "./fake-server-digging.js";
import { onServerTick } from "./fake-bot-server-ticks.js";
import { GAME_SLEEPING_PERCENTAGE, type FakeServer } from "./fake-server.js";
import type { FakeWorld } from "./fake-world.js";

declare module "mineflayer" {
  interface Bot {
    /** The rain level the server last sent (`rain.js`); Mineflayer's typings leave it out. */
    rainState: number;
    /** `bed.js:21-60`: which half of the bed the block is, whether it is taken, which way it faces and where the head lies from it. */
    parseBedMetadata(bedBlock: Block): { part: boolean; occupied: boolean; facing: number; headOffset: Vec3 };
  }
  interface BotEvents {
    weatherUpdate: () => void;
  }
}

const require = createRequire(import.meta.url);
type Plugin = (bot: Bot, options: object) => void;
const installRain = require("mineflayer/lib/plugins/rain") as Plugin;
const installBed = require("mineflayer/lib/plugins/bed") as Plugin;
const { nextInteractionSequence } = require("mineflayer/lib/interaction_sequence") as { nextInteractionSequence(bot: Bot): number | undefined };
const chatMessagesOf = require("prismarine-chat") as (registry: Bot["registry"]) => { fromNotch(json: string): ChatLine };

interface ChatLine {
  readonly translate?: string;
  toString(): string;
}

/** `entity_action` 2: leave the bed (`bed.js:wake`). */
const LEAVE_BED = 2;
/** The `animation` packet that shows a player leaving her bed (`entities.js:14-18`: 2 is `entityWake`). */
const LEAVE_BED_ANIMATION = 2;
/** The player's `pose` values (`entities.js:483`): standing and sleeping. */
const POSE_STANDING = 0;
const POSE_SLEEPING = 2;
/** `Player.SLEEP_DURATION`: ticks asleep before the night can be skipped. */
const SLEEP_TICKS_TO_SKIP = 100;
const TICKS_PER_DAY = 24_000;
/** The box a monster stops a rest in: the bed's cell grown 8 by 5 by 8 (`Player.startSleepInBed`). */
const MONSTER_BOX = { x: 8, y: 5, z: 8 };
/** `chat.js` position 2: the action bar. */
const ACTION_BAR = "game_info";
const MESSAGE_NO_SLEEP = "block.minecraft.bed.no_sleep";
const MESSAGE_NOT_SAFE = "block.minecraft.bed.not_safe";
const MESSAGE_OCCUPIED = "block.minecraft.bed.occupied";
const MESSAGE_SET_SPAWN = "block.minecraft.set_spawn";
const MESSAGE_OBSTRUCTED = "block.minecraft.bed.obstructed";
const HOSTILE_KIND = "Hostile mobs";

/** A player the test names: Mineflayer's `Player` fields, and whether it sleeps (its entity then carries the pose, unmeasured). */
export type FakePlayerSpec = Partial<Player> & { readonly sleeping?: boolean };

/** The bot's own sleep: where, and how many server ticks so far. */
interface Sleeper {
  readonly head: Vec3;
  readonly foot: Vec3;
  ticks: number;
}

export interface FakeSleepParts {
  readonly server: FakeServer;
  readonly world: FakeWorld;
  readonly combat: Pick<FakeCombat, "beforeBotHurt">;
}

/** The keys of a player's metadata the version names, `-1` when it has none. */
function playerKeys(registry: Bot["registry"]): { pose: number; sleepingPos: number } {
  const keys = registry.entitiesByName.player?.metadataKeys ?? [];
  return { pose: keys.indexOf("pose"), sleepingPos: keys.indexOf("sleeping_pos") };
}

/** `entities.js:470-484` for a player's entity: the packet's fields filed by key, `entitySleep` for a sleeping pose or position. */
function hearPlayerMetadata(bot: FakeBot, entity: Entity, pose: number, sleepingPos: { x: number; y: number; z: number } | null): void {
  const keys = playerKeys(bot.registry);
  if (keys.pose < 0 || keys.sleepingPos < 0) throw new Error("no pose or sleeping_pos metadata for a player");
  Reflect.set(entity.metadata, keys.pose, pose);
  Reflect.set(entity.metadata, keys.sleepingPos, sleepingPos);
  bot.emit("entityUpdate", entity);
  if (sleepingPos !== null || pose === POSE_SLEEPING) bot.emit("entitySleep", entity);
}

/** The players the test names as Mineflayer lists them: a `sleeping` flag becomes an entity with the pose and bed in its metadata. */
export function playersOf(
  bot: Pick<Bot, "registry">,
  entities: FakeEntities,
  feet: Vec3,
  specs: Readonly<Record<string, FakePlayerSpec>> = {},
): Record<string, Partial<Player>> {
  const keys = playerKeys(bot.registry);
  return Object.fromEntries(
    Object.entries(specs).map(([username, { sleeping, ...player }]) => {
      if (sleeping === undefined) return [username, player];
      const entity = Object.assign(entities.make("player", feet, entities.nextId()), { username });
      Reflect.set(entity.metadata, keys.pose, sleeping ? POSE_SLEEPING : POSE_STANDING);
      Reflect.set(entity.metadata, keys.sleepingPos, sleeping ? { x: feet.x, y: feet.y, z: feet.z } : null);
      return [username, { username, uuid: "", ping: 0, gamemode: 0, displayName: undefined, ...player, entity } as Partial<Player>];
    }),
  );
}

/** `chat.js:134-143`: every line emits message/messagestr, only an action-bar line emits actionBar. */
function hearBedMessage(bot: FakeBot, key: string, position: "game_info" | "system" = ACTION_BAR): void {
  const message = chatMessagesOf(bot.registry).fromNotch(JSON.stringify({ translate: key }));
  // The library files the message as its chat class; the typings name it by another path.
  const line = message as never;
  bot.emit("message", line, position);
  bot.emit("messagestr", message.toString(), position, line);
  if (position === ACTION_BAR) bot.emit("actionBar", line);
}

/** Day-use answers measured by `bed-day-respawn`; the reach edges and partial obstruction shapes remain unmeasured. */
function answerDayBedUse(bot: FakeBot, world: FakeWorld, server: FakeServer, head: Vec3, foot: Vec3): void {
  if (!canDigBlock(bot, world.blockAt(foot))) return;
  if ([head, foot].some((cell) => world.blockAt(cell.offset(0, 1, 0))?.boundingBox === "block")) {
    return hearBedMessage(bot, MESSAGE_OBSTRUCTED);
  }
  const point = standUpPoint(head, foot);
  if (!server.respawnPoint?.equals(point)) {
    server.setRespawnPoint(point);
    hearBedMessage(bot, MESSAGE_SET_SPAWN, "system");
  }
  hearBedMessage(bot, MESSAGE_NO_SLEEP);
}

/** `bot.canDigBlock` (`digging.js:224-230`), which `bed.js` asks before a sleep; the digging plugin of the fake leaves it out. */
function canDigBlock(bot: FakeBot, block: MineflayerBlock | null): boolean {
  return Boolean(block?.diggable) && block!.position.offset(0.5, 0.5, 0.5).distanceTo(bot.entity.position.offset(0, 1.65, 0)) <= 5.1;
}

/** The server's reading of a player's entity: asleep by the pose or the bed in its metadata (the others, unmeasured). */
function sleepsOnServer(bot: FakeBot, entity: Entity | null | undefined): boolean {
  if (entity === null || entity === undefined) return false;
  const keys = playerKeys(bot.registry);
  const metadata = entity.metadata as unknown[];
  return metadata[keys.pose] === POSE_SLEEPING || (metadata[keys.sleepingPos] ?? null) !== null;
}

/**
 * Whether a monster's body reaches the bed's cell grown 8 by 5 by 8 (`Player.startSleepInBed`, from the game's source; "monster" as
 * Mineflayer files it, `bed.js`). Measured only for a zombie 4 blocks off (contract `bed-refused-monster-near`): the box edges are unmeasured.
 */
function monsterNear(bot: FakeBot, head: Vec3): boolean {
  return Object.values(bot.entities).some((entity) => {
    if (entity.kind !== HOSTILE_KIND) return false;
    const half = entity.width / 2;
    const reaches = (from: number, to: number, min: number, max: number) => to >= min && from <= max;
    return (
      reaches(entity.position.x - half, entity.position.x + half, head.x - MONSTER_BOX.x, head.x + 1 + MONSTER_BOX.x) &&
      reaches(entity.position.y, entity.position.y + entity.height, head.y - MONSTER_BOX.y, head.y + 1 + MONSTER_BOX.y) &&
      reaches(entity.position.z - half, entity.position.z + half, head.z - MONSTER_BOX.z, head.z + 1 + MONSTER_BOX.z)
    );
  });
}

/** The weather packets, as the protocol hands them to `rain.js` (it reads `reason` by name or number), the join ones now. */
function hearWeather(bot: FakeBot, server: FakeServer): void {
  server.onWeatherPacket((packet) => bot._client.emit("game_state_change", packet));
  for (const packet of server.weatherJoinPackets()) bot._client.emit("game_state_change", packet);
}

/** The server marks both halves of a bed taken or free: the cell rewritten with the same state but `occupied`. */
function setOccupied(world: FakeWorld, cell: Vec3, occupied: boolean): void {
  const block = world.blockAt(cell);
  if (block === null) return;
  world.setCell(cell, { name: block.name, properties: { ...(block.getProperties() as Record<string, string>), occupied: String(occupied) } });
}

/**
 * Where the server stands a player who leaves the bed and where it respawns her: the cell beside the head, on the side the head offset turned a quarter
 * round (a bed facing east: one block south of the head, feet level with it; contract check `respawn-while-asleep`, 3 runs, one bed facing). Other facings
 * follow the same turn, unmeasured.
 */
function standUpPoint(head: Vec3, foot: Vec3): Vec3 {
  const toHead = head.minus(foot);
  return head.offset(0.5 - toHead.z, 0, 0.5 + toHead.x);
}

/**
 * What the client hears of her leaving the bed: the standing pose and the leave-bed animation (`entities.js:142-146`), then both halves free on the
 * next server tick, as one `multi_block_change` (contract check `bed-wake-occupied`, real 1.21.4: the wake, then the clear one tick later, both halves).
 */
function tellLeftBed(bot: FakeBot, world: FakeWorld, server: FakeServer, { head, foot }: Pick<Sleeper, "head" | "foot">): void {
  hearPlayerMetadata(bot, bot.entity, POSE_STANDING, null);
  bot._client.emit("animation", { entityId: bot.entity.id, animation: LEAVE_BED_ANIMATION });
  bot.emit("entityWake", bot.entity);
  const remove = server.onTick(() => {
    remove();
    setOccupied(world, head, false);
    setOccupied(world, foot, false);
    sendCellStates(bot, world, [head, foot]);
  });
}

/**
 * What the server sends with the seat (contract check `bed-wake-occupied`, real 1.21.4, measured at 20 and 10 tps: the foot's occupied change and an
 * air change for the cell above the foot at the seat's tick; both halves as one multi-block change on the next tick). The cause of the air change is
 * unmeasured.
 */
function sendSeat(bot: FakeBot, world: FakeWorld, server: FakeServer, head: Vec3, foot: Vec3): void {
  sendBlockChange(bot, world, foot, false);
  sendBlockChange(bot, world, foot.offset(0, 1, 0), false);
  hearPlayerMetadata(bot, bot.entity, POSE_SLEEPING, { x: head.x, y: head.y, z: head.z });
  const remove = server.onTick(() => {
    remove();
    sendCellStates(bot, world, [head, foot]);
  });
}

/** Whether the feet cell at `point` and the one above it are loaded and not solid. */
function freeToStand(world: FakeWorld, point: Vec3): boolean {
  const feet = point.floored();
  return [feet, feet.offset(0, 1, 0)].every((cell) => {
    const block = world.blockAt(cell);
    return block !== null && block.boundingBox !== "block";
  });
}

/**
 * Where the dawn wake stands her: the point beside the head (`standUpPoint`; open ground, contract check `bed-wake-position`), else the centre of the cell
 * before the foot (a walled 1-wide pocket, `bed-wake-position-pocket`; real 1.21.4, 3 runs each at 20 and 10 tps), else nowhere: unmeasured.
 */
function dawnWakePoint(world: FakeWorld, { head, foot }: Pick<Sleeper, "head" | "foot">): Vec3 | null {
  const beforeFoot = foot.minus(head.minus(foot)).offset(0.5, 0, 0.5);
  return [standUpPoint(head, foot), beforeFoot].find((point) => freeToStand(world, point)) ?? null;
}

/** The dawn wake: she leaves the bed, then one `position` stands her where the server was measured to. */
function wakeAtDawn(bot: FakeBot, world: FakeWorld, server: FakeServer, bed: Pick<Sleeper, "head" | "foot">): void {
  tellLeftBed(bot, world, server, bed);
  const point = dawnWakePoint(world, bed);
  if (point !== null) server.sendPosition(point);
}

/**
 * A hurt wakes a sleeper before the damage is told, in the same tick: the leave-bed animation, then a `position` that stands her beside the bed, then the
 * `damage_event` (contract check `respawn-while-asleep`, real 1.21.4, 3 runs: a hit of 3 and a hit of 100 both). The wake is
 * measured for hits that take health; a hit inside the hurt window is not (it sent no `damage_event`, and the wake had already happened).
 */
function wakeForHurt(bot: FakeBot, world: FakeWorld, server: FakeServer, bed: Pick<Sleeper, "head" | "foot">): void {
  tellLeftBed(bot, world, server, bed);
  server.sendPosition(standUpPoint(bed.head, bed.foot));
}

/** Give `bot` beds, weather and `activateBlock`, and the server its answers to them. */
export function attachFakeSleep(bot: FakeBot, parts: FakeSleepParts): void {
  const { server, world } = parts;
  installRain(bot, {});
  installBed(bot, {});
  bot.canDigBlock ??= (block) => canDigBlock(bot, block as MineflayerBlock | null);
  bot.activateBlock = (block, direction, cursorPos) => activateBlock(bot, block as MineflayerBlock, direction, cursorPos);
  hearWeather(bot, server);

  let sleeper: Sleeper | null = null;

  /** The server seats her in the bed whose head is `head`: pose and bed in her metadata, both halves occupied. */
  const startSleeping = (head: Vec3, foot: Vec3) => {
    sleeper = { head, foot, ticks: 0 };
    server.setRespawnPoint(standUpPoint(head, foot)); // a night in a bed makes it her spawn (contract check `respawn-while-asleep`: she came back beside it)
    setOccupied(world, head, true);
    setOccupied(world, foot, true);
    sendSeat(bot, world, server, head, foot);
  };

  /** She leaves the bed (`wake`, the skip or the dawn): the server's record first, what the client hears after. */
  const wakeUp = (tell: typeof tellLeftBed = tellLeftBed) => {
    if (sleeper === null) return;
    const bed = sleeper;
    sleeper = null;
    server.answer(() => tell(bot, world, server, bed));
  };

  parts.combat.beforeBotHurt(() => {
    if (sleeper === null) return;
    const bed = sleeper;
    sleeper = null;
    wakeForHurt(bot, world, server, bed);
  });

  /** `BedBlock.useWithoutItem` and `Player.startSleepInBed`, in the order the game asks. */
  const answerBedUse = (clicked: MineflayerBlock) => {
    const metadata = bot.parseBedMetadata(clicked as unknown as Block);
    const head = metadata.part ? clicked.position : clicked.position.plus(metadata.headOffset);
    const foot = head.minus(metadata.headOffset);
    if (metadata.occupied) return hearBedMessage(bot, MESSAGE_OCCUPIED);
    if (sleeper !== null) return;
    if (!server.skyAllowsSleep) return answerDayBedUse(bot, world, server, head, foot);
    if (bot.game.gameMode !== "creative" && monsterNear(bot, head)) return hearBedMessage(bot, MESSAGE_NOT_SAFE);
    startSleeping(head, foot);
  };

  server.onPacket("block_place", (data) => {
    const clicked = world.blockAt((data as { location: Vec3 }).location);
    if (clicked !== null && bot.isABed(clicked)) server.answer(() => answerBedUse(clicked));
  });
  server.onPacket("entity_action", (data) => {
    if ((data as { actionId: number }).actionId === LEAVE_BED) server.answer(wakeUp);
  });

  /** Everyone asleep (the others by their metadata) and the bot's 100 ticks done: the night goes, the sleepers wake (`ServerLevel.tick`). */
  const skipNightIfEveryoneSleeps = () => {
    if (server.playersSleepingPercentage > GAME_SLEEPING_PERCENTAGE) return; // no share of sleepers reaches a gamerule above the game's: the night is never skipped
    const others = Object.values(bot.players).filter((player) => player.entity !== bot.entity);
    if (sleeper === null || sleeper.ticks < SLEEP_TICKS_TO_SKIP || !others.every((player) => sleepsOnServer(bot, player.entity))) return;
    // The server's own weather, not the client's; the weather-cycle gamerule is not modelled (unmeasured).
    const dawn = server.dayTime + TICKS_PER_DAY;
    server.setDayTime(dawn - (dawn % TICKS_PER_DAY));
    // `wakeUpAllPlayers`, then the weather cleared when it rains (`resetWeatherCycle`).
    wakeUp();
    for (const other of others) if (other.entity) hearPlayerMetadata(bot, other.entity, POSE_STANDING, null);
    if (server.raining) server.setWeather("clear");
  };
  onServerTick(server, () => {
    if (sleeper === null) return;
    // `Player.tick`: a sleep ends once the sky is bright. Measured at the bed window's end (`bed-wake-at-dawn`, `bed-wake-position`); a sky an operator's
    // `time set` or the weather turns bright takes the same path here, unmeasured.
    if (!server.skyAllowsSleep) return wakeUp(wakeAtDawn);
    sleeper.ticks += 1;
    skipNightIfEveryoneSleeps();
  });
}

/** `vectorToDirection` (`inventory.js:931-944`): the face number by the vector's sign, bottom 0, top 1, north 2, south 3, west 4, east 5. */
function directionOf(face: Vec3): number {
  if (face.y < 0) return 0;
  if (face.y > 0) return 1;
  if (face.z < 0) return 2;
  if (face.z > 0) return 3;
  return face.x < 0 ? 4 : 5;
}

/** `inventory.js:207-260` for a 1.21 server: look at the block, write the use, swing. */
async function activateBlock(bot: FakeBot, block: MineflayerBlock, direction?: Vec3, cursorPos?: Vec3): Promise<void> {
  const face = direction ?? new Vec3(0, 1, 0);
  const cursor = cursorPos ?? new Vec3(0.5, 0.5, 0.5);
  await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), false);
  bot._client.write("block_place", {
    location: block.position,
    direction: directionOf(face),
    hand: 0,
    cursorX: cursor.x,
    cursorY: cursor.y,
    cursorZ: cursor.z,
    insideBlock: false,
    sequence: nextInteractionSequence(bot),
    worldBorderHit: false,
  });
  bot.swingArm(undefined);
}
