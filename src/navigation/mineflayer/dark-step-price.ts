/**
 * The dark price of a walk (plan 2026-12-11-l5-death-trips-a2 Task 2; owner 2026-12-12: "if light is 0 then the path is costlier, like twice ...
 * in the overworld in night all 0 light blocks should be double cost too. That way a lit area/path would be prioritized at night").
 *
 * A search asks `createDarkStepPrice(bot)` once, at its start, for its price: which cells cost one more ordinary sprinted block
 * (`HORIZONTAL_TICKS_PER_BLOCK`, so such a block costs exactly twice) and the scale of the goal estimate. The hour and the dimension are read
 * then, never per cell; a route being walked when dusk comes keeps its plan, and the next search it runs reads the new hour.
 *
 * - Overworld only: elsewhere nothing is priced.
 * - By day a cell is dark when the client holds sky light 0 and block light 0 for it (sky is read first; a lit sky settles the cell).
 * - At night (`dayPhase`, the window sleep and `view_status` use) a cell is dark when its block light is 0, whatever its sky light:
 *   sky light is what the server sends and does not fall at night, so the open ground reads 15 in the dark. Only the block layer is read.
 * - A layer the client holds no data for reads null (`world/light.ts`) and adds nothing; a torch-lit cell costs the normal price at every hour.
 * - The goal estimate's scale (`heuristicScale`, the search's ordering): 2 at a dark start; `CAREFUL_SCALE` (1.5) when a lit cell lies within
 *   `LIT_SAMPLE_RADIUS` (8) cells in x and z and one level up or down, and `0 < estimate <= CAREFUL_WITHIN_TICKS` (160); 1 at a lit start.
 *   The partial-route progress (`progressScale`) stays at the merged 2 dark, 1 lit, whatever the estimate (plan 2026-12-11-l5-death-trips-a3 Task 2c).
 *
 * Cost per cell is a typed-array lookup (owner 2026-12-12, "make the light read cheap"): each 16 x 16 x 16 section is resolved once per search
 * (its two light arrays, or "no light data", or "the fake's: ask `chunkLightAt`") and keeps one answer per cell for the whole search; the last section
 * used is kept, so a walk through one section looks nothing up. Nothing is built per cell. A column that holds no light sections in either layer (the
 * shared fake's, or a real one whose light has not arrived yet, which `lightAt` reads as 0 and 0) is read through `chunkLightAt`. The price only adds to a
 * step, so no cell becomes cheaper than today.
 */
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { dayPhase } from "../../world/daylight.js";
import { chunkLightAt } from "../../world/light.js";
import { placedLightAt, placedLightsNear, placedLightsOf, type PlacedLight } from "../../world/placed-lights.js";
import { HORIZONTAL_TICKS_PER_BLOCK } from "../goals/index.js";
import type { DarkStepPrice, DarkStepPriceProvider } from "../step-field.js";

/** The owner's factor 2 (2026-12-12; `vision/decisions.md` "A dark cell costs twice"): a dark step costs one ordinary sprinted block again. */
export const DARK_STEP_TICKS = HORIZONTAL_TICKS_PER_BLOCK;

/** The estimate's weight for a search that starts in the dark: its steps cost this much more than the estimate promises (the owner's factor 2). */
const DARK_START_HEURISTIC_SCALE = (HORIZONTAL_TICKS_PER_BLOCK + DARK_STEP_TICKS) / HORIZONTAL_TICKS_PER_BLOCK;

/**
 * The careful weight (plan 2026-12-11-l5-death-trips-a3, measured on `nav-dark-start-bench.ts`): a dark start with a lit cell in reach takes it
 * instead of the merged 2, so the search finds the lit way beside it (the scene `dark-cost-dark-start`: 304 to 320 ticks unlit, 222 to 225 lit).
 * 1.25 finds the best route on every measured row too but costs 1.3 to 2.1 times the milliseconds; 1 spreads 10 to 65 times the nodes on a
 * nothing-lit walk. A tuning of the search's width, not a game fact.
 */
const CAREFUL_SCALE = 1.5;
/** The careful weight is taken only while the goal's estimate is within this many ticks: 40 blocks at 4 ticks. Walks past it keep the merged 2
 * (a 60-block walk takes 41.7 ms median at 1.5, 80 blocks 67 ms: over the bound of 50 ms). */
const CAREFUL_WITHIN_TICKS = 160;
/** The sample's reach: a lit cell this many cells away in x and z, and one cell up or down, sets the careful weight (a lit way beyond it is not seen). */
const LIT_SAMPLE_RADIUS = 8;

/** A column's light sections; the library ships no typings. A section is null where the server sent none. */
type LightColumn = {
  readonly skyLightSections?: readonly unknown[];
  readonly blockLightSections?: readonly unknown[];
};
interface LightSection { get(index: number): number }

/** What a section holds of one layer: no data (null: adds nothing), all zero (the layer sends nothing), or its nibbles. */
const NO_DATA = 0;
const ALL_ZERO = 1;
const NIBBLES = 2;
type LayerMode = typeof NO_DATA | typeof ALL_ZERO | typeof NIBBLES;

