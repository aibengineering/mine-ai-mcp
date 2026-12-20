// The BotSnapshot of one `view_status` reply: the facts of this moment every skill reads (`McpBotRuntime.status()`).
import type { z } from "zod";
import { parseLastDeath, parseRecentDeaths } from "./last-death.ts";
import type { BotSnapshot, Position } from "./runtime-client.ts";
import type { viewStatusSchema } from "./status-schema.ts";
import type { MobKind } from "#src/actions/view-status/contract.js";

/** A carried food kind and what one restores (game data). */
export interface CarriedFood {
  readonly name: string;
  readonly count: number;
  readonly points: number;
  readonly saturation: number;
  /** The cooked form smelting gives and its hunger points; null for food not worth cooking; unset from an older runtime. */
  readonly cooksInto?: { readonly name: string; readonly points: number } | null;
}

/** How many carried kinds that cook into something the prompt names; the rest count as "and N more". */
export const RAW_FOOD_KINDS_SHOWN = 2;

/** The most valuable cookable kinds and how many more are carried. */
export function cookableFoods(foods: readonly CarriedFood[], limit = RAW_FOOD_KINDS_SHOWN): {
  readonly shown: readonly (CarriedFood & { readonly cooksInto: { readonly name: string; readonly points: number } })[];
  readonly more: number;
} {
  const cookable = foods.filter((entry): entry is CarriedFood & { readonly cooksInto: { readonly name: string; readonly points: number } } => entry.cooksInto != null);
  cookable.sort((a, b) => b.count * b.cooksInto.points - a.count * a.cooksInto.points || a.name.localeCompare(b.name));
  return { shown: cookable.slice(0, limit), more: Math.max(0, cookable.length - limit) };
}

/** The survival policy's raw-food rule: when automatic eating may spend uncooked food (`view_status`). */
export interface RawFoodRule {
  readonly allow: "emergency_only" | "always" | "never";
  readonly hungerAtMost: number;
  readonly healthBelow: number;
  readonly regenerationHunger: number;
}

/** The optional upgrade readout supplied by recent runtimes. */
export interface ToolUpgradeSnapshot {
  readonly toolUpgrade?: { readonly class: string; readonly item: string; readonly next: string; readonly ingredients: readonly string[]; readonly tier: "lags" | "same" | "unknown"; readonly harvestGain: number; readonly ready?: boolean; readonly table?: boolean; readonly missing?: readonly { readonly item: string; readonly count: number }[] } | null;
}

/** The survival policy's revision and the setting the brain manages. */
export interface BotPolicy {
  readonly revision: string;
  readonly digStraightDown: boolean;
  readonly scaffoldBlocks?: readonly string[];
  readonly reportOpenSky?: boolean;
  /** The effective health at or below which the bot is in danger (the survival policy's `combat.critical_health`). */
  readonly criticalHealth?: number;
  /** The runtime's default combat policy (`defaults.combat`, not the effective one); unset from an older runtime. */
  readonly combatDefaults?: Readonly<Record<string, unknown>>;
  /** The standing combat overrides, `combat.` removed from each path (`terrain.dig` stays dotted); unset from an older runtime. */
  readonly combatSet?: Readonly<Record<string, unknown>>;
  /** Whether a response is in force (`survivalPolicy.response !== null`); unset from an older runtime. */
  readonly responding?: boolean;
}

/** A loaded mob species and its nearest observed position. */
export interface NearbyMob {
  readonly name: string;
  /** The game's mob category (animal, hostile, ...); unset from an older runtime. */
  readonly kind?: MobKind;
  readonly hostile: boolean;
  readonly count: number;
  readonly distance: number;
  readonly position?: Position;
}

/** The runtime lists a species once per age group: one entry per species, counts added, the nearest distance kept. */
function mobSpecies(groups: readonly { name: string; kind?: MobKind | undefined; hostile: boolean; count: number; nearest: { distance: number; position?: Position | undefined } }[]): NearbyMob[] {
  const species = new Map<string, NearbyMob>();
  for (const group of groups) {
    const seen = species.get(group.name);
    const nearest = { distance: group.nearest.distance, ...(group.nearest.position === undefined ? {} : { position: group.nearest.position }) };
    const kind = group.kind === undefined ? {} : { kind: group.kind };
    species.set(group.name, seen === undefined
      ? { name: group.name, ...kind, hostile: group.hostile, count: group.count, ...nearest }
      : { ...seen, count: seen.count + group.count, ...(group.nearest.distance < seen.distance ? nearest : {}) });
  }
  return [...species.values()].sort((a, b) => a.distance - b.distance);
}

