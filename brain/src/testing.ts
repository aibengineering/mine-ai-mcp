import { sleepMs } from "./wall-timers.ts";
import { TEMPLATES, templateFor, type Template } from "./building/templates.ts";
import type { KnowledgeRead } from "./runtime-client.ts";
import type { AreaOutcome, AreaRequest, BotRuntime, BotSnapshot, CraftingNeeds, ForegroundState, ForegroundTool, HurtBy, ItemCount, PlayerMessage, Position, RuntimeEvents, ProtectedArea, SmeltingKnowledge, BlockArea, BlockCell, DropSource, KnownContainer, MobSource, BlockKind, ToolClass, FoundBlock, SeenBlock, WaterShare, SignReading, SignClaimFact } from "./runtime-client.ts";
import type { MobWhereabouts, NameFacts } from "./gathering/mob-source.ts";
import { chunksAlong, firstUnseen } from "./runtime-client.ts";
import { MOSTLY_WATER, sameDimension } from "./bot-data-sql.ts";
import { vanillaItemFamilies } from "./testing-item-families.ts";
import type { FightRecord } from "./fight-record.ts";
import { parseViewProtectedRegionsRequest } from "#src/actions/view-protected-regions/contract.ts";
import { peerRegionsInput } from "./runtime-regions.ts";

export { vanillaItemFamilies };
export { testPersona, untrustingPersona, ScriptedModel, scriptedMind, until, steppedClocks, movedClocks, tick, controlledModel, testScoring, type ReplyCounts } from "./testing-model.ts";

/** A one-level recipe for the fake crafting planner: `makes` items per application. */
export interface FakeRecipe {
  readonly makes: number;
  readonly needs: readonly ItemCount[];
}

/** Blocks the fake world reports as not solid ground. torch, wall_torch, brown_mushroom: boundingBox `empty` in minecraft-data 1.21.4 `blocks.json` (checked by hand); the others as before. */
const FAKE_NOT_SOLID = new Set(["air", "water", "lava", "short_grass", "dandelion", "torch", "wall_torch", "redstone_torch", "brown_mushroom"]);

/** The light the fake's blocks give, from game data (minecraft-data 1.21.4 `blocks.json`, `emitLight`; redstone_torch 7 and its boundingBox `empty` read there too); others give none. */
const FAKE_EMIT_LIGHT: Readonly<Record<string, number>> = { torch: 14, wall_torch: 14, redstone_torch: 7, glowstone: 15, brown_mushroom: 1, lava: 15, fire: 15 };

/** The kind of a cell a box read cannot read (an unloaded chunk): nothing known, nothing claimed; as the runtime's `UNKNOWN_BOX_KIND` (`src/actions/view-blocks/view-blocks.ts:136`). */
const UNKNOWN_BOX_KIND: BlockKind = { tool: null, solid: false, fullCube: false, harvest: null, emitLight: 0, tags: [], known: false };

/** Blocks the fake reports as falling when unsupported: sand and gravel fall, dirt and stone do not (`src/actions/view-blocks/view-blocks.test.ts` "kinds say whether a block is a full cube and whether it falls", on the runtime's own traits; contract check `tests/minecraft/contract/checks/block-classes-falling.ts`). */
const FAKE_FALLING = new Set(["sand", "gravel"]);

/** Drops of blocks that do not drop themselves, for the fake `collect_block`. */
const FAKE_DROPS: Readonly<Record<string, string>> = { stone: "cobblestone", short_grass: "wheat_seeds", fern: "wheat_seeds", iron_ore: "raw_iron" };

/** The runtime's default scaffold blocks (`DEFAULT_SCAFFOLD_BLOCKS`, `src/survival/policy/contract.ts:3-10`; the brain's tests keep their own copy of the list, so a change there is made in both). */
export const DEFAULT_SCAFFOLD_BLOCKS: readonly string[] = ["dirt", "cobblestone", "cobbled_deepslate", "netherrack", "basalt", "end_stone"];

/** The survival policy the runtime reports with its default scaffold blocks, for a test of the stages' scaffold check. */
export const DEFAULT_POLICY: NonNullable<BotSnapshot["policy"]> = { revision: "r1", digStraightDown: false, scaffoldBlocks: DEFAULT_SCAFFOLD_BLOCKS };

/** Exactly the blocks of a small medieval house: carrying them, the build skill gathers nothing. */
export const SMALL_MEDIEVAL_HOUSE: BotSnapshot["inventory"] = [
  { name: "spruce_stairs", count: 42 },
  { name: "oak_planks", count: 36 },
  { name: "oak_log", count: 24 },
  { name: "cobblestone", count: 16 },
  { name: "spruce_slab", count: 7 },
  { name: "glass_pane", count: 3 },
  { name: "oak_door", count: 1 },
];

/**
 * The small medieval house with its roof layers 3 higher, the gap left empty (a fixture: nothing is built from it, so the roof
 * may float): the same stages and bill as {@link SMALL_MEDIEVAL_HOUSE}, but its roof is out of the eye's reach from the door's
 * level, so the stand columns ask 5 blocks (8 above the ground) where the real roof, 5 above, asks none (plan
 * 2026-11-14-house-build-fixes-2 Task 2c). Under the id and the classic tag of the real one: a registry holding it in place of
 * the real house builds it for `build` by template and by size.
 */
export const MEDIEVAL_SMALL_HIGH_ROOF: Template = (() => {
  const real = templateFor("medieval-small")!;
  const roofFloor = Math.min(...real.blueprint.cells.filter((cell) => cell.role === "roof").map((cell) => cell.y));
  const raise = 3;
  const cells = real.blueprint.cells.map((cell) => (cell.y >= roofFloor ? { ...cell, y: cell.y + raise } : cell));
  return { ...real, blueprint: { ...real.blueprint, size: { ...real.blueprint.size, y: real.blueprint.size.y + raise }, cells } };
})();

/** The shipped templates with the small medieval house replaced by {@link MEDIEVAL_SMALL_HIGH_ROOF}: a `templates` registry for a test whose roof needs blocks to stand on. */
export const TEMPLATES_WITH_HIGH_ROOF: ReadonlyMap<string, Template> = new Map([...TEMPLATES, [MEDIEVAL_SMALL_HIGH_ROOF.id, MEDIEVAL_SMALL_HIGH_ROOF]]);

