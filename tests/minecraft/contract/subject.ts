// Contract subjects supply server edits, queries and time on the shared fake or real Minecraft through Mine Labs.
import { setTimeout as delay } from "node:timers/promises";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { FakeCell, FakeHarness, ShotProjectile, Weather } from "../../../src/test-support/fake-bot/index.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { joinOnFake, joinOnServer } from "./other-player.ts";
import { createMeasureReader } from "./checks/combat-data-measure.ts";
import { CONTRACT_STORAGE, SERVER_EDIT_WALL_MS, fakeBlockActions, fakeBodyPosition, serverBlockActions, serverBodyPosition } from "./subject-position.ts";
import { acknowledgedCommand } from "../drivers/server-commands.ts";

export { blockArgument } from "./subject-position.ts";

/** A cell or a point written in arena-local coordinates, as the fixtures and the checks write them. */
export type LocalPoint = readonly [number, number, number];

/** The game modes a second player is put in. */
export type OtherPlayerMode = "survival" | "spectator";

/** A second player on the server: another client the bot hears of, not one a check acts through. */
export interface OtherPlayer {
  /** The server moves the player to `position` (a world position); the bot hears of it over the next ticks. */
  moveTo(position: Vec3): Promise<void>;
  /** The server puts the player in a game mode (`/gamemode`). */
  setGameMode(mode: OtherPlayerMode): Promise<void>;
  /** The player logs out. */
  leave(): Promise<void>;
  /** `/damage <name> <amount>` (type generic, no source): the player's health drops by `amount`; the client hears it in its metadata, the check waits for it. */
  hurt(amount: number): Promise<void>;
  /** `/kill <name>`: the player dies and the server brings them back with the same entity id (the check waits for the removal and the return). */
  kill(): Promise<void>;
}

/** Mineflayer keeps the ridden entity on the bot too; its typings leave it out. */
export type ContractBot = Bot & { vehicle?: Entity | null };

