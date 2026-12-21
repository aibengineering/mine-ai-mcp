import { DEFAULT_NAVIGATION_POLICY } from "../../survival/policy/contract.js";
import {
  allSqlQuery,
  botEventSchema,
  defineSqlQuery,
  getSqlQuery,
  type BotEvent,
  type SqlBotData,
} from "../../bot-data/index.js";
import { describeDeathContext } from "../../bot-data/death-context-text.js";
import { formatSurvivalStatus } from "../../survival/evidence/format.js";
import { markdownCodeBlock } from "../markdown.js";
import { defineSqlAction, sqlActionSource, type SqlAction } from "../sql-action.js";
import {
  parseReadRecentEventsRequest,
  readRecentEventsAnnotations,
  readRecentEventsInputSchema,
  READ_RECENT_EVENTS,
  READ_RECENT_EVENTS_DESCRIPTION,
  readRecentEventsResultSchema,
  type ReadRecentEventsRequest,
  type ReadRecentEventsResult,
} from "./contract.js";

export const eventCursorQuery = defineSqlQuery({
  id: "event-read-cursor",
  produces: "The event id through which one bot has already read.",
  parameterNames: ["botId"] as const,
  sql: "SELECT read_through_event_id FROM main.event_read_state WHERE bot_id = ?",
  parseRow: (row) => Number(row.read_through_event_id),
});

export const unreadEventsPageQuery = defineSqlQuery({
  id: "unread-events-page",
  produces: "One oldest-first page of events after a bot's current read cursor.",
  parameterNames: ["botId", "readThroughEventId", "limit"] as const,
  sql: `
    SELECT event_id, bot_id, event_type, observed_at, summary, payload_json
    FROM main.events
    WHERE bot_id = ? AND event_id > ?
    ORDER BY event_id
    LIMIT ?
  `,
  parseRow: (row) => {
    const payload: unknown = withRecordedCombatDefaults(withNavigationDefaults(JSON.parse(String(row.payload_json))), String(row.event_type));
    return botEventSchema.parse({
      eventId: row.event_id,
      botId: row.bot_id,
      type: row.event_type,
      observedAt: row.observed_at,
      summary: row.summary,
      // Encounters recorded before explosions were counted read back as none.
      payload:
        row.event_type === "hostile_encounter"
          ? { explosions: 0, ...(payload as object) }
          : row.event_type === "player_death"
            ? { cause: null, ...(payload as object) }
            : payload,
    });
  },
});

/** Restore missing historical combat fields before validating durable events. */
function withRecordedCombatDefaults(payload: unknown, eventType: string): unknown {
  if (payload === null || typeof payload !== "object") return payload;
  const record = payload as Record<string, unknown>;
  const status = record.status as { policy?: unknown } | undefined;
  const snapshot = eventType === "combat_policy" || eventType === "survival_policy" ? record : status?.policy;
  if (snapshot === null || typeof snapshot !== "object") return payload;
  for (const key of ["defaults", "effective"]) {
    const group = (snapshot as Record<string, unknown>)[key];
    if (group === null || typeof group !== "object") continue;
    const combat = eventType === "combat_policy" ? group : (group as Record<string, unknown>).combat;
    if (combat === null || typeof combat !== "object") continue;
    const policy = combat as Record<string, unknown>;
    if (!("prefer_ranged" in policy)) policy.prefer_ranged = false;
    if (!("guard_min_health" in policy)) policy.guard_min_health = null;
    for (const field of ["evade_clear_range", "evade_cover_range"]) {
      if (!(field in policy)) policy[field] = policy.evade_safe_range;
    }
  }
  return payload;
}

/**
 * A status recorded before `dig_straight_down` existed reads back with its default (live 2026-10-04: Tom's old events
 * failed validation on his first read, and his brain stopped).
 */
export function withNavigationDefaults(payload: unknown): unknown {
  const policy = (payload as { status?: { policy?: Record<string, unknown> } } | null)?.status?.policy;
  if (policy === undefined || policy === null || typeof policy !== "object") return payload;
  for (const key of ["defaults", "effective"]) {
    const navigation = (policy[key] as { navigation?: Record<string, unknown> } | undefined)?.navigation;
    if (navigation !== undefined && navigation !== null && typeof navigation === "object" && !("dig_straight_down" in navigation)) {
      navigation.dig_straight_down = DEFAULT_NAVIGATION_POLICY.dig_straight_down;
    }
  }
  return payload;
}

