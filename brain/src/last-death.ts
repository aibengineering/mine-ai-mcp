// The one shape of the bot's last death the brain reads from `view_status` (spec P4-02c D1 = P4-03 D2).
import { z } from "zod";
import type { Position } from "./runtime-client.ts";

/** A hostile species near a point: `count` mobs, the nearest `nearest` blocks away (the runtime's `HostileGroup`, spec D1). */
export interface HostileGroup {
  readonly name: string;
  readonly count: number;
  readonly nearest: number;
}

/** The place a death happened at as the runtime recorded it (`context.place`, spec D1): the cave rule, the surface and the mobs then. */
export interface DeathPlaceFacts {
  readonly inCave: boolean | null;
  /** The column's surface by the cave rule; null when the column was not loaded or the reads ran out. */
  readonly surfaceY: number | null;
  readonly hostiles: readonly HostileGroup[];
}

export interface LastDeath {
  readonly dimension: string;
  readonly position: Position;
  /** The death's ISO time as the runtime recorded it (the death watch compares it as a string). */
  readonly observedAt: string;
  /** `floor((situation observedAt - observedAt) / 60000)`, clamped at 0 (the runtime's wall clock steps in WSL). */
  readonly minutesAgo: number;
  /** Null: no combat death message. */
  readonly cause: string | null;
  readonly worldTicksAgo: number | null;
  readonly carried: readonly { item: string; count: number }[] | null;
  /** The death's pile was looked at by a recovery visit (`death_pile_checked`, T1); absent in test literals means not checked. */
  readonly pileChecked?: boolean;
  /** The place the death happened at (absent for an older runtime, or when its read failed). */
  readonly place?: DeathPlaceFacts;
  /** The hostile mobs the game shows around the place now (spec D2): null when the place is not loaded; absent for an older runtime. */
  readonly hostilesNow?: readonly HostileGroup[] | null;
}

const hostileGroupSchema = z.object({ name: z.string(), count: z.number(), nearest: z.number() });
const deathPlaceSchema = z.object({ inCave: z.boolean().nullable(), surfaceY: z.number().nullable(), hostiles: z.array(hostileGroupSchema) });

/** `view_status`'s `lastDeath` (`src/actions/view-status/view-status.ts:75-80`); `place` and `hostilesNow` are parsed on their own (below). */
const rawDeathSchema = z.object({
  dimension: z.string(),
  position: z.object({ x: z.number(), y: z.number(), z: z.number() }),
  observedAt: z.string(),
  cause: z.string().nullable(),
  worldTicksAgo: z.number().nullable().optional(),
  carried: z.array(z.object({ item: z.string(), count: z.number() })).optional(),
  pileChecked: z.boolean().optional(),
  place: z.unknown().optional(),
  hostilesNow: z.unknown().optional(),
});

/**
 * The death `view_status` reports, with its age at the moment of the status read; null for a missing or malformed death
 * and for a date that does not parse. A situation with no date gives age 0.
 */
export function parseLastDeath(raw: unknown, situationObservedAt: string | undefined): LastDeath | null {
  const parsed = rawDeathSchema.safeParse(raw);
  if (!parsed.success) return null;
  const diedAt = Date.parse(parsed.data.observedAt);
  const seenAt = situationObservedAt === undefined ? diedAt : Date.parse(situationObservedAt);
  if (Number.isNaN(diedAt) || Number.isNaN(seenAt)) return null;
  const { dimension, position, observedAt, cause, worldTicksAgo, carried, pileChecked } = parsed.data;
  const place = deathPlaceSchema.safeParse(parsed.data.place);
  const hostilesNow = z.array(hostileGroupSchema).nullable().safeParse(parsed.data.hostilesNow);
  return {
    dimension, position, observedAt, minutesAgo: Math.max(0, Math.floor((seenAt - diedAt) / 60_000)), cause, worldTicksAgo: worldTicksAgo ?? null, carried: carried ?? null, pileChecked: pileChecked ?? false,
    ...(place.success ? { place: place.data } : {}),
    ...(hostilesNow.success ? { hostilesNow: hostilesNow.data } : {}),
  };
}

/** Parse each history row independently so one malformed death does not hide the rest. */
export function parseRecentDeaths(raw: unknown, observedAt: string | undefined): LastDeath[] {
  return Array.isArray(raw) ? raw.flatMap((entry) => { const death = parseLastDeath(entry, observedAt); return death === null ? [] : [death]; }) : [];
}
