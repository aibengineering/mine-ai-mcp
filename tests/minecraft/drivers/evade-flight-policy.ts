// What every evade driver shares: the policy it sets before a hostile can start a reflex, the event pages it reads, the order's start.
import assert from "node:assert/strict";
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import { readRecentEventsResultSchema } from "../../../src/actions/read-recent-events/contract.ts";
import { waitForWorldAge } from "../../../src/world/world-age.ts";
import type { ScenarioContext } from "../scenario.ts";
import { DRIVER_CLOCK_STOPPED_MS } from "./server-ticks.ts";

/** The combat settings a flight scene may fix besides `hide: "never"`; each is read back from the effective policy. */
export interface FlightPolicyChanges {
  readonly melee?: boolean;
  readonly bow?: boolean;
  /** Block distance the evade needs before it counts as separated (the default 36 comes from the policy). */
  readonly evade_safe_range?: number;
}

/** Set and verify policy before navigation or mob spawn can trigger a reflex. */
export async function setFlightPolicy(context: ScenarioContext, extra: FlightPolicyChanges = {}): Promise<void> {
  const before = await context.call("view_status", {});
  assert.ok(before.survivalPolicy?.revision);
  const result = await context.call("set_survival_policy", { operation: "set", expected_revision: before.survivalPolicy.revision,
    changes: { combat: { hide: "never", ...extra } }, lifetime: { kind: "session" }, reason: "Measure flight from a hostile." });
  assert.equal(result.result.status, "succeeded", result.summary);
  const after = await context.call("view_status", {});
  const effective = after.survivalPolicy?.effective.combat;
  assert.equal(effective?.hide, "never");
  for (const [key, value] of Object.entries(extra))
    assert.equal((effective as Record<string, unknown> | undefined)?.[key], value, `effective combat.${key}`);
}

/** Read every page of the durable event stream, oldest first. */
export async function flightEvents(context: ScenarioContext): Promise<unknown[]> {
  const events: unknown[] = [];
  let remaining: number;
  do {
    const page = readRecentEventsResultSchema.parse((await context.call("read_recent_events", { limit: 100 })).result);
    assert.equal(page.status, "succeeded");
    events.push(...page.events);
    remaining = page.remainingEventCount;
  } while (remaining > 0);
  return events;
}

/** Wait until the actor has moved from `start` (the order is under way) or the order ended. */
export async function waitForNavigationStart(bot: Bot, start: Vec3, ended: () => boolean): Promise<void> {
  const result = await waitForWorldAge(bot, Infinity, { wallMs: Infinity, stallMs: DRIVER_CLOCK_STOPPED_MS,
    until: () => bot.entity.position.distanceTo(start) > 0 || ended() });
  assert.equal(result, "until", `navigation start: server clock ${result}`);
  assert.ok(bot.entity.position.distanceTo(start) > 0, "navigation ended before the actor moved");
}
