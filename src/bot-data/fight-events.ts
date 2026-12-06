// The event rows a fight with a player leaves: who was marked or unmarked and why, and how each fight ended.
import { recordEvent } from "./event-log.js";
import type { FightOutcome, FoeMarkReason, StopWhenField } from "./fight-vocabulary.js";
import { guardObservedWrite } from "./observed-write.js";
import type { SqlBotData } from "./sql-bot-data.js";

/** What `fight_player` records when a request ends. */
export interface FightEndedRecord {
  readonly target: string;
  readonly outcome: FightOutcome;
  readonly met: StopWhenField | null;
  readonly hitsLanded: number;
  readonly hitsTaken: number;
  readonly swings: number;
  readonly marked: boolean;
}

export interface FightEvents {
  /** One `foe_mark` row for a mark (`marked` true) or an unmark. */
  foeMark(username: string, marked: boolean, why: FoeMarkReason): void;
  /** One `fight_ended` row. */
  fightEnded(record: FightEndedRecord): void;
}

/** The writers of one bot's fight rows; a failed write is lost and logged once, never thrown into the fight (`observed-write.ts`). */
export function createFightEvents(data: SqlBotData, botName: string): FightEvents {
  const guarded = guardObservedWrite("fight-events");
  return {
    foeMark(username, marked, why) {
      guarded(() =>
        recordEvent(data, botName, {
          type: "foe_mark",
          observedAt: new Date().toISOString(),
          summary: marked ? `${botName} marked ${username} as a foe (${why}).` : `${botName} dropped the mark on ${username} (${why}).`,
          payload: { username, state: marked ? "marked" : "unmarked", why },
        }),
      );
    },
    fightEnded(record) {
      const stop = record.met === null ? "" : ` (${record.met})`;
      guarded(() =>
        recordEvent(data, botName, {
          type: "fight_ended",
          observedAt: new Date().toISOString(),
          summary: `${botName}'s fight with ${record.target} ended: ${record.outcome}${stop}, ${record.hitsLanded} hits landed, ${record.hitsTaken} taken.`,
          payload: { ...record },
        }),
      );
    },
  };
}
