import { z } from "zod";
import { BUILD_ROLES, describeMaterials, FACINGS, turnFacing } from "./building/blueprint.ts";
import { wallLine } from "./building/plan.ts";
import { STRUCTURE_IDS, STRUCTURE_NOUNS } from "./building/structures.ts";
import { CLASSIC_SIZES, familiesOf, housesOf, TEMPLATES, type Template } from "./building/templates.ts";
import { FARM_SIZES } from "./farming/plot.ts";
import { CHEST_FETCH_RANGE, FAR_TRIES, FETCH_RANGE } from "./gathering/limits.ts";
import { BUILT_IN_STANCES, type CombatStance } from "./combat-stances.ts";
import { CHEST_REACH, INVENTORY_SLOTS } from "./inventory-room.ts";
import { LEVEL_LIMITS } from "./building/terrain.ts";
import { WALL_FIRST_CLAUSE } from "./work-rules.ts";

const playerName = z.string().regex(/^[A-Za-z0-9_]{1,16}$/u, "a Minecraft username");
const minecraftId = z.string().regex(/^[a-z0-9_]+$/u, "a Minecraft id such as oak_log");
const coordinate = z.number().int().min(-30_000_000).max(30_000_000);
/**
 * The model's override of the keep-off of others' sign claims (spec 2026-11-25-sign-claims D6): absent, they are passed
 * over. Offered only by the refusals that name it, never by a usage line (plan 2026-11-25-sign-claims-a2).
 */
const ignoreClaims = z.boolean().optional();

/** The runtime's `collect_block` limit (src/actions/collect-block/contract.ts `MAX_COLLECT_BLOCKS`). */
const MAX_COLLECT = 32;
/** Blocks one `build` step lists as the materials of a house made of what is carried (the six structural parts). */
export const MAX_LISTED_BLOCKS = 6;
/** Kinds of items one `get_items` step fetches: a house needs six. */
const MAX_GET_ITEMS = 8;
/** Kinds of items one `drop_item` step drops (src/actions/drop-item/contract.ts). */
const MAX_DROP_ITEMS = 12;
/** The kinds a `drop_item` or `store_items` step moves: no `count` means all of that item. */
const movedItems = z.array(z.strictObject({ item: minecraftId, count: z.number().int().min(1).max(2304).optional() })).min(1).max(MAX_DROP_ITEMS);
/** Farming this close to the middle of a farm she knows tends that farm instead of starting a new one. */
export const FARM_RANGE = 8;
/** `set_home` makes the nearest own house within this many blocks the home when none holds the bot (skills/set-home.ts). */
export const SET_HOME_RANGE = 16;
/** A follow_player on her own goal lasts this many minutes unless the step says otherwise (skills/follow.ts). */
export const FOLLOW_OWN_MINUTES = 5;
/** The runtime's limit for a centre and radius (src/actions/protect-region/contract.ts `MAX_REGION_RADIUS`). */
const MAX_AREA_RADIUS = 31;

/**
 * The runtime's `fight_player` `stop_when` ranges (src/actions/fight-player/contract.ts): `target_farther_than` starts
 * above one hit's knockback (a stone-sword hit pushed a player 1.99 blocks, `facts/survival-pvp.md`); health is 0-20 points.
 */
const FIGHT_FARTHER_MIN = 3;
export const FIGHT_FARTHER_MAX = 64;
const FIGHT_SECONDS_MAX = 600;
const stopWhen = z.strictObject({
  target_farther_than: z.number().min(FIGHT_FARTHER_MIN).max(FIGHT_FARTHER_MAX).optional(),
  my_health_at_most: z.number().min(0).max(20).optional(),
  target_health_at_most: z.number().min(0).max(20).optional(),
  hits_landed: z.number().int().min(1).optional(),
  game_seconds: z.number().min(1).max(FIGHT_SECONDS_MAX).optional(),
});

/** The ids of the house templates the brain knows, read from the template files at load: a `build` step may name any of them. */
const TEMPLATE_IDS = [...TEMPLATES.keys()] as [string, ...string[]];

/** The eight compass words the models use (and results say), as headings in degrees clockwise from north. */
export const COMPASS_HEADINGS = {
  north: 0, "north-east": 45, east: 90, "south-east": 135, south: 180, "south-west": 225, west: 270, "north-west": 315,
} as const;
const COMPASS_WORDS = Object.keys(COMPASS_HEADINGS) as [keyof typeof COMPASS_HEADINGS, ...(keyof typeof COMPASS_HEADINGS)[]];
/** The runtime's `explore_frontier` limit (src/actions/explore-frontier/contract.ts `MAX_EXPLORE_CHUNKS`). */
const MAX_EXPLORE_CHUNKS = 8;

