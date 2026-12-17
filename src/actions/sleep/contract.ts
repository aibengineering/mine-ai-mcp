import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ActionOutput } from "../action.js";
import type { Position3 } from "../../utils/index.js";

export const SLEEP = "sleep" as const;

export const SLEEP_DESCRIPTION =
  "Rest in a bed to sleep through the night or set your respawn point. Uses a free bed you can reach from where you stand, else places the carried one on flat ground nearby; with no bed carried, walks to the nearest free loaded bed at night or in a thunderstorm, while by clear day or rain a bed out of reach is only named ([BED_OUT_OF_REACH_BY_DAY]) and nothing is set. A carried bed is placed only inside a protected region you may build in or in a closed pocket underground; elsewhere the call uses a free bed standing in such a region, else answers [BED_NO_SAFE_ZONE]. At night the call returns when you are out of bed: in the morning, or earlier with the reason. Before it sleeps in a bed it placed outside every protected region, it closes a roof opened over its head with a carried building block, if it has one and that roof is the only opening. A bed that sleep itself placed outside every protected region is broken and carried again after a night slept to the morning, or when a later sleep call by day would use it (it is then taken back, not used). A bed inside a protected region stays.";

export const bedPositionSchema = z.strictObject({
  x: z.number(),
  y: z.number(),
  z: z.number(),
});

export const otherPlayerSleepSchema = z.strictObject({
  username: z.string(),
  sleepState: z.enum(["sleeping", "awake", "unknown"]),
});

export const nearbySleepHostileSchema = z.strictObject({
  name: z.string(),
  distance: z.number().nonnegative(),
  position: bedPositionSchema,
});

export const sleepInputSchema = z.strictObject({});

/** What the take-back of a bed the bot placed did, after a night slept to the morning or by day (`bedTakeBack`, plan 2026-12-07 D1-D3). */
export const bedTakeBackSchema = z.strictObject({
  outcome: z.enum(["taken", "kept_region", "kept_occupied", "kept_no_room", "gone", "failed"]),
  position: bedPositionSchema,
  region: z.string().optional(),
  detail: z.string().optional(),
});

export const sleepEvidenceSchema = z.strictObject({
  asleep: z.boolean(),
  morning: z.boolean(),
  respawnSet: z.boolean(),
  timeOfDay: z.number(),
  ticksUntilNight: z.number().nonnegative().optional(),
  minutesUntilNight: z.number().nonnegative().optional(),
  placedBed: z.boolean(),
  bedPosition: bedPositionSchema.optional(),
  otherPlayers: z.array(otherPlayerSleepSchema).optional(),
  nearbyHostiles: z.array(nearbySleepHostileSchema).optional(),
  bedTakeBack: bedTakeBackSchema.optional(),
  /** The block of this bot's inventory that closed the roof over its pocket bed, and its cell. */
  roofClosed: z.strictObject({ x: z.number(), y: z.number(), z: z.number(), item: z.string() }).optional(),
  observation: z.string(),
  warning: z.string().optional(),
});

export type BedTakeBack = z.output<typeof bedTakeBackSchema>;
export type SleepEvidence = z.output<typeof sleepEvidenceSchema>;
export type SleepResult =
  | { status: "succeeded"; sleep: SleepEvidence }
  | { status: "partial"; error: string; sleep: SleepEvidence }
  | { status: "failed"; error: string; sleep?: SleepEvidence };

export const sleepResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("succeeded"), sleep: sleepEvidenceSchema }),
  z.strictObject({ status: z.literal("partial"), error: z.string(), sleep: sleepEvidenceSchema }),
  z.strictObject({ status: z.literal("failed"), error: z.string(), sleep: sleepEvidenceSchema.optional() }),
]) as z.ZodType<SleepResult, SleepResult>;

export const sleepAnnotations = {
  openWorldHint: false,
} satisfies ToolAnnotations;

