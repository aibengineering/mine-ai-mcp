/**
 * The shape of `src/world/data/combat-data/<version>.json`: what the Mine Labs combat-data checks measured on the real
 * server (`tests/minecraft/contract/checks/combat-data-*.ts`) plus the jar's damage types, written by
 * `combat-data-write.ts` and served by `combat-data.ts`.
 */

/** One mob species as the server reports it; a field is null when the server has no such attribute or the value differs between two copies (listed in `varies`). */
export interface MeasuredMob {
  readonly maxHealth: number | null;
  readonly attackDamage: number | null;
  readonly armor: number | null;
  readonly armorToughness: number | null;
  readonly movementSpeed: number | null;
  readonly followRange: number | null;
  /** The self-explosion data (`ExplosionRadius`, `Fuse`); null when the species has none. */
  readonly explosion: { readonly radius: number; readonly fuseTicks: number } | null;
  /** The ranged explosion strength (`ExplosionPower`); null when the species has none. */
  readonly rangedExplosionPower: number | null;
}

export interface MeasuredItemAttack {
  readonly attackDamage: number;
  readonly attackSpeed: number;
}

export interface MeasuredArmour {
  readonly slot: "head" | "torso" | "legs" | "feet";
  readonly armor: number;
  readonly toughness: number;
}

/** What one combat-data check logs on its `MEASURED` line: the mob check gives the first three fields, the item check the last two. */
export interface MeasuredPart {
  readonly armour?: Readonly<Record<string, MeasuredArmour>>;
  readonly mobs?: Readonly<Record<string, MeasuredMob>>;
  readonly varies?: Readonly<Record<string, readonly string[]>>;
  readonly skipped?: readonly string[];
  readonly bareHand?: MeasuredItemAttack;
  readonly items?: Readonly<Record<string, MeasuredItemAttack>>;
}

export interface CombatDataFile {
  readonly armour?: Readonly<Record<string, MeasuredArmour>>;
  /** The version of the server that was measured. */
  readonly version: string;
  readonly bareHand: MeasuredItemAttack;
  readonly mobs: Readonly<Record<string, MeasuredMob>>;
  /** Only the items whose attack differs from the bare hand. */
  readonly items: Readonly<Record<string, MeasuredItemAttack>>;
  readonly damageTypes: Readonly<Record<string, { readonly scaling: string }>>;
  /** Species with a field that differed between two summoned copies (random size, genes): the field is null in `mobs`. */
  readonly varies: Readonly<Record<string, readonly string[]>>;
  /** Registry entities the measurement could not read (not living, or a boss the box could not hold). */
  readonly skipped: readonly string[];
}

type CombatDataFileInput = Omit<CombatDataFile, "armour"> & {
  readonly armour?: Readonly<Record<string, Omit<MeasuredArmour, "slot"> & { readonly slot: string }>>;
};

/** Check JSON's widened armour slots before exposing the shipped file as typed combat data. */
export function readCombatDataFile(file: CombatDataFileInput): CombatDataFile {
  const { armour, ...rest } = file;
  if (armour === undefined) return rest;
  const checked: Record<string, MeasuredArmour> = {};
  for (const [item, piece] of Object.entries(armour)) {
    const { slot } = piece;
    if (slot !== "head" && slot !== "torso" && slot !== "legs" && slot !== "feet") {
      throw new Error(`combat data ${file.version}: armour ${item} has invalid slot ${JSON.stringify(slot)}; expected head, torso, legs or feet`);
    }
    checked[item] = { ...piece, slot };
  }
  return { ...rest, armour: checked };
}
