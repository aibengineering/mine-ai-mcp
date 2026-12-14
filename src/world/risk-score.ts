/** The persona's risk trait, ordered from low to high; shown to the model as a fact in a situation event (spec 2026-11-15-p4-18 D7), never turned into a sentence. */
export const BOLDNESS = ["cautious", "steady", "bold"] as const;
export type Boldness = (typeof BOLDNESS)[number];

export const OVERWORLD_CAVE_DANGER = 1;
// ADR-030 (owner 2026-12-04): the night chance equals the cave chance.
export const NIGHT_FACTOR = 1;
export const CAUTION_CURVE_VERSION = "overworld-v1";

export type CautionDraw = Readonly<{
  curveVersion: typeof CAUTION_CURVE_VERSION;
  danger: number;
  factor: number;
  chance: number;
  draw: number;
  playSafe: boolean;
}>;

const CAUTION_ANCHORS = [
  [0.19, 0, 0, 0],
  [0.24, 0.15, 0.05, 0],
  [0.52, 0.60, 0.30, 0.05],
  [0.84, 0.80, 0.50, 0.20],
  [0.89, 0.90, 0.75, 0.50],
  [1, 0.95, 0.90, 0.85],
] as const;

/** Normalize curve probabilities so a draw at an approved decimal boundary is off (master 392432a1, 2026-11-28). */
const roundChance = (chance: number): number => Math.round(chance * 1e9) / 1e9;

/** Interpolate the gear exposure and place danger into a caution probability. */
export function cautionChance(boldness: Boldness, exposure: number, danger: number = OVERWORLD_CAVE_DANGER): number {
  const safeExposure = Number.isFinite(exposure) ? Math.max(0, exposure) : 1;
  const safeDanger = Number.isFinite(danger) ? Math.max(0, danger) : 1;
  const x = Math.min(1, safeExposure * safeDanger);
  const column = boldnessLevel(boldness);
  const first = CAUTION_ANCHORS[0];
  if (x <= first[0]) return first[column]!;
  for (let i = 1; i < CAUTION_ANCHORS.length; i++) {
    const lower = CAUTION_ANCHORS[i - 1]!;
    const upper = CAUTION_ANCHORS[i]!;
    if (x <= upper[0]) {
      const chance = lower[column]! + (upper[column]! - lower[column]!) * (x - lower[0]) / (upper[0] - lower[0]);
      return roundChance(Math.max(0, Math.min(1, chance)));
    }
  }
  return CAUTION_ANCHORS[CAUTION_ANCHORS.length - 1]![column]!;
}

/** Surface night scales the cave probability without changing gear exposure. */
export const nightCautionChance = (boldness: Boldness, exposure: number): number =>
  roundChance(cautionChance(boldness, exposure) * NIGHT_FACTOR);

/** The ordinal factor used by the night and cave risk calculations. */
export const boldnessLevel = (boldness: Boldness): number => BOLDNESS.indexOf(boldness) + 1;

/** The night risk score for a persona and its current gear exposure. */
export const riskScore = (boldness: Boldness, exposure?: number): number =>
  Math.round(boldnessLevel(boldness) * (1 - (exposure ?? 1)) * 100) / 100;

/** @deprecated Historical cave caution inherited from the rounded night score. */
export const inheritedCaveCaution = (boldness: Boldness, exposure?: number): number =>
  1 - riskScore(boldness, exposure) / BOLDNESS.length;