/** The snapshot a parsed `view_status` reply stands for; an optional field an older runtime does not send stays unset. */
export function snapshotOf(data: z.infer<typeof viewStatusSchema>): BotSnapshot {
  const { situation } = data.result;
  const { x, y, z, onGround, inWater, inLava } = situation.position;
  return {
    position: { x, y, z },
    ...(onGround === undefined || inWater === undefined ? {} : { footing: { onGround, inWater, inLava: inLava ?? null } }),
    ...(situation.vehicle === undefined ? {} : { vehicle: situation.vehicle === null ? null : { name: situation.vehicle.name } }),
    dimension: situation.dimension,
    health: situation.vitals.health,
    food: situation.vitals.food,
    ...(situation.vitals.saturation === undefined ? {} : { saturation: situation.vitals.saturation }),
    ...(situation.vitals.armour === undefined ? {} : { armourPoints: situation.vitals.armour }),
    ...(situation.vitals.armourToughness === undefined ? {} : { armourToughness: situation.vitals.armourToughness }),
    ...(situation.vitals.burn === undefined ? {} : { burn: situation.vitals.burn }),
    ...(situation.armourWorn == null || situation.armourCarried == null ? {} : { armour: { worn: situation.armourWorn, carried: situation.armourCarried } }),
    ...(situation.gearBetter === undefined ? {} : { gearBetter: situation.gearBetter }),
    ...(situation.armourNext === undefined ? {} : { armourNext: situation.armourNext }),
    ...(situation.gearCraftable === undefined ? {} : { gearCraftable: situation.gearCraftable }),
    ...(situation.toolUpgrade === undefined ? {} : { toolUpgrade: situation.toolUpgrade }),
    ...(situation.light == null ? {} : { light: situation.light }),
    ...(situation.combat == null ? {} : { combat: situation.combat }),
    ...(situation.respawn === undefined ? {} : { respawn: situation.respawn }),
    ...(situation.bedItem === undefined ? {} : { bedItem: situation.bedItem }),
    ...(situation.chestItem === undefined ? {} : { chestItem: situation.chestItem }),
    difficulty: situation.difficulty,
    inventory: situation.inventory.stacks.map(({ name, count, durability, families }) => ({ name, count, durability, families })),
    foods: situation.inventory.foods,
    ...(situation.inventory.rawFood === undefined ? {} : { rawFood: situation.inventory.rawFood }),
    mobs: mobSpecies(situation.nearby.mobs),
    players: situation.nearby.players,
    ...(situation.foes === undefined ? {} : { foes: situation.foes }),
    ...(situation.clock === undefined ? {} : { clock: situation.clock }),
    ...(situation.navigation?.coverExit === undefined ? {} : { coverExit: situation.navigation.coverExit }),
    ...(situation.tools === undefined ? {} : { gear: situation.tools }),
    ...(situation.lastDeath === undefined ? {} : { lastDeath: parseLastDeath(situation.lastDeath, situation.observedAt) }),
    ...(situation.recentDeaths === undefined ? {} : { recentDeaths: parseRecentDeaths(situation.recentDeaths, situation.observedAt) }),
    policy: data.survivalPolicy === undefined
      ? null
      : {
        revision: data.survivalPolicy.revision,
        digStraightDown: data.survivalPolicy.effective.navigation.dig_straight_down,
        scaffoldBlocks: data.survivalPolicy.effective.navigation.scaffold_blocks,
        ...(data.survivalPolicy.effective.navigation.report_open_sky === undefined ? {} : { reportOpenSky: data.survivalPolicy.effective.navigation.report_open_sky }),
        ...(data.survivalPolicy.effective.combat?.critical_health === undefined ? {} : { criticalHealth: data.survivalPolicy.effective.combat.critical_health }),
        ...combatPolicyFields(data.survivalPolicy),
      },
  };
}

/** The combat part of the policy the brain reads: defaults, standing overrides and the response; each unset when the runtime did not send it. */
function combatPolicyFields(policy: NonNullable<z.infer<typeof viewStatusSchema>["survivalPolicy"]>): {
  combatDefaults?: Record<string, unknown>;
  combatSet?: Record<string, unknown>;
  responding?: boolean;
} {
  const { defaults, overrides, response } = policy;
  return {
    ...(defaults?.combat === undefined ? {} : { combatDefaults: defaults.combat }),
    ...(overrides === undefined ? {} : { combatSet: standingCombatOverrides(overrides) }),
    ...(response === undefined ? {} : { responding: response !== null }),
  };
}

/** The `combat.*` overrides whose lifetime is standing, keyed by the path without `combat.` (`terrain.dig` stays dotted). */
function standingCombatOverrides(overrides: readonly { readonly path: string; readonly value: unknown; readonly lifetime: { readonly kind: string } }[]): Record<string, unknown> {
  return Object.fromEntries(
    overrides
      .filter((override) => override.lifetime.kind === "standing" && override.path.startsWith("combat."))
      .map((override) => [override.path.slice("combat.".length), override.value]),
  );
}
