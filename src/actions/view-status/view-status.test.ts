import assert from "node:assert/strict";
import test from "node:test";
import { parseViewStatusRequest, viewStatusResultSchema } from "./contract.js";
import { createViewStatusAction, formatViewStatusResult, observeLiveSituation } from "./view-status.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { idleActivity, registry, FEET, loaded, liveBot } from "./view-status-fixtures.test.js";
import { emitFakeTags } from "../../test-support/fake-bot/fake-bot-tags.js";
import { watchServerTags } from "../../world/server-tags.js";
import { recordFireContact } from "../../survival/perception/burn.js";
import { DEFAULT_NAVIGATION_POLICY } from "../../survival/policy/contract.js";
import { setNavigationPolicyProvider } from "../../survival/state/navigation-policy.js";
import { createFakeBot } from "../../test-support/fake-bot/index.js";
import { Vec3 } from "vec3";
import { CombatPerception } from "../../survival/perception/combat/observations.js";
import { FoeMarks } from "../../survival/state/foe-marks.js";

test("status names unknown melee cost instead of pricing a hoglin harmless", (t) => {
  const { bot } = createFakeBot({ entities: { 2: { name: "hoglin", position: new Vec3(2.5, 64, 0.5) } } });
  const situation = observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  assert.equal(Reflect.get(situation.nearby.hostiles[0]!.threat, "unknownMelee"), true);
  assert.equal(situation.nearby.fight!.margin, null);
  assert.match(formatViewStatusResult({ status: "succeeded", situation }), /unknown melee.*hoglin.*keep away, or hunt_mob it to fight anyway/i);
  assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation }), /no damaging contact is priced/);
});

test("status uses observed hit damage and does not price a distant hostile", (t) => {
  const { bot, combat } = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(4.5, 64, 0.5) } } });
  using perception = new CombatPerception(bot, new FoeMarks());
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  combat.hurtBot(4, 2);
  const context = { perception, resolvedIds: perception.resolvedIds, attackerIds: perception.attackerIds, foes: perception.foes };
  const situation = observeLiveSituation(bot, data, idleActivity, () => null, () => 1.5, context);
  assert.equal(situation.nearby.hostiles[0]!.threat.damagePerHit, 4);
  bot.entities[2]!.position = new Vec3(12.5, 64, 0.5);
  const distant = observeLiveSituation(bot, data, idleActivity);
  assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation: distant }), /clearing damaging contacts/);
});

test("status assesses nearby hostiles and reports the fight estimate", (t) => {
  const { bot } = createFakeBot({ entities: { 2: { name: "zombie", position: new Vec3(4.5, 64, 0.5) } } });
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const situation = observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(situation.nearby.hostiles[0]!.threat, { damagePerHit: 3, hitsToKillYou: 7, yourHitsToKill: 22, explodes: false, unknownMelee: false });
  assert.ok(Math.abs(situation.nearby.fight!.margin! - 0.606) < 0.001);
  assert.equal(situation.nearby.fight!.fightMargin, 1.5);
  assert.equal(situation.nearby.fight!.weapon, null);
  assert.equal(observeLiveSituation(bot, data, idleActivity, () => null, () => 2).nearby.fight!.fightMargin, 2);
  assert.match(formatViewStatusResult({ status: "succeeded", situation }), /zombie x1: you need 22 hits each \(bare hands\), clearing damaging contacts in contact range or observed attacking costs ~33 of 20 health; margin 0\.6 < 1\.5/);
  bot.entities[2]!.position = new Vec3(40, 64, 0.5);
  assert.equal(observeLiveSituation(bot, data, idleActivity).nearby.fight, null);
  const creeper = createFakeBot({ entities: { 3: { name: "creeper", position: new Vec3(4.5, 64, 0.5) } } }).bot;
  const threat = observeLiveSituation(creeper, data, idleActivity).nearby.hostiles[0]!.threat;
  assert.equal(threat.explodes, true);
  assert.equal(threat.damagePerHit, null);
});