/** The build step's refusal when it gives both `own` and `for`: which half fits which order (live stage 1d: both retries kept the wrong one). */
export const OWN_FOR_REFUSAL = `give "own":true when the house is yours (you were asked to build yourself one, or it is for your own goal), or "for":"<player>" when it is for a player who is not the one asking; never both`;

/**
 * The basic functions the models compose (ADR-008, ADR-011): one is chosen at a time, validated here and run in code
 * by `skills.ts`, so whatever anyone writes, the worst outcome is a sequence of these.
 */
export const stepSchema = z.discriminatedUnion("skill", [
  z.strictObject({ skill: z.literal("follow_player"), player: playerName, distance: z.number().int().min(1).max(8).default(3), minutes: z.number().int().min(1).max(15).optional() }),
  z.strictObject({ skill: z.literal("go_to_player"), player: playerName }),
  z.strictObject({ skill: z.literal("go_to"), x: coordinate, y: z.number().int().min(-64).max(320).optional(), z: coordinate }),
  z.strictObject({ skill: z.literal("recover_items") }),
  z.strictObject({
    skill: z.literal("explore"),
    toward: z.enum(COMPASS_WORDS),
    chunks: z.number().int().min(1).max(MAX_EXPLORE_CHUNKS).default(4),
    for: minecraftId.optional(),
  }),
  z.strictObject({ skill: z.literal("collect_block"), block: minecraftId, count: z.number().int().min(1).max(MAX_COLLECT).default(1), caves: z.enum(["avoid", "accept"]).optional(), ignore_claims: ignoreClaims }),
  z.strictObject({ skill: z.literal("give_item"), player: playerName, item: minecraftId, count: z.number().int().min(1).max(64).default(1) }),
  // Several at once (live 2026-10-04: a full inventory took 20 steps of dropping one item each); one item still reads.
  z.strictObject({
    skill: z.literal("drop_item"),
    items: movedItems.optional(),
    item: minecraftId.optional(),
    count: z.number().int().min(1).max(2304).optional(),
  }).refine((step) => (step.items === undefined) !== (step.item === undefined), { message: "drop_item takes items: [{item, count}, ...]" }),
  z.strictObject({ skill: z.literal("store_items"), items: movedItems }),
  z.strictObject({ skill: z.literal("craft_item"), item: minecraftId, count: z.number().int().min(1).max(64).default(1) }),
  z.strictObject({
    skill: z.literal("get_items"),
    items: z.array(z.strictObject({ item: minecraftId, count: z.number().int().min(1).max(256) })).min(1).max(MAX_GET_ITEMS),
    caves: z.enum(["avoid", "accept"]).optional(),
    ignore_claims: ignoreClaims,
  }),
  z.strictObject({ skill: z.literal("eat"), food: minecraftId }),
  z.strictObject({ skill: z.literal("equip"), item: minecraftId.optional(), best: z.literal(true).optional() })
    .refine((step) => (step.item === undefined) !== (step.best === undefined), { message: "equip takes item or best: true" }),
  z.strictObject({ skill: z.literal("sleep") }),
  z.strictObject({ skill: z.literal("dig_shelter"), minutes: z.number().int().min(1).max(15).optional() }),
  z.strictObject({ skill: z.literal("combat_stance"), stance: z.string().trim().min(1).max(40) }),
  z.strictObject({ skill: z.literal("hunt"), mob: minecraftId, drop: minecraftId, count: z.number().int().min(1).max(16).default(1) }),
  z.strictObject({
    skill: z.literal("protect_area"),
    player: playerName.optional(),
    x: coordinate.optional(),
    y: z.number().int().min(-64).max(320).optional(),
    z: coordinate.optional(),
    radius: z.number().int().min(1).max(MAX_AREA_RADIUS).default(8),
    label: z.string().trim().min(1).max(80),
  }),
  z.strictObject({ skill: z.literal("release_area"), area: z.number().int().positive() }),
  z.strictObject({
    skill: z.literal("level_area"),
    x1: coordinate.optional(),
    z1: coordinate.optional(),
    x2: coordinate.optional(),
    z2: coordinate.optional(),
    around: playerName.optional(),
    radius: z.number().int().min(2).max(16).default(5),
    markers: minecraftId.optional(),
    y: z.number().int().min(-64).max(320).optional(),
    fill: minecraftId.optional(),
    ignore_claims: ignoreClaims,
  }),
  z.strictObject({
    skill: z.literal("farm"),
    crop: minecraftId.optional(),
    size: z.literal(FARM_SIZES).default(9),
    x: coordinate.optional(),
    y: z.number().int().min(-64).max(320).optional(),
    z: coordinate.optional(),
    ignore_claims: ignoreClaims,
  }).refine((step) => [step.x, step.y, step.z].every((axis) => axis === undefined) || [step.x, step.y, step.z].every((axis) => axis !== undefined), "give x, y and z together, or none"),
  z.strictObject({
    skill: z.literal("build"),
    structure: z.enum(STRUCTURE_IDS).default("house"),
    /** The house to build, any template of any family. */
    template: z.enum(TEMPLATE_IDS).optional(),
    /** Short for the persona's own classic house of that size; with no template and no size it is the small one (`build` applies it, so a template and a size can be told apart). */
    size: z.enum(CLASSIC_SIZES).optional(),
    x: coordinate.optional(),
    y: z.number().int().min(-64).max(320).optional(),
    z: coordinate.optional(),
    /** The side the structure faces (a house's door looks out of it, a wall's start side), whatever side the player is on; a repeat step carries it. */
    facing: z.enum(FACINGS).optional(),
    /**
     * Other blocks than the template's for some roles (a full block for each but window, door, accent and railing; a door block for the door; window, accent and railing may be "air"): the house is temporary.
     * Or a list of full blocks: code fills every structural part with them as full blocks (a house from what is carried).
     */
    materials: z.union([z.partialRecord(z.enum(BUILD_ROLES), z.string().min(1)), z.array(z.string().min(1)).min(1).max(MAX_LISTED_BLOCKS)]).optional(),
    /** The house is the bot's own (it was asked to build itself one, or it is for its own goal), not the asker's. */
    own: z.boolean().optional(),
    /** The player the house is for when it is not the one asking (a step a result gives keeps it). */
    for: playerName.optional(),
    ignore_claims: ignoreClaims,
  }).refine((step) => step.template === undefined || step.size === undefined, "give template or size, not both")
    .refine((step) => !(step.own === true && step.for !== undefined), OWN_FOR_REFUSAL)
    .superRefine((step, context) => {
      const template = step.template === undefined ? undefined : TEMPLATES.get(step.template);
      if (template !== undefined && template.structure !== step.structure) context.addIssue({ code: "custom", message: `the template ${template.id} is a ${template.structure}: give "structure":"${template.structure}"` });
      if (step.structure !== "house" && step.template === undefined) context.addIssue({ code: "custom", message: `a ${step.structure} names its template: "template":"<id>"` });
      if (step.structure !== "house" && step.size !== undefined) context.addIssue({ code: "custom", message: `"size" is for a house: give "template"` });
    }),
  z.strictObject({ skill: z.literal("improve_house"), roles: z.array(z.enum(BUILD_ROLES)).min(1).optional() }),
  z.strictObject({ skill: z.literal("abandon_house") }),
  z.strictObject({ skill: z.literal("list_houses"), family: z.string().trim().min(1).max(40) }),
  z.strictObject({ skill: z.literal("wait"), seconds: z.number().int().min(5).max(60), for: playerName }),
  z.strictObject({ skill: z.literal("set_home") }),
  // No spacing key: the grid's spacing is code, from the light of the block placed (owner 2026-12-11, spec 2026-12-11-l6-light-at-home O2).
  z.strictObject({ skill: z.literal("light_zone"), zone: z.enum(["interior", "area"]), block: minecraftId.optional() }),
  z.strictObject({ skill: z.literal("fight_player"), player: playerName, stop_when: stopWhen.optional() }),
  z.strictObject({ skill: z.literal("call_off_fight"), player: playerName }),
]);

