import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { Vec3 } from "vec3";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../test-support/fake-bot/index.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { formatViewBlockDropsResult, parseViewBlockDropsRequest, viewBlockDrops as readDrops } from "./index.js";
import { nearestExploredBiome } from "./explored-biome.js";
import { createMinecraftRuntime } from "../../runtime/minecraft-runtime.js";
import { mobSightingsOf } from "../../world/mob-sightings.js";

async function viewBlockDrops(bot: Parameters<typeof readDrops>[0], request: Parameters<typeof readDrops>[1], context: Parameters<typeof readDrops>[2]) {
  const data = temporaryBotData();
  try { return await readDrops(bot, request, context, data, 1.5); } finally { data.close(); }
}

/** A bot on 1.21.4's registry that reports `version` as its server's, in `dimension`, with the `loaded` mobs around it. */
function bot(version: string, dimension = "overworld", loaded: readonly string[] = []) {
  const registry = minecraftData("1.21.4");
  const entities = Object.fromEntries(loaded.map((name, index) => [index + 2, { name, entityType: registry.entitiesByName[name]!.id, position: new Vec3(index + 3, 64, 0) }]));
  const { bot } = createFakeBot({ version: "1.21.4", dimension, entities });
  bot.version = version;
  return bot;
}

test("an unloaded source says where it was last seen alive", async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const cowType = minecraftData("1.21.4").entitiesByName.cow!.id;
  const h = createFakeBot({ clock, server: { startAge: 1000 }, position: new Vec3(80, 64, -40), entities: {
    2: { name: "cow", entityType: cowType, position: new Vec3(210, 64, -40) },
    3: { name: "cow", entityType: cowType, position: new Vec3(210, 64, -40) },
    4: { name: "cow", entityType: cowType, position: new Vec3(210, 64, -40) },
  } });
  const added = listenersAddedSince(h.bot);
  const options = { botData: { storage: { kind: "temporary" as const }, identity: { worldId: "sightings", scope: { kind: "bot" as const, botId: "bot" } } } };
  const runtime = await createMinecraftRuntime(h.bot, options);
  assert.ok(added("entityGone") >= 1);
  assert.ok(added("entityDead") >= 1);
  try {
    for (const id of [2, 3, 4]) h.entities.remove(id);
    await h.clock.advance(240_000);
    const nearer = h.entities.spawn({ name: "cow", entityType: cowType, position: new Vec3(150, 64, -40) });
    h.entities.remove(nearer.id);
    const result = await viewBlockDrops(h.bot, parseViewBlockDropsRequest({ items: ["beef"] }), {});
    const cow = result.drops.items[0]!.mobs.find((source) => source.mob === "cow")!;
    assert.equal(cow.loaded, 0);
    assert.deepEqual(cow.sightings, [
      { x: 150, y: 64, z: -40, distance: 70, minutesAgo: 0, count: 1 },
      { x: 210, y: 64, z: -40, distance: 130, minutesAgo: 4, count: 3 },
    ]);
    h.entities.spawn({ name: "cow", entityType: cowType, position: new Vec3(81, 64, -40) });
    const loaded = await viewBlockDrops(h.bot, parseViewBlockDropsRequest({ items: ["beef"] }), {});
    const again = loaded.drops.items[0]!.mobs.find((source) => source.mob === "cow")!;
    assert.equal(again.loaded, 1);
    assert.equal(again.sightings, undefined);
  } finally { await runtime.close(); }
  assert.equal(added("entityGone"), 0);
  assert.equal(added("entityDead"), 0);
  assert.equal(mobSightingsOf(h.bot), undefined);
  await runtime.close();
  const reopened = await createMinecraftRuntime(h.bot, options);
  try { assert.deepEqual(mobSightingsOf(h.bot)?.places("cow", h.bot.time.age), []); } finally { await reopened.close(); }
});