test("status exposes open-sky policy and the planned or reached exit, with a null default", (t) => {
  const bot = liveBot();
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  assert.deepEqual(observeLiveSituation(bot, data, idleActivity).navigation, { reportOpenSky: false, coverExit: null });
  setNavigationPolicyProvider(bot, () => ({ ...DEFAULT_NAVIGATION_POLICY, report_open_sky: true }));
  const coverExit = { at: { x: 4, y: 64, z: 0 }, plannedAt: "2026-11-09T00:00:00.000Z", reached: true };
  const situation = observeLiveSituation(bot, data, idleActivity, () => coverExit);
  assert.deepEqual(viewStatusResultSchema.parse({ status: "succeeded", situation }).situation.navigation, { reportOpenSky: true, coverExit });
});

test("status reports the burn estimate only while burning", (t) => {
  const bot = liveBot();
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const index = bot.registry.entitiesByName.player!.metadataKeys!.indexOf("shared_flags");
  Reflect.set(bot.entity.metadata, index, 1);
  recordFireContact(bot, "lava", bot.time.age);
  assert.deepEqual(observeLiveSituation(bot, data, idleActivity).vitals.burn, { ticks: 300, hp: 15 });
  Reflect.set(bot.entity.metadata, index, 0);
  assert.equal(observeLiveSituation(bot, data, idleActivity).vitals.burn, null);
});
test("reports the observed clock without predicting daylight outside the Overworld", (t) => {
  // Servers may supply a custom dimension beyond Mineflayer's built-in union.
  for (const dimension of ["the_nether", "the_end", "custom_dimension"]) {
    // The time of day is the server's (`bot.time` is re-read from it), so the scene starts at 11934.
    const bot = liveBot({ timeOfDay: 11934 });
    Object.assign(bot.game, { dimension });
    bot.isSleeping = false;
    const situation = observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
    const result = viewStatusResultSchema.parse({ status: "succeeded", situation });
    assert.equal(result.situation.dimension, dimension, dimension);
    assert.deepEqual(
      result.situation.clock,
      {
        timeOfDay: 11934,
        phase: null,
        ticksUntilChange: null,
        minutesUntilChange: null,
        sleeping: false,
        raining: false,
      },
      dimension,
    );
    const markdown = formatViewStatusResult(result);
    assert.match(markdown, /World clock 11934/, dimension);
    assert.match(
      markdown,
      dimension === "custom_dimension"
        ? /daylight cycle unknown for this dimension/
        : /no daylight cycle in this dimension/,
      dimension,
    );
    assert.doesNotMatch(markdown, /night falls|day breaks|\(day\)|\(night\)/, dimension);
  }
});

