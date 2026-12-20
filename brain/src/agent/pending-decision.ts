// What the situation decisions need from their agent, and the two things they keep waiting: a question and a stop.
import type { AgentOptions } from "../agent.ts";
import type { BrainEvent } from "../brain-log.ts";
import type { CombatStanceView } from "../combat-stances.ts";
import type { LastDeath } from "../last-death.ts";
import type { KnownPlace, WorkInput } from "../mind.ts";
import type { BotSnapshot, ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import type { SituationView } from "./situation-options.ts";
import type { SituationInfo } from "./situations.ts";
import type { Work } from "./work.ts";

export interface DecisionsHost {
  readonly options: AgentOptions;
  readonly stack: Work[];
  places(): readonly KnownPlace[];
  /** Others' sign claims at the last read (a situation is raised at once, so it reads none of its own). */
  claims(): readonly SignClaimFact[];
  /** The protected areas the shelter search keeps out of (the same the dig flow reads). */
  areas(): readonly ProtectedArea[];
  /** The attacker's relation line as the relations write it (spec D7); null without relations. */
  relationLine(partner: string): string | null;
  runSignal(): AbortSignal;
  wake(): void;
  /** Aborts the work-tier model call in flight, if any: a night or bedtime question just raised makes its answer stale. */
  stopWorkCall?(reason: Error): void;
  journal(event: BrainEvent): void;
  narrate(order: Work, line: string): void;
  /** The combat stance's view of the snapshot given; absent when the host has no stance. */
  combatStanceView?(snapshot: BotSnapshot): CombatStanceView;
  /** Whether a trip to this pile was tried from here with the same things carried (`FailedSteps.pileTried`): the respawn menu hides the offer then. */
  readonly pileTried?: (pile: LastDeath, snapshot: BotSnapshot) => boolean;
}

export interface PendingDecision {
  readonly generation: number;
  readonly observedAtRaise: BotSnapshot | null;
  info: SituationInfo;
  running: Work | undefined;
  runningStep: Work["running"];
  ordinary: Work | undefined;
  order: Work | null;
  input: WorkInput;
  /** The menu as built, before any ground check: every request checks it again, so a retry reads the ground anew. */
  offered: SituationView;
  readonly controller: AbortController;
  told: boolean;
}

export interface PendingStop {
  readonly situation: Work;
  readonly work: Work;
  readonly controller: AbortController;
  reading: boolean;
}