/** Test double for one bot: scripted durations, recorded calls, no Minecraft. */
export class FakeRuntime implements BotRuntime {
  fights: FightRecord[] = [];
  recentFights(): readonly FightRecord[] { return [...this.fights]; }
  async loadFights(_username: string): Promise<void> {}
  readonly combatEdits: { changes: Readonly<Record<string, unknown>>; revision: string; reason: string }[] = [];
  combatAnswer?: { error: string } | { throws: string };
  private heldCombat: { started: () => void; released: Promise<void> } | undefined;

  holdNextCombat(): { started: Promise<void>; release: () => void } {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.heldCombat = { started: start, released };
    return { started, release };
  }

  async setCombatPolicy(changes: Readonly<Record<string, unknown>>, revision: string, reason: string): Promise<import("./combat-policy.ts").CombatEditOutcome> {
    this.combatEdits.push({ changes, revision, reason });
    const held = this.heldCombat;
    this.heldCombat = undefined;
    held?.started();
    if (held) await held.released;
    const answer = this.combatAnswer;
    this.combatAnswer = undefined;
    if (answer && "throws" in answer) throw new Error(answer.throws);
    if (answer) return { ok: false, revision: null, error: answer.error };
    if (this.snapshot.policy === null || this.snapshot.policy.revision !== revision) return { ok: false, revision: null, error: "Error: [POLICY_REVISION_STALE] Read the current survival policy before editing." };
    const leaves = Object.fromEntries(Object.entries(changes).flatMap(([key, value]) => key === "terrain" && value !== null && typeof value === "object" ? Object.entries(value).map(([field, entry]) => [`terrain.${field}`, entry]) : [[key, value]]));
    if (Object.keys(leaves).length === 0) return { ok: false, revision: null, error: "Error: [POLICY_EMPTY_CHANGE] The set names no fields." };
    const combatSet = { ...this.snapshot.policy.combatSet, ...leaves };
    const criticalHealth = combatSet.critical_health ?? this.snapshot.policy?.combatDefaults?.critical_health;
    this.editPolicy(revision, { combatSet, ...(typeof criticalHealth === "number" ? { criticalHealth } : {}) });
    return { ok: true, revision: `${revision}+`, error: null };
  }
  /** Registry members returned by item-family queries. */
  itemFamilies: Readonly<Record<string, readonly string[]>> = {};

  async itemFamily(family: string): Promise<readonly string[]> {
    return this.itemFamilies[family] ?? [];
  }

  /** Scripted sign readings, keyed by cell; reads are recorded for callers' tests. */
  signs: readonly SignReading[] = [];
  readonly signReads: Position[] = [];
  async readSigns(at: Position): Promise<readonly SignReading[]> {
    this.signReads.push(at);
    return this.signs.filter(({ position }) => position.x === at.x && position.y === at.y && position.z === at.z);
  }

  /** The cover report a foreground route leaves cover at, as the runtime sends it while `report_open_sky` is on (the shape the scenario `navigation/report-open-sky` reported: `.agent/knowledge/facts/navigation-and-boats.md`). */
  planCoverExit(at: Position): void {
    if (this.snapshot.policy?.reportOpenSky !== true) return;
    this.snapshot = { ...this.snapshot, coverExit: { at, plannedAt: "2026-11-09T00:00:00.000Z", reached: true } };
  }

  snapshot: BotSnapshot = {
    position: { x: 0, y: 64, z: 0 },
    dimension: "minecraft:overworld",
    health: 20,
    food: 20,
    inventory: [],
    foods: [],
    mobs: [],
    players: [],
    policy: null,
  };
  inbox: PlayerMessage[] = [];
  /** `hurt_by` events the next `readEvents` hands over. */
  hurtEvents: HurtBy[] = [];
  /** Wait slices each tool stays pending before it succeeds. */
  durations: Partial<Record<ForegroundTool, number>> = {};
  /** Tools that settle as failed with this error. */
  failures: Partial<Record<ForegroundTool, string>> = {};
  /** Tools whose next call throws this error, as the client does when the runtime restarted under it. */
  throwNext: Partial<Record<ForegroundTool, string>> = {};
  /** The action result a failing tool settles with (e.g. a `build_structure` audit). */
  failureResults: Partial<Record<ForegroundTool, Readonly<Record<string, unknown>>>> = {};
  /** What each next `drop_item` settles with (the runtime's `drop.dropped` counts); none queued: a bare success. */
  dropOutcomes: { readonly status: "succeeded" | "partial" | "failed"; readonly error: string | null; readonly dropped: readonly { readonly item: string; readonly dropped: number }[]; readonly recipient?: { readonly collected: boolean; readonly collectedCount: number; readonly settled?: boolean }; readonly droppedAt?: { readonly x: number; readonly y: number; readonly z: number } | null; readonly effect?: () => void }[] = [];
  /** Returned by the next submit instead of accepting it. */
  refuseNext: Extract<ForegroundState, { state: "refused" }> | null = null;
  /** The next call settles once with this error/status after `effect` (what it got done before stopping). */
  failNext: Partial<Record<ForegroundTool, { readonly error: string; readonly status?: "failed" | "partial"; readonly effect?: () => void; readonly result?: Readonly<Record<string, unknown>> }>> = {};
  /** A one-call success with structured runtime evidence; its effect supplies any world or inventory changes. */
  succeedNext: Partial<Record<ForegroundTool, { readonly result: Readonly<Record<string, unknown>>; readonly effect?: () => void }>> = {};
  /** What a tool does to the fake world when a call of it settles as succeeded (a shelter test moves the bot down on each dig). */
  succeedEffects: Partial<Record<ForegroundTool, (input: Readonly<Record<string, unknown>>) => void>> = {};
  /** Recipes known to the fake crafting planner; items without one are uncraftable. */
  recipes: Readonly<Record<string, FakeRecipe>> = {};
  /** Items whose recipes the fake planner cannot plan (Minecraft: coal, iron ingots, made back from their blocks). */
  unplannable: readonly string[] = [];
  /** Furnace recipes known to the fake: output → inputs (any one of them); others are not smeltable. */
  smelting: Readonly<Record<string, readonly string[]>> = {};
  /**
   * Blocks each item drops from (the runtime's loot tables, in its order); an item not listed drops from the block of
   * its own name, unless it is in `notDropped`.
   */
  dropSources: Readonly<Record<string, readonly DropSource[]>> = {
    cobblestone: [{ block: "stone", chance: 1, planted: false }],
    wheat_seeds: [{ block: "short_grass", chance: 0.125, planted: false }, { block: "fern", chance: 0.125, planted: false }, { block: "wheat", chance: 1, planted: true }],
    raw_iron: [{ block: "iron_ore", chance: 1, planted: false }],
  };
  /** Items no block drops (`dropSources` answers none). */
  notDropped: ReadonlySet<string> = new Set(["water_bucket", "bucket", "iron_ingot", "glass", "glass_pane"]);
  /** Items one of each fuel smelts, as the runtime reports them. */
  fuels: Readonly<Record<string, number>> = { coal: 8, charcoal: 8, oak_planks: 1.5, spruce_planks: 1.5, oak_log: 1.5, spruce_log: 1.5, stick: 0.5 };
  /** Successful `collect_block`, `craft_item` and `smelt_item` calls change the snapshot's inventory. */
  simulateInventory = false;
  /** Dropped items on the ground a successful `pick_up_items` takes (with `simulateInventory`), by item. */
  groundItems: { item: string; count: number }[] = [];
  /** Every foreground call, plus chat lines as `send_message` (they do not take the body). */
  readonly submitted: { readonly tool: ForegroundTool | "send_message" | "protect_region" | "unprotect_region"; readonly input: Readonly<Record<string, unknown>> }[] = [];
  readonly cancelled: string[] = [];
  private readonly actions = new Map<string, { tool: ForegroundTool; input: Readonly<Record<string, unknown>>; remaining: number; cancelled: boolean }>();
  private nextId = 1;
  private readonly heldStatusReads: { readonly started: () => void; readonly released: Promise<void> }[] = [];

