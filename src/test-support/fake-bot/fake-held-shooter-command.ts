// The held-shooter contract's measured attribute reads and private conditional witnesses.
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import type { Entity } from "prismarine-entity";
import { Vec3 } from "vec3";
import type { FakeBot } from "./fake-bot.js";
import type { FakeServer } from "./fake-server.js";

interface CommandState {
  readonly bot: FakeBot;
  readonly held: Set<number>;
  readonly tags: Map<number, Set<string>>;
  readonly noAI: Map<number, boolean>;
  readonly killed: Set<number>;
  readonly storage: Map<string, number>;
}

/** Resolve only the two measured entity types and selector shapes, preserving nearest and tag semantics. */
function selectedEntities(state: CommandState, selector: string): Entity[] {
  const entities = Object.values(state.bot.entities).filter(entity => !state.killed.has(entity.id));
  const tagged = /^@e\[tag=([^,\]]+)\]$/.exec(selector);
  if (tagged) return entities.filter(entity => state.tags.get(entity.id)?.has(tagged[1]!));
  const typed = /^@e\[type=minecraft:(skeleton|wither_skeleton),(?:limit=1,sort=nearest|tag=([^,\]]+),limit=1(?:,nbt=\{NoAI:([01])b\})?)\]$/.exec(selector);
  if (!typed) return [];
  return entities.filter(entity => entity.name === typed[1]
    && (typed[2] === undefined || state.tags.get(entity.id)?.has(typed[2]))
    // Native NoAI:false is absent from saved NBT, not a saved zero (held-shooter, 2026-11-27).
    && (typed[3] === undefined || (state.noAI.get(entity.id) === true ? 1 : undefined) === Number(typed[3])))
    .sort((a, b) => a.position.distanceTo(state.bot.entity.position) - b.position.distanceTo(state.bot.entity.position)).slice(0, 1);
}

/** The measured self selectors read both the radius and the actor's actual health. */
function matchesSelf(bot: FakeBot, selector: string): boolean {
  if (selector === "@s") return true;
  const match = /^@s\[(?:x=(-?[\d.]+),y=(-?[\d.]+),z=(-?[\d.]+),distance=\.\.([\d.]+)(?:,|(?=\])))?(?:nbt=\{Health:([\d.]+)f\})?\]$/.exec(selector);
  if (!match) return false;
  return (match[1] === undefined || bot.entity.position.distanceTo(new Vec3(Number(match[1]), Number(match[2]), Number(match[3]))) <= Number(match[4]))
    && (match[5] === undefined || bot.health === Number(match[5]));
}

