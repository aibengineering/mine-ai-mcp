// Where players and targets are: finding a player in a snapshot, navigate inputs, distances.
import { askerWay } from "../asker-words.ts";
import type { BotSnapshot, NearbyPlayer, Position } from "../runtime-client.ts";

/** Arrival tolerance for `go_to` coordinates. */
export const GO_TO_RANGE = 1;

export function findPlayer(snapshot: BotSnapshot, username: string): NearbyPlayer | undefined {
  const wanted = username.toLowerCase();
  return snapshot.players.find((entry) => entry.username.toLowerCase() === wanted);
}

/** Explain why a player cannot be located from this snapshot; inside an order, the give-up words name the asker. */
export function unseenPlayer(snapshot: BotSnapshot, player: string, requester?: string | null): string {
  const found = findPlayer(snapshot, player);
  if (found === undefined) return `${player} is not in the world now: offline, or only watching in spectator mode`;
  const giveUp = requester ? askerWay(requester) : "say so";
  return `${found.username} is online but too far away for you to know where they are: go_to a place you know, or ${giveUp}`;
}

/** Whether a username named in a step is her own. */
export function isSelf(username: string, self: string | undefined): boolean {
  return self !== undefined && username.toLowerCase() === self.toLowerCase();
}

/**
 * Where a player named in a step stands; her own name is where she stands (live 2026-10-03: "level 4 blocks around
 * Ayla" failed five times with "cannot see Ayla", the players list holding only the others).
 */
export function whereIs(snapshot: BotSnapshot, username: string, self: string | undefined): Position | null {
  if (isSelf(username, self)) return snapshot.position;
  return findPlayer(snapshot, username)?.position ?? null;
}

export function navigateInput(target: Position, range: number): Record<string, unknown> {
  return { x: Math.floor(target.x), y: Math.floor(target.y), z: Math.floor(target.z), range };
}

export function distanceBetween(a: Position, b: Position): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}