export type Step = z.infer<typeof stepSchema>;

const nestedText = { reason: z.string().optional(), summary: z.string().optional() };
/** An end written as the step's skill, its text also under the same end's own key or not; the other end's key refuses it. */
const nestedEnd = z.union([
  z.object({ skill: z.literal("done"), done: z.string().optional(), give_up: z.undefined().optional(), ...nestedText }),
  z.object({ skill: z.literal("give_up"), give_up: z.string().optional(), done: z.undefined().optional(), ...nestedText }),
]);
const keyedEnd = z.union([z.strictObject({ done: z.string() }), z.strictObject({ give_up: z.string() })]);

/**
 * A work reply that ends the objective, read from its "step": "give_up" or "done" written as a skill (live 2026-10-03,
 * twice in a row: the reason, "all nearby oak logs are in protected areas", was lost with the rejected reply), or as the
 * step's own key (live 2026-12-08 s1: 4 calls, 2 failed, all in a hit event's later decision). The text it carries is
 * kept, the thought when it carries none. Null for any other step.
 */
export function endOfWorkReply(step: unknown, thought: string): { kind: "done"; summary: string } | { kind: "give_up"; reason: string } | null {
  const nested = nestedEnd.safeParse(step);
  if (nested.success) {
    const text = nested.data.done ?? nested.data.give_up ?? nested.data.reason ?? nested.data.summary ?? thought;
    return nested.data.skill === "done" ? { kind: "done", summary: text } : { kind: "give_up", reason: text };
  }
  const keyed = keyedEnd.safeParse(step);
  if (!keyed.success) return null;
  return "done" in keyed.data ? { kind: "done", summary: keyed.data.done } : { kind: "give_up", reason: keyed.data.give_up };
}