export const remainingEventsQuery = defineSqlQuery({
  id: "remaining-events-count",
  produces: "The number of events remaining after one bot's supplied event cursor.",
  parameterNames: ["botId", "readThroughEventId"] as const,
  sql: "SELECT count(*) AS count FROM main.events WHERE bot_id = ? AND event_id > ?",
  parseRow: (row) => Number(row.count),
});

const READ_RECENT_EVENTS_QUERIES = [eventCursorQuery, unreadEventsPageQuery, remainingEventsQuery] as const;

export interface ReadEventsPage {
  readonly events: BotEvent[];
  readonly readThroughEventId: number;
  readonly remainingEventCount: number;
}

/** Return the oldest unread events and atomically advance this bot's cursor through them. */
export function readRecentEvents(data: SqlBotData, botId: string, limit: number): ReadEventsPage {
  if (botId.trim().length === 0) throw new TypeError("Event botId must not be empty.");
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError("Event limit must be an integer from 1 to 100.");
  }

  return data.transaction((database) => {
    const readThrough = getSqlQuery(database, eventCursorQuery.bind({ botId })) ?? 0;
    const events = allSqlQuery(database, unreadEventsPageQuery.bind({ botId, readThroughEventId: readThrough, limit }));
    const readThroughEventId = events.at(-1)?.eventId ?? readThrough;

    if (readThroughEventId > readThrough) {
      database
        .prepare(
          `INSERT INTO event_read_state (bot_id, read_through_event_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT (bot_id) DO UPDATE SET
             read_through_event_id = max(event_read_state.read_through_event_id, excluded.read_through_event_id),
             updated_at = excluded.updated_at`,
        )
        .run(botId, readThroughEventId, new Date().toISOString());
    }

    const remainingEventCount = allSqlQuery(database, remainingEventsQuery.bind({ botId, readThroughEventId }))[0];
    return { events, readThroughEventId, remainingEventCount };
  }, { name: "readRecentEvents" });
}

/** Read and advance through one oldest-first page of this bot's event stream. */
export function readRecentBotEvents(
  data: SqlBotData,
  botId: string,
  request: ReadRecentEventsRequest,
): ReadRecentEventsResult {
  return {
    status: "succeeded",
    ...readRecentEvents(data, botId, request.limit),
    source: sqlActionSource(READ_RECENT_EVENTS_QUERIES),
  };
}

export function formatReadRecentEventsResult(result: ReadRecentEventsResult): string {
  const sections = result.events.map(formatEvent);
  if (sections.length === 0) sections.push("No unread events were waiting.");
  sections.push(
    `**Remaining events:** ${result.remainingEventCount}`,
    `**Read through event:** ${result.readThroughEventId}`,
  );
  if (result.status !== "succeeded") sections.push(`**Observed stop:** ${result.error}`);
  return sections.join("\n\n");
}

/** The bot arrived in another dimension: where it came from, went to and stands. */
function formatPlayerDimensionChange(event: Extract<BotEvent, { type: "player_dimension_change" }>): string {
  return [
    `### Event ${event.eventId}: dimension change`,
    `- Observed: ${event.observedAt}`,
    `- From: \`${event.payload.from}\``,
    `- To: \`${event.payload.to}\``,
    `- Arrived at: \`${event.payload.position.x}, ${event.payload.position.y}, ${event.payload.position.z}\``,
  ].join("\n");
}

/** A player hurt the bot: who, and what struck when it was not the player itself. */
function formatHurtBy(event: Extract<BotEvent, { type: "hurt_by" }>): string {
  return [
    `### Event ${event.eventId}: hurt by a player`,
    `- Observed: ${event.observedAt}`,
    `- Attacker: \`${event.payload.attacker}\``,
    `- Direct source: ${event.payload.direct ?? "the attacker itself"}`,
    `- Kind: ${event.payload.kind === undefined ? "not recorded" : `\`${event.payload.kind}\``}`,
    `- Beside you: ${hurtNearLine(event.payload.near)}`,
  ].join("\n");
}

/** A foe mark began or ended: who, which way and why. */
function formatFoeMark(event: Extract<BotEvent, { type: "foe_mark" }>): string {
  return [
    `### Event ${event.eventId}: foe mark`,
    `- Observed: ${event.observedAt}`,
    `- Player: \`${event.payload.username}\``,
    `- State: ${event.payload.state}`,
    `- Why: ${event.payload.why}`,
  ].join("\n");
}

