// Fight history parsing, summaries and the streamed and recalled cache.
import { z } from "zod";
import type { BotRuntime } from "./runtime-client.ts";

export const FIGHT_HISTORY_LIMIT = 8;

export type FightResult = "won" | "fled" | "died" | "other";

export interface FightRecord {
  readonly at: string;
  readonly response: "fight" | "evade" | "hide" | "deflect";
  readonly outcome: string;
  readonly threats: readonly string[];
  readonly healthBefore: number;
  readonly healthAfter: number;
  readonly policyRevision: string | null;
  readonly killedTargetIds: readonly number[];
}

const OTHER_STANCE = "other stance";

// The fields a fight record needs; any other field of the encounter is ignored.
const encounterSchema = z.object({
  response: z.enum(["fight", "evade", "hide", "deflect"]),
  outcome: z.string().min(1),
  threats: z.array(z.object({ name: z.string() })),
  healthBefore: z.number(),
  healthAfter: z.number(),
  policyRevision: z.string().nullish(),
  killedTargetIds: z.array(z.number().int()).optional(),
});

// A hostile_reflex settlement stored as a survival_outcome event (receipts.ts): its evidence carries the encounter.
const outcomeReceiptSchema = z.object({
  kind: z.literal("outcome"),
  source: z.literal("hostile_reflex"),
  evidence: z.object({ outcome: z.unknown() }),
});

function decodePayload(payload: unknown): unknown {
  if (typeof payload !== "string") return payload;
  try {
    return JSON.parse(payload);
  } catch {
    return undefined;
  }
}

export function parseFightEvent(type: string, payload: unknown, observedAt: string): FightRecord | null {
  const value = decodePayload(payload);
  let encounter: unknown;
  if (type === "hostile_encounter") {
    encounter = value;
  } else if (type === "survival_outcome") {
    const receipt = outcomeReceiptSchema.safeParse(value);
    if (!receipt.success) return null;
    encounter = receipt.data.evidence.outcome;
  } else {
    return null;
  }
  const parsed = encounterSchema.safeParse(encounter);
  if (!parsed.success) return null;
  const fight = parsed.data;
  return {
    at: observedAt,
    response: fight.response,
    outcome: fight.outcome,
    threats: fight.threats.map((threat) => threat.name),
    healthBefore: fight.healthBefore,
    healthAfter: fight.healthAfter,
    policyRevision: fight.policyRevision ?? null,
    killedTargetIds: fight.killedTargetIds ?? [],
  };
}

export function fightResult(record: FightRecord): FightResult {
  if (record.outcome === "bot_died") return "died";
  if (record.outcome === "target_died" || record.killedTargetIds.length > 0) return "won";
  if (
    (record.response === "evade" && record.outcome === "safe_separation") ||
    (record.response === "hide" && (record.outcome === "hidden" || record.outcome === "disengaged")) ||
    // A fight left for the reflex's hide or evade (health under critical_health) reads as fled, like the response that follows.
    (record.response === "fight" && record.outcome === "disengaged")
  ) {
    return "fled";
  }
  return "other";
}

// Lines per stance, the newest fight's stance first. A record without a start revision, or whose revision the stance
// lookup does not know, is "other stance": never balanced by default.
export function summariseFights(
  records: readonly FightRecord[],
  stanceOf: (revision: string) => string | null,
): string | null {
  if (records.length === 0) return null;
  const groups = new Map<string, Record<FightResult, number> & { lost: number }>();
  for (let index = records.length - 1; index >= 0; index--) {
    const record = records[index];
    const stance = record.policyRevision === null
      ? OTHER_STANCE
      : (stanceOf(record.policyRevision) ?? OTHER_STANCE);
    let group = groups.get(stance);
    if (!group) {
      group = { won: 0, fled: 0, died: 0, other: 0, lost: 0 };
      groups.set(stance, group);
    }
    group[fightResult(record)] += 1;
    group.lost += Math.max(0, record.healthBefore - record.healthAfter);
  }
  const lines = [...groups].map(([stance, group]) => {
    const parts: string[] = [];
    for (const result of ["won", "fled", "died", "other"] as const) {
      if (group[result] > 0) parts.push(`${result} ${group[result]}`);
    }
    const lost = Math.round(group.lost);
    if (lost > 0) parts.push(`lost ${lost} health`);
    return `${stance} ${parts.join(", ")}`;
  });
  return `last ${records.length} fights: ${lines.join(" / ")}`;
}