  get said(): string[] {
    return this.submitted.filter((call) => call.tool === "send_message").map((call) => String(call.input.message));
  }

  /** Like the real runtime, every stack comes with its families; a stack the test labelled itself (even with `[]`) keeps its own. */
  async status(): Promise<BotSnapshot> {
    const inventory = this.snapshot.inventory.map((stack) => stack.families === undefined ? { ...stack, families: vanillaItemFamilies(stack.name) } : stack);
    const snapshot = { ...this.snapshot, inventory };
    const held = this.heldStatusReads.shift();
    held?.started();
    if (held !== undefined) await held.released;
    return snapshot;
  }

  /** Holds the next captured status answer until released, modelling transport latency without changing its facts. */
  holdNextStatus(): { readonly started: Promise<void>; readonly release: () => void } {
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    this.heldStatusReads.push({ started: start, released });
    return { started, release };
  }

  private deaths = 0;

  /**
   * The bot dies where it stands: `view_status` reports a new `lastDeath` from then on, and the runtime cancels the
   * running action (`src/runtime/minecraft-runtime.ts:398`, `cancelActive(reason, { kind: "death" })`; the action
   * then ends `cancelled`, measured for the body and item actions in `src/runtime/death-mid-action-body.test.ts:271`;
   * the brain's own cancel list stays as it was). `cancelRunning: false` is a death with no action running. Until a
   * test sets `snapshot.lastDeath` (null: never died), the fake sends none, as an older runtime. The fake hands the
   * brain's `LastDeath` shape directly: `parseLastDeath` is tested on its own (`last-death.test.ts`), not through here.
   */
  die(cause: string | null, { cancelRunning = true }: { readonly cancelRunning?: boolean } = {}): void {
    this.deaths += 1;
    this.snapshot = { ...this.snapshot, lastDeath: { dimension: "overworld", position: this.snapshot.position, observedAt: `death-${this.deaths}`, minutesAgo: 0, cause, worldTicksAgo: null, carried: null } };
    if (cancelRunning) for (const action of this.actions.values()) action.cancelled = true;
  }

  async say(message: string, to?: string, shout?: boolean): Promise<{ readonly status: "succeeded"; readonly error: null }> {
    this.submitted.push({ tool: "send_message", input: { message, ...(to !== undefined && { to }), ...(shout === true && to === undefined && { shout: true }) } });
    return { status: "succeeded", error: null };
  }

  /** Every `setDigStraightDown` call, in order. */
  readonly digSettings: boolean[] = [];

  async setDigStraightDown(allowed: boolean, revision: string): Promise<boolean> {
    this.digSettings.push(allowed);
    return this.editPolicy(revision, { digStraightDown: allowed });
  }

  /** `navigation.report_open_sky`, shown as `snapshot.policy.reportOpenSky`. */
  async setReportOpenSky(on: boolean, revision: string): Promise<boolean> {
    return this.editPolicy(revision, { reportOpenSky: on });
  }

  /** Every `setScaffoldBlocks` call, in order. */
  readonly scaffoldSettings: (readonly string[])[] = [];

  async setScaffoldBlocks(blocks: readonly string[], revision: string): Promise<boolean> {
    this.scaffoldSettings.push(blocks);
    return this.editPolicy(revision, { scaffoldBlocks: blocks });
  }

  /** Every `callOffFight` call (the player), in order. */
  readonly callOffs: string[] = [];
  /** What the next `callOffFight` calls answer, in order; none queued: nothing was marked and no fight ended. */
  readonly callOffAnswers: { readonly wasMarked: boolean; readonly fightEnded: boolean }[] = [];
  /** Every `callOffFight` throws this, as the client does when the runtime is down. */
  callOffFails: string | null = null;
  /** Every `callOffFight` never answers (until the test ends). */
  callOffHangs = false;

  async callOffFight(player: string): Promise<{ readonly wasMarked: boolean; readonly fightEnded: boolean }> {
    this.callOffs.push(player);
    if (this.callOffHangs) await new Promise<never>(() => undefined);
    if (this.callOffFails !== null) throw new Error(this.callOffFails);
    return this.callOffAnswers.shift() ?? { wasMarked: false, fightEnded: false };
  }

  /** The `fight` evidence a successful `fight_player` settles with (`src/actions/fight-player/contract.ts` `fightEvidenceSchema`); none: a bare success. */
  fightEvidence: Readonly<Record<string, unknown>> | null = null;