/**
 * Why a step was refused, in words a model can act on: zod's text, plus, when the skill is known and the step carried
 * fields it does not have, the fields it does accept (read from its own schema, so every skill's list is current).
 */
export function describeStepError(raw: unknown, error: z.ZodError): string {
  const text = z.prettifyError(error);
  const skill = typeof raw === "object" && raw !== null ? (raw as { skill?: unknown }).skill : undefined;
  const extra = error.issues.some((issue) => issue.code === "unrecognized_keys" && issue.path.length === 0);
  const option = extra ? stepSchema.options.find((candidate) => candidate.shape.skill.value === skill) : undefined;
  if (!option) return text;
  const fields = Object.keys(option.shape).filter((name) => name !== "skill").map((name) => `"${name}"`);
  return `${text}\n${String(skill)} takes only: ${fields.length === 0 ? "no fields besides skill" : fields.join(", ")}`;
}
export type SkillName = Step["skill"];

/** What a `drop_item` step drops, whichever form it was written in. */
export function dropEntries(step: Extract<Step, { skill: "drop_item" }>): readonly { readonly item: string; readonly count?: number | undefined }[] {
  return step.items ?? (step.item === undefined ? [] : [{ item: step.item, count: step.count }]);
}

export const SKILL_NAMES = [
  "follow_player", "go_to_player", "go_to", "recover_items", "explore", "collect_block", "give_item", "drop_item", "store_items", "craft_item", "get_items", "eat", "equip", "sleep", "dig_shelter", "combat_stance", "hunt", "protect_area", "release_area", "level_area", "build", "improve_house", "abandon_house", "list_houses", "set_home", "light_zone", "farm", "wait", "fight_player", "call_off_fight",
] as const satisfies readonly SkillName[];

/** The two fight skills of the default menu, named apart for the pvp-choices bench's arms. */
export const FIGHT_SKILL_NAMES = ["fight_player", "call_off_fight"] as const satisfies readonly SkillName[];

/** How a situation's answer may treat a running step, spec 2026-11-15-p4-18 D2; `endsForChoice`: a step another event's answer chose ends it (a7 Design C: a whole-night sleep). */
export const SKILL_TRAITS: Record<SkillName, { readonly finishesInPlace?: true; readonly answersNight?: true; readonly endsForChoice?: true }> = {
  follow_player: {}, go_to_player: {}, go_to: {}, recover_items: {}, explore: {}, collect_block: {}, give_item: {}, drop_item: {}, store_items: {}, craft_item: {}, get_items: {},
  eat: { finishesInPlace: true }, equip: { finishesInPlace: true }, sleep: { finishesInPlace: true, endsForChoice: true }, dig_shelter: { answersNight: true },
  combat_stance: { finishesInPlace: true },
  hunt: {}, protect_area: {}, release_area: {}, level_area: {}, build: {}, improve_house: {}, abandon_house: {}, list_houses: {}, set_home: {}, light_zone: {}, farm: {}, wait: {},
  fight_player: {}, call_off_fight: {},
};

/** The wall clause of the build line, present only when the registry holds a wall (plan 2026-11-29-build-engine-stages-order-registry-a1 T10). */
function wallsUsage(templates: ReadonlyMap<string, Template>): string {
  const walls = [...templates.values()].filter((template) => template.structure === "wall");
  if (walls.length === 0) return "";
  const facings = FACINGS.map((facing) => `"${facing}" runs it ${turnFacing("east", facing)}`).join(", ");
  return `. Walls: {"skill":"build","structure":"wall","template":"<id>","x","y","z","facing":"<${FACINGS.join("|")}>"} builds a straight wall whose first block stands at x y z (walking level), its front toward facing: ${facings} from there${WALL_FIRST_CLAUSE}. Walls you know: ${walls.map(wallLine).join(", ")}`;
}

/**
 * The `build` line: the ids of the character's own family's houses, then the step that gives each one's details
 * (`list_houses`, which reads any family, the character's own included), then the other families and the step that
 * reads their houses. The details are not in this line: one line per house made the work tier over its budget.
 */
