// The wait step: stand still until a named player has moved, at most the seconds asked for.
import type { Step } from "../actions.ts";
import { elapsedSince, monotonicNow } from "../monotonic-clock.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { cellOf } from "../shelter/resume.ts";
import type { SkillContext, SkillResult } from "../skills.ts";
import { sleepMs } from "../wall-timers.ts";
import { distanceBetween, findPlayer, isSelf, unseenPlayer } from "./positions.ts";

/** Pause between two looks at where the player stands. */
const WAIT_POLL_MS = 1_000;
/** A player this far from where they stood has moved, in any direction. */
const MOVED_BLOCKS = 1;

/** What became of the player waited for: the words of their move, or where they still are. */
type Look = { readonly moved: string } | { readonly stillAt: Position };

function lookAgain(snapshot: BotSnapshot, username: string, start: Position): Look {
  const player = findPlayer(snapshot, username);
  if (player === undefined) return { moved: `${username} went offline` };
  if (player.position === null) return { moved: `${username} moved out of your sight` };
  const distance = distanceBetween(start, player.position);
  if (distance < MOVED_BLOCKS) return { stillAt: player.position };
  return { moved: `${username} moved ${distance.toFixed(1)} blocks (now at ${cellOf(player.position)})` };
}

/**
 * The answer to a result that says a player must move first (live 2026-12-05: with no such step the model walked to them
 * until the loop rule ended the order). It sends no action, so the body stays free; an abort ends it at once.
 */
export async function waitFor(context: SkillContext, step: Extract<Step, { skill: "wait" }>): Promise<SkillResult> {
  const { runtime, signal } = context;
  // The status lists only the others: without this the result would call the character itself offline.
  if (isSelf(step.for, context.self)) return { status: "failed", detail: `${step.for} is you: wait is for another player to move; to move yourself, send go_to` };
  const snapshot = await runtime.status();
  const player = findPlayer(snapshot, step.for);
  if (!player?.position) return { status: "failed", detail: `cannot see ${step.for}: ${unseenPlayer(snapshot, step.for, context.requester)}` };
  const began = monotonicNow();
  const deadline = began + step.seconds * 1_000;
  for (;;) {
    await sleepMs(Math.min(WAIT_POLL_MS, deadline - monotonicNow()), signal);
    const look = lookAgain(await runtime.status(), player.username, player.position);
    if (signal.aborted) return { status: "stopped" };
    if ("moved" in look) return waited(`waited ${Math.round(elapsedSince(began) / 1_000)} s: ${look.moved}`);
    if (monotonicNow() >= deadline) return waited(`waited ${step.seconds} s: ${player.username} did not move (at ${cellOf(look.stillAt)})`);
  }
}

/** A wait that ran its course: another one is a normal next move. */
function waited(detail: string): SkillResult {
  return { status: "done", detail, sendAgain: true };
}
