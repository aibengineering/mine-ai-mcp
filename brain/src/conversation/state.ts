/** A conversation's record and its pure rules: members, lines, distances, the gates that end or cap it. */
import type { Persona } from "../persona.ts";
import type { BotSnapshot, PlayerMessage, Position } from "../runtime-client.ts";

export type ConversationKind = "chance" | "social";
export type PlannedLength = "short" | "medium" | "long";
export type EndReason = "goodbye" | "out_of_range" | "silence" | "cap" | "taken_over";

/** Lines in all (every member) a planned length stands for, [min, max]. */
export const PLANNED_LINES: Readonly<Record<PlannedLength, readonly [number, number]>> = {
  short: [2, 4],
  medium: [5, 10],
  long: [10, 20],
};

export interface Conversation {
  readonly id: string;
  readonly kind: ConversationKind;
  /** Changes once: when two characters opened to each other at the same time, the later username takes the other as opener. */
  opener: string;
  /** Always holds the character itself. */
  members: string[];
  /** The opener's, in its words; "" when someone else opened it. */
  topic: string;
  /** Only the opener has one. */
  planned: PlannedLength | null;
  /** Lines said in it, all members. */
  lines: number;
  /** Monotonic: the minutes cap and the minutes journaled count from it. */
  readonly startedAt: number;
  /** Wall time of the start: the chat history's line times (wall) are compared with it. Never compared with a monotonic reading. */
  readonly startedWall: number;
  lastLineAt: number;
  /** Member -> first ms seen out of range. */
  outOfRangeSince: Record<string, number>;
  /** Opened by whisper: stays private. */
  readonly whisper: boolean;
  /** Social call: range and silence rules do not apply before this. */
  waitUntil: number | null;
  /** First ms the cap was seen reached (the character's next line then ends it). */
  capReachedAt: number | null;
}

export type Limits = Persona["settings"]["conversation"] & { readonly talkRange: number };

export function openConversation(a: {
  self: string; opener: string; kind: ConversationKind; members: readonly string[]; topic: string;
  planned: PlannedLength | null; whisper: boolean;
  /** Monotonic reading: every window of the record (`waitUntil` too) is measured on it. */
  now: number;
  /** Wall time: the id (journaled, remembered across restarts) and {@link Conversation.startedWall}. */
  wallNow: number;
  waitUntil?: number;
}): Conversation {
  const members = [a.self];
  for (const name of [a.opener, ...a.members]) if (!members.some((m) => same(m, name))) members.push(name);
  return {
    id: `${a.opener}-${a.wallNow}`, kind: a.kind, opener: a.opener, members, topic: a.topic, planned: a.planned, lines: 0,
    startedAt: a.now, startedWall: a.wallNow, lastLineAt: a.now, outOfRangeSince: {}, whisper: a.whisper, waitUntil: a.waitUntil ?? null,
    capReachedAt: null,
  };
}

/** Two names are one player's: case aside. */
export function same(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function isMember(c: Conversation, name: string): boolean {
  return c.members.some((m) => same(m, name));
}

/** Adds the names not yet in; returns the ones newly added. */
export function addMembers(c: Conversation, names: readonly string[]): string[] {
  const added: string[] = [];
  for (const name of names) {
    if (isMember(c, name)) continue;
    c.members.push(name);
    added.push(name);
  }
  return added;
}

export function lineSaid(c: Conversation, now: number): void {
  c.lines += 1;
  c.lastLineAt = now;
}

export function manhattan(a: Position, b: Position): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.z - b.z);
}

/**
 * How far a line came from: the server's distance when the line carries one (Localized Chat), else where the look puts
 * its speaker (Manhattan, as talk range is measured); undefined when the speaker is not in the look.
 */
export function lineDistance(message: Pick<PlayerMessage, "username" | "distance">, look: Pick<BotSnapshot, "position" | "players"> | null): number | undefined {
  if (message.distance !== undefined) return message.distance;
  const at = look?.players.find((player) => same(player.username, message.username))?.position;
  return look === null || at === undefined || at === null ? undefined : manhattan(look.position, at);
}

/**
 * How long a listed player must have had no position before a line of theirs is heard as from beyond talk range: just
 * after a login, a /tp or the bot's own respawn the entity is not loaded yet, so a player next to the bot has none for a moment.
 */
export const FAR_NO_POSITION_MS = 3_000;

/** Player name (lower case) -> first ms the look listed them with no position; cleared when a position is seen or the name leaves the list. */
export type NoPositionSince = Map<string, number>;

/** Feeds the record from a look; every look the agent reads goes through it. */
export function noteNoPosition(since: NoPositionSince, players: BotSnapshot["players"], now: number): void {
  const listed = new Set<string>();
  for (const player of players) {
    const key = player.username.toLowerCase();
    listed.add(key);
    if (player.position !== null) since.delete(key);
    else if (!since.has(key)) since.set(key, now);
  }
  for (const key of [...since.keys()]) if (!listed.has(key)) since.delete(key);
}

/**
 * Whether a line with no server distance came from beyond talk range (owner 2026-11-01: "no position = beyond"). A speaker
 * the look does not list has just spoken all the same (a spectator, never listed, or someone who has just left), so far at
 * once. A listed speaker is far only once they have had no position for 3 s (measured: a survival player has no position
 * from ~135 blocks).
 */
export function heardFarAway(message: Pick<PlayerMessage, "username" | "distance">, look: Pick<BotSnapshot, "players"> | null, since: NoPositionSince, now: number): boolean {
  if (message.distance !== undefined || look === null) return false;
  const listed = look.players.find((player) => same(player.username, message.username));
  if (listed === undefined) return true;
  if (listed.position !== null) return false;
  const first = since.get(message.username.toLowerCase());
  return first !== undefined && now - first >= FAR_NO_POSITION_MS;
}

/** Notes who is out of range; members out for `outOfRangeSeconds` are dropped from the record and returned. */
export function checkRange(c: Conversation, self: string, at: Position, players: BotSnapshot["players"], limits: Limits, now: number): string[] {
  // A whisper carries any distance: only silence and the cap end a whispered talk.
  if (c.whisper || (c.waitUntil !== null && now < c.waitUntil)) return [];
  const dropped: string[] = [];
  for (const member of [...c.members]) {
    if (same(member, self)) continue;
    const position = players.find((p) => same(p.username, member))?.position ?? null;
    if (position !== null && manhattan(at, position) <= limits.talkRange) {
      delete c.outOfRangeSince[member];
      continue;
    }
    const since = c.outOfRangeSince[member] ?? now;
    c.outOfRangeSince[member] = since;
    if (now - since >= limits.outOfRangeSeconds * 1_000) {
      c.members = c.members.filter((m) => m !== member);
      delete c.outOfRangeSince[member];
      dropped.push(member);
    }
  }
  return dropped;
}

export function ending(c: Conversation, self: string, limits: Limits, now: number): EndReason | null {
  if (c.waitUntil !== null && now < c.waitUntil) return null;
  if (!c.members.some((m) => !same(m, self))) return "out_of_range";
  // A call nobody answered (only the opener's line) is a partner who did not come, not a quiet talk.
  if (now - c.lastLineAt >= limits.silenceSeconds * 1_000) return c.waitUntil !== null && c.lines <= 1 ? "out_of_range" : "silence";
  return null;
}

export function capReached(c: Conversation, limits: Limits, now: number): boolean {
  return c.lines >= limits.maxLines || now - c.startedAt >= limits.maxMinutes * 60_000;
}