test("items list the blocks an ordinary break gathers them from; blocks list everything they drop", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["raw_iron", "wheat_seeds"], blocks: ["wheat"] }), {});
  assert.equal(result.status, "succeeded");
  assert.equal(result.drops.dataVersion, "1.21.4");
  assert.deepEqual(result.drops.items.find((entry) => entry.item === "raw_iron")?.sources.map((source) => source.block).toSorted(), ["deepslate_iron_ore", "iron_ore"]);
  const seeds = result.drops.items.find((entry) => entry.item === "wheat_seeds")!.sources;
  assert.deepEqual(seeds[0], { block: seeds[0]!.block, chance: 0.125, planted: false });
  assert.deepEqual(seeds.at(-1), { block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" });
  assert.deepEqual(result.drops.blocks, [{
    block: "wheat",
    drops: [
      { item: "wheat", chance: 1, state: { age: "7" } },
      { item: "wheat_seeds", chance: 1 },
      { item: "wheat_seeds", chance: 1, state: { age: "7" } },
    ],
  }]);
  const blocksOnly = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ blocks: ["wheat"] }), {});
  assert.equal(blocksOnly.status, "succeeded");
  assert.deepEqual(blocksOnly.drops.items, []);
  assert.deepEqual(blocksOnly.drops.blocks, result.drops.blocks);
  const text = formatViewBlockDropsResult(result);
  assert.match(text, /raw_iron: from (deepslate_iron_ore|iron_ore)/u);
  assert.match(text, /wheat: wheat when age=7; wheat_seeds; wheat_seeds when age=7/u);
  assert.match(text, /wheat \(planted crop, from wheat_seeds\)/u);
});

test("a planted source names the item the crop is planted from, a wild one names none", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["wheat", "wheat_seeds", "carrot", "beetroot"] }), {});
  const sources = (item: string) => result.drops.items.find((entry) => entry.item === item)!.sources;
  assert.deepEqual(sources("wheat").filter((source) => source.planted).map(({ block, seed }) => ({ block, seed })), [{ block: "wheat", seed: "wheat_seeds" }]);
  assert.ok(sources("wheat_seeds").filter((source) => !source.planted).every((source) => !("seed" in source)));
  assert.equal(sources("carrot").find((source) => source.block === "carrots")?.seed, "carrot");
  assert.equal(sources("beetroot").find((source) => source.block === "beetroots")?.seed, "beetroot_seeds");
});

test("items also list the mobs that drop them, hostile ones marked", async () => {
  // Live 2026-10-04: with block loot tables only, a bed's wool was planned from string, never from sheep.
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["white_wool", "beef", "string"] }), {});
  const mobs = (item: string) => result.drops.items.find((entry) => entry.item === item)!.mobs;
  assert.deepEqual(mobs("white_wool").map(({ mob, chance, hostile, spawnsInDimension, loaded }) => ({ mob, chance, hostile, spawnsInDimension, loaded })), [{ mob: "sheep", chance: 1, hostile: false, spawnsInDimension: true, loaded: 0 }]);
  assert.ok(mobs("beef").some((source) => source.mob === "cow" && !source.hostile));
  assert.ok(mobs("string").some((source) => source.mob === "spider" && source.hostile));
  assert.match(formatViewBlockDropsResult(result), /white_wool: from white_wool; hunted from sheep/u);
});

test("mob sources are ordered by loaded, then spawning in the bot's dimension, with hostile from the hunt category", async () => {
  const request = parseViewBlockDropsRequest({ items: ["porkchop"] });
  const mobs = async (dimension: string, loaded: readonly string[] = []) =>
    (await viewBlockDrops(bot("1.21.4", dimension, loaded), request, {})).drops.items[0]!.mobs;
  assert.equal((await mobs("overworld"))[0]!.mob, "pig");
  assert.equal((await mobs("the_nether"))[0]!.mob, "hoglin");
  assert.equal((await mobs("overworld", ["hoglin", "hoglin"]))[0]!.mob, "hoglin");
  assert.equal((await mobs("overworld", ["hoglin", "hoglin"]))[0]!.loaded, 2);
  const hoglin = (await mobs("overworld")).find((source) => source.mob === "hoglin")!;
  assert.deepEqual({ hostile: hoglin.hostile, spawnsInDimension: hoglin.spawnsInDimension }, { hostile: true, spawnsInDimension: false });
});

test("at least one item or block is asked; unknown names and versions without data are reported", async () => {
  assert.throws(() => parseViewBlockDropsRequest({}), /items or blocks/u);
  const unknown = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["moon_rock"], blocks: ["stone", "moon_block"] }), {});
  assert.equal(unknown.status, "failed");
  assert.match(unknown.error ?? "", /^\[UNKNOWN_DROP_NAMES\] .*moon_rock, moon_block/u);
  assert.deepEqual(unknown.drops.blocks.map(({ block }) => block), ["stone"]);

  const older = await viewBlockDrops(bot("1.20.1"), parseViewBlockDropsRequest({ items: ["raw_iron"] }), {});
  assert.equal(older.status, "failed");
  assert.match(older.error ?? "", /^\[DROP_DATA_UNAVAILABLE\]/u);
});