export interface ContractSubject {
  readonly bot: ContractBot;
  /** The shared fake has no chunk-packet loading; a server subject can request a reload by teleport. */
  readonly chunkPackets: "not-simulated" | "server";
  /** Change mode after the server acknowledges it. */
  setGameMode(mode: Bot["game"]["gameMode"]): Promise<void>;
  /** Query the measured single-stack fixture; the fake reads its client inventory after a server answer. */
  carriedCountIs(name: string, count: number): Promise<boolean>;
  /** Where an arena-local point is in the world this subject runs in: a check names every cell and position through it, so one check runs in any lane. */
  world(local: LocalPoint): Vec3;
  /** Let `ms` pass: real time on a server, `clock.advance` on the fake. */
  wait(ms: number): Promise<void>;
  /** Milliseconds on the monotonic clock the bot's own timers run on. */
  now(): number;
  /** Change a cell on the server's side (an op command on a real server); resolves once the client has the update. */
  setBlock(cell: Vec3, block: FakeCell): Promise<void>;
  /** Whether the server's cell matches the block, independently of client prediction. */
  blockIs(cell: Vec3, block: string, properties?: Readonly<Record<string, string | number | boolean>>): Promise<boolean>;
  /** Teleport to exact world coordinates and wait for the matching forced move. */
  teleportFeet(position: Vec3): Promise<void>;
  /** Suspend the motion solver for the fixed-position probe and restore it on disposal. */
  holdBodyStill(): Disposable;
  /** Read feet and air from the server, independently of client motion and metadata. */
  readBodyOnServer(): Promise<{ feet: Vec3; air: number }>;
  /** Whether the server still has the bot riding `vehicle`, whatever the client believes. */
  seatedOnServer(vehicle: Entity): Promise<boolean>;
  /** The world's spawn the server told the client (the `spawn_position` packet, `bot.spawnPoint`): a world position, in the world and not in the lane. The fake sends no such packet and answers its respawn point, which a night in a bed moves. */
  worldSpawn(): Vec3;
  /** The server sets the bot's own spawn point at a world cell; resolves once the server ran it. */
  setSpawnPoint(cell: Vec3): Promise<void>;
  /** The player-data key form and coordinates the server holds for the command-set point. */
  spawnPointKeys(): Promise<string>;
  /** Set the weather on the server (`/weather`); the levels then ramp, and the client hears each step. */
  setWeather(weather: Weather): Promise<void>;
  /** The server spawns `stack` as an item entity at `position` (a world position: `world` of a local one), pickable after `pickupDelayTicks`; resolves with it once the client has it. */
  summonItem(stack: { readonly name: string; readonly count: number }, position: Vec3, pickupDelayTicks: number): Promise<Entity>;
  /** Another actor hurts the bot (`/damage`: a mob's attack by `sourceId`, an arrow `arrowId` shot by it, or no source); `damageType` names the type (`minecraft:thorns`, `on_fire`, ...) in place of the default. Resolves once the client heard the hurt. */
  hurtBot(amount: number, sourceId: number | null, arrowId?: number, damageType?: string): Promise<void>;
  /** The server kills a mob (`/kill`); resolves once the client heard it die. */
  kill(entityId: number): Promise<void>;
  /** Set a tracked entity's health through a server edit; the check waits for its metadata answer. */
  setEntityHealth(entity: Entity, health: number): Promise<void>;
  /** The server kills the bot (`/kill` on her name); resolves once the client heard her die (`death`). The client asks to respawn by itself, as Mineflayer's `health.js` does. */
  killBot(): Promise<void>;
  /** A creeper ignited with no fuse explodes at `position`, breaking no block; resolves once the client heard the explosion. */
  explode(position: Vec3): Promise<void>;
  /** The server summons the mob `name` at `position` (a world position) with the raw SNBT `nbt` (the fake reads none: its mobs have no AI); resolves with it once the client has it. */
  summonMob(name: string, position: Vec3, nbt?: string): Promise<Entity>;
  /** Wait for a mob to collect the item; the fake delivers the measured answer. */
  mobTakesItem(mob: Entity, item: Entity, count: number): Promise<void>;
  /** The server removes a mob it summoned (`/kill`); resolves once the client no longer has it. */
  removeMob(mob: Entity): Promise<void>;
  /** A fireball (a ghast's) is summoned at `position` flying with `motion` (blocks a tick) and a small acceleration, with no block broken by its blast (the `mobGriefing` game rule is off until `clearFireballs`: a server-wide rule); resolves with it once the client has it. */
  launchFireball(position: Vec3, motion: Vec3): Promise<Entity>;
  /** The server removes every fireball and gives `mobGriefing` back; resolves once the client has no fireball left (the rule goes back with the next command: a server answers in order). */
  clearFireballs(): Promise<void>;
  /** The shooter `shooterId` (a mob on the client) hits the bot with a `projectile` ("arrow" or "small_fireball") that flew in from its side; resolves once the client heard the hurt. */
  shootBot(projectile: ProjectileName, shooterId: number): Promise<void>;
  /**
   * Resolves true once the world age the client holds moved by `ticks` or more since this call, false when the age has not
   * moved for `wallMs` (a stall bound, not a total: a server behind its schedule that keeps ticking is waited for, one that
   * stops is not). The age comes one packet per 20 ticks
   * (`mineflayer/lib/plugins/time.js`), so the age at the call may be up to 19 ticks stale: `ticks` observed prove at
   * least `ticks - 19` server ticks after the call, and 40 prove at least 21 (the runtime's accepted rule, facts
   * `runtime-pitfalls.md` "The server's answer"). That holds for a client that reads its packets as they come: on a
   * lane client whose event loop is late, time packets the server sent before the call may be read after it and
   * count (open question for the master: an exact start from a `time query gametime` round trip, with T7d1b's method).
   * Before the first packet the first age heard is the start. Use it for an
   * absence ("no arrow", "no packet") and for a gap that stands for server ticks; a value the server will send is read
   * with `holdsWithin`.
   */
  serverTicks(ticks: number, wallMs: number): Promise<boolean>;
  /**
   * The ticks the server has run (`time query gametime`, stored and told back by `tellraw`: Mine Labs mutes command feedback): exact, where `bot.time.age` is up to 19 ticks
   * stale. The command is sent before the call returns, so a call made just before `bot.attack` has the server run both in
   * one tick or in neighbouring ones (it reads its packets in order): the readings of two such calls bound the server ticks
   * between the two acts, which a wall gap cannot (a stalled server catches up in a burst). The promise settles with the
   * answer, in the order asked; it does not move the clock, so on the fake the caller's own waits, or `settleWithin`, run
   * the answer. A real server that does not answer rejects at the wall bound (the command did nothing: is the bot op? or the server stalled).
   */
  serverGameTime(): Promise<number>;
  /** The server sends a time packet now, as it does at each `/time set`: the command with the day time the client holds, harmless server-wide (the same value). Resolves once the command is sent; the packet comes with the next ticks. */
  resendTime(): Promise<void>;
  /** A second player named `name` joins the server, standing where the server puts it; the check calls `leave` at its end. */
  joinPlayer(name: string): Promise<OtherPlayer>;
}

