// The agent's stack of objectives (Work) and the two ways a stop ends work on it: everything, or one player's share.
import type { SituationKind } from "./situations.ts";
import { newWork, type SituationState, type StepDecision, type Work } from "./work.ts";

/** The top ordinary objective, ignoring situation events. */
export function topWork(stack: readonly Work[]): Work | undefined {
  return stack.findLast((work) => work.situation === null);
}

/** The ordinary work beneath this event, or the bottom event when there is none. */
export function neededWork(stack: readonly Work[], work: Work): Work {
  const below = stack.slice(0, stack.indexOf(work) + 1);
  return topWork(below) ?? below[0] ?? work;
}

/**
 * Plan w2-a3 T3: a planned step was decided for the scene it was on; once something is pushed above it, that scene
 * has changed, so every planned step is dropped and the model is asked again with the later view. A running step and
 * its controller are left as they are. Live 2026-12-08 s2: a hit's fight ran 7.6 min later, 120 blocks away.
 */
export function setAside(stack: readonly Work[]): void {
  for (const work of stack) work.planned = null;
}

/** Pushes work above the stack's work, setting the planned steps below it aside first (plan w2-a3 T3). */
export function pushAbove(stack: Work[], work: Work): void {
  setAside(stack);
  stack.push(work);
}

/** Add a decided situation without interrupting the running work; the planned steps below it are set aside first. */
export function pushSituation(stack: Work[], state: SituationState, text: string, planned: StepDecision): Work {
  const work = newWork({ text, requester: null, purpose: null }, null, state, planned);
  pushAbove(stack, work);
  return work;
}

/** The most recent situation of a given kind. */
export function situationOf(stack: readonly Work[], kind: SituationKind): Work | undefined {
  return stack.findLast((work) => work.situation?.info.kind === kind);
}

/** "stop": everything on the stack ends, its own goal included. Empties `stack` in place. */
export function stopAll(stack: Work[]): void {
  for (const work of stack) work.step?.abort();
  stack.length = 0;
}

/**
 * "stop" from a player: the orders that player gave and the character's own goals end, the orders of
 * other players stay on the stack (review R18). Removes them from `stack` in place.
 */
export function stopWorkOf(stack: Work[], speaker: string): void {
  const ends = endedBy(speaker);
  for (const work of stack.filter(ends)) work.step?.abort();
  const kept = stack.filter((work) => !ends(work));
  stack.splice(0, stack.length, ...kept);
}

/** Whether a "stop" from `speaker` ends this work: their orders and the character's own goals. */
const endedBy = (speaker: string) => ({ objective }: Work): boolean => objective.requester === null || objective.requester.toLowerCase() === speaker.toLowerCase();

/** The players the running `fight_player` steps are fighting in the work a "stop" from `speaker` ends, each once. */
export function fightsEndedBy(stack: readonly Work[], speaker: string): string[] {
  const players = stack.filter(endedBy(speaker)).flatMap((work) => (work.running?.step.skill === "fight_player" ? [work.running.step.player] : []));
  return [...new Set(players)];
}
