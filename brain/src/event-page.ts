// Parsing streamed event pages and retaining fights at startup.
import { z } from "zod";
import { parseFightEvent, type FightRecord } from "./fight-record.ts";
import type { BotRuntime, PlayerMessage } from "./runtime-client.ts";

const eventsSchema = z.object({ result: z.object({
  events: z.array(z.object({ type: z.string(), payload: z.unknown(), observedAt: z.string().optional() })),
  remainingEventCount: z.number(),
}) });
const playerMessagePayloadSchema = z.object({
  username: z.string(), channel: z.enum(["chat", "whisper"]), direction: z.enum(["incoming", "outgoing"]),
  message: z.string(), addressed: z.boolean(),
});

/** Read incoming messages and fight records from one event page. */
export function readEventPage(data: unknown, onFight?: (fight: FightRecord) => void): { messages: PlayerMessage[]; fights: FightRecord[]; remainingEventCount: number } {
  const { result } = eventsSchema.parse(data);
  const messages: PlayerMessage[] = [];
  const fights: FightRecord[] = [];
  for (const event of result.events) {
    const fight = event.observedAt === undefined ? null : parseFightEvent(event.type, event.payload, event.observedAt);
    if (fight) { fights.push(fight); onFight?.(fight); }
    if (event.type !== "player_message") continue;
    const payload = playerMessagePayloadSchema.parse(event.payload);
    if (payload.direction !== "incoming") continue;
    messages.push({ username: payload.username, channel: payload.channel, message: payload.message, addressed: payload.addressed });
  }
  return { messages, fights, remainingEventCount: result.remainingEventCount };
}

/** Discard old chat while retaining fight history, even if its startup query fails. */
export async function readStartupFights(runtime: BotRuntime, username: string, log: (line: string) => void): Promise<void> {
  await runtime.readMessages();
  await runtime.loadFights(username).catch((error) => log(`fight history unreadable: ${String(error)}; keeping streamed fights`));
}