/** The projectiles a mob shoots at the bot that the checks name. */
export type ProjectileName = ShotProjectile;
/** What each costs the bot once it lands on easy, as `projectile-hit-bot` measured it on the server (the fake's scene control takes the final amount). */
const SHOT_COST: Readonly<Record<ProjectileName, number>> = { arrow: 3, small_fireball: 3.5 };

/** The line a `tellraw` of the stored game time prints: this text, then the count. */
const GAME_TIME_LINE = "contract-gametime ";
/** An item entity spawned this close to where `/summon` put it is the summoned one (the server may nudge it a tick later). */
const SUMMON_MATCH_DISTANCE = 0.5;
/** The server's selector for the one entity the client sees at `entity`'s place (a mob that does not move). */
function selectorOf(entity: Entity): string {
  const { x, y, z } = entity.position;
  return `@e[type=${entity.name},x=${x},y=${y},z=${z},distance=..0.5,limit=1]`;
}

/** The damage type and source of a `/damage`: a mob's attack by `sourceId`, an arrow (`by` the arrow, `from` the shooter), or `generic` with none. */
function damageSourceArguments(bot: Bot, sourceId: number | null, arrowId: number | undefined, damageType: string | undefined): string {
  if (sourceId === null) return `minecraft:${damageType ?? "generic"}`;
  const source = bot.entities[sourceId]!;
  // A player is named by its name (`by Other`); a mob by its selector.
  const shooter = source.type === "player" ? source.username! : selectorOf(source);
  if (arrowId !== undefined) return `minecraft:${damageType ?? "arrow"} by ${selectorOf(bot.entities[arrowId]!)} from ${shooter}`;
  return `minecraft:${damageType ?? "mob_attack"} by ${shooter}`;
}

/** Resolve with the first `event` for which `wanted` holds, or throw after the wall bound (the command did nothing: is the bot op?). */
function heardWithin<Args extends unknown[]>(bot: Bot, event: string, wanted: (...args: Args) => boolean, what: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const listener = (...args: unknown[]) => {
      if (!wanted(...(args as Args))) return;
      clearTimeout(timer);
      bot.off(event as never, listener as never);
      resolve();
    };
    const timer = setTimeout(() => {
      bot.off(event as never, listener as never);
      reject(new Error(`${what}: not heard after ${SERVER_EDIT_WALL_MS} ms (is the bot op?)`));
    }, SERVER_EDIT_WALL_MS);
    bot.on(event as never, listener as never);
  });
}

/** Resolve with the entity `name` the client first hears spawn near `position`, or throw after the wall bound (the command did nothing: is the bot op?). */
function spawnedNear(bot: Bot, name: string, position: Vec3, what: string): Promise<Entity> {
  return new Promise<Entity>((resolve, reject) => {
    const onSpawn = (entity: Entity) => {
      if (entity.name !== name || entity.position.distanceTo(position) > SUMMON_MATCH_DISTANCE) return;
      clearTimeout(timer);
      bot.off("entitySpawn", onSpawn);
      resolve(entity);
    };
    const timer = setTimeout(() => {
      bot.off("entitySpawn", onSpawn);
      reject(new Error(`${what}: no ${name} entity near ${position} after ${SERVER_EDIT_WALL_MS} ms (is the bot op?)`));
    }, SERVER_EDIT_WALL_MS);
    bot.on("entitySpawn", onSpawn);
  });
}

/**
 * The `/time query gametime` questions one bot asked and the server has not answered, oldest first. Mine Labs sets `sendCommandFeedback
 * false`, so the query's own reply is never sent (measured 2026-10-24, attack-cooldown-damage: 10 of 10 questions unanswered): the count
 * is stored under the bot's key (`execute store`) and printed by `tellraw`, which is not command feedback. The server runs commands in
 * the order sent, so each printed line belongs to the oldest question. A question nothing
 * answers rejects at the wall bound; a late answer after that goes to the next question, but the check that got the rejection has failed.
 */