/** One `fight_player` request ended: how, which stop held, the hit counts and whether the foe mark stays. */
function formatFightEnded(event: Extract<BotEvent, { type: "fight_ended" }>): string {
  const { payload } = event;
  return [
    `### Event ${event.eventId}: fight with a player ended`,
    `- Observed: ${event.observedAt}`,
    `- Target: \`${payload.target}\``,
    `- Outcome: ${payload.outcome}${payload.met === null ? "" : ` (stop that held: ${payload.met})`}`,
    `- Hits landed: ${payload.hitsLanded}, taken: ${payload.hitsTaken}, swings: ${payload.swings}`,
    `- Mark kept: ${payload.marked ? "yes" : "no"}`,
  ].join("\n");
}

/** The hostiles within 4 blocks when the bot was hit: their names, or that none was near; an old row has none recorded. */
function hurtNearLine(near: readonly string[] | undefined): string {
  if (near === undefined) return "not recorded";
  if (near.length === 0) return "nothing hostile";
  return near.map((name) => `\`${name}\``).join(", ");
}

function formatPlayerDeath(
  eventId: number,
  observedAt: string,
  payload: Extract<BotEvent, { type: "player_death" }>["payload"],
): string {
  return [
    `### Event ${eventId}: player death`,
    `- Observed: ${observedAt}`,
    `- Dimension: \`${payload.dimension}\``,
    `- Position: \`${payload.position.x}, ${payload.position.y}, ${payload.position.z}\``,
    `- Cause: ${payload.cause ?? "not reported"}`,
    ...(payload.context ? [`- State at death: ${describeDeathContext(payload.context, payload.position.y)}`] : []),
  ].join("\n");
}

/** Render the progress and outcome of a combat engagement. */
function formatCombatEngagement(event: Extract<BotEvent, { type: "combat_engagement" }>): string {
  const { execution, state, targetId, targetDistance, bodyOwner, outcome, observation } = event.payload;
  return [
    `### Event ${event.eventId}: combat ${state}`,
    `- Engagement: ${execution.progress.engagementId}`,
    `- Target: ${targetId}; distance: ${targetDistance?.toFixed(1) ?? "unobserved"}`,
    `- Body owner: ${bodyOwner}; phase: ${execution.phase}`,
    `- Awaiting: ${execution.expected}`,
    `- Without objective progress: ${Math.round(execution.progress.inactiveMs)} ms`,
    `- Attack attempts: ${execution.attacks}; confirmed target hits: ${execution.progress.confirmedTargetHits}`,
    `- Defensive hits: ${execution.progress.confirmedDefensiveHits}; completed volleys: ${execution.progress.completedVolleys}`,
    ...(outcome ? [`- Outcome: ${outcome}`] : []),
    ...(observation ? [`- Observation: ${observation}`] : []),
  ].join("\n");
}