  /** A stale revision changes nothing; the other policy fields stay, as the runtime's merge keeps them. */
  private editPolicy(revision: string, change: Partial<NonNullable<BotSnapshot["policy"]>>): boolean {
    if (this.snapshot.policy === null || this.snapshot.policy.revision !== revision) return false;
    this.snapshot = { ...this.snapshot, policy: { ...this.snapshot.policy, ...change, revision: `${revision}+` } };
    return true;
  }

  /** The values the fake's contract lets a tool's input property take, by "tool.property" (`toolEnum`); the runtime's own schema in real life. */
  toolEnums: Readonly<Record<string, readonly string[]>> = { "use_bucket.liquid": ["water", "lava"] };

  async toolEnum(tool: string, property: string): Promise<readonly string[]> {
    return this.toolEnums[`${tool}.${property}`] ?? [];
  }

  /** The `prefer` lists `craftingNeeds` was given, in order (the fake planner does not use them). */
  readonly preferences: (readonly string[])[] = [];
  /** Names that are no item id at all (`craftingNeeds` answers unknown). */
  notItems: ReadonlySet<string> = new Set();

  async craftingNeeds(items: readonly ItemCount[], prefer: readonly string[] = []): Promise<CraftingNeeds> {
    this.preferences.push(prefer);
    const unknown = items.filter(({ item }) => this.notItems.has(item)).map(({ item }) => item);
    if (unknown.length > 0) return { status: "unknown", missing: [], error: `[UNKNOWN_CRAFT_ITEMS] Minecraft has no registry items named: ${unknown.join(", ")}.` };
    if (items.some(({ item }) => this.unplannable.includes(item))) return { status: "planner_failed", missing: [] };
    if (items.some(({ item }) => this.recipes[item] === undefined)) return { status: "uncraftable", missing: [] };
    const { missing, carried } = this.plan(items);
    const recipes: NonNullable<CraftingNeeds["recipes"]>[number][] = [];
    for (const { item, count } of items) this.leaves(item, count, new Map(), recipes);
    const inputs = new Set<string>();
    for (const { item } of items) this.inputsOf(item, inputs);
    return { status: missing.length === 0 ? "ready" : "missing_materials", missing, inputs: [...inputs], carried, recipes };
  }

  /**
   * What crafting `items` takes from the bag and lacks, as the runtime's planner does (`src/utils/craft-plan.ts`
   * `planNeededItem`, `:182-197`): what is carried comes first for every ingredient, intermediates included, target
   * after target; a requested target is always crafted from its recipe, never taken from the bag (`:367`,
   * `useInventory` false); only what is short is crafted from its recipe, down to leaves.
   */
  private plan(items: readonly ItemCount[]): { readonly missing: ItemCount[]; readonly carried: ItemCount[] } {
    const available = new Map(this.snapshot.inventory.map((stack) => [stack.name, stack.count]));
    const carried = new Map<string, number>();
    const missing = new Map<string, number>();
    const take = (item: string, count: number, target = false): void => {
      const used = target ? 0 : Math.min(available.get(item) ?? 0, count);
      if (used > 0) {
        available.set(item, (available.get(item) ?? 0) - used);
        carried.set(item, (carried.get(item) ?? 0) + used);
      }
      const short = count - used;
      if (short === 0) return;
      const recipe = this.recipes[item];
      if (recipe === undefined) {
        missing.set(item, (missing.get(item) ?? 0) + short);
        return;
      }
      const applications = Math.ceil(short / recipe.makes);
      for (const need of recipe.needs) take(need.item, need.count * applications);
    };
    for (const { item, count } of items) take(item, count, true);
    return { missing: [...missing].map(([item, count]) => ({ item, count })), carried: [...carried].map(([item, count]) => ({ item, count })) };
  }

  async smeltingRecipes(items: readonly string[]): Promise<SmeltingKnowledge> {
    const recipes = Object.fromEntries(items.map((item) => [item, this.smelting[item] === undefined ? [] : [{ output: item, count: 1, inputs: this.smelting[item]! }]]));
    return { status: "known", recipes, fuels: this.fuels };
  }

  async blockSources(items: readonly string[]): Promise<Readonly<Record<string, readonly DropSource[]>>> {
    return Object.fromEntries(items.map((item) => [item, this.dropSources[item] ?? (this.notDropped.has(item) ? [] : [{ block: item, chance: 1, planted: false }])]));
  }

  /** Mobs each item drops from when killed (the runtime's entity loot tables); none unless listed. */
  mobDrops: Readonly<Record<string, readonly MobSource[]>> = {};

  async mobSources(items: readonly string[]): Promise<Readonly<Record<string, readonly MobSource[]>>> {
    return Object.fromEntries(items.map((item) => [item, this.mobDrops[item] ?? []]));
  }

  /** What each block drops: the items whose `dropSources` list it, else the block itself unless listed in `notDropped`. */
  async blockDrops(blocks: readonly string[]): Promise<Readonly<Record<string, readonly string[]>>> {
    return Object.fromEntries(blocks.map((block) => {
      const items = Object.entries(this.dropSources).filter(([, sources]) => sources.some((source) => source.block === block)).map(([item]) => item);
      return [block, items.length > 0 ? items : this.notDropped.has(block) ? [] : [block]];
    }));
  }

  /** The world's blocks for `blocksIn`/`findBlocks`, by `x,y,z`; unlisted cells are dirt up to `groundTop`, air above. */
  world = new Map<string, string>();
  /** The top of the fake world's flat ground: under the bot's feet by default, so a house site there is level. */
  groundTop = 63;
  /** Tool classes the fake reports per block name (others: none). */
  toolClasses: Readonly<Record<string, ToolClass>> = { dirt: "shovel", grass_block: "shovel", sand: "shovel", gravel: "shovel", stone: "pickaxe", cobblestone: "pickaxe", oak_log: "axe" };

  async blocksIn(min: Position, max: Position): Promise<BlockArea> {
    const blocks = new Map<string, string>();
    for (let x = min.x; x <= max.x; x += 1) for (let y = min.y; y <= max.y; y += 1) for (let z = min.z; z <= max.z; z += 1) {
      blocks.set(`${x},${y},${z}`, this.world.get(`${x},${y},${z}`) ?? (y <= this.groundTop ? "dirt" : "air"));
    }
    // As the runtime's box read: every known kind with its game tags and `known: true` (`src/actions/view-blocks/view-blocks.ts:159`), a cell the world names "unloaded" the unknown kind (`:136`; `unloadedCells` still answers `cellsAt` only).
    const kinds = Object.fromEntries([...new Set(blocks.values())].map((name): [string, BlockKind] => [name, name === "unloaded" ? UNKNOWN_BOX_KIND : { ...this.kindOf(name), tags: this.blockTags[name] ?? [], known: true }]));
    return { blocks, kinds };
  }