// The stream and a query can hold the same fight: one record per observedAt (the existing one wins), oldest first,
// the newest FIGHT_HISTORY_LIMIT kept.
export function mergeFights(existing: readonly FightRecord[], incoming: readonly FightRecord[]): FightRecord[] {
  const byTime = new Map<string, FightRecord>();
  for (const record of [...existing, ...incoming]) {
    if (!byTime.has(record.at)) byTime.set(record.at, record);
  }
  return [...byTime.values()]
    .sort((left, right) => (left.at < right.at ? -1 : left.at > right.at ? 1 : 0))
    .slice(-FIGHT_HISTORY_LIMIT);
}

// The shape encounterSchema accepts, read from a current receipt's evidence.outcome (SQLite JSON functions). A row
// the parser would reject must not pass here, or it would take one of the LIMIT's places.
const CURRENT_ENCOUNTER_SHAPE = `json_extract(payload_json, '$.evidence.outcome.response') IN ('fight', 'evade', 'hide', 'deflect')
  AND json_type(payload_json, '$.evidence.outcome.outcome') = 'text' AND json_extract(payload_json, '$.evidence.outcome.outcome') <> ''
  AND json_type(payload_json, '$.evidence.outcome.healthBefore') IN ('integer', 'real')
  AND json_type(payload_json, '$.evidence.outcome.healthAfter') IN ('integer', 'real')
  AND json_type(payload_json, '$.evidence.outcome.threats') = 'array'
  AND NOT EXISTS (SELECT 1 FROM json_each(payload_json, '$.evidence.outcome.threats') AS threat
    WHERE CASE WHEN threat.type = 'object' THEN json_type(threat.value, '$.name') IS NOT 'text' ELSE 1 END)
  AND (json_type(payload_json, '$.evidence.outcome.killedTargetIds') IS NULL
    OR json_type(payload_json, '$.evidence.outcome.killedTargetIds') = 'array')
  AND NOT EXISTS (SELECT 1 FROM json_each(payload_json, '$.evidence.outcome.killedTargetIds') AS target
    WHERE target.type <> 'integer')
  AND (json_type(payload_json, '$.evidence.outcome.policyRevision') IS NULL
    OR json_type(payload_json, '$.evidence.outcome.policyRevision') IN ('null', 'text'))`;

// Filters before the LIMIT, so other reflexes' outcomes never displace the fight history.
export function fightRecordQuery(username: string): string {
  const botId = username.replaceAll("'", "''");
  return `SELECT event_type, observed_at, payload_json FROM main.events WHERE bot_id = '${botId}' AND (event_type = 'hostile_encounter' OR (event_type = 'survival_outcome' AND json_extract(payload_json, '$.kind') = 'outcome' AND json_extract(payload_json, '$.source') = 'hostile_reflex' AND ${CURRENT_ENCOUNTER_SHAPE})) ORDER BY event_id DESC LIMIT ${FIGHT_HISTORY_LIMIT}`;
}

/** Owns the streamed and recalled fight history. */
export class FightHistory {
  private records: FightRecord[] = [];

  recentFights(): readonly FightRecord[] { return [...this.records]; }

  async loadFights(username: string, query: BotRuntime["queryBotData"]): Promise<void> {
    const rows = await query(fightRecordQuery(username));
    const fights = rows.flatMap(([type, at, payload]) => {
      if (typeof type !== "string" || typeof at !== "string" || typeof payload !== "string") return [];
      const fight = parseFightEvent(type, payload, at);
      return fight ? [fight] : [];
    });
    this.records = mergeFights(this.records, fights);
  }

  recordFights(fights: readonly FightRecord[]): void { this.records = mergeFights(this.records, fights); }
}