function buildUsage(family: string, templates: ReadonlyMap<string, Template>): string {
  const own = housesOf(templates).filter((template) => template.family === family);
  const others = familiesOf(templates).filter((other) => other !== family);
  const lookup = (lead: string) => `${lead} house families you know: ${others.join(", ")}: {"skill":"list_houses","family":"<family>"} shows their houses.`;
  const details = `{"skill":"list_houses","family":"<family>"} gives each one's size, materials, what its first stage takes and description.`;
  const houses = own.length > 0
    ? `Your ${family} houses: ${own.map((template) => template.id).join(", ")}; ${details}${others.length > 0 ? ` ${lookup("Other")}` : ""}`
    : `You know no ${family} houses${others.length > 0 ? `; ${lookup("other")}` : "."}`;
  return `{"skill":"build","template":"<id>"}  build a house where you stand, door facing the player it is for (else north); add "x","y","z" (the door, at walking level) to build it there: it walks there itself; it levels the site first (trees, slopes, holes) and builds in stages (floor, walls, roof...). Send it first, before fetching anything: it starts once you carry the first stage's blocks, else its result names exactly what the next stage lacks (fetch exactly those items, and at least the blocks to stand on); it stops between stages the same way; the step its result gives goes on. ${houses} {"skill":"build","size":"<${CLASSIC_SIZES.join("|")}>"} is short for your own ${CLASSIC_SIZES.join(" or ")} house (give template or size, not both). Add "materials":{"<role>":"<block id>"} (roles: ${BUILD_ROLES.join(", ")}) to build parts with other blocks you carry (a full block for every role but a door, which must be a door block, and window, accent and railing, which may be "air"); the house is then temporary: improve_house later swaps them for the house's own; or "materials":["<block id>", ...] (full blocks you carry, most used first): code fills every part with them as full blocks, open windows, a carried door or the house's own; add "own":true when the house is yours (asked to build yourself one, or for your own goal), not the asker's; "for":"<player>" when it is that player's and they are not the one asking`;
}

/**
 * One line per skill for the prompts: exact JSON shape, then what it does. `family` is the character's own family of
 * houses: the `build` line lists the ids of its houses, and names the families of `templates` besides it.
 */