  /** Cells ("x,y,z") that hold water (a waterlogged block, a water plant) on a `cellsAt` read, whatever block `world` names there. */
  waterCells = new Set<string>();
  /** Cells ("x,y,z") in a chunk that is not loaded: a `cellsAt` read answers the name "unloaded", as the runtime does. */
  unloadedCells = new Set<string>();
  /** Every `cellsAt` read, in order (a read is not a foreground call: `submitted` does not list it). */
  readonly cellsRead: (readonly Position[])[] = [];

  async cellsAt(positions: readonly Position[]): Promise<readonly BlockCell[]> {
    this.cellsRead.push(positions);
    return positions.map(({ x, y, z }) => {
      const key = `${x},${y},${z}`;
      if (this.unloadedCells.has(key)) return { name: "unloaded", holdsWater: false, loaded: false };
      return { name: this.world.get(key) ?? (y <= this.groundTop ? "dirt" : "air"), holdsWater: this.waterCells.has(key), loaded: true };
    });
  }

  /** Tools without which a block drops nothing, cheapest first, per block name (others: drops by hand). */
  harvestTools: Readonly<Record<string, readonly string[]>> = {
    stone: ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"],
    cobblestone: ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"],
    coal_ore: ["wooden_pickaxe", "stone_pickaxe", "iron_pickaxe"],
    iron_ore: ["stone_pickaxe", "iron_pickaxe"],
  };

  /** The game's block tags the fake reports per block name, on a `blockKinds` lookup only, like the runtime (others: none). */
  blockTags: Readonly<Record<string, readonly string[]>> = {
    dirt: ["dirt", "mineable/shovel"], grass_block: ["dirt", "mineable/shovel"], sand: ["mineable/shovel"], gravel: ["mineable/shovel"],
    stone: ["mineable/pickaxe"], cobblestone: ["mineable/pickaxe"], iron_ore: ["mineable/pickaxe"], coal_ore: ["mineable/pickaxe"],
    oak_log: ["logs", "mineable/axe"], spruce_log: ["logs", "mineable/axe"], oak_door: ["doors", "mob_interactable_doors"], spruce_door: ["doors", "mob_interactable_doors"],
    oak_planks: ["planks"], birch_planks: ["planks"], spruce_planks: ["planks"], birch_log: ["logs", "mineable/axe"],
    // short_grass in `replaceable`, oak_leaves in `leaves`: src/world/data/block-tags/1.21.4.json (checked by hand).
    // air in `air` and `replaceable` (same file): a torch is placed into air.
    air: ["air", "replaceable"], short_grass: ["replaceable"], oak_leaves: ["leaves"],
  };

  /** Where blocks were seen, by name, as the bot data's frontier map would answer (others: never seen). */
  seen: Readonly<Record<string, SeenBlock>> = {};
  /** Further places for a block, after the one in {@link seen} (farther away, as the frontier map lists nearest first). */
  alsoSeen: Readonly<Record<string, readonly SeenBlock[]>> = {};

  /** How many blocks each successful `collect_block` reports broken, whatever it was asked for (default: the count asked). */
  collectBroken: ((input: Readonly<Record<string, unknown>>) => number) | null = null;

  /** A successful `navigate` moves the bot to its target (off by default: most tests keep the bot where it is). */
  walkOnNavigate = false;

  /** Surface water share of explored chunks, by "chunkX,chunkZ" (others: never explored). */
  water: Readonly<Record<string, number>> = {};

  async chunkWater(position: Position): Promise<number | null> {
    return this.water[`${Math.floor(position.x / 16)},${Math.floor(position.z / 16)}`] ?? null;
  }

  async waterAlong(from: Position, to: Position, _dimension?: string): Promise<WaterShare | null> {
    const known = chunksAlong(from, to).map(([x, z]) => this.water[`${x},${z}`]).filter((share) => share !== undefined);
    return known.length === 0 ? null : { chunks: known.length, share: known.reduce((sum, share) => sum + share, 0) / known.length };
  }

  /** Chunks it has explored, by "chunkX,chunkZ", beside those in `water` (others: never seen). */
  explored: ReadonlySet<string> = new Set();

  async unseenAlong(from: Position, to: Position): Promise<number | null> {
    return firstUnseen(from, chunksAlong(from, to), new Set([...this.explored, ...Object.keys(this.water)]));
  }

  async nearestLand(from: Position): Promise<{ readonly x: number; readonly z: number } | null> {
    const land = Object.entries(this.water).filter(([, share]) => share < MOSTLY_WATER)
      .map(([key]) => { const [x, z] = key.split(",").map(Number) as [number, number]; return { x: x * 16 + 8, z: z * 16 + 8 }; })
      .sort((a, b) => Math.hypot(a.x - from.x, a.z - from.z) - Math.hypot(b.x - from.x, b.z - from.z));
    return land[0] ?? null;
  }

  /** Name facts by word; `nameFacts` rejects when any asked word is unlisted, so every test keeps the fallback path. */
  names: Readonly<Record<string, NameFacts>> = {};
  /** Where each mob is, by mob; `mobWhereabouts` returns the listed ones. */
  whereabouts: Readonly<Record<string, MobWhereabouts>> = {};
  /** The chunk middles where each biome was seen, by biome; `nearestBiome` answers the nearest to `from`. */
  biomes: Readonly<Record<string, readonly { readonly x: number; readonly z: number }[]>> = {};
  /** When true, `nameFacts`, `mobWhereabouts` and `nearestBiome` reject. */
  failReads = false;
  /** Called with the position of each `nearestBiome` read, before it answers (a test adds a biome between reads). */
  onBiomeRead?: (from: Position) => void;

  async mobWhereabouts(mobs: readonly string[]): Promise<Readonly<Record<string, MobWhereabouts>>> {
    if (this.failReads) throw new Error("no whereabouts");
    return Object.fromEntries(mobs.flatMap((mob) => { const read = this.whereabouts[mob]; return read === undefined ? [] : [[mob, read] as const]; }));
  }

