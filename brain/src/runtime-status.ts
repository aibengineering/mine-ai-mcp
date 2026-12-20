// The `view_status` slice the brain reasons about (BotSnapshot) and the parse that makes it from one reply.
import type { CarriedStack } from "./carried-stack.ts";
import type { CombatStanceView } from "./combat-stances.ts";
import type { LastDeath } from "./last-death.ts";
import type { NearbyPlayer, Position } from "./runtime-client.ts";
import { viewStatusSchema } from "./status-schema.ts";
import { snapshotOf, type BotPolicy, type CarriedFood, type NearbyMob, type RawFoodRule, type ToolUpgradeSnapshot } from "./status-snapshot.ts";

/** The slice of `view_status` the brain reasons about. */
export interface BotSnapshot extends ToolUpgradeSnapshot {
  readonly position: Position;
  /** The dimension she is in, as `view_status` names it (`overworld` or `minecraft:overworld`, `the_nether`...). */
  readonly dimension: string;
  readonly health: number;
  readonly food: number;
  readonly saturation?: number;
  readonly armourPoints?: number | null;
  readonly armourToughness?: number | null;
  readonly burn?: { readonly ticks: number; readonly hp: number } | null;
  readonly armour?: {
    readonly worn: readonly { readonly slot: string; readonly item: string | null }[];
    readonly carried: readonly { readonly item: string; readonly count: number; readonly slot?: string }[];
  };
  /** With no armour worn: the first armour piece an empty slot could make and what it lacks; unset when none, or from an older runtime. */
  readonly armourNext?: readonly { readonly slot: "head" | "torso" | "legs" | "feet"; readonly item: string; readonly table: boolean; readonly missing: readonly { readonly item: string; readonly count: number }[]; readonly smelt?: readonly { readonly item: string; readonly count: number }[] }[];
  readonly gearBetter?: readonly { readonly slot: "hand" | "off-hand" | "head" | "torso" | "legs" | "feet"; readonly item: string; readonly sourceSlot: number | null }[];
  readonly gearCraftable?: readonly { readonly slot: "hand" | "off-hand" | "head" | "torso" | "legs" | "feet"; readonly item: string; readonly table: boolean }[];
  readonly light?: { readonly sky: number | null; readonly block: number | null; readonly openSkyAbove: number | null };
  readonly combat?: { readonly melee: string | null; readonly bow: string | null; readonly arrows: number; readonly shield: string | null; readonly exposure?: number; readonly rangedItems?: { readonly bow: string | null; readonly arrow: string | null } };
  readonly respawn?: { readonly kind: "bed" | "world_spawn" | "last_wake"; readonly position: Position; readonly distance: number | null } | null;
  readonly bedItem?: string | null;
  /** First registry chest craftable without consuming a chest; unset from an older runtime. */
  readonly chestItem?: string | null;
  /** The server difficulty (`peaceful`...); `unknown` or unset when the runtime did not say. */
  readonly difficulty?: string;
  readonly inventory: readonly CarriedStack[];
  /** Carried foods, most filling first; empty when it carries none. */
  readonly foods: readonly CarriedFood[];
  /** The raw-food rule in force; unset from an older runtime. */
  readonly rawFood?: RawFoodRule;
  /** Loaded mob species, nearest first. */
  readonly mobs: readonly NearbyMob[];
  readonly players: readonly NearbyPlayer[];
  /** The survival policy's revision and the setting the brain manages; null when the runtime did not report it. */
  readonly policy: BotPolicy | null;
  /** The chosen combat stance, brain-enriched (never an MCP field): the brain sets it, MCP never invents its name. */
  readonly combatStance?: CombatStanceView;
  readonly coverExit?: { readonly at: Position; readonly plannedAt: string; readonly reached: boolean } | null;
  /** The overworld's day or night (null elsewhere) and minutes until it changes; unset when the runtime did not say. */
  readonly clock?: {
    readonly phase: "day" | "night" | null;
    readonly minutesUntilChange: number | null;
    /** Game time of day in ticks (0-24000); unset when an older runtime does not send it. */
    readonly timeOfDay?: number;
    readonly sleeping?: boolean;
    /** True only while the bot's own bed take-back runs; unset otherwise and when an older runtime does not send it. */
    readonly takingBackBed?: boolean;
  };
  /** The vehicle she rides (a boat, a minecart...); null when on foot; unset when an older runtime does not send it. */
  readonly vehicle?: { readonly name: string } | null;
  /** Whether she stands on the ground, in water or in lava; unset when the runtime does not report both onGround and inWater. */
  readonly footing?: { readonly onGround: boolean; readonly inWater: boolean; readonly inLava: boolean | null };
  /** Her best carried tool and armour per class, worn or not (`view_status` tools; item null: none). */
  readonly gear?: {
    readonly tools: readonly { readonly class: string; readonly item: string | null }[];
    readonly armour: readonly { readonly class: string; readonly item: string | null }[];
  };
  /** Null: never died; unset: an older runtime sends none. */
  readonly lastDeath?: LastDeath | null;
  readonly recentDeaths?: readonly LastDeath[];
  /** The players she marked to fight (sorted); unset: none. */
  readonly foes?: readonly string[];
}

/** The snapshot one `view_status` reply stands for: the runtime's schema first, then the copy into BotSnapshot. */
export function parseStatus(reply: unknown): BotSnapshot {
  return snapshotOf(viewStatusSchema.parse(reply));
}