export const sleepOutcomes = {
  dimensionUnsafe: "[BED_DIMENSION_UNSAFE] Beds explode in the Nether and the End.",
  alreadySleeping: "Bot is already sleeping in a bed.",
  noBedFound:
    "[BED_NOT_FOUND] No unoccupied bed found in the loaded world and no bed carried in inventory. Gather 3 wool (from sheep) and 3 wood planks to craft a bed.",
  placedBedNotLoaded: (position: Position3) =>
    `[BED_NOT_LOADED] The bed this request placed at ${position.x},${position.y},${position.z} is in a chunk that is not loaded, so it cannot be checked: go back near it (navigate to ${position.x},${position.y},${position.z}), then call sleep again.`,
  placementFailed: (reason: string) => `[BED_PLACEMENT_FAILED] ${reason}`,
  /** The gate left no footprint for the carried bed (`bed-site.ts`): `counts` says what refused the `origins` searched. */
  noSafeZone: (origins: number, counts: string, sleeps: boolean) =>
    `[BED_NO_SAFE_ZONE] A carried bed is placed only inside a protected region you may build in or in a closed pocket underground; none of the ${origins} footprints within 4 blocks is one (${counts}).` +
    (sleeps
      ? " Go into such a region and call sleep again; or, outside another owner's region, stand in a roofed hole one block wide and two high with a space two long and two high beside your feet, closed all round by full blocks that do not fall, and call sleep again."
      : " It is day: this answer asks for no shelter, and your respawn point is unchanged. To set it now, go into such a region and call sleep again; else call sleep again at night."),
  /**
   * By day, no bed carried, the nearest free bed out of reach: facts only (it is day, nothing is used, where the bed is, how far
   * and how high or low), the respawn point unchanged, what the call does at night and by day beside that bed (a bed sleep
   * placed outside a region is taken back, not made the respawn point); the walk stays the model's choice.
   */
  farBedByDay: (position: Position3, distance: number, below: number) =>
    `[BED_OUT_OF_REACH_BY_DAY] It is day, so no one sleeps; you carry no bed and none is within reach. The nearest free bed stands at ${position.x},${position.y},${position.z}, ${distance.toFixed(1)} blocks away and ${
      below === 0 ? "at your height" : `${Math.abs(below)} ${Math.abs(below) === 1 ? "block" : "blocks"} ${below > 0 ? "below" : "above"} you`
    }. Your respawn point is unchanged. At night, or in a thunderstorm, this call walks to the nearest free bed itself. By day, go there and call sleep again: it then sets that bed as your respawn point, or takes it back if sleep itself placed it outside a protected region.`,
  /** Said after `noSafeZone` when the free bed in a safe zone that was walked to instead could not be reached. */
  shelteredBedUnreached: (position: Position3) =>
    ` The free bed at ${position.x},${position.y},${position.z} in a protected region could not be reached.`,
  unreachable: (position: Position3, cause: string, distance: number) =>
    `[BED_UNREACHABLE] Could not navigate to bed at ${position.x},${position.y},${position.z}: ${cause}; the bed is ${distance.toFixed(1)} blocks away at y ${position.y}; check the route and call sleep again when the bed is reachable.`,
  daytimeRespawnSet: (timeOfDay: number) =>
    `Respawn point set at the bed, but daytime prevents sleeping (time is ${timeOfDay}).`,
  /** A repeated day use: the server sends `set_spawn` only when the spawn changes, so the bed being the respawn already is the answer. */
  respawnAlready: (timeOfDay: number) =>
    `Your respawn point is already this bed (time is ${timeOfDay}); you can sleep in it at night.`,
  respawnRejected: (reason: string) => `[BED_RESPAWN_REJECTED] ${reason}`,
  sleepRejected: (reason: string) => `[BED_SLEEP_REJECTED] ${reason}`,
  sleepRejectedObservation: (reason: string) => `Could not enter bed: ${reason}`,
  hostilesNearby: (hostiles: readonly { name: string; distance: number }[]) =>
    `[BED_HOSTILES_NEARBY] Minecraft will not allow sleep while these hostile mobs are near the bed: ${hostiles
      .map((hostile) => `${hostile.name} (${hostile.distance.toFixed(2)} blocks)`)
      .join(", ")}.`,
  sleptMorning: "Slept through the night and woke up in the morning.",
  /** Said last when `closePocketRoof`'s block landed: what the inventory lost, and where it is. */
  roofClosed: (item: string, position: Position3) =>
    `Before the night, 1 ${item} from your inventory was placed at ${position.x},${position.y},${position.z} to close the roof over your pocket bed.`,
  /** A bed used outside the bed window (by day, a thunderstorm or a late answer past 23459): the weather is named only when it is seen, the bed only when she is in it. */
  inBedByDay: (state: { thunder: boolean; inBed: boolean; timeOfDay: number }) =>
    `Bed used by day (time of day ${state.timeOfDay}${state.thunder ? ", thunderstorm" : ""}): ${state.inBed ? "in bed" : "out of bed"}. Your respawn point is set.`,
  /** Out of bed with the night still on: facts only, what to do next is the model's choice. */
  wokeAtNight: (timeOfDay: number) =>
    `[BED_WOKE_AT_NIGHT] You are out of bed and it is still night (time of day ${timeOfDay}). Your respawn point is set.`,
  /** Still in bed when the wait ended: `why` is one of `stillInBedWhy`. */
  stillInBed: (ticks: number, timeOfDay: number, why: string) =>
    `[BED_NIGHT_NOT_OVER] Still in bed after ${ticks} server ticks (time of day ${timeOfDay}): ${why}.`,
  stillInBedWhy: {
    nightContinues: "the night did not end",
    clockStopped: "the server clock stopped",
    dayCameNoWake: "the day came but the server did not wake you",
  },
  noBedInInventory: (bedName: string, position: Position3) =>
    `No bed remains in inventory; the ${bedName} at ${position.x},${position.y},${position.z} stays where it is.`,
  /** The answer of a take-back, after a morning or by day: what it did with the bed (`bedTakeBack`), in facts only. */
  takeBack: {
    /** Said first by a day call that met an own bed outside every safe zone (spec 2026-12-07-l4b-shelter-bed D3). */
    dayTakeBack: "By day, a bed you placed outside every safe zone is not used but taken back where possible.",
    /** Said last by a day take-back that left the bed standing for want of a slot or a dig. */
    dayRetry: "To take it back, stand beside it with a free inventory slot and call sleep again by day.",
    taken: (bedName: string, position: Position3) =>
      `Bed taken back: the ${bedName} from ${position.x},${position.y},${position.z} is in your inventory again, so that place is no longer your respawn point.`,
    keptRegion: (bedName: string, position: Position3, region: string) =>
      `The ${bedName} at ${position.x},${position.y},${position.z} stays: it is inside ${region}.`,
    keptOccupied: (bedName: string, position: Position3, player: string) =>
      `The ${bedName} at ${position.x},${position.y},${position.z} stays: ${player} is sleeping in it.`,
    /** `isRespawn`: a day take-back may meet a bed that was never slept in, so is no respawn point. */
    keptNoRoom: (bedName: string, position: Position3, isRespawn = true) =>
      `The ${bedName} at ${position.x},${position.y},${position.z} stays: no free inventory slot to carry it${isRespawn ? "; it is still your respawn point" : ""}.`,
    gone: (bedName: string, position: Position3) =>
      `The ${bedName} you placed at ${position.x},${position.y},${position.z} is no longer there.`,
    failed: (bedName: string, position: Position3, cause: string) =>
      `[BED_NOT_TAKEN_BACK] The ${bedName} at ${position.x},${position.y},${position.z} could not be taken back (${cause}); it stays.`,
    /** The bed was seen broken but never reached the inventory, so "it stays" would be false. */
    failedBroken: (bedName: string, position: Position3, cause: string) =>
      `[BED_NOT_TAKEN_BACK] The ${bedName} at ${position.x},${position.y},${position.z} was broken but is not in your inventory (${cause}); that place is no longer your respawn point. The dropped bed may still lie at that place.`,
  },
} as const;

export type SleepInput = z.input<typeof sleepInputSchema>;
export type SleepRequest = Record<string, never>;
export type SleepOutput = ActionOutput<typeof SLEEP, SleepResult>;

export function parseSleepRequest(raw: unknown): SleepRequest {
  sleepInputSchema.parse(raw ?? {});
  return {};
}