  async nameFacts(names: readonly string[]): Promise<Readonly<Record<string, NameFacts>>> {
    if (this.failReads || names.some((name) => this.names[name] === undefined)) throw new Error("no name facts");
    return Object.fromEntries(names.map((name) => [name, this.names[name]!]));
  }

  async nearestBiome(biome: string, from: Position): Promise<{ readonly x: number; readonly z: number; readonly distance: number } | null> {
    this.onBiomeRead?.(from);
    if (this.failReads) throw new Error("no biome read");
    const places = (this.biomes[biome] ?? []).map((place) => ({ ...place, distance: Math.round(Math.hypot(place.x - from.x, place.z - from.z)) }));
    return places.sort((a, b) => a.distance - b.distance)[0] ?? null;
  }

  async readSeenPlaces(block: string, from: Position, beyond: number, limit: number, _dimension?: string): Promise<KnowledgeRead<SeenBlock>> {
    const values = await this.seenPlaces(block, from, beyond, limit);
    return { values, complete: values.length < limit };
  }

  async seenPlaces(block: string, from: Position, beyond: number, limit: number): Promise<readonly SeenBlock[]> {
    const seen = this.seen[block];
    const places = [...(seen === undefined ? [] : [seen]), ...(this.alsoSeen[block] ?? [])];
    return places.filter((place) => sameDimension(place.dimension, this.snapshot.dimension) && Math.hypot(place.x - from.x, place.z - from.z) > beyond).slice(0, limit)
      .map((place) => {
        const share = this.water[`${Math.floor(place.x / 16)},${Math.floor(place.z / 16)}`];
        return { ...place, ...(share !== undefined && { waterShare: share }) };
      });
  }

  async seenAt(block: string, from: Position, beyond: number): Promise<SeenBlock | null> {
    const seen = this.seen[block];
    if (seen === undefined) return null;
    return !sameDimension(seen.dimension, this.snapshot.dimension) || Math.hypot(seen.x - from.x, seen.z - from.z) > beyond ? seen : null;
  }

  /** Names that are no block (`blockKinds` leaves them out). */
  notBlocks: ReadonlySet<string> = new Set();

  async blockKinds(names: readonly string[]): Promise<Readonly<Record<string, BlockKind>>> {
    return Object.fromEntries(names.filter((name) => !this.notBlocks.has(name)).map((name) => [name, { ...this.kindOf(name), tags: this.blockTags[name] ?? [] }]));
  }

  /** Fields a test sets on the kind of a block name, for both `blockKinds` and the box read (a block the fake has no data for: an invented light block). */
  blockKindOverrides: Readonly<Record<string, Partial<BlockKind>>> = {};

  private kindOf(name: string): BlockKind {
    const solid = !FAKE_NOT_SOLID.has(name);
    return {
      tool: this.toolClasses[name] ?? null,
      solid,
      fullCube: solid && !/_(stairs|slab|door|pane)$/u.test(name),
      ...(FAKE_FALLING.has(name) && { falls: true }),
      // water is a fluid (**unverified**: the runtime's `fluid` field for water is not yet a contract check).
      ...(name === "water" && { fluid: true }),
      emitLight: FAKE_EMIT_LIGHT[name] ?? 0,
      harvest: this.harvestTools[name] ?? null,
      ...this.blockKindOverrides[name],
    };
  }

  /** Non-open situations reported by view_blocks find (water-targets T2); absent means open. */
  situations: Readonly<Record<string, "under_water" | "roofed">> = {};

  async findBlocks(name: string, limit: number): Promise<readonly FoundBlock[]> {
    const at = this.snapshot.position;
    // The runtime's `logs` selector matches every wood's log.
    const matches = (block: string) => block === name || (name === "logs" && block.endsWith("_log"));
    return [...this.world].filter(([, block]) => matches(block))
      .map(([key, block]) => {
        const [x, y, z] = key.split(",").map(Number) as [number, number, number];
        const situation = this.situations[key];
        return { x, y, z, name: block, ...(situation !== undefined && { situation }) };
      })
      .sort((a, b) => Math.hypot(a.x - at.x, a.y - at.y, a.z - at.z) - Math.hypot(b.x - at.x, b.y - at.y, b.z - at.z))
      .slice(0, limit);
  }

  /** Protected areas, oldest first; a test may seed them to stand for an earlier run. Own areas are owned by "self". */
  areas: ProtectedArea[] = [];
  private nextRegionId = 1;

  async protectRegion(request: AreaRequest): Promise<AreaOutcome> {
    this.submitted.push({ tool: "protect_region", input: { ...request } });
    const owner = request.owner ?? "self";
    const same = (a: Position, b: Position) => a.x === b.x && a.y === b.y && a.z === b.z;
    const existing = this.areas.find((area) => area.owner === owner && same(area.min, request.min) && same(area.max, request.max));
    if (existing !== undefined) return { status: "succeeded", area: existing };
    const area = { regionId: this.nextRegionId++, label: request.label, owner, min: request.min, max: request.max };
    this.areas.push(area);
    return { status: "succeeded", area };
  }

  async unprotectRegion(regionId: number): Promise<{ readonly status: "succeeded" } | { readonly status: "failed"; readonly error: string }> {
    this.submitted.push({ tool: "unprotect_region", input: { region_id: regionId } });
    const index = this.areas.findIndex((area) => area.regionId === regionId);
    if (index === -1) return { status: "failed", error: `[REGION_NOT_FOUND] There is no protected region #${regionId}.` };
    this.areas.splice(index, 1);
    return { status: "succeeded" };
  }

  async protectedRegions(): Promise<readonly ProtectedArea[]> {
    return [...this.areas];
  }

  /** Other bots' protected areas `peerRegions` answers (each with a `holder`, `regionId` -1), as set by a test: the tool's distance and dimension filters are not simulated (proved in `src/actions/view-protected-regions`). The request is parsed with the tool's own schema, so a radius the tool refuses rejects here too (plan 2026-11-28-sign-claims-a5 T20). */
  peers: ProtectedArea[] = [];
  /** Where each `peerRegions` read was asked around: the site, never the bot (plan sign-claims-a3 review focus). */
  readonly peerReads: { readonly center: Position; readonly radius: number }[] = [];

