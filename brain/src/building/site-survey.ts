// The home hint's site survey: the best house sites among the chunks a bot has seen, read from its own bot data, no walk.
import { homeSitesSql } from "../bot-data-sql.ts";
import { describeWay } from "../gathering/fetch-farther.ts";
import { monotonicNow } from "../monotonic-clock.ts";
import type { BotRuntime, BotSnapshot, Position, ProtectedArea } from "../runtime-client.ts";
import { overlapsOf } from "../skills/protected-areas.ts";
import { siteBox } from "./house-site.ts";
import { planTemplate, siteAt } from "./plan.ts";
import type { Style } from "./styles.ts";
import { classicTemplate } from "./templates.ts";

/** How far from the bot a known site may lie, in blocks (the survey's radius, O3). */
export const SURVEY_RADIUS = 256;

/** The survey is read at most once per this many milliseconds of monotonic time while the home hint fires. */
export const SURVEY_CACHE_MS = 60_000;

/** A bot that has moved this many blocks (horizontally) since its last read reads the bot data again: one chunk. */
export const SURVEY_MOVE_BLOCKS = 16;

/** Rows read from the bot data before the ones whose house box overlaps a protected area are dropped. */
const SITE_ROWS = 64;

/** A known chunk's site: its door (the house's north-facing door at the ground's height) and what its window showed. */
export interface HomeSite {
  readonly door: Position;
  /** Max minus min of the dry columns' ground: 0 is flat. */
  readonly spread: number;
  /** Of the 100 window columns, the ones with water above their ground. */
  readonly wet: number;
  /** Of the 100 window columns, the ones with a tree part above their ground. */
  readonly trees: number;
}

/**
 * The best sites within {@link SURVEY_RADIUS} blocks, best first, at most `limit`: a site whose house box (the one `build`
 * plans for a door facing north) overlaps a protected area is dropped. Reads the bot data only, no block and no walk.
 */
export async function homeSites(runtime: BotRuntime, snapshot: BotSnapshot, areas: readonly ProtectedArea[], style: Style, limit = 3): Promise<HomeSite[]> {
  const sql = homeSitesSql(snapshot.position, SURVEY_RADIUS, snapshot.dimension, SITE_ROWS);
  if (sql === null) return [];
  const sites: HomeSite[] = [];
  // The style's small house; a style that ships none has no box to test, so no site is dropped for a claim.
  const template = classicTemplate(style.id, "small");
  for (const row of await runtime.queryBotData(sql)) {
    const site = siteFromRow(row);
    if (site === null) continue;
    if (template !== undefined && overlapsOf(areas, siteBox(planTemplate(template, siteAt(site.door, null)))).length > 0) continue;
    sites.push(site);
    if (sites.length === limit) break;
  }
  return sites;
}

/** A row of `homeSitesSql` as a site; null for a row of another shape (a reply the survey does not know). */
function siteFromRow(row: readonly (string | number | null)[]): HomeSite | null {
  if (row.length !== 6 || !row.every((cell) => typeof cell === "number" && Number.isFinite(cell))) return null;
  const [chunkX, chunkZ, groundY, spread, wet, trees] = row as number[];
  const door = { x: chunkX! * 16 + 8, y: groundY!, z: chunkZ! * 16 + 5 };
  return { door, spread: spread!, wet: wet!, trees: trees! };
}

/**
 * The home hint's sites clause (spec D6): `; best known sites: 37 blocks north-east at 120 70 -44 (flat within 1, dry, 3 of
 * 100 columns under trees); ...`; empty when there are none.
 */
export function sitesClause(sites: readonly HomeSite[], from: Position): string {
  if (sites.length === 0) return "";
  const parts = sites.map((site) => `${describeWay(from, site.door)} at ${site.door.x} ${site.door.y} ${site.door.z} (flat within ${site.spread}, ${site.wet === 0 ? "dry" : `water in ${site.wet} of 100 columns`}, ${site.trees} of 100 columns under trees)`);
  return `; best known sites: ${parts.join("; ")}`;
}

/**
 * One bot's survey reads, kept for {@link SURVEY_CACHE_MS} while the bot stays in its dimension and within
 * {@link SURVEY_MOVE_BLOCKS} of the place it was read from. A failed read gives no sites and is logged once per streak of
 * failures; the next read after a success is logged again if it fails.
 */
export class HomeSurvey {
  private cached: { readonly at: number; readonly dimension: string; readonly from: Position; readonly sites: readonly HomeSite[] } | null = null;
  private failing = false;

  constructor(private readonly log: (line: string) => void) {}

  async sites(runtime: BotRuntime, snapshot: BotSnapshot, style: Style): Promise<readonly HomeSite[]> {
    const now = monotonicNow();
    const kept = this.cached;
    if (kept !== null && now - kept.at < SURVEY_CACHE_MS && kept.dimension === snapshot.dimension
      && Math.hypot(snapshot.position.x - kept.from.x, snapshot.position.z - kept.from.z) < SURVEY_MOVE_BLOCKS) return kept.sites;
    let sites: readonly HomeSite[];
    try {
      sites = await homeSites(runtime, snapshot, await runtime.protectedRegions(), style);
      this.failing = false;
    } catch (error) {
      if (!this.failing) this.log(`could not read the known house sites, so the home hint names none: ${String(error)}`);
      this.failing = true;
      sites = [];
    }
    this.cached = { at: now, dimension: snapshot.dimension, from: snapshot.position, sites };
    return sites;
  }
}