test("reports vitals, the clock, position, inventory, and loaded neighbours from the live bot", (t) => {
  assert.deepEqual(parseViewStatusRequest(undefined), {});
  assert.deepEqual(parseViewStatusRequest({}), {});
  assert.throws(() => parseViewStatusRequest({ radius: 8 }), "the range is the action's, not the caller's");

  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const situation = observeLiveSituation(liveBot(), data, idleActivity);

  assert.equal(situation.botId, "TestBot");
  assert.deepEqual(situation.vitals, { health: 18.1, food: 12, saturation: 0.4, airSupplyTicks: null, burning: null, burn: null, armour: null, armourToughness: null });
  assert.deepEqual(situation.clock, {
    timeOfDay: 13826,
    phase: "night",
    ticksUntilChange: 9633,
    minutesUntilChange: 8,
    sleeping: true,
    raining: false,
  });
  assert.deepEqual(situation.position, {
    x: -9.5,
    y: 99,
    z: 18.68,
    chunkX: -1,
    chunkZ: 1,
    headingDegrees: 270,
    onGround: true,
    inWater: false,
    // Mineflayer's physics writes the body's lava test onto the entity every tick (prismarine-physics
    // `PlayerState.apply`, index.js:859), so a live bot reports false here; no contract check covers it yet.
    inLava: false,
  });
  // Vanilla tools and armour carry their durability from the item data (prismarine-item reads `maxDurability` from
  // the registry, `durabilityUsed` 0 on a fresh stack); no contract check covers it yet.
  assert.deepEqual(situation.inventory, {
    usedSlots: 3,
    freeSlots: 33,
    stacks: [
      { slot: 5, location: "head", name: "diamond_helmet", count: 1, held: false, durability: { remaining: 363, maximum: 363 }, families: ["helmet"] },
      { slot: 9, location: "main", name: "cobblestone", count: 64, held: false, durability: null, families: [] },
      { slot: 10, location: "main", name: "cobblestone", count: 12, held: false, durability: null, families: [] },
      { slot: 36, location: "hotbar", name: "stone_pickaxe", count: 1, held: true, durability: { remaining: 131, maximum: 131 }, families: ["pickaxe"] },
      { slot: 45, location: "off-hand", name: "shield", count: 1, held: false, durability: { remaining: 336, maximum: 336 }, families: ["shield"] },
    ],
    foods: [],
  });
  // Players, the bot's own entity, and dropped items are in no mob category, and
  // the loaded-mob summary reaches entities the bounded threat list cannot: the
  // slime sixty blocks off is loaded but outside the sixteen-block hostile range.
  assert.deepEqual(situation.nearby, {
    rangeBlocks: 16,
    players: [
      { username: "Faraway", distance: null, position: null },
      { username: "Scout", distance: 5.3, position: { x: -12, y: 99, z: 14 } },
    ],
    hostiles: [{ name: "zombie", distance: 5, position: { x: -4.5, y: 99, z: 18.68 }, threat: { damagePerHit: 3, hitsToKillYou: 7, yourHitsToKill: 7, explodes: false, unknownMelee: false } }],
    fight: { effectiveHealth: 18.08, fightMargin: 1.5, healthLostToClear: 17.5, margin: 18.08 / 17.5,
      source: { measured: true, version: "1.21.4" }, ticksToClear: 7 * (20 / 1.2), ticksToDie: 18.08 / (3 / 20), weapon: "stone_pickaxe" },
    mobs: [
      {
        name: "cow",
        age: "adult",
        kind: "animal",
        hostile: false,
        count: 2,
        nearest: { entityId: 4, distance: 1.6, position: { x: -8, y: 99, z: 18 } },
      },
      {
        name: "zombie",
        age: "adult",
        kind: "hostile",
        hostile: true,
        count: 1,
        nearest: { entityId: 1, distance: 5, position: { x: -4.5, y: 99, z: 18.68 } },
      },
      {
        name: "bat",
        age: "not_applicable",
        kind: "ambient",
        hostile: false,
        count: 1,
        nearest: { entityId: 6, distance: 6, position: { x: -9.5, y: 105, z: 18.68 } },
      },
      {
        name: "villager",
        age: "adult",
        kind: "passive",
        hostile: false,
        count: 1,
        nearest: { entityId: 7, distance: 6, position: { x: -15.5, y: 99, z: 18.68 } },
      },
      {
        name: "cod",
        age: "not_applicable",
        kind: "water_creature",
        hostile: false,
        count: 1,
        nearest: { entityId: 8, distance: 10, position: { x: -9.5, y: 99, z: 8.68 } },
      },
      {
        name: "rabbit",
        age: "adult",
        kind: "animal",
        hostile: false,
        count: 1,
        nearest: { entityId: 9, distance: 39.5, position: { x: 30, y: 99, z: 18.68 } },
      },
      {
        name: "slime",
        age: "not_applicable",
        kind: "mob",
        hostile: true,
        count: 1,
        nearest: { entityId: 10, distance: 60, position: { x: -9.5, y: 99, z: 78.68 } },
      },
    ],
    droppedItems: [
      { name: "coal", count: 3, distance: 2, position: { x: -9.5, y: 99, z: 20.68 } },
      { name: "dirt", count: 1, distance: 49.5, position: { x: 40, y: 99, z: 20.68 } },
    ],
  });
});