function createGameTimeQueries(bot: Bot) {
  const waiting: { resolve(ticks: number): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }[] = [];
  const key = `gametime_${bot.username}`;
  const onMessage = (text: string) => {
    const ticks = text.startsWith(GAME_TIME_LINE) ? Number(text.slice(GAME_TIME_LINE.length)) : NaN;
    const oldest = Number.isNaN(ticks) ? undefined : waiting.shift();
    if (oldest === undefined) return;
    clearTimeout(oldest.timer);
    oldest.resolve(ticks);
    if (waiting.length === 0) bot.off("messagestr", onMessage as never);
  };
  return {
    ask: () =>
      new Promise<number>((resolve, reject) => {
        const query = {
          resolve,
          reject,
          timer: setTimeout(() => {
            waiting.splice(waiting.indexOf(query), 1);
            if (waiting.length === 0) bot.off("messagestr", onMessage as never);
            reject(new Error(`/time query gametime: no answer after ${SERVER_EDIT_WALL_MS} ms (is the bot op? or the server stalled)`));
          }, SERVER_EDIT_WALL_MS),
        };
        if (waiting.length === 0) bot.on("messagestr", onMessage as never);
        waiting.push(query);
        bot.chat(`/execute store result storage ${CONTRACT_STORAGE} ${key} int 1 run time query gametime`);
        bot.chat(`/tellraw @s {"text":"${GAME_TIME_LINE}","extra":[{"nbt":"${key}","storage":"${CONTRACT_STORAGE}"}]}`);
      }),
  };
}

/** Steps of `settleWithin`: fine enough for a 2-tick bound, coarse enough for the real event loop. */
const SETTLE_STEP_MS = 25;

/** How a promise ended, with the subject's clock reading when it did. */
export interface Settled<T> {
  readonly value?: T;
  readonly error?: Error;
  readonly atMs: number;
}

/**
 * How long a wait has gone without progress: the larger of the clock's reading and the waits it asked for, so a bound still
 * fires when the clock stops with the server (a wait of 25 ms lasts at least 25 ms, so on a clock that runs the two agree).
 */
export interface StallWatch {
  /** Progress was seen: the stall starts again from zero. */
  moved(): void;
  /** The wait asked for `ms` more. */
  waited(ms: number): void;
  stalledMs(): number;
}

export function stallWatch(clock: Pick<ContractSubject, "now">): StallWatch {
  let sinceMs = clock.now();
  let waitedMs = 0;
  return {
    moved: () => {
      sinceMs = clock.now();
      waitedMs = 0;
    },
    waited: (ms) => void (waitedMs += ms),
    stalledMs: () => Math.max(clock.now() - sinceMs, waitedMs),
  };
}

/** Let time pass until `promise` settles or `maxMs` is over; the reading is taken when it settled, not when seen. */
export async function settleWithin<T>(subject: ContractSubject, promise: Promise<T>, maxMs: number): Promise<Settled<T> | null> {
  let settled: Settled<T> | null = null;
  promise.then(
    (value) => void (settled = { value, atMs: subject.now() }),
    (error: Error) => void (settled = { error, atMs: subject.now() }),
  );
  const stall = stallWatch(subject);
  while (settled === null && stall.stalledMs() < maxMs) {
    await subject.wait(SETTLE_STEP_MS);
    stall.waited(SETTLE_STEP_MS);
  }
  return settled;
}

/** Let time pass until `condition` holds or `maxMs` is over; whether it held. */
export function holdsWithin(subject: ContractSubject, condition: () => boolean, maxMs: number): Promise<boolean> {
  return holdsWhileMoving(subject, condition, () => null, maxMs);
}

/**
 * Let time pass until `condition` holds; whether it held. `maxMs` is a stall bound: the wait ends false only when `movement()` has
 * not changed (compared as values) for `maxMs`, so work that keeps progressing (a server at 8 ticks a second, a ramp of 100 ticks)
 * is never cut by a total wall time. Any clock with `now` and `wait` serves: a subject under construction has them before the rest.
 */
export async function holdsWhileMoving(clock: Pick<ContractSubject, "now" | "wait">, condition: () => boolean, movement: () => unknown, maxMs: number): Promise<boolean> {
  const stall = stallWatch(clock);
  let seen = movement();
  while (!condition()) {
    const now = movement();
    if (!Object.is(now, seen)) {
      seen = now;
      stall.moved();
    }
    if (stall.stalledMs() >= maxMs) return false;
    await clock.wait(SETTLE_STEP_MS);
    stall.waited(SETTLE_STEP_MS);
  }
  return true;
}

/** `ContractSubject.serverTicks` for a subject made of `bot`, `now` and `wait`: both kinds of subject share it. `stallMs` is the longest the world age may stand still. */
function serverTicksPassed(subject: Pick<ContractSubject, "bot" | "now" | "wait">, ticks: number, stallMs: number): Promise<boolean> {
  // `bot.time.age` is null until the first time packet; the first age heard is then the start.
  let startAge: number | null = subject.bot.time.age;
  const moved = () => {
    const age: number | null = subject.bot.time.age;
    if (age === null) return 0;
    startAge ??= age;
    return age - startAge;
  };
  return holdsWhileMoving(subject, () => moved() >= ticks, () => subject.bot.time.age, stallMs);
}