test("the text names the loaded count and a source that does not spawn in this dimension", async () => {
  const result = await viewBlockDrops(bot("1.21.4", "overworld", ["hoglin"]), parseViewBlockDropsRequest({ items: ["porkchop"] }), {});
  assert.match(formatViewBlockDropsResult(result), /hunted from hoglin \(hostile\) \(1 loaded\); margin unknown, pig/u);
  const quiet = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["porkchop"] }), {});
  assert.match(formatViewBlockDropsResult(quiet), /hoglin \(hostile\) \(none loaded; spawns only in the_nether\); margin unknown/u);
});

test("frontier lookup chooses the nearest matching biome, resolving ties and ignoring other dimensions", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const b = bot("1.21.4"); b.entity.position = new Vec3(15, 64, 8);
  const request = parseViewBlockDropsRequest({ items: ["beef"] });
  const explored = async () => (await readDrops(b, request, {}, data, 1.5)).drops.items[0]!.mobs.find((source) => source.mob === "mooshroom")!.explored;
  assert.equal(await explored(), null);
  data.transaction((db) => {
    db.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES ('the_nether|0|0', 'the_nether', 0, 0, 'a', 'b', 0)").run();
    db.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES ('the_nether|0|0', 'mushroom_fields', 1)").run();
  });
  assert.equal(await explored(), null);
  data.transaction((db) => {
    const chunk = db.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES (?, ?, ?, 0, 'a', 'b', 0)");
    const biome = db.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES (?, ?, 1)");
    for (const [key, dimension, x] of [["overworld|-1|0", "overworld", -1], ["overworld|1|0", "overworld", 1]] as const) {
      chunk.run(key, dimension, x); biome.run(key, "mushroom_fields");
    }
    biome.run("overworld|1|0", "forest");
  });
  assert.deepEqual(nearestExploredBiome(data, "overworld", ["mushroom_fields"], { x: 15, z: 8 }), { biome: "mushroom_fields", x: 24, z: 8, distance: 9 });
  assert.deepEqual(nearestExploredBiome(data, "overworld", ["mushroom_fields", "forest"], { x: 15, z: 8 }), { biome: "forest", x: 24, z: 8, distance: 9 });
  assert.deepEqual(nearestExploredBiome(data, "overworld", ["mushroom_fields", "forest"], { x: 8, z: 8 }), { biome: "mushroom_fields", x: -8, z: 8, distance: 16 });
  assert.equal(nearestExploredBiome(data, "the_end", ["mushroom_fields"], { x: 15, z: 8 }), null);
  const result = await readDrops(b, request, {}, data, 1.5);
  assert.deepEqual(result.drops.items[0]!.mobs.find((source) => source.mob === "mooshroom")!.explored, { biome: "mushroom_fields", x: 24, z: 8, distance: 9 });
  assert.match(formatViewBlockDropsResult(result), /explored mushroom_fields within 16 blocks of you/u);
  b.entity.position = new Vec3(19, 64, 8);
  const near = await readDrops(b, request, {}, data, 1.5);
  assert.deepEqual(near.drops.items[0]!.mobs.find((source) => source.mob === "mooshroom")!.explored, { biome: "mushroom_fields", x: 24, z: 8, distance: 5 });
  assert.match(formatViewBlockDropsResult(near), /mooshroom[^;]*explored mushroom_fields within 16 blocks of you; none loaded/u);
});

