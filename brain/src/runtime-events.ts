// What the brain reads of the runtime's recent events: the chat lines to it, the hits on it and its fight records, paged out of `read_recent_events`.
import { z } from "zod";
import { parseFightEvent, type FightRecord } from "./fight-record.ts";
import type { PlayerMessage } from "./runtime-client.ts";

/** One hit on the bot by a player (runtime event `hurt_by`): `direct` names what struck (an arrow), null when the player did;
 * `kind` is the damage type (`player_attack`, `arrow`), `near` the hostiles within 4 blocks; both absent on an older row. */
export interface HurtBy {
  readonly attacker: string;
  readonly direct: string | null;
  readonly kind?: string;
  readonly near?: readonly string[];
  readonly at: number;
}

/** What one read of the runtime's recent events holds for the brain. */
export interface RuntimeEvents {
  readonly messages: readonly PlayerMessage[];
  readonly hurts: readonly HurtBy[];
}

/** Largest page `read_recent_events` accepts. */
export const EVENT_PAGE = 100;

const eventsSchema = z.object({
  result: z.object({
    events: z.array(z.object({ type: z.string(), payload: z.unknown(), observedAt: z.string().optional() })),
    remainingEventCount: z.number(),
  }),
});

const playerMessagePayloadSchema = z.object({
  username: z.string(),
  channel: z.enum(["chat", "whisper"]),
  direction: z.enum(["incoming", "outgoing"]),
  message: z.string(),
  addressed: z.boolean(),
  distance: z.number().optional(),
});

const hurtByPayloadSchema = z.object({
  attacker: z.string(),
  direct: z.string().nullable(),
  kind: z.string().optional(),
  near: z.array(z.string()).optional(),
  at: z.number(),
});

/** Reads pages of `read_recent_events` (`call` returns the raw tool result for a page size) until none remain, handing each fight to `onFight` as its page is read (a later page that fails does not lose it); a reply of another shape throws. */
export async function readEventPages(call: (limit: number) => Promise<unknown>, onFight?: (fight: FightRecord) => void): Promise<RuntimeEvents> {
  const messages: PlayerMessage[] = [];
  const hurts: HurtBy[] = [];
  for (;;) {
    const { result } = eventsSchema.parse(await call(EVENT_PAGE));
    for (const event of result.events) {
      const fight = event.observedAt === undefined ? null : parseFightEvent(event.type, event.payload, event.observedAt);
      if (fight) onFight?.(fight);
      if (event.type === "hurt_by") {
        hurts.push(hurtByPayloadSchema.parse(event.payload));
        continue;
      }
      if (event.type !== "player_message") continue;
      const payload = playerMessagePayloadSchema.parse(event.payload);
      if (payload.direction !== "incoming") continue;
      messages.push({ username: payload.username, channel: payload.channel, message: payload.message, addressed: payload.addressed, ...(payload.distance !== undefined && { distance: payload.distance }) });
    }
    if (result.remainingEventCount === 0) return { messages, hurts };
  }
}