/** Render a hostile encounter and its recorded combat evidence. */
function formatHostileEncounter(event: Extract<BotEvent, { type: "hostile_encounter" }>): string {
  return [
    `### Event ${event.eventId}: hostile encounter`,
    `- Observed: ${event.observedAt}`,
    `- Response: ${event.payload.response}`,
    `- Outcome: ${event.payload.outcome}`,
    `- Interrupted: ${event.payload.interrupted ? `\`${event.payload.interrupted.action}\`` : "nothing; the bot was idle"}`,
    `- Health: ${event.payload.healthBefore} → ${event.payload.healthAfter}`,
    `- Threats: ${event.payload.threats.map((threat) => `\`${threat.name}#${threat.id}\``).join(", ")}`,
    `- Killed target ids: ${event.payload.killedTargetIds.join(", ") || "none"}`,
    `- Attacks: ${event.payload.attacks}`,
    `- Combat styles: ${event.payload.combatStyles.join(" → ") || "none"}`,
    `- Weapons used: ${event.payload.weaponsUsed.join(" → ") || "none"}`,
    `- Target swings while shield was raised: ${event.payload.shieldRaisedSwings}`,
    `- Bow draws met with a raised shield: ${event.payload.projectileGuards}`,
    `- Explosions: ${event.payload.explosions}`,
    ...(event.payload.hide
      ? [
          `- Hide: dug ${event.payload.hide.dug} down${event.payload.hide.walled > 0 ? `, walled in with ${event.payload.hide.walled} blocks` : ""}, ${event.payload.hide.capped ? "capped the hole" : "left it open"}${event.payload.hide.ate ? `, ate ${event.payload.hide.ate}` : ""}${event.payload.hide.swings > 0 ? `, ${event.payload.hide.swings} swings at what fell in` : ""}; hunger after ${event.payload.hide.hungerAfter}`,
        ]
      : []),
    `- Bot ended at: ${event.payload.finalPosition.x.toFixed(1)}, ${event.payload.finalPosition.y.toFixed(1)}, ${event.payload.finalPosition.z.toFixed(1)}`,
    `- Reason: ${event.payload.reason}`,
  ].join("\n");
}

/** Render where and when the bot entered or left a cave. */
function formatCaveTransition(event: Extract<BotEvent, { type: "cave_entered" | "cave_left" }>): string {
  return [
    `### Event ${event.eventId}: ${event.type === "cave_entered" ? "cave entered" : "cave left"}`,
    `- Observed: ${event.observedAt}`,
    `- Dimension: \`${event.payload.dimension}\``,
    `- Position: \`${event.payload.position.x}, ${event.payload.position.y}, ${event.payload.position.z}\``,
  ].join("\n");
}

/** Render a recovery visit at a death's site: bookkeeping, a header and three fields, never news. */
function formatDeathPileChecked(event: Extract<BotEvent, { type: "death_pile_checked" }>): string {
  return [
    `### Event ${event.eventId}: death site checked`,
    `- Observed: ${event.observedAt}`,
    `- Death observed at: ${event.payload.deathObservedAt}`,
    `- Outcome: ${event.payload.outcome}`,
  ].join("\n");
}

/** Render a recorded player message without interpreting its contents. */
function formatPlayerMessage(event: Extract<BotEvent, { type: "player_message" }>): string {
  return [
    `### Event ${event.eventId}: player message`,
    `- Observed: ${event.observedAt}`,
    `- From: \`${event.payload.username}\``,
    `- Channel: ${event.payload.channel}`,
    `- Direction: ${event.payload.direction}`,
    `- Addressed to bot: ${event.payload.addressed}`,
    "- Message:",
    markdownCodeBlock(event.payload.message),
  ].join("\n");
}