/** Deliver the measured mode and inventory answers on the fake server's clock. */
function fakeGameActions(bot: Bot, afterAnswer: <T>(run: () => T, what: string) => Promise<T>): Pick<ContractSubject, "setGameMode" | "carriedCountIs"> {
  return {
    async setGameMode(mode) {
      if (mode !== "survival" && mode !== "adventure") throw new Error(`unmeasured fake game mode: ${mode}`);
      let active = true;
      try {
        await afterAnswer(() => {
          if (!active || bot.game.gameMode === mode) return;
          bot.game.gameMode = mode;
          bot._client.emit("game_state_change", { reason: "change_game_mode", gameMode: mode === "adventure" ? 2 : 0 });
        }, "setGameMode");
      } finally { active = false; }
    },
    carriedCountIs: (name, count) => afterAnswer(() => bot.inventory.count(bot.registry.itemsByName[name]!.id, null) === count, "carriedCountIs"),
  };
}

/** Query mode and carried items through acknowledged commands on the real server. */
function serverGameActions(bot: Bot): Pick<ContractSubject, "setGameMode" | "carriedCountIs"> {
  return {
    async setGameMode(mode) {
      if (!await acknowledgedCommand({ bot }, [`gamemode ${mode} @s`], `if entity @s[gamemode=${mode}]`)) throw new Error(`${mode} mode not acknowledged`);
      if (bot.game.gameMode !== mode) throw new Error(`${mode} mode client state disagrees`);
    },
    carriedCountIs: (name, count) => acknowledgedCommand({ bot }, [], `if items entity @s hotbar.* minecraft:${name}[count=${count}]`),
  };
}

/** The fake's subject: time is the harness clock (mocked, so code reading the globals sees it too). */
export function fakeContractSubject(harness: FakeHarness, arena: ArenaFrame): ContractSubject {
  const { bot, clock, combat, entities, server } = harness;
  const wait = (ms: number) => clock.advance(ms);
  const now = () => clock.now();
  /** `run` is the server's answer; the clock runs until it has (a server answering late or stalled), as the real subject waits for the client to hear it (`spawnedNear`, `heardWithin`, `commandUntil`), within the same wall bound. Resolves with what `run` returned. */
  const afterAnswer = async <T>(run: () => T, what: string): Promise<T> => {
    let answered: { readonly value: T } | undefined;
    server.answer(() => void (answered = { value: run() }));
    const startedMs = now();
    do await clock.advance(50);
    while (answered === undefined && now() - startedMs < SERVER_EDIT_WALL_MS);
    if (answered === undefined) throw new Error(`${what}: the fake server had not answered after ${SERVER_EDIT_WALL_MS} ms`);
    return answered.value;
  };
  return {
    chunkPackets: "not-simulated",
    bot,
    world: (local) => new Vec3(...arena.world(local)),
    wait,
    now,
    ...fakeGameActions(bot, afterAnswer),
    serverTicks: (ticks, wallMs) => serverTicksPassed({ bot, now, wait }, ticks, wallMs),
    // Sent now and not awaited here: the check goes on, and its own waits move the clock that runs the answer.
    serverGameTime: () => new Promise<number>((resolve) => server.answer(() => resolve(server.gameTime))),
    async resendTime() {
      server.answer(() => server.resendTime());
      await clock.advance(50);
    },
    joinPlayer: (name) => joinOnFake(harness, name),
    ...fakeBlockActions(harness, { now, wait }, afterAnswer),
    ...fakeBodyPosition(harness, { now, wait }),
    seatedOnServer: async (vehicle) => server.ridersOf(vehicle.id).includes(bot.entity.id),
    // The fake sends no `spawn_position` (no measured answer to copy): its world spawn is the point it respawns her at (`fake-harness.ts`).
    worldSpawn: () => server.respawnPoint!.clone(),
    async setSpawnPoint(cell) {
      // The initial position packet is 0.1 above the cell (respawn-at-set-point, real 1.21.4, 2026-11-16).
      await afterAnswer(() => server.setRespawnPoint(cell.offset(0.5, 0.1, 0.5)), "setSpawnPoint");
    },
    async spawnPointKeys() {
      // Measured by respawn-at-set-point on real 1.21.4 (2026-11-16); the fake stores the packet position.
      const cell = server.respawnPoint!.floored();
      return `SpawnX:${cell.x},SpawnY:${cell.y},SpawnZ:${cell.z}`;
    },
    async setWeather(weather) {
      server.answer(() => server.setWeather(weather));
      await clock.advance(50);
    },
    summonItem: (stack, position, pickupDelayTicks) =>
      afterAnswer(() => entities.spawn({ name: "item", position, item: stack, pickupDelayTicks }), "summonItem"),
    async hurtBot(amount, sourceId, arrowId, damageType) {
      await afterAnswer(() => combat.hurtBot(amount, sourceId, arrowId, damageType), "hurtBot");
    },
    async kill(entityId) {
      await afterAnswer(() => combat.kill(entityId), "kill");
    },
    async setEntityHealth(entity, health) {
      await afterAnswer(() => combat.updateEntityHealth(entity.id, health), "setEntityHealth");
    },
    async killBot() {
      await afterAnswer(() => combat.setHealth(0), "killBot");
    },
    async explode(position) {
      await afterAnswer(() => combat.explode(position), "explode");
    },
    summonMob: (name, position) => afterAnswer(() => entities.spawn({ name, position }), "summonMob"),
    async mobTakesItem(mob, item, count) {
      await afterAnswer(() => entities.takenBy(mob, item, count), "mobTakesItem");
    },
    async removeMob(mob) {
      await afterAnswer(() => entities.remove(mob.id), "removeMob");
    },
    async shootBot(projectile, shooterId) {
      await afterAnswer(() => combat.shootBot(projectile, shooterId, SHOT_COST[projectile]), "shootBot");
    },
    launchFireball: (position, motion) => afterAnswer(() => combat.launchFireball(position, motion), "launchFireball"),
    async clearFireballs() {
      await afterAnswer(() => Object.values(bot.entities).filter(({ name }) => name === "fireball").forEach(({ id }) => entities.remove(id)), "clearFireballs");
    },
  };
}

