// Picks the character's own objective from its goal when no order or work is on the stack.
import type { AgentOptions } from "../agent.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { GoalInput } from "../mind.ts";
import type { BotSnapshot } from "../runtime-client.ts";
import type { AgentMemory } from "./agent-memory.ts";
import { prepareGoalInput } from "./goal-input.ts";
import type { GameFacts } from "./game-facts.ts";
import type { SituationDecisions } from "./situation-host.ts";
import type { StepGuards } from "./step-guards.ts";
import type { GoalDraw } from "./trade-work.ts";
import { newWork, type Work } from "./work.ts";

/** Chances of the likeliest activities kept in the brain log with each own objective. */
const TOP_CHANCES = 5;

/** What picking an own objective reads from the agent it belongs to. The getters are read at each use: the agent changes them. */
export interface OwnObjectiveHost {
  readonly options: AgentOptions;
  readonly memory: AgentMemory;
  readonly facts: GameFacts;
  readonly stack: Work[];
  readonly guards: StepGuards;
  readonly situations: SituationDecisions;
  runSignal(): AbortSignal;
  restUntil(): number;
  lastFailed(): { readonly objective: string; readonly reason: string } | null;
  resetModelFailures(): void;
  journalState(step: string | null): void;
  keepSettings(snapshot: BotSnapshot): Promise<BotSnapshot>;
  /** The goal draw with trading drawn only when a partner can be asked (`trade-work.ts`), told how many caring needs there are. */
  draw(snapshot: BotSnapshot, caringNeeds: number): GoalDraw;
  /** What the goal tier is told of its relations; nothing when the character holds none. */
  relationsInput(): Pick<GoalInput, "relations">;
}

/** Asks the goal tier for the next objective of the character's own goal; false when there is none to pick now. */
export async function pickOwnObjective(host: OwnObjectiveHost): Promise<boolean> {
  await host.situations.settled();
  if (host.runSignal().aborted || host.stack.length > 0) return true;
  const { persona, mind, runtime, log } = host.options;
  if (persona.goal === undefined || monotonicNow() < host.restUntil()) return false;
  if (!(await host.guards.waitForGoalBudget())) return true;
  const observed = await runtime.status();
  host.memory.notePosition(observed.position, observed.dimension, monotonicNow(), observed.lastDeath?.observedAt, observed.health);
  host.situations.observe(observed);
  const snapshot = await host.keepSettings(observed);
  if (host.runSignal().aborted || host.stack.length > 0 || monotonicNow() < host.restUntil()) return true;
  const { caring, ...prepared } = await prepareGoalInput({ memory: host.memory, facts: host.facts, runtime, style: persona.style, log }, snapshot, persona, host.options.random ?? Math.random, (caringNeeds) => host.draw(snapshot, caringNeeds));
  const claims = await host.memory.refreshClaims(snapshot);
  if (host.runSignal().aborted || host.stack.length > 0 || monotonicNow() < host.restUntil()) return true;
  let chosen: Awaited<ReturnType<typeof mind.chooseObjective>>;
  try {
    chosen = await mind.chooseObjective({ persona, snapshot, stay: host.memory.stay.view(), combatStance: snapshot.combatStance, places: host.memory.knownPlaces(), areas: [...await host.memory.areasToShow(snapshot)], claims, lately: [...host.memory.lately], lastFailed: host.lastFailed(), ...prepared, ...host.relationsInput() }, host.runSignal());
  } catch (error) {
    await host.situations.settled();
    if (host.runSignal().aborted || host.stack.length > 0) return true;
    throw error;
  }
  await host.situations.settled();
  if (host.runSignal().aborted || host.stack.length > 0) return true;
  const { text, purpose } = chosen;
  host.resetModelFailures();
  // An order that arrived while it was thinking comes first; its own idea is dropped, it will think again.
  if (host.stack.length > 0 || monotonicNow() < host.restUntil()) return true;
  log(`own objective: ${JSON.stringify(text)}${purpose === null ? " (no kind of work named for it)" : ` (for ${purpose})`}`);
  host.stack.push(newWork({ text, requester: null, purpose }));
  host.options.journal?.({ kind: "objective", event: "own", text, requester: null, opportunities: prepared.opportunities, time: prepared.time, purpose, drawn: prepared.drawn, chances: prepared.chances.slice(0, TOP_CHANCES), caring: caring.map(({ kind, weighted, shown, item }) => ({ kind, weighted: weighted > Number.MAX_VALUE / 100 ? weighted : Math.round(weighted * 100) / 100, shown, ...(item === undefined ? {} : { item }) })) });
  host.journalState(null);
  return true;
}
