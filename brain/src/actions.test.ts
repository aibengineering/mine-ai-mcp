// Cave choices on model-selected block fetching steps, with the other step arguments kept strict.
import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, describeStepError, SKILL_NAMES, SKILL_TRAITS, type SkillName, skillUsage, stepSchema } from "./actions.ts";
import { DEFAULT_STYLE, STYLES } from "./building/styles.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { CHEST_FETCH_RANGE } from "./gathering/limits.ts";
import { workSystemPrompt } from "./llm-mind.ts";
import { testPersona } from "./testing.ts";

test("recover_items accepts no arguments beyond the skill", () => {
  assert.deepEqual(stepSchema.parse({ skill: "recover_items" }), { skill: "recover_items" });
  for (const extra of [{ x: 1, y: 64, z: 2 }, { item: "dirt" }, { recover_death_items: true }]) {
    assert.equal(stepSchema.safeParse({ skill: "recover_items", ...extra }).success, false);
  }
});

test("recover_items is a movement step offered only to personas who have it", () => {
  const step = stepSchema.parse({ skill: "recover_items" });
  assert.equal(describeStep(step), "recover your things");
  assert.deepEqual(SKILL_TRAITS[step.skill], {});
  const usage = '{"skill":"recover_items"}  go to where you last died and pick up what you dropped there';
  assert.equal(skillUsage(step.skill, STYLES.get(DEFAULT_STYLE)!), usage);
  assert.ok(workSystemPrompt(testPersona(), false).includes(usage));
  assert.ok(workSystemPrompt(testPersona({ skills: ["recover_items"] }), false).includes(usage));
  assert.ok(!workSystemPrompt(testPersona({ skills: ["eat"] }), false).includes("recover_items"));
});

test("combat stance names trim before the 1 to 40 character bounds and reject other fields", () => {
  for (const stance of ["x", "x".repeat(40), " balanced "]) {
    assert.deepEqual(stepSchema.parse({ skill: "combat_stance", stance }), { skill: "combat_stance", stance: stance.trim() });
  }
  for (const input of [{}, { stance: "" }, { stance: "   " }, { stance: "x".repeat(41) }, { stance: "balanced", extra: true }]) {
    assert.equal(stepSchema.safeParse({ skill: "combat_stance", ...input }).success, false);
  }
});

test("combat stance is described, offered and allowed to finish in place", () => {
  assert.equal(describeStep({ skill: "combat_stance", stance: "balanced" }), "combat stance balanced");
  assert.deepEqual(SKILL_TRAITS.combat_stance, { finishesInPlace: true });
  assert.deepEqual([...SKILL_NAMES].sort(), stepSchema.options.map((option) => option.shape.skill.value).sort());
  const usage = skillUsage("combat_stance", STYLES.get(DEFAULT_STYLE)!, BUILT_IN_STANCES);
  assert.equal(usage, '{"skill":"combat_stance","stance":"<name>"}  choose your fight reflex until changed (also after death), by your character and last fights: stand_and_fight = pursue 6+, cover below 4, heal to 12, up close; balanced = pursue 12+, cover below 8, heal to 18, up close; defend_and_run = pursue 16+, cover below 12, heal to 20, bow with arrows, else up close. Takes effect at once, even mid-fight.');
  assert.equal(skillUsage("combat_stance", STYLES.get(DEFAULT_STYLE)!), usage);
});

test("short stance usage distinguishes an empty override from custom fields outside its short facts", () => {
  const usage = skillUsage("combat_stance", STYLES.get(DEFAULT_STYLE)!, [
    { name: "inherited", combat: {} }, { name: "never_hide", combat: { hide: "never" } },
  ]);
  assert.ok(usage.includes("inherited = runtime defaults"));
  assert.ok(usage.includes("never_hide = custom settings (full facts on choice)"));
  assert.ok(!usage.includes("never_hide = runtime defaults"));
});

test("the equip step takes best: true", () => {
  assert.deepEqual(stepSchema.parse({ skill: "equip", best: true }), { skill: "equip", best: true });
  for (const input of [{ skill: "equip", best: true, item: "x" }, { skill: "equip" }, { skill: "equip", best: false }]) {
    assert.equal(stepSchema.safeParse(input).success, false);
  }
  assert.deepEqual(stepSchema.parse({ skill: "equip", item: "iron_sword" }), { skill: "equip", item: "iron_sword" });
});

test("describeStep says equip best", () => {
  assert.equal(describeStep({ skill: "equip", best: true }), "equip best");
  assert.equal(describeStep({ skill: "equip", item: "iron_sword" }), "equip iron_sword");
});

test("go_to takes x z alone, keeps a given y, and needs both x and z", () => {
  assert.deepEqual(stepSchema.parse({ skill: "go_to", x: 1, z: 2 }), { skill: "go_to", x: 1, z: 2 });
  assert.deepEqual(stepSchema.parse({ skill: "go_to", x: 1, y: 64, z: 2 }), { skill: "go_to", x: 1, y: 64, z: 2 });
  assert.equal(stepSchema.safeParse({ skill: "go_to", x: 1 }).success, false);
  assert.equal(describeStep({ skill: "go_to", x: 1, z: 2 }), "go to 1 2");
  assert.equal(describeStep({ skill: "go_to", x: 1, y: 64, z: 2 }), "go to 1 64 2");
});