test("loaded counts use valid registry types, and combat text distinguishes priced, unknown and unpriced melee", async () => {
  const b = bot("1.21.4", "overworld", ["hoglin", "hoglin", "pig"]);
  b.entities[2]!.isValid = false;
  b.entities[4]!.name = "hoglin";
  const result = await viewBlockDrops(b, parseViewBlockDropsRequest({ items: ["porkchop", "cod", "gunpowder", "beef"] }), {});
  const hoglin = result.drops.items[0]!.mobs.find((source) => source.mob === "hoglin")!;
  assert.equal(hoglin.loaded, 1);
  assert.deepEqual(hoglin.elsewhere, ["the_nether"]);
  assert.equal(result.drops.items[0]!.mobs.find((source) => source.mob === "pig")!.loaded, 1);
  const cod = result.drops.items[1]!.mobs;
  const mooshroom = result.drops.items[3]!.mobs.find((source) => source.mob === "mooshroom")!;
  assert.deepEqual(mooshroom.biomes, ["mushroom_fields"]);
  assert.equal(mooshroom.spawnData, true);
  assert.equal(mooshroom.explored, null);
  assert.equal(mooshroom.fight, undefined);
  const guardian = cod.find((source) => source.mob === "guardian")!;
  assert.equal(Number(guardian.fight?.margin?.toFixed(2)), 0.22);
  assert.equal(guardian.fight?.fightMargin, 1.5);
  assert.equal(guardian.fight?.estimate, "species");
  assert.equal(Number(cod.find((source) => source.mob === "dolphin")!.fight!.margin!.toFixed(2)), 1.33);
  const text = formatViewBlockDropsResult(result);
  assert.match(text, /margin 1\.33 \(fight_margin 1\.5\)/u);
  assert.match(text, /margin unknown/u);
  assert.match(text, /creeper \(hostile\).*melee margin not priced/u);
});

test("a kept sighting place is worded before the spawn text, and only while none is loaded", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["beef"] }), {});
  const source = result.drops.items[0]!.mobs[0]!;
  const format = (mob: typeof source) => formatViewBlockDropsResult({ ...result, drops: { ...result.drops,
    items: [{ item: "beef", sources: [], mobs: [mob] }] } });
  const place = { x: 1158, y: 64, z: -2335, distance: 128, minutesAgo: 3, count: 1 };
  const base = { ...source, mob: "sheep", chance: 1, loaded: 0, spawnData: true, biomes: ["plains"], elsewhere: [], explored: null, hostile: false, sightings: [place] };
  assert.match(format(base), /hunted from sheep \(none loaded; go_to X Z walks to one: a sheep went out of sight 3 minutes ago at 1158 -2335, 128 blocks from you; spawns in plains, none explored\)/u);
  assert.match(format({ ...base, loaded: 2 }), /hunted from sheep \(2 loaded\)/u);
});

test("formatting names each whereabouts and margin form", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["beef"] }), {});
  const source = result.drops.items[0]!.mobs[0]!;
  const format = (mob: typeof source) => formatViewBlockDropsResult({ ...result, drops: { ...result.drops,
    items: [{ item: "beef", sources: [], mobs: [mob] }] } });
  const base = { ...source, loaded: 0, spawnData: true, biomes: [], elsewhere: [], explored: null, hostile: false };
  assert.match(format({ ...base, biomes: ["plains"] }), /\(none loaded; spawns in plains, none explored\)/u);
  assert.match(format({ ...base, biomes: ["a_biome", "b_biome", "c_biome"] }), /spawns in a_biome, b_biome, c_biome, none explored\)/u);
  assert.match(format({ ...base, biomes: ["a_biome", "b_biome", "c_biome", "d_biome"] }), /spawns in a_biome, b_biome, c_biome and 1 more, none explored\)/u);
  assert.match(format({ ...base, biomes: ["a_biome", "b_biome", "c_biome", "d_biome", "e_biome"], explored: { biome: "plains", x: 12, z: -40, distance: 140 } }),
    /\(nearest explored plains at 12 -40, 140 blocks away; none loaded; spawns in a_biome, b_biome, c_biome and 2 more\)/u);
  assert.match(format(base), /\(none loaded; no biome spawner lists it: it may spawn only in structures\)/u);
  assert.match(format({ ...base, spawnData: false }), /no spawn data for this version/u);
  for (const margin of [1.49, 1.5, 1.51]) {
    assert.ok(format({ ...base, fight: { margin, fightMargin: 1.5, estimate: "species" } }).includes(`margin ${margin.toFixed(2)} (fight_margin 1.5)`));
  }
});

test("an unknown item that is a mob is answered with its drops", async () => {
  const unknown = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ items: ["cow", "raw_beef"] }), {});
  assert.equal(unknown.status, "failed");
  assert.match(unknown.error ?? "", /cow is a mob, not an item: it drops beef, leather \(get_items beef hunts it\), raw_beef \(closest: beef, cooked_beef\)/u);
});