export function skillUsage(skill: SkillName, family: string, templates: ReadonlyMap<string, Template> = TEMPLATES, stances: readonly CombatStance[] = BUILT_IN_STANCES): string {
  switch (skill) {
    case "follow_player": return `{"skill":"follow_player","player":"<username>","distance":3}  follow that player: asked by them, it lasts until they stop talking to you for 10 minutes (or say stop); on your own, add "minutes":<1-15> for how long (${FOLLOW_OWN_MINUTES} without it)`;
    case "go_to_player": return `{"skill":"go_to_player","player":"<username>"}  walk up to that player once`;
    case "go_to": return `{"skill":"go_to","x":0,"z":0}  walk to block x z, to the open floor there; add "y":<n> to go to a floor under the ground`;
    case "recover_items": return `{"skill":"recover_items"}  go to where you last died and pick up what you dropped there`;
    case "explore": return `{"skill":"explore","toward":"<${COMPASS_WORDS.join("|")}>","chunks":<1-${MAX_EXPLORE_CHUNKS}>,"for":"<id>"}  ("for", optional: the game id of a block, creature, creature drop or biome; leave it out to just explore) walk that way past the edge of the land you know (4 chunks of 16 blocks take about a minute), to find what you know of nowhere ("for": it stops once one is within reach and says where; get_items itself goes to a block you know of; sheep need only be in sight and get_items hunts their drops (zombie: a hunt step); for a biome such as plains, it stops once one is in reach); it does not set off toward water you have seen unless you carry a boat (it then crosses by boat); you stay where it ends, so fetch or build there, or go back`;
    case "collect_block": return `{"skill":"collect_block","block":"<block id>","count":<1-${MAX_COLLECT}>}  find, walk to and mine the nearest such blocks within ${FETCH_RANGE} blocks by itself (no need to look for them first; farther, it says where you last saw some); name the block, not the drop (stone drops cobblestone; oak_log, dirt, coal_ore...; optional "caves" as for get_items)`;
    case "give_item": return `{"skill":"give_item","player":"<username>","item":"<item id>","count":<1-64>}  walk to the player and hand over items you carry`;
    case "drop_item": return `{"skill":"drop_item","items":[{"item":"<item id>","count":<n>}, ...]}  get rid of items you carry: into your own chest within ${CHEST_REACH} blocks when one has room and does not hold a full stack of that item yet, else buried in a small hole beside you (lost, so you do not pick them up again), up to ${MAX_DROP_ITEMS} kinds in one step (no "count": all of that item), e.g. to make room: crafting and gathering stop when all ${INVENTORY_SLOTS} inventory slots are taken, and a slot is freed only when a whole stack goes, so drop all of everything you do not need at once`;
    case "store_items": return `{"skill":"store_items","items":[{"item":"<item id>","count":<n>}, ...]}  walk home and put items you carry into a chest there (no "count": all of that item), so they are kept, not buried; with no chest there with room, it places a chest you carry inside your home`;
    case "craft_item": return `{"skill":"craft_item","item":"<item id>","count":<1-64>}  craft from your inventory: at a crafting table near you (it walks there), else one you carry, set down; with none it makes one first (it may chop wood for it); intermediate items (planks, sticks) are crafted automatically; it never gathers the item's other materials`;
    case "get_items": return `{"skill":"get_items","items":[{"item":"<item id>","count":<n>}]}  get <n> more of up to ${MAX_GET_ITEMS} item kinds: chop, dig (crafts a wooden pickaxe for stone), craft with a carried table or smelt (gathers input/fuel and crafts a furnace); keep carried items, then return here; it first takes what the chests you know of within ${CHEST_FETCH_RANGE} blocks hold; it fetches within ${FETCH_RANGE} blocks, else walks to the nearest places where you saw some (up to ${FAR_TRIES}) and gathers there; when it knows of none, it says so (explore for it); takes minutes; optional "caves":"avoid"|"accept": omit for your own caution; avoid prefers open blocks, accept takes the nearest even in caves`;
    case "eat": return `{"skill":"eat","food":"<carried food id>"}  eat something you carry`;
    case "equip": return `{"skill":"equip","item":"<carried item id>"} or {"skill":"equip","best":true}  hold or wear a carried item; best: the best carried armour, shield and weapon, each in its slot`;
    case "sleep": return `{"skill":"sleep"}  sleep in a bed, which makes it your respawn point: a free bed nearby, else the one you carry, placed and left in a protected region; elsewhere at night it digs a shelter for it and leaves with it at dawn (sleeps at night or in thunder; by day sets respawn, but takes back a bed it put outside a region)`;
    case "dig_shelter": return `{"skill":"dig_shelter"}  dig a closed hole near you (about 20 s; not with a monster on you), roof it with a carried block and wait inside until day, then climb out; add "minutes":<1-15> only to hide by day`;
    case "combat_stance": return `{"skill":"combat_stance","stance":"<name>"}  choose your fight reflex until changed (also after death), by your character and last fights: ${stances.map(stanceUsage).join("; ")}. Takes effect at once, even mid-fight.`;
    case "hunt": return `{"skill":"hunt","mob":"<entity id>","drop":"<item id>","count":<1-16>}  hunt nearby mobs for that many drops (hostile mobs need a carried shield; a mob that outmatches your weapon and armour is refused)`;
    case "level_area": return `{"skill":"level_area","markers":"<block id>"}  flatten (level, terraform) the zone between the nearest 2-4 blocks of that kind a player placed as markers: it finds the markers itself (do not look for them first) and keeps them, digs everything above their level and fills holes below, with the right tool for each block (it fetches the tools and fill it needs); add "y":<walking level> for another height. Or {"skill":"level_area","around":"<username>","radius":<2-16>} for a square around a player at their level (your own name for around yourself, never the speaker's name for "around you"), or "x1","z1","x2","z2" corners with "y" (they keep no block; when a player placed markers, use "markers" so they stay); at most ${LEVEL_LIMITS.side} by ${LEVEL_LIMITS.side}; holes, water and drops get a one-block floor of dirt (or cobblestone), or of the block in "fill":"<block id>" when one is asked for; takes minutes`;
    case "protect_area": return `{"skill":"protect_area","player":"<username>","radius":8,"label":"<short name>"}  never dig or place blocks within radius (1-${MAX_AREA_RADIUS}) of where that player stands, or give "x","y","z" instead of "player"; omit "player" (or give your own name) for the area around yourself, never the speaker's name for "around you"; e.g. around a build someone asked you to respect; you can still walk there`;
    case "release_area": return `{"skill":"release_area","area":<area number>}  stop protecting one of your protected areas, so you may dig and place blocks there again: whatever it protects can then be dug up (leveling over your own house digs the house); an area owned by another player is theirs, released only when they say so`;
    case "farm": return `{"skill":"farm","crop":"<item to plant>","size":<${FARM_SIZES.join("|")}>}  make a crop farm like a player: a size x size plot (size ${farmSizeNeeds()}) right behind you (away from whoever asked; or add "x","y","z" for its middle, y at walking level), leveled, water poured in its middle, tilled and planted with the crop item (wheat_seeds, carrot, potato, beetroot_seeds); needs a hoe, some of the crop item and a bucket (or a water bucket) carried; farming one of your farms again (within ${FARM_RANGE} blocks of its middle) harvests what is ripe and replants it; crops take a while to ripen near the water`;
    case "build": return buildUsage(family, templates) + wallsUsage(templates);
    case "improve_house": return `{"skill":"improve_house","roles":["<role>", ...]}  swap the temporary parts of your own house (all of them, or the roles listed) for the house's own blocks, in place; every block needed must be carried first`;
    case "abandon_house": return `{"skill":"abandon_house"}  give up your unfinished ${STRUCTURE_NOUNS} for good: it is no longer tracked and its protected area is released; what stands stays`;
    case "list_houses": return `{"skill":"list_houses","family":"<family>"}  read the houses of a family you know, your own too (one line each: size, floors, blocks, main materials, what its first stage takes, description); each line ends with the step that builds it`;
    case "wait": return `{"skill":"wait","seconds":<5-60>,"for":"<username>"}  stand still until that player has moved, at most that long: when a result says a player must move first (out of a cell you build in)`;
    case "set_home": return `{"skill":"set_home"}  make the house of yours you stand in (or the nearest within ${SET_HOME_RANGE} blocks) your home: the house your situation calls home, where improve_house works first`;
    case "light_zone": return `{"skill":"light_zone","zone":"interior"}  put light blocks you carry on the floor of your home's room; "zone":"area" does the ground around your home and your areas near it; "block" picks which you carry`;
    case "fight_player": return `{"skill":"fight_player","player":"<name>","stop_when":{"target_farther_than":<${FIGHT_FARTHER_MIN}-${FIGHT_FARTHER_MAX}>,"my_health_at_most":<0-20>,"target_health_at_most":<0-20>,"hits_landed":<n>,"game_seconds":<1-${FIGHT_SECONDS_MAX}>}}  fight that player or bot (it walks up first if they are within ${FIGHT_FARTHER_MAX} blocks) until the first stop you set holds, or one of you dies, runs out of reach or you call it off; every stop is optional; your health floor (set_survival_policy engage_min_health) comes first; they stay marked afterwards (if they hit you, you hit back) until call_off_fight`;
    case "call_off_fight": return `{"skill":"call_off_fight","player":"<name>"}  stop fighting that player and drop the mark: a later hit from them only tells you`;
  }
}