test("the go_to usage line gives x z and says that y is optional", () => {
  assert.equal(skillUsage("go_to", STYLES.get(DEFAULT_STYLE)!), '{"skill":"go_to","x":0,"z":0}  walk to block x z, to the open floor there; add "y":<n> to go to a floor under the ground');
});

test("the explore usage line names no category word in for", () => {
  assert.doesNotMatch(skillUsage("explore", STYLES.get(DEFAULT_STYLE)!), /"for":"<block/u);
});

test("block-fetching steps accept optional cave choices and reject unknown arguments", () => {
  for (const step of [
    { skill: "get_items", items: [{ item: "cobblestone", count: 3 }] },
    { skill: "collect_block", block: "stone", count: 3 },
  ] as const) {
    for (const caves of [undefined, "avoid", "accept"] as const) {
      const input = caves === undefined ? step : { ...step, caves };
      assert.deepEqual(stepSchema.parse(input), input);
    }
    for (const caves of ["always", "", 0, null]) {
      assert.equal(stepSchema.safeParse({ ...step, caves }).success, false);
    }
    for (const extra of [{ cave_caution: 0.5 }, { cave_boldness: "bold" }, { extra: true }]) {
      assert.equal(stepSchema.safeParse({ ...step, ...extra }).success, false);
    }
  }
  for (const other of [{ skill: "sleep" }, { skill: "craft_item", item: "stick", count: 1 }]) {
    assert.equal(stepSchema.safeParse({ ...other, caves: "accept" }).success, false);
  }
});

test("skill lines say what the code does, with the code's numbers", () => {
  const usage = (skill: SkillName): string => skillUsage(skill, STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage("follow_player").includes("(5 without it)"), usage("follow_player"));
  assert.ok(usage("explore").includes("unless you carry a boat (it then crosses by boat)"), usage("explore"));
  assert.ok(usage("collect_block").includes("within 64 blocks"), usage("collect_block"));
  assert.ok(usage("collect_block").includes('optional "caves" as for get_items'), usage("collect_block"));
  assert.ok(usage("get_items").includes("it fetches within 64 blocks"), usage("get_items"));
  const heldClause = "into your own chest within 32 blocks when one has room and does not hold a full stack of that item yet";
  assert.equal(usage("drop_item").split(heldClause).length - 1, 1, `the held-stack clause appears once: ${usage("drop_item")}`);
  assert.ok(usage("drop_item").includes("all 36 inventory slots"), usage("drop_item"));
  assert.doesNotMatch(usage("drop_item"), /what you drop is lost/u);
  assert.ok(usage("craft_item").includes("at a crafting table near you (it walks there), else one you carry, set down; with none it makes one first (it may chop wood for it)"), usage("craft_item"));
  assert.ok(usage("level_area").includes("(it fetches the tools and fill it needs)"), usage("level_area"));
  assert.ok(usage("level_area").includes("at most 32 by 32"), usage("level_area"));
  // The size is a choice, never a literal the model copies (set 55 B1: 142 of 142 farm steps asked 9x9 from `"size":9`).
  assert.ok(usage("farm").includes('"size":<3|5|7|9>}'), usage("farm"));
  assert.doesNotMatch(usage("farm"), /"size":\d/u);
  // What each size needs, from size x size - 1 cells (the middle is water), so the model picks by what it carries.
  assert.ok(usage("farm").includes("(size 3, 5, 7 or 9, plants 8, 24, 48 or 80 of the crop item)"), usage("farm"));
});

test("a farm step with a string size is refused", () => {
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: "5" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "farm", crop: "wheat_seeds", size: 5 }).success, true);
});

test("build takes its materials as a role map or as a list of one to six blocks", () => {
  const build = { skill: "build", structure: "house", size: "small" };
  assert.deepEqual(stepSchema.parse({ ...build, materials: ["cobblestone", "dirt"] }), { ...build, materials: ["cobblestone", "dirt"] });
  assert.deepEqual(stepSchema.parse({ ...build, materials: { roof: "dirt" } }), { ...build, materials: { roof: "dirt" } });
  const seven = ["a", "b", "c", "d", "e", "f", "g"];
  assert.equal(stepSchema.safeParse({ ...build, materials: seven.slice(0, 6) }).success, true, "six blocks are the most");
  assert.equal(stepSchema.safeParse({ ...build, materials: seven }).success, false, "seven are refused");
  assert.equal(stepSchema.safeParse({ ...build, materials: [] }).success, false);
  assert.equal(stepSchema.safeParse({ ...build, materials: [""] }).success, false);
  assert.equal(stepSchema.safeParse({ ...build, materials: { roof: "" } }).success, false, "the object form is unchanged");
  assert.equal(stepSchema.safeParse({ ...build, materials: { attic: "dirt" } }).success, false);
  assert.equal(describeStep(stepSchema.parse({ ...build, materials: ["cobblestone", "dirt"] })), "build a small house with cobblestone, dirt");
  assert.equal(describeStep(stepSchema.parse({ ...build, materials: { wall: "dirt", roof: "dirt" } })), "build a small house with wall dirt, roof dirt");
  const usage = skillUsage("build", STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage.includes('; or "materials":["<block id>", ...] (full blocks you carry, most used first): code fills every part with them as full blocks, open windows, a carried door or your style\'s'), usage);
});