/** One 16 x 16 x 16 section as this search reads it, with the answers already given (`UNKNOWN`, `NORMAL`, `DARK`, `LIT`). */
interface SectionLight {
  readonly chunkX: number;
  readonly chunkZ: number;
  /** The section's index from the world's floor (the light arrays hold one more below it). */
  readonly level: number;
  /** The fake's column holds no light sections: each cell is asked of `chunkLightAt`. */
  readonly fallback: boolean;
  readonly skyMode: LayerMode;
  readonly sky: LightSection | null;
  readonly blockMode: LayerMode;
  readonly block: LightSection | null;
  readonly answers: Int8Array;
  /** The placed lights (`placed-lights.ts`) that reach a cell of this section, from the list the search began with; empty for most sections. */
  readonly placed: readonly PlacedLight[];
}

const SECTION_CELLS = 4096;
/** 16 x 16 chunks and 4 levels, one slot each: the window a search over a few hundred blocks moves in never collides. */
const RECENT_SLOTS = 1024;
const UNKNOWN = 0;
/** A cell with no light the price counts: a cell the client holds no data for is NORMAL too (no behaviour difference from a dark-free one). */
const NORMAL = 1;
const DARK = 2;
/** A cell the client holds light for (a sky or block level above 0, or a placed light reaching it): the careful scale's sample looks for it. */
const LIT = 3;
/** A layer's value where the client holds no data: neither dark (`=== 0`) nor lit (`> 0`). */
const NO_VALUE = Number.NaN;
/** The levels the sample reads, the start's own first, so a lit cell beside the start ends it early. */
const SAMPLE_LEVELS = [0, -1, 1] as const;

/** Whether a layer's sections are all absent: the library answers 0 for it, and the server sends no section for an all-zero layer. */
function layerSections(column: LightColumn, layer: "sky" | "block"): readonly unknown[] | null {
  const sections = layer === "sky" ? column.skyLightSections : column.blockLightSections;
  return Array.isArray(sections) && !sections.every((section) => section === null) ? sections : null;
}

/** The section at `level` (blocks' index from the world's floor) of the column, as the light arrays index it: one above. */
function readSection(column: LightColumn | null | undefined, chunkX: number, chunkZ: number, level: number, placed: readonly PlacedLight[]): SectionLight {
  const answers = new Int8Array(SECTION_CELLS);
  const where = { chunkX, chunkZ, level, answers, placed };
  if (!column) return { ...where, fallback: false, skyMode: NO_DATA, sky: null, blockMode: NO_DATA, block: null };
  const sky = layerSections(column, "sky");
  const block = layerSections(column, "block");
  // A column holding neither layer is the fake's, whose blocks carry the measured values.
  if (sky === null && block === null) return { ...where, fallback: true, skyMode: NO_DATA, sky: null, blockMode: NO_DATA, block: null };
  const layer = (sections: readonly unknown[] | null): [LayerMode, LightSection | null] => {
    if (sections === null) return [ALL_ZERO, null];
    const section = sections[level + 1] as LightSection | null | undefined;
    return section ? [NIBBLES, section] : [NO_DATA, null];
  };
  const [skyMode, skySection] = layer(sky);
  const [blockMode, blockSection] = layer(block);
  return { ...where, fallback: false, skyMode, sky: skySection, blockMode, block: blockSection };
}

/** One search's reader of the client's light: its sections resolved once, the answer to each cell kept (built per search, never shared). */
class SectionLightReader {
  readonly #sections = new Map<number, SectionLight>();
  // A search spreads over some hundreds of sections, so a direct-mapped table in front of the map answers with integer arithmetic and
  // three compares; the map is asked only when a slot holds another section.
  readonly #recent: (SectionLight | undefined)[] = new Array(RECENT_SLOTS);
  constructor(
    private readonly bot: Bot,
    private readonly night: boolean,
    private readonly minY: number,
    private readonly placed: readonly PlacedLight[],
  ) {}

  /** What a step into the cell costs beyond the ordinary: `DARK_STEP_TICKS` in the dark, else 0. */
  readonly costAt = (x: number, y: number, z: number): number => (this.answerAt(x, y, z) === DARK ? DARK_STEP_TICKS : 0);

  /** The cell's answer (`NORMAL`, `DARK` or `LIT`), settled once per search and kept in its section. */
  answerAt(x: number, y: number, z: number): number {
    const section = this.#sectionAt(x, y, z);
    const index = (((y - this.minY) & 15) << 8) | ((z & 15) << 4) | (x & 15);
    let answer = section.answers[index]!;
    if (answer === UNKNOWN) {
      answer = this.#settle(section, index, x, y, z);
      section.answers[index] = answer;
    }
    return answer;
  }