  async peerRegions(center: Position, radius: number): Promise<readonly ProtectedArea[]> {
    this.peerReads.push({ center, radius });
    parseViewProtectedRegionsRequest(peerRegionsInput(center, radius));
    return [...this.peers];
  }

  /** Others' sign claims `signClaims` answers, as set by a test: the SQL's own and dimension filters and order are not simulated (proved in `runtime-client.test.ts`). */
  claims: SignClaimFact[] = [];

  async signClaims(_self: string, _at: { readonly position: Position; readonly dimension: string }): Promise<readonly SignClaimFact[]> {
    return [...this.claims];
  }

  async readProtectedRegions(): Promise<KnowledgeRead<ProtectedArea>> {
    return { values: await this.protectedRegions(), complete: true };
  }

  async readEvents(): Promise<RuntimeEvents> {
    const messages = this.inbox;
    const hurts = this.hurtEvents;
    this.inbox = [];
    this.hurtEvents = [];
    return { messages, hurts };
  }

  /** Notes saved with `note_save`, oldest first; a test may seed them to stand for an earlier run. */
  notes: { readonly note: string; readonly context: string }[] = [];
  /**
   * The containers its character placed (`placed_containers`) or keeps in its own protected regions, as `knownContainers`
   * answers them: `dimension` (default overworld) and `placedBy` (default: the owner asked) are what the runtime's SQL
   * filters on (proved in `runtime-client.test.ts`), the nearest first is not simulated.
   */
  containers: (KnownContainer & { readonly dimension?: string; readonly placedBy?: string })[] = [];
  /** Every `knownContainers` question, in order. */
  readonly containerQueries: { readonly owner: string; readonly dimension: string }[] = [];

  async knownContainers(owner: string, _near: Position, _within: number, dimension: string): Promise<readonly KnownContainer[]> {
    this.containerQueries.push({ owner, dimension });
    const bare = (name: string) => name.replace(/^minecraft:/u, "");
    return this.containers.filter((known) => bare(known.dimension ?? "overworld") === bare(dimension) && (known.placedBy ?? owner) === owner);
  }

  /** Every SQL statement asked of `queryBotData`. */
  readonly queries: string[] = [];

  /** Answers any query with every saved note as `[note_id, context]`, newest first (the SQL is not run). */
  async queryBotData(sql: string): Promise<readonly (readonly (string | number | null)[])[]> {
    this.queries.push(sql);
    return this.notes.map((note, index) => [index + 1, note.context]).reverse();
  }

  async submit(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): Promise<ForegroundState> {
    if (this.refuseNext !== null) {
      const refusal = this.refuseNext;
      this.refuseNext = null;
      return refusal;
    }
    this.submitted.push({ tool, input });
    const thrown = this.throwNext[tool];
    if (thrown !== undefined) {
      delete this.throwNext[tool];
      throw new Error(thrown);
    }
    if (tool === "note_save") this.notes.push({ note: String(input.note), context: String(input.context) });
    const actionId = `action-${this.nextId++}`;
    this.actions.set(actionId, { tool, input, remaining: this.durations[tool] ?? 0, cancelled: false });
    return this.step(actionId);
  }

  async wait(actionId: string): Promise<ForegroundState> {
    // Yield to timers like a real network round trip, so pending loops never starve the test.
    await sleepMs(1);
    return this.step(actionId);
  }

  async cancel(actionId: string): Promise<void> {
    this.cancelled.push(actionId);
    const action = this.actions.get(actionId);
    if (action !== undefined) action.cancelled = true;
  }

  async close(): Promise<void> {}

  private carried(item: string): number {
    return this.snapshot.inventory.filter((stack) => stack.name === item).reduce((sum, stack) => sum + stack.count, 0);
  }

  /** Every item the recipe tree of `item` takes, the intermediate ones included. */
  private inputsOf(item: string, into: Set<string>): void {
    for (const need of this.recipes[item]?.needs ?? []) {
      into.add(need.item);
      this.inputsOf(need.item, into);
    }
  }

  private leaves(item: string, count: number, into: Map<string, number>, recipes?: NonNullable<CraftingNeeds["recipes"]>[number][]): void {
    const recipe = this.recipes[item];
    if (recipe === undefined) {
      into.set(item, (into.get(item) ?? 0) + count);
      return;
    }
    const applications = Math.ceil(count / recipe.makes);
    const ingredients = recipe.needs.map((need) => ({ item: need.item, count: need.count * applications }));
    for (const need of ingredients) this.leaves(need.item, need.count, into, recipes);
    recipes?.push({ result: item, ingredients });
  }

  /** Adds (or with a negative delta removes) carried items. */
  addItem(item: string, delta: number): void {
    const total = this.carried(item) + delta;
    const others = this.snapshot.inventory.filter((stack) => stack.name !== item);
    this.snapshot = { ...this.snapshot, inventory: total > 0 ? [...others, { name: item, count: total }] : others };
  }

  /** A `tend_crops` result for the plot: every cell but the middle planted (src/actions/tend-crops/contract.ts). */
  /** Replaces the `tend_crops` result the fake settles with, when a test needs a particular plot. */
  tendAfter: Readonly<Record<string, unknown>> | null = null;
  /** `before.crops` from T3's runtime contract; a harvest can replant the after-reading at stage zero. */
  tendBefore: Readonly<Record<string, number>> | null = null;
  /** Cells `tend_crops` leaves as they were, by reason: the fake then settles it as partial ([TEND_INCOMPLETE]). */
  tendSkipped: Readonly<Record<string, readonly { x: number; z: number }[]>> | null = null;
  /** The soils `tend_crops` reports tilled, by block name and cells. */
  tendTilledSoil: Readonly<Record<string, number>> = {};
  /** The blocks a hoe was used on without changing them, by block name and cells (`untillable`). */
  tendUntillable: Readonly<Record<string, readonly { x: number; z: number }[]>> = {};
  /** How such a tend settles: partial, or failed when no cell changed. */
  tendSkippedStatus: "partial" | "failed" = "partial";

  private collectResult(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
    const requested = Number(input.count ?? 1);
    return { status: "succeeded", collected: { requested, gained: requested, gainedByItem: {}, blocksBroken: this.collectBroken?.(input) ?? requested, brokenAt: [] } };
  }

