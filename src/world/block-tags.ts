/**
 * The game's block tags (`logs`, `mineable/pickaxe`, `crops`...): each supported version's tags, generated from its
 * server jar by `block-tags-extract.ts` (see `data/block-tags/`). A tag is the game's own grouping of blocks, so a
 * question such as "is this a log" is answered for every wood, nether stems included, without a list of names.
 */
import tags_1_19_4 from "./data/block-tags/1.19.4.json" with { type: "json" };
import tags_1_20_1 from "./data/block-tags/1.20.1.json" with { type: "json" };
import tags_1_20_4 from "./data/block-tags/1.20.4.json" with { type: "json" };
import tags_1_20_6 from "./data/block-tags/1.20.6.json" with { type: "json" };
import tags_1_21_1 from "./data/block-tags/1.21.1.json" with { type: "json" };
import tags_1_21_4 from "./data/block-tags/1.21.4.json" with { type: "json" };
import { nearestShipped } from "./shipped-data.js";
import { tagLookup, type TagsData } from "./tag-index.js";

/** Shipped data files, by version. Add a file with `block-tags-extract.ts`, then list it here. */
const SHIPPED: readonly TagsData[] = [tags_1_19_4, tags_1_20_1, tags_1_20_4, tags_1_20_6, tags_1_21_1, tags_1_21_4];

const lookup = tagLookup(SHIPPED);

/** Every tag `block` belongs to in `version` (its own data, else the nearest older shipped one), sorted; none when unknown. */
export function tagsOf(block: string, version: string): readonly string[] {
  return lookup(block, version);
}

/** Every block tag `version` has (its own data, else the nearest shipped one), sorted; none when no data is shipped. */
export function tagNamesOf(version: string): readonly string[] {
  return Object.keys(nearestShipped(version, SHIPPED)?.tags ?? {}).sort();
}

/** Each tag's blocks across every shipped version, built on first use of that tag. */
const blocksByTag = new Map<string, ReadonlySet<string>>();

/**
 * Whether `block` is in `tag` of any shipped version. Used where the version is not known (`observeMineflayerBlock` has
 * none): a block a version's tags lack but a newer one lists is in the union, as the name suffix it replaces would
 * have matched it (spec D2 of 2026-11-28-block-classes-from-game-data).
 */
export function inAnyVersionTag(block: string, tag: string): boolean {
  let blocks = blocksByTag.get(tag);
  if (blocks === undefined) {
    blocks = new Set(SHIPPED.flatMap((data) => data.tags[tag] ?? []));
    blocksByTag.set(tag, blocks);
  }
  return blocks.has(block);
}