function formatEvent(event: BotEvent): string {
  switch (event.type) {
    case "equipment_low_durability":
    case "equipment_broken":
      return `### Event ${event.eventId}: equipment\n- Observed: ${event.observedAt}\n- ${event.summary}\n- Location: ${event.payload.location}`;
    case "survival_danger":
    case "survival_decision":
    case "survival_claim":
    case "survival_phase":
    case "survival_outcome": {
      const { source, kind, evidence, status } = event.payload;
      return [
        `### Event ${event.eventId}: ${source} ${kind}`,
        formatSurvivalStatus(status),
        `- Evidence: ${JSON.stringify(evidence)}`,
      ].join("\n");
    }
    case "combat_engagement":
      return formatCombatEngagement(event);
    case "combat_policy":
      return `### Event ${event.eventId}: combat policy (historical)
${event.summary}
Revision: ${event.payload.revision}
${JSON.stringify(event.payload.override)}
Constraint: ${event.payload.constraint ?? "none"}`;
    case "survival_policy":
      return `### Event ${event.eventId}: survival policy
${event.summary}
Revision: ${event.payload.revision}
Overrides: ${JSON.stringify(event.payload.overrides)}
Constraint: ${event.payload.constraint ?? "none"}`;
    case "dragon_reflex":
      return `### Event ${event.eventId}: dragon escape\n- Observed: ${event.observedAt}\n- Outcome: ${event.payload.outcome}\n- Health: ${event.payload.healthBefore} → ${event.payload.healthAfter}\n- Interrupted: ${event.payload.interrupted?.action ?? "nothing; the bot was idle"}\n- Reason: ${event.payload.reason ?? "clear of the observed hazard"}`;
    case "navigation_own_regions_opened":
      return `### Event ${event.eventId}: own regions opened to navigation
- Observed: ${event.observedAt}
- ${event.summary}
- Search: ${event.payload.runId}`;
    case "stronghold_located":
      return `### Event ${event.eventId}: stronghold located\n- Observed: ${event.observedAt}\n- Search: ${event.payload.searchId}\n- Dimension: ${event.payload.dimension}\n- Portal frame: ${event.payload.confirmation.position.x}, ${event.payload.confirmation.position.y}, ${event.payload.confirmation.position.z}\n- Saved throws: ${event.payload.throwIds.join(", ") || "none; frame already loaded"}`;
    case "fire_reflex":
      return `### Event ${event.eventId}: fire escape\n- Observed: ${event.observedAt}\n- Outcome: ${event.payload.outcome}\n- Health: ${event.payload.healthBefore} → ${event.payload.healthAfter}\n- Interrupted: ${event.payload.interrupted?.action ?? "nothing; the bot was idle"}`;
    case "player_message":
      return formatPlayerMessage(event);
    case "player_death":
      return formatPlayerDeath(event.eventId, event.observedAt, event.payload);
    case "death_pile_checked": return formatDeathPileChecked(event);
    case "cave_entered":
    case "cave_left":
      return formatCaveTransition(event);
    case "player_dimension_change":
      return formatPlayerDimensionChange(event);
    case "hurt_by":
      return formatHurtBy(event);
    case "foe_mark":
      return formatFoeMark(event);
    case "fight_ended":
      return formatFightEnded(event);
    case "hostile_encounter":
      return formatHostileEncounter(event);
    case "hunger_reflex":
      return formatHungerReflex(event);
    case "breath_reflex":
      return formatBreathReflex(event);
  }
}

function formatHungerReflex(event: Extract<BotEvent, { type: "hunger_reflex" }>): string {
  return [
    `### Event ${event.eventId}: ate without being asked`,
    `- Observed: ${event.observedAt}`,
    `- Food: ${event.payload.food}${event.payload.consumed ? "" : " (not consumed)"}`,
    `- Hunger: ${event.payload.hungerBefore} → ${event.payload.hungerAfter}; saturation ${event.payload.saturationBefore.toFixed(1)} → ${event.payload.saturationAfter.toFixed(1)}`,
    `- Interrupted: ${event.payload.interrupted ? `\`${event.payload.interrupted.action}\`, resumed afterwards` : "nothing; the bot was idle"}`,
    ...(event.payload.error ? [`- Error: ${event.payload.error}`] : []),
  ].join("\n");
}

function formatBreathReflex(event: Extract<BotEvent, { type: "breath_reflex" }>): string {
  return [
    `### Event ${event.eventId}: surfacing attempt`,
    `- Observed: ${event.observedAt}`,
    `- Outcome: ${event.summary}`,
    `- Air: ${event.payload.airBefore} → ${event.payload.airAfter} of 20; health ${event.payload.healthBefore.toFixed(1)} → ${event.payload.healthAfter.toFixed(1)}`,
    ...(event.payload.dug > 0 ? [`- Dug through ${event.payload.dug} roof block(s) on the way up`] : []),
    `- Interrupted: ${event.payload.interrupted ? `\`${event.payload.interrupted.action}\`` : "nothing; the bot was idle"}`,
  ].join("\n");
}

/** Bind one bot's durable event cursor into the generic action contract. */
export function createReadRecentEventsAction(
  data: SqlBotData,
  botId: string,
): SqlAction<typeof READ_RECENT_EVENTS, ReadRecentEventsRequest, ReadRecentEventsResult> {
  return defineSqlAction({
    name: READ_RECENT_EVENTS,
    description: READ_RECENT_EVENTS_DESCRIPTION,
    inputSchema: readRecentEventsInputSchema,
    resultSchema: readRecentEventsResultSchema,
    queries: READ_RECENT_EVENTS_QUERIES,
    formatResult: formatReadRecentEventsResult,
    // Reading events needs no body: the ninth playthrough asked what was
    // happening while the reflex fought and was refused for being busy.
    execution: { kind: "information" },
    annotations: readRecentEventsAnnotations,
    parse: parseReadRecentEventsRequest,
    execute: async (request) => readRecentBotEvents(data, botId, request),
  });
}