test("refreshes the queryable status and inventory rows in the same read", (t) => {
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  observeLiveSituation(liveBot(), data, idleActivity);

  assert.deepEqual(
    data.read(
      "SELECT bot_id, game_mode, time_of_day, is_sleeping, is_raining, on_ground, in_water, saturation FROM bot_status",
    ),
    [
      {
        bot_id: "TestBot",
        game_mode: "survival",
        time_of_day: 13826,
        is_sleeping: 1,
        is_raining: 0,
        on_ground: 1,
        in_water: 0,
        saturation: 0.4,
      },
    ],
  );
  assert.deepEqual(data.read("SELECT slot, location, item_name, count, held FROM bot_inventory ORDER BY slot"), [
    { slot: 5, location: "head", item_name: "diamond_helmet", count: 1, held: 0 },
    { slot: 9, location: "main", item_name: "cobblestone", count: 64, held: 0 },
    { slot: 10, location: "main", item_name: "cobblestone", count: 12, held: 0 },
    { slot: 36, location: "hotbar", item_name: "stone_pickaxe", count: 1, held: 1 },
    { slot: 45, location: "off-hand", item_name: "shield", count: 1, held: 0 },
  ]);
  // Fresh vanilla stacks: their whole durability from the item data, as in the inventory report above.
  assert.deepEqual(data.read("SELECT class, rank > 0 AS ranked, item_name, durability_left FROM bot_tools WHERE item_name IS NOT NULL OR class = 'shovel' ORDER BY class"), [
    { class: "helmet", ranked: 1, item_name: "diamond_helmet", durability_left: 363 },
    { class: "pickaxe", ranked: 1, item_name: "stone_pickaxe", durability_left: 131 },
    { class: "shield", ranked: 1, item_name: "shield", durability_left: 336 },
    { class: "shovel", ranked: 0, item_name: null, durability_left: null },
  ], "a carried item has a rank above 0, a class with none carried has 0");
});