  /**
   * Whether a lit cell lies within the sample's reach of the start: `LIT_SAMPLE_RADIUS` cells in x and z, one level up or down. The sample stops at the
   * first lit cell; every cell it reads is kept, so the search reads none of them again.
   */
  litWithin(x0: number, y0: number, z0: number): boolean {
    for (const dy of SAMPLE_LEVELS) if (this.#litAcrossLevel(x0, y0 + dy, z0)) return true;
    return false;
  }

  /** Whether a lit cell lies on the level `y`, within `LIT_SAMPLE_RADIUS` of `(x0, z0)` in x and z. */
  #litAcrossLevel(x0: number, y: number, z0: number): boolean {
    for (let dx = -LIT_SAMPLE_RADIUS; dx <= LIT_SAMPLE_RADIUS; dx += 1)
      for (let dz = -LIT_SAMPLE_RADIUS; dz <= LIT_SAMPLE_RADIUS; dz += 1)
        if (this.answerAt(x0 + dx, y, z0 + dz) === LIT) return true;
    return false;
  }

  #sectionAt(x: number, y: number, z: number): SectionLight {
    const chunkX = x >> 4;
    const chunkZ = z >> 4;
    const level = (y - this.minY) >> 4;
    const slot = ((chunkX & 15) << 6) | ((chunkZ & 15) << 2) | (level & 3);
    let section = this.#recent[slot];
    if (section !== undefined && section.chunkX === chunkX && section.chunkZ === chunkZ && section.level === level) return section;
    // The three small integers as one exact number: chunks within +-2^21 (the world border), levels within +-32.
    const key = ((chunkX + 2_097_152) * 4_194_304 + (chunkZ + 2_097_152)) * 64 + level + 32;
    section = this.#sections.get(key);
    if (section === undefined) {
      const [x0, y0, z0] = [chunkX * 16, this.minY + level * 16, chunkZ * 16] as const;
      const placed = placedLightsNear(this.placed, [x0, y0, z0], [x0 + 15, y0 + 15, z0 + 15]);
      section = readSection(this.bot.world.getColumn(chunkX, chunkZ) as unknown as LightColumn | null | undefined, chunkX, chunkZ, level, placed);
      this.#sections.set(key, section);
    }
    this.#recent[slot] = section;
    return section;
  }

  /**
   * Settles one cell from the least light that decides it: by day a lit sky is lit and the block layer is not read; the placed list (the search's snapshot,
   * cut once per section to the lights that reach it, empty for most sections) is read last. A layer with no data reads NaN: neither dark nor lit.
   * Dark: the light the cell holds is 0 (sky 0 by day, block 0) and no placed light reaches it; the chunk's light is read through `chunkLightAt` in a column
   * with no light sections (the shared fake's).
   */
  #settle(section: SectionLight, index: number, x: number, y: number, z: number): number {
    let sky = NO_VALUE;
    let block = NO_VALUE;
    if (section.fallback) {
      const light = chunkLightAt(this.bot, new Vec3(x, y, z));
      sky = this.night ? NO_VALUE : (light.sky ?? NO_VALUE);
      block = light.block ?? NO_VALUE;
    } else {
      if (!this.night && section.skyMode !== NO_DATA) {
        sky = section.skyMode === ALL_ZERO ? 0 : section.sky!.get(index);
        if (sky > 0) return LIT;
      }
      block = section.blockMode === NO_DATA ? NO_VALUE : section.blockMode === ALL_ZERO ? 0 : section.block!.get(index);
    }
    const placedLight = section.placed.length === 0 ? 0 : placedLightAt(section.placed, x, y, z);
    if (placedLight > 0 || block > 0 || sky > 0) return LIT;
    return block === 0 && (this.night || sky === 0) && placedLight === 0 ? DARK : NORMAL;
  }
}

/**
 * The price a search starting at `start` pays, or null where nothing is priced; asked once per search. The goal estimate (`estimateTicks`) decides
 * the careful weight: checked after the cheaper tests (a lit start, a goal beyond `CAREFUL_WITHIN_TICKS`, the Nether), so a walk that does not
 * need the sample reads only the start's own column.
 */
export function createDarkStepPrice(bot: Bot): DarkStepPriceProvider {
  return (start, estimateTicks): DarkStepPrice | null => {
    const game = bot.game as typeof bot.game & { minY: number };
    if (game.dimension !== "overworld") return null;
    const night = dayPhase(bot.time.timeOfDay ?? 0) === "night";
    const reader = new SectionLightReader(bot, night, game.minY, placedLightsOf(bot));
    const fingerprint = night ? "dark:night" : "dark:day";
    if (reader.costAt(start.x, start.y, start.z) === 0) return { costAt: reader.costAt, fingerprint, heuristicScale: 1, progressScale: 1 };
    const careful = estimateTicks > 0 && estimateTicks <= CAREFUL_WITHIN_TICKS && reader.litWithin(start.x, start.y, start.z);
    return {
      costAt: reader.costAt,
      fingerprint,
      heuristicScale: careful ? CAREFUL_SCALE : DARK_START_HEURISTIC_SCALE,
      progressScale: DARK_START_HEURISTIC_SCALE,
    };
  };
}