/** Arena-local cells a real-server subject writes (in its lane) to answer `seatedOnServer`: a probe the server sets only for a seated rider, then a sentinel. */
const SEAT_PROBE_LOCAL: LocalPoint = [5, -60, 5];
const SEAT_SENTINEL_LOCAL: LocalPoint = [5, -60, 4];
const MARKER_BLOCK = "gold_block";

/** Send a command and wait until `cell` reads `name` on the client; throws past the bound. */
async function commandUntil(bot: Bot, command: string, cell: Vec3, name: string): Promise<void> {
  bot.chat(`/${command}`);
  const startedAt = performance.now();
  while (bot.blockAt(cell)?.name !== name) {
    if (performance.now() - startedAt > SERVER_EDIT_WALL_MS) {
      throw new Error(`/${command}: ${cell} still ${bot.blockAt(cell)?.name ?? "unloaded"} after ${SERVER_EDIT_WALL_MS} ms (is the bot op?)`);
    }
    await delay(SETTLE_STEP_MS);
  }
}

/** Wait up to 200 server ticks for the named mob's collect. */
async function waitForMobPickup(bot: Bot, clock: Pick<ContractSubject, "now" | "wait">, mob: Entity, item: Entity): Promise<void> {
  let collected = false;
  let startAge: number | null = bot.time.age;
  const onCollect = (collector: Entity, entity: Entity) => { if (collector.id === mob.id && entity.id === item.id) collected = true; };
  bot.on("playerCollect", onCollect);
  try {
    const finished = await holdsWhileMoving(clock, () => {
      const age: number | null = bot.time.age;
      if (age !== null) startAge ??= age;
      return collected || (age !== null && startAge !== null && age - startAge >= 219);
    }, () => bot.time.age, 10_000);
    if (!finished || !collected) throw new Error("mobTakesItem: no matching collect within 200 server ticks");
  } finally {
    bot.off("playerCollect", onCollect);
  }
}