test("renders one compact Markdown situation report", async (t) => {
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const action = createViewStatusAction(liveBot(), data, idleActivity);
  assert.equal(action.execution.kind, "information");
  assert.equal(action.annotations?.readOnlyHint, true);

  const result = await action.execute(action.parse({}), {});
  const markdown = formatViewStatusResult(result);

  assert.match(markdown, /Health 18\.1\/20, hunger 12\/20, saturation 0\.4/);
  assert.match(markdown, /Time of day 13826 \(night\); day breaks in 9633 ticks \(~8 min\)/);
  assert.match(markdown, /Sleeping: yes; raining: no/);
  assert.match(markdown, /`-9\.5, 99, 18\.68`, chunk `-1, 1`, heading 270°/);
  assert.match(markdown, /### Inventory \(3 of 36 slots used, 33 free\)/);
  assert.match(markdown, /- Held: stone_pickaxe x1/);
  assert.match(markdown, /- Worn: head diamond_helmet, off-hand shield/);
  assert.match(markdown, /- cobblestone x76 \(slots 9, 10\)/);
  assert.match(markdown, /\n- pickaxe: stone_pickaxe \(slot 36, 131\/131 durability\)\n/, "the best tools line prints the item name");
  assert.match(markdown, /\n- shovel: none\n/);
  assert.doesNotMatch(markdown, /pickaxe: stone \(/, "no material label read from the name");
  assert.match(markdown, /- Players: Faraway \(online, not loaded nearby\); Scout 5\.3 blocks away at `-12, 99, 14`/);
  assert.match(markdown, /- Hostiles: zombie 5 blocks away/);
  assert.match(markdown, /- Loaded mobs \(every loaded chunk, any distance\):\n/);
  assert.match(markdown, /\n {2}- cow \(animal, adult\) x2, nearest #4 1\.6 at `-8, 99, 18`\n/);
  assert.match(markdown, /\n {2}- rabbit \(animal, adult\) x1, nearest #9 39\.5 at `30, 99, 18\.68`\n/);
  assert.match(markdown, /bat \(ambient\) x1/);
  assert.doesNotMatch(markdown, /not_applicable/);
  assert.match(markdown, /- Dropped items \(every loaded chunk, nearest 16\): coal x3 2 blocks away/);
  assert.match(markdown, /Refreshed `main\.bot_status` and `main\.bot_inventory`/);
});

test("public status reports own air, burning, lava, per-slot durability and live takeover ownership", async (t) => {
  const bot = liveBot();
  const metadata: unknown[] = [];
  const keys = registry.entitiesByName.player!.metadataKeys!;
  metadata[keys.indexOf("air_supply")] = -2;
  metadata[keys.indexOf("shared_flags")] = 1;
  Object.assign(bot.entity, { metadata, isInLava: true });
  // This value can come from another entity in older Mineflayer. It must not be used.
  bot.oxygenLevel = 20;
  Object.assign(bot.inventory.slots[5]!, { maxDurability: 363, durabilityUsed: 362 });
  Object.assign(bot.inventory.slots[45]!, { maxDurability: 336, durabilityUsed: 336 });
  const activeAction = { action: "hostile_reflex", startedAt: "2026-09-06T00:00:00.000Z" };
  let activity: ReturnType<typeof idleActivity> | { owner: "takeover"; activeAction: typeof activeAction } =
    idleActivity();
  const action = createViewStatusAction(
    bot,
    temporaryBotData({ botId: "TestBot", closeAfter: t }),
    () => activity,
  );
  assert.equal((await action.execute({}, {})).situation.activity.owner, "idle");
  activity = { owner: "takeover", activeAction };
  const result = viewStatusResultSchema.parse(await action.execute({}, {}));
  assert.equal(result.situation.vitals.airSupplyTicks, -2);
  assert.equal(result.situation.vitals.burning, true);
  assert.equal(result.situation.position.inLava, true);
  assert.deepEqual(result.situation.activity, activity);
  assert.deepEqual(result.situation.inventory.stacks.find((item) => item.slot === 5)?.durability, {
    remaining: 1,
    maximum: 363,
  });
  assert.deepEqual(result.situation.inventory.stacks.find((item) => item.slot === 45)?.durability, {
    remaining: 0,
    maximum: 336,
  });
  const rendered = formatViewStatusResult(result);
  assert.match(rendered, /Air supply: -2 ticks; burning: yes; in lava: yes/);
  assert.match(rendered, /Physical owner: takeover; action: hostile_reflex since 2026-09-06T00:00:00.000Z/);
  assert.match(rendered, /diamond_helmet \(slot 5, head\) 1\/363 remaining/);
  assert.match(rendered, /shield \(slot 45, off-hand\) 0\/336 remaining/);
});

test("missing own metadata remains unknown even with a full oxygenLevel; observed zero and false remain facts", (t) => {
  const bot = liveBot();
  bot.oxygenLevel = 20;
  // The entity as Mineflayer's login leaves it (`entities.js:100-112`), before the first physics tick writes its lava
  // test (prismarine-physics `PlayerState.apply`): no `isInLava` yet.
  Reflect.deleteProperty(bot.entity, "isInLava");
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const unknown = observeLiveSituation(bot, data, idleActivity);
  assert.equal(unknown.vitals.airSupplyTicks, null);
  assert.equal(unknown.vitals.burning, null);
  assert.equal(unknown.position.inLava, null);
  assert.match(
    formatViewStatusResult({ status: "succeeded", situation: unknown }),
    /Air supply: unknown; burning: unknown; in lava: unknown/,
  );
  const metadata: unknown[] = [];
  const keys = registry.entitiesByName.player!.metadataKeys!;
  metadata[keys.indexOf("air_supply")] = 0;
  metadata[keys.indexOf("shared_flags")] = 0;
  Object.assign(bot.entity, { metadata, isInLava: false });
  const observed = observeLiveSituation(bot, data, idleActivity);
  assert.equal(observed.vitals.airSupplyTicks, 0);
  assert.equal(observed.vitals.burning, false);
  assert.equal(observed.position.inLava, false);
});

test("species-age groups expose a farther adult without losing the nearest baby or species total", (t) => {
  const bot = liveBot({
    entities: {
      2942: loaded("piglin", FEET.offset(1, 0, 0)),
      2941: loaded("piglin", FEET.offset(3, 0, 0)),
      2943: loaded("piglin", FEET.offset(4, 0, 0)),
      2944: loaded("piglin", FEET.offset(5, 0, 0)),
    },
  });
  const babyKey = registry.entitiesByName.piglin!.metadataKeys!.indexOf("baby");
  const pigs = [bot.entities[2942]!, bot.entities[2941]!, bot.entities[2943]!, bot.entities[2944]!];
  Object.assign(pigs[0]!.metadata, { [babyKey]: true });
  Object.assign(pigs[2]!.metadata, { [babyKey]: false });
  Object.assign(pigs[3]!.metadata, { [babyKey]: "unsupported" });
  const situation = observeLiveSituation(bot, temporaryBotData({ botId: "TestBot", closeAfter: t }), idleActivity);
  const groups = situation.nearby.mobs.filter((mob) => mob.name === "piglin");
  assert.deepEqual(
    groups.map(({ age, count, nearest }) => ({ age, count, id: nearest.entityId })),
    [
      { age: "baby", count: 1, id: 2942 },
      { age: "adult", count: 2, id: 2941 },
      { age: "unknown", count: 1, id: 2944 },
    ],
  );
  assert.equal(
    groups.reduce((total, group) => total + group.count, 0),
    4,
  );
  const result = { status: "succeeded" as const, situation };
  viewStatusResultSchema.parse(result);
  assert.match(formatViewStatusResult(result), /piglin \(hostile, age unknown\) x1/);
  assert.match(formatViewStatusResult(result), /piglin \(hostile, adult\) x2, nearest #2941/);
});

test("status lists the players the brain marked to fight, sorted; no marks, no line", (t) => {
  const { bot } = createFakeBot({});
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });
  const unmarked = observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(unmarked.foes, []);
  assert.doesNotMatch(formatViewStatusResult({ status: "succeeded", situation: unmarked }), /Fighting \(marked\)/);

  const foes = new FoeMarks();
  foes.mark("Steve");
  foes.mark("Kevin");
  const context = { resolvedIds: new Set<number>(), attackerIds: new Set<number>(), foes };
  const marked = observeLiveSituation(bot, data, idleActivity, () => null, () => 1.5, context);
  assert.deepEqual(marked.foes, ["Kevin", "Steve"]);
  assert.match(formatViewStatusResult({ status: "succeeded", situation: marked }), /- Fighting \(marked\): Kevin, Steve/);
});

test("a carried diamond_sword reports families [sword]; item_families names shipped tags before a tags packet, the server after", (t) => {
  const bot = liveBot({ carried: { 36: { name: "diamond_sword" }, 9: { name: "bread", count: 3 } } });
  watchServerTags(bot);
  const data = temporaryBotData({ botId: "TestBot", closeAfter: t });

  const before = observeLiveSituation(bot, data, idleActivity);
  assert.deepEqual(before.inventory.stacks.find((stack) => stack.name === "diamond_sword")?.families, ["sword"]);
  assert.deepEqual(before.inventory.stacks.find((stack) => stack.name === "bread")?.families, ["food"]);
  assert.deepEqual(before.item_families, { source: "shipped", version: bot.version, overrides: ["minecraft"] });
  assert.deepEqual(data.read("SELECT item_families_json FROM bot_status"), [{ item_families_json: JSON.stringify(before.item_families) }]);
  assert.deepEqual(data.read("SELECT families FROM bot_inventory WHERE item_name = 'diamond_sword'"), [{ families: '["sword"]' }]);
  const markdown = formatViewStatusResult(viewStatusResultSchema.parse({ status: "succeeded", situation: before }));
  assert.match(markdown, /Item families: shipped tags \(1\.21\.4\) \+ override minecraft/);

  // A real server never sends an empty packet: one group with one measured tag (`fake-bot-tags.ts`).
  emitFakeTags(bot, [{ tagType: "minecraft:item", tags: [{ tagName: "minecraft:swords", entries: [bot.registry.itemsByName.diamond_sword!.id] }] }]);
  assert.equal(observeLiveSituation(bot, data, idleActivity).item_families.source, "server");
});