/** Chained block, entity and absent-NoAI predicates answer only through their private tellraw. */
function matchesConditions(state: CommandState, conditions: string): boolean {
  const parts = conditions.match(/(?:if|unless) (?:block -?[\d.]+ -?[\d.]+ -?[\d.]+ \w+|entity @\S+|data entity @\S+ NoAI)/g);
  if (!parts || parts.join(" ") !== conditions) return false;
  return parts.every(part => {
    const block = /^if block (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (\w+)$/.exec(part);
    if (block) return state.bot.blockAt(new Vec3(Number(block[1]), Number(block[2]), Number(block[3])))?.name === block[4];
    const absent = /^unless data entity (@\S+) NoAI$/.exec(part);
    if (absent) return selectedEntities(state, absent[1]!).some(entity => state.noAI.get(entity.id) !== true);
    const entity = /^(if|unless) entity (@\S+)$/.exec(part);
    if (!entity) return false;
    const present = entity[2]!.startsWith("@s") ? matchesSelf(state.bot, entity[2]!) : selectedEntities(state, entity[2]!).length > 0;
    return entity[1] === "if" ? present : !present;
  });
}

/** Read the stored success/result forms that the real held-shooter contract records. */
function readNumber(state: CommandState, command: string): readonly [number, number] | undefined {
  const attribute = /^run attribute (@e\[type=minecraft:(?:skeleton|wither_skeleton),limit=1,sort=nearest\]) minecraft:movement_speed get 100000$/.exec(command);
  if (attribute) return selectedEntities(state, attribute[1]!).some(entity => state.held.has(entity.id)) ? [1, 0] : undefined;
  if (command.startsWith("if entity ")) {
    const value = Number(matchesConditions(state, command));
    return [value, value];
  }
  const noAI = /^run data get entity (@\S+) NoAI$/.exec(command);
  if (noAI) return selectedEntities(state, noAI[1]!).some(entity => state.noAI.get(entity.id) === true) ? [1, 1] : [0, 0];
  return undefined;
}

/** Apply the measured setters, tag, removal and numeric storage in command order. */
function applyCommand(state: CommandState, command: string): void {
  const hold = /^\/attribute (@e\[type=minecraft:(?:skeleton|wither_skeleton),limit=1,sort=nearest\]) minecraft:movement_speed base set 0$/.exec(command);
  if (hold) selectedEntities(state, hold[1]!).forEach(entity => state.held.add(entity.id));
  const tag = /^\/tag (@e\[type=minecraft:wither_skeleton,limit=1,sort=nearest\]) add (\S+)$/.exec(command);
  if (tag) for (const entity of selectedEntities(state, tag[1]!)) {
    const tags = state.tags.get(entity.id) ?? new Set<string>();
    state.tags.set(entity.id, tags.add(tag[2]!));
  }
  const native = /^\/data merge entity (@e\[type=minecraft:wither_skeleton,limit=1,sort=nearest\]) \{NoAI:0b\}$/.exec(command);
  if (native) selectedEntities(state, native[1]!).forEach(entity => state.noAI.set(entity.id, false));
  const kill = /^\/kill (@e\[tag=[^,\]]+\])$/.exec(command);
  if (kill) selectedEntities(state, kill[1]!).forEach(entity => state.killed.add(entity.id));
  const stored = /^\/execute store success storage (\S+) (\S+) int 1 store result storage \1 (\S+) int 1 (.+)$/.exec(command);
  if (!stored) return;
  const value = readNumber(state, stored[4]!);
  if (!value) return;
  state.storage.set(`${stored[1]}:${stored[2]}`, value[0]);
  state.storage.set(`${stored[1]}:${stored[3]}`, value[1]);
}

/** Render a measured tellraw body without inventing storage that an unsupported command never wrote. */
function replyText(state: CommandState, json: string): string | undefined {
  let body: { text?: string; extra?: Array<{ text?: string; storage?: string; nbt?: string }> };
  try { body = JSON.parse(json); } catch { return; }
  if (typeof body.text !== "string") return;
  const parts = (body.extra ?? []).map(part => part.text ?? state.storage.get(`${part.storage}:${part.nbt}`));
  return parts.some(part => part === undefined) ? undefined : `${body.text}${parts.join("")}`;
}

/** A false predicate is silent; a successful private witness never broadcasts into another lane. */
function answerCommand(state: CommandState, command: string, emit: (text: string) => void): void {
  applyCommand(state, command);
  const conditional = /^\/execute (.+) run tellraw @s (.+)$/.exec(command);
  if (conditional && !matchesConditions(state, conditional[1]!)) return;
  const json = conditional?.[2] ?? (command.startsWith("/tellraw @s ") ? command.slice("/tellraw @s ".length) : undefined);
  if (json === undefined) return;
  const text = replyText(state, json);
  if (text !== undefined) emit(text);
}

/** Answer one tick after sending, as measured by held-shooter at both mandatory rates on 1.21.4. */
export function attachHeldShooterCommands(bot: FakeBot, server: FakeServer): void {
  const messages = (createRequire(import.meta.url)("prismarine-chat") as (registry: Bot["registry"]) => { fromNotch(json: string): Parameters<Bot["emit"]>[1] })(bot.registry);
  const state: CommandState = { bot, held: new Set(), tags: new Map(), noAI: new Map(), killed: new Set(), storage: new Map() };
  const emit = (text: string) => { bot.emit("messagestr", text, "system", messages.fromNotch(JSON.stringify({ text })) as never); };
  bot.chat = command => {
    const sentAtTick = server.gameTime;
    server.answer(() => {
      if (server.gameTime > sentAtTick) return answerCommand(state, command, emit);
      const off = server.onTick(() => {
        off();
        answerCommand(state, command, emit);
      });
    });
  };
}