test("mobs lists a mob's spawn biomes, nearest explored biome and loaded count", async (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const b = bot("1.21.4"); b.entity.position = new Vec3(15, 64, 8);
  data.transaction((db) => {
    db.prepare("INSERT INTO frontier_chunks (chunk_key, dimension, chunk_x, chunk_z, first_observed_at, scanned_at, surface_water_fraction) VALUES ('overworld|0|0', 'overworld', 0, 0, 'a', 'b', 0)").run();
    db.prepare("INSERT INTO frontier_chunk_biomes (chunk_key, biome, sample_count) VALUES ('overworld|0|0', 'plains', 1)").run();
  });
  const result = await readDrops(b, parseViewBlockDropsRequest({ mobs: ["sheep"] }), {}, data, 1.5);
  assert.equal(result.status, "succeeded");
  assert.equal(result.drops.mobs.length, 1);
  const sheep = result.drops.mobs[0]!;
  assert.equal(sheep.mob, "sheep");
  assert.ok(sheep.biomes.includes("plains"));
  assert.equal(sheep.loaded, 0);
  assert.equal("chance" in sheep, false);
  assert.deepEqual(sheep.explored, { biome: "plains", x: 8, z: 8, distance: 7 });
});

test("mobs leaves out a word that is no entity", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ mobs: ["porkchop"] }), {});
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.drops.mobs, []);
});

test("names classifies a word by every registry", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ names: ["short_grass", "plains", "sheep", "experience_orb", "villager", "armor_stand", "porkchop", "nether_wastes", "lush_caves"] }), {});
  assert.equal(result.status, "succeeded");
  const fact = (name: string) => result.drops.names.find((entry) => entry.name === name)!;
  const kinds = ({ block, item, mob, creature, biome }: (typeof result.drops.names)[number]) => ({ block, item, mob, creature, biome });
  assert.deepEqual(kinds(fact("short_grass")), { block: true, item: true, mob: false, creature: false, biome: false });
  assert.deepEqual(kinds(fact("sheep")), { block: false, item: false, mob: true, creature: true, biome: false });
  assert.deepEqual(kinds(fact("villager")), { block: false, item: false, mob: true, creature: true, biome: false });
  assert.deepEqual(kinds(fact("experience_orb")), { block: false, item: false, mob: true, creature: false, biome: false });
  assert.deepEqual(kinds(fact("armor_stand")), { block: false, item: true, mob: true, creature: false, biome: false });
  assert.deepEqual(kinds(fact("porkchop")), { block: false, item: true, mob: false, creature: false, biome: false });
  assert.deepEqual(kinds(fact("plains")), { block: false, item: false, mob: false, creature: false, biome: true });
  assert.ok(fact("plains").biomeDimension?.endsWith("overworld"));
  assert.notEqual(fact("plains").biomeCategory, null);
  assert.ok(fact("nether_wastes").biomeDimension?.endsWith("the_nether"));
  assert.equal(fact("lush_caves").biomeCategory, "underground");
  assert.equal(fact("sheep").biomeDimension, null);
  assert.equal(fact("sheep").biomeCategory, null);
  for (const entry of result.drops.names) assert.deepEqual(entry.closest, []);
});

test("names gives the closest names measured on 1.21.4, and a name that is nothing is still a valid call", async () => {
  const closest = async (...names: string[]) => {
    const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ names }), {});
    assert.equal(result.status, "succeeded");
    return Object.fromEntries(result.drops.names.map((entry) => [entry.name, entry.closest]));
  };
  const measured = await closest("village", "none", "grass", "berry_bush", "mushroom_field", "water_source", "temple", "moon_rock");
  assert.deepEqual(measured.village, ["villager", "pillager"]);
  assert.deepEqual(measured.none, ["bone", "vine", "stone"]);
  assert.deepEqual(measured.grass, ["tall_grass", "grass_block", "short_grass", "glass", "ghast"]);
  assert.equal(measured.berry_bush?.[0], "sweet_berry_bush");
  assert.deepEqual(measured.mushroom_field, ["mushroom_fields"]);
  assert.deepEqual(measured.water_source, []);
  assert.deepEqual(measured.temple, []);
  assert.deepEqual(measured.moon_rock, []);
});

test("a call with only mobs or names is valid; one with nothing is refused", () => {
  assert.deepEqual(parseViewBlockDropsRequest({ names: ["plains"] }).names, ["plains"]);
  assert.deepEqual(parseViewBlockDropsRequest({ mobs: ["sheep"] }).mobs, ["sheep"]);
  assert.throws(() => parseViewBlockDropsRequest({}), /items or blocks \(or mobs or names\)/u);
});