  private tendResult(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
    const skipped = this.tendSkipped ?? {};
    if (this.tendAfter !== null) return { tended: { after: this.tendAfter, ...(this.tendBefore !== null && { before: { crops: this.tendBefore } }), skipped, tilledSoil: this.tendTilledSoil, untillable: this.tendUntillable } };
    const cells = (Math.abs(Number(input.x2) - Number(input.x1)) + 1) * (Math.abs(Number(input.z2) - Number(input.z1)) + 1) - 1;
    return { tended: { after: { crops: { "wheat age 0": cells }, emptyFarmland: 0, dryFarmland: 0, water: 1 }, skipped, tilledSoil: this.tendTilledSoil, untillable: this.tendUntillable } };
  }

  /** What a successful action does to the inventory (leaves only: the fake crafts in one go). */
  private applyEffects(tool: ForegroundTool, input: Readonly<Record<string, unknown>>): void {
    if (!this.simulateInventory) return;
    if (tool === "collect_block") {
      const block = String(input.block_name);
      // An exact cell is one block, dug out of the world.
      if (input.x !== undefined) this.world.set(`${String(input.x)},${String(input.y)},${String(input.z)}`, "air");
      this.addItem(FAKE_DROPS[block] ?? block, Number(input.count ?? 1));
    }
    if (tool === "pick_up_items") {
      for (const dropped of this.groundItems.filter((g) => input.item === undefined || g.item === input.item)) this.addItem(dropped.item, dropped.count);
      this.groundItems = this.groundItems.filter((g) => input.item !== undefined && g.item !== input.item);
    }
    if (tool === "collect_mob_drop") this.addItem(String(input.drop_name), Number(input.count ?? 1));
    if (tool === "use_bucket") {
      const full = `${String(input.liquid ?? "water")}_bucket`;
      const [from, to] = input.action === "fill" ? ["bucket", full] : [full, "bucket"];
      this.addItem(from, -1);
      this.addItem(to, 1);
      if (input.action === "pour") this.world.set(`${String(input.x)},${String(input.y)},${String(input.z)}`, "water");
    }
    if (tool === "tend_crops" && input.plant !== undefined) {
      const cells = (Math.abs(Number(input.x2) - Number(input.x1)) + 1) * (Math.abs(Number(input.z2) - Number(input.z1)) + 1) - 1;
      this.addItem(String(input.plant), -Math.min(cells, this.carried(String(input.plant))));
    }
    if (tool === "smelt_item") {
      const count = Number(input.count);
      const fuel = String(input.fuel_item_name);
      const input_ = String(input.item_name);
      const output = Object.entries(this.smelting).find(([, inputs]) => inputs.includes(input_))?.[0];
      if (output === undefined) throw new Error(`the fake cannot smelt ${input_}`);
      this.addItem(input_, -count);
      this.addItem(fuel, -Math.ceil(count / (this.fuels[fuel] ?? 1)));
      this.addItem(output, count);
    }
    if (tool === "craft_item") {
      for (const { item_name: item, count } of input.items as { item_name: string; count: number }[]) {
        // What the plan takes from the bag, carried intermediates first (as the planner does): packed_mud before mud.
        for (const used of this.plan([{ item, count }]).carried) this.addItem(used.item, -used.count);
        this.addItem(item, count);
      }
    }
  }

  private step(actionId: string): ForegroundState {
    const action = this.actions.get(actionId);
    if (action === undefined) return { state: "settled", actionId, status: "succeeded", error: null };
    if (action.cancelled) return { state: "settled", actionId, status: "cancelled", error: "cancelled by caller" };
    if (action.remaining > 0) {
      action.remaining -= 1;
      return { state: "pending", actionId };
    }
    if (action.tool === "drop_item" && this.dropOutcomes.length > 0) {
      const outcome = this.dropOutcomes.shift()!;
      outcome.effect?.();
      return { state: "settled", actionId, status: outcome.status, error: outcome.error, result: { status: outcome.status, drop: { dropped: outcome.dropped, recipient: outcome.recipient ?? null, ...(outcome.droppedAt !== null && { droppedAt: outcome.droppedAt ?? { x: 0, y: 64, z: 0 } }) } } };
    }
    const once = this.failNext[action.tool];
    if (once !== undefined) {
      delete this.failNext[action.tool];
      once.effect?.();
      return { state: "settled", actionId, status: once.status ?? "failed", error: once.error, ...(once.result !== undefined && { result: once.result }) };
    }
    const failure = this.failures[action.tool];
    if (failure !== undefined) {
      const result = this.failureResults[action.tool];
      return { state: "settled", actionId, status: "failed", error: failure, ...(result !== undefined && { result }) };
    }
    const success = this.succeedNext[action.tool];
    if (success !== undefined) {
      delete this.succeedNext[action.tool];
      success.effect?.();
      return { state: "settled", actionId, status: "succeeded", error: null, result: success.result };
    }
    this.applyEffects(action.tool, action.input);
    this.succeedEffects[action.tool]?.(action.input);
    if (action.tool === "navigate" && this.walkOnNavigate) {
      // It reaches the ground asked for, at the height it stands.
      this.snapshot = { ...this.snapshot, position: { x: Number(action.input.x), y: this.snapshot.position.y, z: Number(action.input.z) } };
    }
    const result = action.tool === "fight_player" && this.fightEvidence !== null ? { status: "succeeded", fight: this.fightEvidence, handoff: null } : action.tool === "tend_crops" ? this.tendResult(action.input) : action.tool === "collect_block" ? this.collectResult(action.input) : action.tool === "place_sign" ? { status: "succeeded", sign: { target: { x: action.input.x, y: action.input.y, z: action.input.z }, block: null, facing: action.input.facing, attach: action.input.attach ?? "ground", lines: [...(action.input.lines as string[]), "", "", ""].slice(0, 4), confirmed: true, placed: action.input.fill_blank !== true } } : undefined;
    if (action.tool === "tend_crops" && this.tendSkipped !== null) {
      const cells = Object.values(this.tendSkipped).reduce((sum, list) => sum + list.length, 0);
      return { state: "settled", actionId, status: this.tendSkippedStatus, error: `[TEND_INCOMPLETE] ${cells} cells could not be farmed; see skipped.`, result };
    }
    return { state: "settled", actionId, status: "succeeded", error: null, ...(result !== undefined && { result }) };
  }
}