/** A real server's subject: wall time, and op commands sent as chat (the fixture's player is op). */
export function serverContractSubject(bot: Bot, arena: ArenaFrame): ContractSubject {
  const at = (cell: Vec3) => `${cell.x} ${cell.y} ${cell.z}`;
  const world = (local: LocalPoint) => new Vec3(...arena.world(local));
  const probe = world(SEAT_PROBE_LOCAL);
  const sentinel = world(SEAT_SENTINEL_LOCAL);
  const gameTimeQueries = createGameTimeQueries(bot);
  const wait = (ms: number) => delay(ms);
  const now = () => performance.now();
  return {
    chunkPackets: "server",
    bot,
    world,
    wait,
    now,
    ...serverGameActions(bot),
    serverTicks: (ticks, wallMs) => serverTicksPassed({ bot, now, wait }, ticks, wallMs),
    serverGameTime: gameTimeQueries.ask,
    joinPlayer: (name) => joinOnServer(bot, name),
    ...serverBlockActions(bot, (command, cell, name) => commandUntil(bot, command, cell, name)),
    ...serverBodyPosition(bot, { now, wait }),
    // Sent and not awaited, like `setWeather`: the packet is what the check listens for.
    async resendTime() {
      // `time` keeps the day count (`/time set` is absolute); the value is up to 19 ticks stale, so the clock goes back that far for one tick.
      bot.chat(`/time set ${bot.time.time}`);
    },
    worldSpawn: () => bot.spawnPoint.clone(),
    async setSpawnPoint(cell) {
      const [answer] = await createMeasureReader(this).read([`run spawnpoint ${bot.username} ${at(cell)}`]);
      if (!answer?.present) throw new Error(`spawnpoint ${bot.username} ${at(cell)} failed: check the cell and operator permission`);
    },
    async spawnPointKeys() {
      const reader = createMeasureReader(this);
      const keys = ["SpawnX", "SpawnY", "SpawnZ"];
      const legacy = await reader.read(keys.map((key) => `run data get entity ${bot.username} ${key}`));
      if (legacy.every(({ present }) => present)) return keys.map((key, index) => `${key}:${legacy[index]!.raw}`).join(",");
      const compound = await reader.read([0, 1, 2].map((index) => `run data get entity ${bot.username} respawn.pos[${index}]`));
      if (compound.every(({ present }) => present)) return `respawn:{pos:[I;${compound.map(({ raw }) => raw).join(",")}]}`;
      throw new Error(`no complete SpawnX/Y/Z or respawn.pos player data for ${bot.username}: check the server version and spawnpoint command`);
    },
    async seatedOnServer() {
      // Commands run in order: once the sentinel is set, the probe holds what the `on vehicle` branch did.
      bot.chat(`/execute as ${bot.username} on vehicle run setblock ${at(probe)} ${MARKER_BLOCK}`);
      await commandUntil(bot, `setblock ${at(sentinel)} ${MARKER_BLOCK}`, sentinel, MARKER_BLOCK);
      const seated = bot.blockAt(probe)?.name === MARKER_BLOCK;
      bot.chat(`/setblock ${at(probe)} air`);
      await commandUntil(bot, `setblock ${at(sentinel)} air`, sentinel, "air");
      return seated;
    },
    // The command is sent and not awaited: the weather reaches the client as levels over the next ticks, which the check waits for.
    async setWeather(weather) {
      bot.chat(`/weather ${weather}`);
    },
    async summonItem(stack, position, pickupDelayTicks) {
      const spawned = spawnedNear(bot, "item", position, "/summon item");
      bot.chat(`/summon item ${at(position)} {Item:{id:"minecraft:${stack.name}",count:${stack.count}},PickupDelay:${pickupDelayTicks}s}`);
      return spawned;
    },
    mobTakesItem: (mob, item) => waitForMobPickup(bot, { now, wait }, mob, item),
    async hurtBot(amount, sourceId, arrowId, damageType) {
      const heard = heardWithin(bot, "entityHurt", (entity: Entity) => entity === bot.entity, "/damage");
      const source = damageSourceArguments(bot, sourceId, arrowId, damageType);
      bot.chat(`/damage ${bot.username} ${amount} ${source}`);
      await heard;
    },
    async kill(entityId) {
      const mob = bot.entities[entityId]!;
      const heard = heardWithin(bot, "entityDead", (entity: Entity) => entity === mob, "/kill");
      bot.chat(`/kill ${selectorOf(mob)}`);
      await heard;
    },
    async killBot() {
      const heard = heardWithin(bot, "death", () => true, "/kill");
      bot.chat(`/kill ${bot.username}`);
      await heard;
    },
    explode: (position) => explodeOnServer(bot, position, at),
    ...serverMobActions(bot, at),
  };
}

/** A creeper ignited with no fuse explodes at `position` with `mobGriefing` off; resolves once the client heard the explosion. */
async function explodeOnServer(bot: Bot, position: Vec3, at: (cell: Vec3) => string): Promise<void> {
  const heard = new Promise<void>((resolve, reject) => {
    const onExplosion = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      bot._client.off("explosion", onExplosion);
      reject(new Error(`/summon creeper: no explosion after ${SERVER_EDIT_WALL_MS} ms (is the bot op?)`));
    }, SERVER_EDIT_WALL_MS);
    bot._client.once("explosion", onExplosion);
  });
  bot.chat("/gamerule mobGriefing false");
  bot.chat(`/summon creeper ${at(position)} {Fuse:0,ignited:1b}`);
  await heard;
  bot.chat("/gamerule mobGriefing true");
}