test("names reads biomes from the server's registry: a biome it sends is one, whether minecraft-data knows it or not", async () => {
  const b = bot("1.21.4");
  // A copy of the registry with one biome the static data lacks: the fake's registry is shared by every bot of the version.
  b.registry = Object.assign(Object.create(b.registry), { biomesArray: [...b.registry.biomesArray, { id: 99, name: "alpine_grove" }] }) as typeof b.registry;
  const result = await viewBlockDrops(b, parseViewBlockDropsRequest({ names: ["alpine_grove", "alpine_gruve"] }), {});
  assert.equal(result.status, "succeeded");
  const [grove, gruve] = result.drops.names;
  assert.equal(grove!.biome, true);
  assert.equal(grove!.biomeDimension, null, "minecraft-data does not know it, so it has no dimension");
  assert.equal(grove!.biomeCategory, null);
  assert.deepEqual(grove!.closest, []);
  assert.ok(gruve!.closest.includes("alpine_grove"), `closest of a misspelt biome: ${gruve!.closest.join(", ")}`);
});

test("a names-only or mobs-only call succeeds on a version with no drop data", async () => {
  const names = await viewBlockDrops(bot("1.20.1"), parseViewBlockDropsRequest({ names: ["plains"] }), {});
  assert.equal(names.status, "succeeded");
  assert.equal(names.drops.names[0]!.biome, true);
  const mobs = await viewBlockDrops(bot("1.20.1"), parseViewBlockDropsRequest({ mobs: ["sheep"] }), {});
  assert.equal(mobs.status, "succeeded");
  assert.equal(mobs.drops.mobs[0]!.spawnData, false);
});

test("the text gives a mob line its colon, a name its kinds, biome or closest names", async () => {
  const result = await viewBlockDrops(bot("1.21.4"), parseViewBlockDropsRequest({ mobs: ["sheep", "experience_orb"], names: ["sheep", "plains", "village", "water_source"] }), {});
  const lines = formatViewBlockDropsResult(result).split("\n");
  assert.ok(lines.some((line) => /^- sheep: \(none loaded; spawns in .+, none explored\)$/u.test(line)), "a mob line with its colon");
  assert.ok(lines.includes("- experience_orb: (none loaded; no biome spawner lists it: it may spawn only in structures)"));
  assert.ok(lines.includes("- sheep: mob, creature"), "a name's kinds");
  assert.ok(lines.some((line) => /^- plains: biome \(overworld, .+\)$/u.test(line)), "a biome with its dimension and category");
  assert.ok(lines.includes("- village: no Minecraft name (closest: villager, pillager)"));
  assert.ok(lines.includes("- water_source: no Minecraft name"));
});

test("mobs count the loaded ones and say whether they spawn in the bot's dimension", async () => {
  const loaded = await viewBlockDrops(bot("1.21.4", "overworld", ["sheep"]), parseViewBlockDropsRequest({ mobs: ["sheep"] }), {});
  assert.deepEqual({ loaded: loaded.drops.mobs[0]!.loaded, spawnsInDimension: loaded.drops.mobs[0]!.spawnsInDimension, sightings: loaded.drops.mobs[0]!.sightings }, { loaded: 1, spawnsInDimension: true, sightings: undefined });
  const nether = await viewBlockDrops(bot("1.21.4", "the_nether"), parseViewBlockDropsRequest({ mobs: ["sheep"] }), {});
  assert.deepEqual({ loaded: nether.drops.mobs[0]!.loaded, spawnsInDimension: nether.drops.mobs[0]!.spawnsInDimension, elsewhere: nether.drops.mobs[0]!.elsewhere }, { loaded: 0, spawnsInDimension: false, elsewhere: ["overworld"] });
});

test("mobs and names take at most 16 names: 16 is accepted, 17 is refused, for each list", () => {
  const words = (count: number) => Array.from({ length: count }, (_, index) => "a".repeat(index + 1));
  for (const key of ["items", "blocks", "mobs", "names"] as const) {
    assert.equal(parseViewBlockDropsRequest({ [key]: words(16) })[key].length, 16, `${key}: 16 names`);
    assert.throws(() => parseViewBlockDropsRequest({ [key]: words(17) }), /16/u, `${key}: 17 names`);
  }
});