/** "3, 5, 7 or 9" for the sizes of `FARM_SIZES`, "8, 24, 48 or 80" for the crop items each plants (size x size cells, the middle is water). */
function orList(values: readonly number[]): string {
  return `${values.slice(0, -1).join(", ")} or ${values.at(-1)}`;
}

/** The farm line's size clause: each size and what it plants, so the model picks by what it carries instead of copying one. */
function farmSizeNeeds(): string {
  return `${orList(FARM_SIZES)}, plants ${orList(FARM_SIZES.map((size) => size * size - 1))} of the crop item`;
}

/** The approved short usage keeps three health thresholds and weapon preference; results retain full facts. */
function stanceUsage({ name, combat }: CombatStance): string {
  const facts = [
    typeof combat.engage_min_health === "number" ? `pursue ${combat.engage_min_health}+` : null,
    typeof combat.critical_health === "number" ? `cover below ${combat.critical_health}` : null,
    typeof combat.recover_to_health === "number" ? `heal to ${combat.recover_to_health}` : null,
    typeof combat.prefer_ranged === "boolean" ? combat.prefer_ranged ? "bow with arrows, else up close" : "up close" : null,
  ].filter((fact) => fact !== null);
  return `${name} = ${facts.length ? facts.join(", ") : Object.keys(combat).length ? "custom settings (full facts on choice)" : "runtime defaults"}`;
}

/**
 * What a step does, amounts aside: its skill and what it is about, so "craft 3 cooked_beef" and "craft 6 cooked_beef"
 * are the same step, and a list's order does not matter.
 */
export function stepKey(step: Step): string {
  const amounts = new Set(["count", "chunks", "distance"]);
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map((entry) => JSON.stringify(canonical(entry))).sort();
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !amounts.has(key)).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, canonical(entry)]));
  };
  return JSON.stringify(canonical(step));
}

/**
 * The items a step is out to obtain, with how many: what `get_items`, `hunt` and `craft_item` name. The other steps name
 * no item (a block is not its drop) or have progress checks of their own in the runtime action they run.
 */