test("set_home takes no field, is a listed skill and says what it does", () => {
  assert.deepEqual(stepSchema.parse({ skill: "set_home" }), { skill: "set_home" });
  for (const extra of [{ x: 1 }, { house: "mine" }, { name: "home" }]) assert.equal(stepSchema.safeParse({ skill: "set_home", ...extra }).success, false);
  assert.ok((SKILL_NAMES as readonly string[]).includes("set_home"));
  assert.equal(describeStep({ skill: "set_home" }), "make this house your home");
  assert.deepEqual(SKILL_TRAITS.set_home, {});
  assert.equal(skillUsage("set_home", STYLES.get(DEFAULT_STYLE)!), '{"skill":"set_home"}  make the house of yours you stand in (or the nearest within 16 blocks) your home: the house your situation calls home, where improve_house works first');
  assert.match(describeStepError({ skill: "set_home", x: 1 }, stepSchema.safeParse({ skill: "set_home", x: 1 }).error!), /set_home takes only: no fields besides skill/u);
});

test("light_zone takes a zone and an optional block, refuses a spacing and any other field, and says what it does", () => {
  assert.deepEqual(stepSchema.parse({ skill: "light_zone", zone: "interior" }), { skill: "light_zone", zone: "interior" });
  assert.deepEqual(stepSchema.parse({ skill: "light_zone", zone: "area", block: "redstone_torch" }), { skill: "light_zone", zone: "area", block: "redstone_torch" });
  // Owner O2 (2026-12-11): one spacing in code, none in the step.
  for (const bad of [{ zone: "interior", spacing: 6 }, { zone: "interior", x: 1 }, { zone: "yard" }, {}, { zone: "area", block: "Torch" }]) {
    assert.equal(stepSchema.safeParse({ skill: "light_zone", ...bad }).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("light_zone"));
  assert.equal(describeStep({ skill: "light_zone", zone: "interior" }), "light your home's inside");
  assert.equal(describeStep({ skill: "light_zone", zone: "area", block: "lantern" }), "light your home's area with lantern");
  assert.equal(skillUsage("light_zone", STYLES.get(DEFAULT_STYLE)!), '{"skill":"light_zone","zone":"interior"}  put light blocks you carry on the floor of your home\'s room; "zone":"area" does the ground around your home and your areas near it; "block" picks which you carry');
  assert.doesNotMatch(skillUsage("light_zone", STYLES.get(DEFAULT_STYLE)!), /spacing|\d+ blocks/u, "the line shows no spacing");
});

test("store_items takes items with an optional count, up to 12 kinds as drop_item does, and no other field", () => {
  assert.deepEqual(stepSchema.parse({ skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] }), { skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] });
  const kinds = (count: number) => Array.from({ length: count }, (_, index) => ({ item: `item_${index}` }));
  assert.equal(stepSchema.safeParse({ skill: "store_items", items: kinds(12) }).success, true, "12 kinds");
  assert.equal(stepSchema.safeParse({ skill: "store_items", items: kinds(13) }).success, false, "a 13th kind");
  for (const bad of [{ skill: "store_items" }, { skill: "store_items", items: [] }, { skill: "store_items", item: "dirt" }, { skill: "store_items", items: [{ item: "dirt", count: 0 }] }, { skill: "store_items", items: [{ item: "dirt" }], x: 1 }]) {
    assert.equal(stepSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.ok((SKILL_NAMES as readonly string[]).includes("store_items"));
  assert.deepEqual(SKILL_TRAITS.store_items, {});
  assert.equal(describeStep({ skill: "store_items", items: [{ item: "cobblestone" }, { item: "dirt", count: 10 }] }), "store all cobblestone, 10 dirt at home");
});

test("the get_items line says it first takes from the chests the bot knows within the chest fetch range, the constant's number (spec D3.3)", () => {
  const usage = skillUsage("get_items", STYLES.get(DEFAULT_STYLE)!);
  assert.ok(usage.includes(`keep carried items, then return here; it first takes what the chests you know of within ${CHEST_FETCH_RANGE} blocks hold; it fetches within`), usage);
  assert.equal(CHEST_FETCH_RANGE, 1024);
});

test("the store_items line says what the code does, in the spec's words", () => {
  assert.equal(skillUsage("store_items", STYLES.get(DEFAULT_STYLE)!), '{"skill":"store_items","items":[{"item":"<item id>","count":<n>}, ...]}  walk home and put items you carry into a chest there (no "count": all of that item), so they are kept, not buried; with no chest there with room, it places a chest you carry inside your home');
});