/** The subject's means on mobs, projectiles and fireballs on a real server (op commands), `at` writing a position for a command. */
function serverMobActions(bot: Bot, at: (cell: Vec3) => string): Pick<ContractSubject, "summonMob" | "removeMob" | "launchFireball" | "clearFireballs" | "shootBot" | "setEntityHealth"> {
  return {
    async setEntityHealth(entity, health) { bot.chat(`/data merge entity ${entity.uuid} {Health:${health.toFixed(1)}f}`); },
    async summonMob(name, position, nbt) {
      const spawned = spawnedNear(bot, name, position, `/summon ${name}`);
      bot.chat(`/summon ${name} ${at(position)}${nbt === undefined ? "" : ` ${nbt}`}`);
      return spawned;
    },
    async removeMob(mob) {
      const gone = heardWithin(bot, "entityGone", (entity: Entity) => entity === mob, "/kill");
      bot.chat(`/kill ${selectorOf(mob)}`);
      await gone;
    },
    async launchFireball(position, motion) {
      const spawned = spawnedNear(bot, "fireball", position, "/summon fireball");
      bot.chat("/gamerule mobGriefing false");
      bot.chat(`/summon fireball ${at(position)} {Motion:[${motion.x}d,${motion.y}d,${motion.z}d],acceleration_power:${FIREBALL_LAUNCH_ACCELERATION}d}`);
      return spawned;
    },
    async clearFireballs() {
      bot.chat("/kill @e[type=fireball]");
      const startedAt = performance.now();
      while (Object.values(bot.entities).some(({ name }) => name === "fireball")) {
        if (performance.now() - startedAt > SERVER_EDIT_WALL_MS) throw new Error(`/kill @e[type=fireball]: a fireball is still on the client after ${SERVER_EDIT_WALL_MS} ms (is the bot op?)`);
        await delay(SETTLE_STEP_MS);
      }
      bot.chat("/gamerule mobGriefing true");
    },
    async shootBot(projectile, shooterId) {
      const shooter = bot.entities[shooterId]!;
      const heard = heardWithin(bot, "entityHurt", (entity: Entity) => entity === bot.entity, `/summon ${projectile}`);
      bot.chat(`/summon ${projectile} ${at(projectileStart(bot, shooter))} ${projectileNbt(projectile, bot, shooter)}`);
      await heard;
    },
  };
}

/** How far from the bot the server drops a projectile on the line to its shooter: it hits a tick or two later, after the client has heard it spawn. */
const PROJECTILE_START_DISTANCE = 3;
/** The speed a skeleton's arrow leaves the bow with (power 1.6 for a full draw), in blocks a tick. */
const ARROW_SPEED = 1.6;
const FIREBALL_SPEED = 1;
const FIREBALL_ACCELERATION = 0.1;
/** A launched fireball picks up speed slowly, so a check has several ticks to hit it (the 0.1 of a blaze's shot reaches 0.65 blocks a tick within 8). */
const FIREBALL_LAUNCH_ACCELERATION = 0.02;

/** The point at the bot's chest height on the line from her to `shooter`, `PROJECTILE_START_DISTANCE` out. */
function projectileStart(bot: Bot, shooter: Entity): Vec3 {
  const toShooter = shooter.position.minus(bot.entity.position).plus(new Vec3(0, -shooter.position.y + bot.entity.position.y, 0)).normalize();
  return bot.entity.position.plus(toShooter.scaled(PROJECTILE_START_DISTANCE)).offset(0, bot.entity.height * 0.7, 0);
}

/** The `/summon` data of a projectile owned by `shooter`, flying at the bot's chest. */
function projectileNbt(projectile: ProjectileName, bot: Bot, shooter: Entity): string {
  const start = projectileStart(bot, shooter);
  const toBot = bot.entity.position.offset(0, bot.entity.height * 0.7, 0).minus(start).normalize();
  const speed = projectile === "arrow" ? ARROW_SPEED : FIREBALL_SPEED;
  const motion = toBot.scaled(speed);
  const uuid = (shooter.uuid ?? "").replaceAll("-", "");
  const owner = [0, 8, 16, 24].map((from) => Number(BigInt.asIntN(32, BigInt(`0x${uuid.slice(from, from + 8)}`)))).join(",");
  const acceleration = projectile === "small_fireball" ? `,acceleration_power:${FIREBALL_ACCELERATION}d` : "";
  return `{Owner:[I;${owner}],Motion:[${motion.x}d,${motion.y}d,${motion.z}d]${acceleration}}`;
}