export function targetItems(step: Step): readonly { readonly item: string; readonly count: number }[] {
  switch (step.skill) {
    case "get_items": return step.items;
    case "hunt": return [{ item: step.drop, count: step.count }];
    case "craft_item": return [{ item: step.item, count: step.count }];
    default: return [];
  }
}

/** One line for logs and prompts, e.g. `collect 5 oak_log`. */
export function describeStep(step: Step): string {
  switch (step.skill) {
    case "follow_player": return `follow ${step.player} at ${step.distance} blocks`;
    case "go_to_player": return `go to ${step.player}`;
    case "go_to": return step.y === undefined ? `go to ${step.x} ${step.z}` : `go to ${step.x} ${step.y} ${step.z}`;
    case "recover_items": return "recover your things";
    case "explore": return `explore ${step.chunks} chunks ${step.toward}${step.for === undefined ? "" : ` for ${step.for}`}`;
    case "collect_block": return `collect ${step.count} ${step.block}`;
    case "give_item": return `give ${step.count} ${step.item} to ${step.player}`;
    case "drop_item": return `drop ${dropEntries(step).map((entry) => `${entry.count ?? "all"} ${entry.item}`).join(", ")}`;
    case "store_items": return `store ${step.items.map((entry) => `${entry.count ?? "all"} ${entry.item}`).join(", ")} at home`;
    case "craft_item": return `craft ${step.count} ${step.item}`;
    case "get_items": return `get ${describeMaterials(step.items)}`;
    case "eat": return `eat ${step.food}`;
    case "equip": return `equip ${step.best ? "best" : step.item}`;
    case "sleep": return "sleep";
    case "dig_shelter": return step.minutes === undefined ? "dig in and wait for the day" : `dig in and wait for the day (${step.minutes} min if begun by day)`;
    case "combat_stance": return `combat stance ${step.stance}`;
    case "hunt": return `hunt ${step.mob} for ${step.count} ${step.drop}`;
    case "level_area": return `level ${step.markers !== undefined ? `the zone between the ${step.markers} markers` : step.around !== undefined ? `${step.radius} blocks around ${step.around}` : `${step.x1} ${step.z1} to ${step.x2} ${step.z2}`}${step.y === undefined ? "" : ` at y ${step.y}`}${step.fill === undefined ? "" : `, filled with ${step.fill}`}`;
    case "protect_area": return `protect ${step.label} (${step.radius} blocks around ${step.player ?? `${step.x} ${step.y} ${step.z}`})`;
    case "release_area": return `release area #${step.area}`;
    case "farm": return `farm ${step.crop ?? "the crop it has"} (${step.size}x${step.size})${step.x === undefined ? "" : ` at ${step.x} ${step.y} ${step.z}`}`;
    case "build": return `build ${step.template === undefined ? `a ${step.size ?? "small"}` : `the ${step.template}`} ${step.structure}${step.x === undefined || step.y === undefined || step.z === undefined ? "" : ` at ${step.x} ${step.y} ${step.z}`}${describeMaterialChoice(step.materials)}${step.own === true ? " for yourself" : step.for === undefined ? "" : ` for ${step.for}`}`;
    case "improve_house": return `improve your house${step.roles === undefined ? "" : ` (${step.roles.join(", ")})`}`;
    case "abandon_house": return `give up your unfinished ${STRUCTURE_NOUNS}`;
    case "list_houses": return `look up the houses of the family ${JSON.stringify(step.family)}`;
    case "wait": return `wait up to ${step.seconds} s for ${step.for} to move`;
    case "set_home": return "make this house your home";
    case "light_zone": return `light your home's ${step.zone === "interior" ? "inside" : "area"}${step.block === undefined ? "" : ` with ${step.block}`}`;
    case "fight_player": return `fight ${step.player} until ${describeStops(step.stop_when)}`;
    case "call_off_fight": return `call off the fight with ${step.player}`;
  }
}

/** The stops a fight step sets, as the field names with their numbers; the fight's own ends when it sets none. */
function describeStops(stops: z.infer<typeof stopWhen> | undefined): string {
  const set = Object.entries(stops ?? {});
  return set.length === 0 ? "one of you dies, runs out of reach or you call it off" : `the first stop holds (${set.map(([name, value]) => `${name} ${String(value)}`).join(", ")})`;
}

/** ` with wall dirt, roof dirt` for the roles a build step gives other blocks; nothing without. */
function describeMaterialChoice(materials: Partial<Record<(typeof BUILD_ROLES)[number], string>> | readonly string[] | undefined): string {
  if (Array.isArray(materials)) return ` with ${materials.join(", ")}`;
  const entries = Object.entries(materials ?? {});
  return entries.length === 0 ? "" : ` with ${entries.map(([role, block]) => `${role} ${block}`).join(", ")}`;
}
