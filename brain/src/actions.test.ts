// The step schema, its words and its skill lines: the build templates and their registry, and the skills' usage lines.
import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, describeStepError, SKILL_NAMES, SKILL_TRAITS, type SkillName, skillUsage, stepKey, stepSchema } from "./actions.ts";
import { STRUCTURE_IDS } from "./building/structures.ts";
import { TEMPLATES, templateFor, type Template } from "./building/templates.ts";
import { BUILT_IN_STANCES } from "./combat-stances.ts";
import { CHEST_FETCH_RANGE } from "./gathering/limits.ts";
import { workSystemPrompt } from "./llm-mind.ts";
import { testPersona } from "./testing.ts";

/** The templates of two families, as a fixture registry: two of the medieval persona's own, one of another family. */
const fixture: ReadonlyMap<string, Template> = new Map(["medieval-small", "rustic-small", "japanese-small"].map((id) => [id, templateFor(id)!]));

test("a build gives a template of any family or a size, never both; with neither it is the persona's small house", () => {
  const step = stepSchema.parse({ skill: "build", template: "japanese-small" });
  assert.equal(step.skill === "build" && step.template, "japanese-small");
  assert.equal(describeStep(stepSchema.parse({ skill: "build", template: "japanese-small", own: true })), "build the japanese-small house for yourself");
  assert.equal(stepSchema.safeParse({ skill: "build", template: "no-such-house" }).success, false, "the template is one of the registry's ids");
  const refused = stepSchema.safeParse({ skill: "build", template: "medieval-small", size: "small" });
  assert.equal(refused.success, false);
  assert.match(refused.error ? describeStepError({ skill: "build" }, refused.error) : "", /give template or size, not both/u);
  assert.equal(stepSchema.safeParse({ skill: "build", size: "large" }).success, false, "a size is small or medium");
  const bare = stepSchema.parse({ skill: "build" });
  assert.deepEqual([bare.skill === "build" && bare.template, bare.skill === "build" && bare.size], [undefined, undefined]);
  assert.equal(describeStep(bare), "build a small house");
  assert.equal(describeStep(stepSchema.parse({ skill: "build", size: "medium", x: 1, y: 64, z: 2 })), "build a medium house at 1 64 2");
});

test("a build names the player it is for, a Minecraft username, never with own (plan sign-claims-a5 T21)", () => {
  const forBob = stepSchema.parse({ skill: "build", for: "Bob" });
  assert.equal(forBob.skill === "build" && forBob.for, "Bob");
  const refused = stepSchema.safeParse({ skill: "build", own: true, for: "Bob" });
  assert.equal(refused.success, false);
  assert.match(refused.error ? describeStepError({ skill: "build" }, refused.error) : "", /give "own":true when the house is yours .*; never both/u);
  assert.equal(stepSchema.safeParse({ skill: "build", own: false, for: "Bob" }).success, true, "own false is no own house");
  assert.equal(stepSchema.safeParse({ skill: "build", for: "not a name!" }).success, false, "a for is a Minecraft username");
  assert.equal(describeStep(stepSchema.parse({ skill: "build", structure: "house", template: "medieval-small", for: "Tester" })), "build the medieval-small house for Tester");
});

test("list_houses takes a family; abandon_house takes nothing and names a house or a wall", () => {
  const step = stepSchema.parse({ skill: "list_houses", family: "africa" });
  assert.equal(describeStep(step), 'look up the houses of the family "africa"');
  assert.equal(stepSchema.safeParse({ skill: "list_houses" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "list_houses", family: "" }).success, false);
  assert.equal(stepSchema.safeParse({ skill: "list_houses", family: "x".repeat(41) }).success, false, "a family name is short");
  assert.equal(describeStep(stepSchema.parse({ skill: "abandon_house" })), "give up your unfinished house or wall");
  assert.equal(stepSchema.safeParse({ skill: "abandon_house", extra: 1 }).success, false);
  // T19: the abandon_house line names a house or a wall, the nouns of the registry's structures (not a written list).
  assert.match(skillUsage("abandon_house", "europe", fixture), /^\{"skill":"abandon_house"\} {2}give up your unfinished house or wall for good: /u);
});

test("the build line lists the own family's house ids, says where their details are, names the other families and how to read them", () => {
  assert.equal(skillUsage("build", "europe", fixture), `{"skill":"build","template":"<id>"}  build a house where you stand, door facing the player it is for (else north); add "x","y","z" (the door, at walking level) to build it there: it walks there itself; it levels the site first (trees, slopes, holes) and builds in stages (floor, walls, roof...). Send it first, before fetching anything: it starts once you carry the first stage's blocks, else its result names exactly what the next stage lacks (fetch exactly those items, and at least the blocks to stand on); it stops between stages the same way; the step its result gives goes on. Your europe houses: medieval-small, rustic-small; {"skill":"list_houses","family":"<family>"} gives each one's size, materials, what its first stage takes and description. Other house families you know: east-asia: {"skill":"list_houses","family":"<family>"} shows their houses. {"skill":"build","size":"<small|medium>"} is short for your own small or medium house (give template or size, not both). Add "materials":{"<role>":"<block id>"} (roles: foundation, floor, wall, pillar, trim, roof, window, door, accent, railing) to build parts with other blocks you carry (a full block for every role but a door, which must be a door block, and window, accent and railing, which may be "air"); the house is then temporary: improve_house later swaps them for the house's own; or "materials":["<block id>", ...] (full blocks you carry, most used first): code fills every part with them as full blocks, open windows, a carried door or the house's own; add "own":true when the house is yours (asked to build yourself one, or for your own goal), not the asker's; "for":"<player>" when it is that player's and they are not the one asking`);
});

test("the build line of a family with no other family has no look-up sentence", () => {
  const alone = new Map([...fixture].filter(([, template]) => template.family === "europe"));
  assert.doesNotMatch(skillUsage("build", "europe", alone), /Other house families/u);
});

test("the build line of a family the registry lacks says so instead of listing nothing", () => {
  assert.match(skillUsage("build", "atlantis", fixture), /You know no atlantis houses; other house families you know: east-asia, europe:/u);
});

test("the build line of a registry with walls keeps the house line, then names the wall step, its facings and the walls it knows (plan 2026-11-29-build-engine-stages-order-registry-a1 T10)", () => {
  const walls: ReadonlyMap<string, Template> = new Map([...fixture, ...["stone-wall", "log-palisade"].map((id) => [id, templateFor(id)!] as const)]);
  assert.equal(skillUsage("build", "europe", walls), `${skillUsage("build", "europe", fixture)}. Walls: {"skill":"build","structure":"wall","template":"<id>","x","y","z","facing":"<north|south|east|west>"} builds a straight wall whose first block stands at x y z (walking level), its front toward facing: "north" runs it east, "south" runs it west, "east" runs it south, "west" runs it north from there; send it first, before fetching anything: its result names exactly what is missing. Walls you know: stone-wall (9 long, 4 high, 41 blocks), log-palisade (9 long, 3 high, 27 blocks)`);
});

test("the list_houses line says each house line ends with the step that builds it", () => {
  assert.match(skillUsage("list_houses", "europe", fixture), /each line ends with the step that builds it/u);
  assert.doesNotMatch(skillUsage("list_houses", "europe", fixture), /then build any of them with its id/u);
});

test("improve_house swaps back for the house's own blocks", () => {
  assert.match(skillUsage("improve_house", "europe"), /for the house's own blocks/u);
});

test("the wait line says what it does and when to use it", () => {
  assert.equal(skillUsage("wait", "europe"), '{"skill":"wait","seconds":<5-60>,"for":"<username>"}  stand still until that player has moved, at most that long: when a result says a player must move first (out of a cell you build in)');
});

test("a wait takes 5 to 60 whole seconds and the player it waits for", () => {
  const parses = (fields: object) => stepSchema.safeParse({ skill: "wait", ...fields }).success;
  assert.deepEqual(stepSchema.parse({ skill: "wait", seconds: 5, for: "Tester" }), { skill: "wait", seconds: 5, for: "Tester" });
  assert.equal(parses({ seconds: 60, for: "Tester" }), true);
  assert.equal(parses({ seconds: 4, for: "Tester" }), false);
  assert.equal(parses({ seconds: 61, for: "Tester" }), false);
  assert.equal(parses({ seconds: 5.5, for: "Tester" }), false);
  assert.equal(parses({ seconds: 30 }), false, "for whom");
  assert.equal(parses({ for: "Tester" }), false, "how long");
  assert.equal(describeStep({ skill: "wait", seconds: 30, for: "Tester" }), "wait up to 30 s for Tester to move");
});

test("collect_block, get_items, farm and level_area accept ignore_claims, a boolean, absent by default; no usage line names it", () => {
  const items = [{ item: "oak_log", count: 4 }];
  const steps = [
    { skill: "collect_block", block: "oak_log" },
    { skill: "get_items", items },
    { skill: "farm", crop: "wheat_seeds" },
    { skill: "level_area", markers: "gold_block" },
  ] as const;
  for (const [step, flagged] of steps.map((step) => [step, { ...step, ignore_claims: true }] as const)) {
    assert.equal("ignore_claims" in stepSchema.parse(step), false, `${step.skill}: absent unless given`);
    assert.equal((stepSchema.parse(flagged) as { ignore_claims?: boolean }).ignore_claims, true);
    assert.equal(stepSchema.safeParse({ ...step, ignore_claims: "yes" }).success, false, `${step.skill}: a boolean only`);
    assert.doesNotMatch(skillUsage(step.skill, "europe"), /ignore_claims/u);
  }
});

test("the level_area usage names the zone's corners in brackets and no longer says \"even after walking up to them\"", () => {
  const usage = skillUsage("level_area", "europe");
  assert.match(usage, /\(they keep no block; when a player placed markers, use "markers" so they stay\)/u);
  assert.doesNotMatch(usage, /even after walking up to them/u);
});

test("build accepts ignore_claims and its line does not name it", () => {
  const step = stepSchema.parse({ skill: "build", size: "small", ignore_claims: true });
  assert.equal(step.skill === "build" && step.ignore_claims, true);
  assert.doesNotMatch(skillUsage("build", "europe", fixture), /ignore_claims/u);
});

// The structure registry (plan 2026-11-29-build-engine-stages-order-registry T4): the step's words and refusals stay
// those taken on the code before it (1eb0273f), so a house build reads the same to the model.
// The step's words read the structure too: "build the japanese-small house for yourself" and "build a small house" above.
test("a build step names a structure of the registry, house by default, and its key keeps it", () => {
  assert.deepEqual(STRUCTURE_IDS, ["house", "wall"]);
  assert.equal(stepKey(stepSchema.parse({ skill: "build", template: "rondavel" })), '{"skill":"build","structure":"house","template":"rondavel"}');
});

test("an unknown structure is refused with today's words", () => {
  const raw = { skill: "build", structure: "tower" };
  const parsed = stepSchema.safeParse(raw);
  assert.equal(parsed.success, false, "tower is no structure of the registry");
  // The registry holds two structures since T6a (a wall): zod words the enum as a choice of both (was `expected "house"`).
  assert.equal(describeStepError(raw, parsed.error!), '✖ Invalid option: expected one of "house"|"wall"\n  → at structure');
});

// T6b (plan 2026-11-29-build-engine-stages-order-registry-a1): a step whose template and structure disagree is refused at parse,
// never built as the other kind.
test("a wall step names its structure and its template, and a step whose template and structure disagree is refused", () => {
  assert.deepEqual(stepSchema.parse({ skill: "build", structure: "wall", template: "stone-wall" }), { skill: "build", structure: "wall", template: "stone-wall" });
  const refusedWith = (raw: Record<string, unknown>) => {
    const parsed = stepSchema.safeParse(raw);
    assert.equal(parsed.success, false, JSON.stringify(raw));
    return describeStepError(raw, parsed.error!);
  };
  assert.equal(refusedWith({ skill: "build", template: "stone-wall" }), '✖ the template stone-wall is a wall: give "structure":"wall"');
  assert.equal(refusedWith({ skill: "build", structure: "wall" }), '✖ a wall names its template: "template":"<id>"');
  // Both lines are true: the house rule (template or size) and the wall's (a size is a house's).
  assert.equal(refusedWith({ skill: "build", structure: "wall", template: "stone-wall", size: "small" }), '✖ give template or size, not both\n✖ "size" is for a house: give "template"');
  assert.equal(refusedWith({ skill: "build", structure: "wall", size: "small" }), '✖ a wall names its template: "template":"<id>"\n✖ "size" is for a house: give "template"');
  assert.equal(refusedWith({ skill: "build", structure: "wall", template: "medieval-small" }), '✖ the template medieval-small is a house: give "structure":"house"');
});

test("a build step with an unknown field names the fields build takes", () => {
  const raw = { skill: "build", style: "x" };
  const parsed = stepSchema.safeParse(raw);
  assert.equal(parsed.success, false, "build has no style field");
  assert.equal(describeStepError(raw, parsed.error!),
    '✖ Unrecognized key: "style"\nbuild takes only: "structure", "template", "size", "x", "y", "z", "facing", "materials", "own", "for", "ignore_claims"');
});

// T7: the step's facing is one of the four sides; anything else is refused with the choices named.
test("a build step's facing is a side of the compass: a valid one parses, another word is refused", () => {
  assert.deepEqual(stepSchema.parse({ skill: "build", template: "rondavel", facing: "west" }), { skill: "build", structure: "house", template: "rondavel", facing: "west" });
  const raw = { skill: "build", template: "rondavel", facing: "up" };
  const parsed = stepSchema.safeParse(raw);
  assert.equal(parsed.success, false, "up is no side");
  assert.equal(describeStepError(raw, parsed.error!), '✖ Invalid option: expected one of "north"|"south"|"east"|"west"\n  → at facing');
});

// Cave choices on model-selected block fetching steps, with the other step arguments kept strict.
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
  assert.equal(skillUsage(step.skill, "europe"), usage);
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
  const usage = skillUsage("combat_stance", "europe", TEMPLATES, BUILT_IN_STANCES);
  assert.equal(usage, '{"skill":"combat_stance","stance":"<name>"}  choose your fight reflex until changed (also after death), by your character and last fights: stand_and_fight = pursue 6+, cover below 4, heal to 12, up close; balanced = pursue 12+, cover below 8, heal to 18, up close; defend_and_run = pursue 16+, cover below 12, heal to 20, bow with arrows, else up close. Takes effect at once, even mid-fight.');
  assert.equal(skillUsage("combat_stance", "europe"), usage);
});

test("short stance usage distinguishes an empty override from custom fields outside its short facts", () => {
  const usage = skillUsage("combat_stance", "europe", TEMPLATES, [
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
  assert.equal(skillUsage("go_to", "europe"), '{"skill":"go_to","x":0,"z":0}  walk to block x z, to the open floor there; add "y":<n> to go to a floor under the ground');
});

test("the explore usage line names no category word in for", () => {
  assert.doesNotMatch(skillUsage("explore", "europe"), /"for":"<block/u);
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
  const usage = (skill: SkillName): string => skillUsage(skill, "europe");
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
  const usage = skillUsage("build", "europe");
  assert.ok(usage.includes('; or "materials":["<block id>", ...] (full blocks you carry, most used first): code fills every part with them as full blocks, open windows, a carried door or the house\'s own'), usage);
});

test("set_home takes no field, is a listed skill and says what it does", () => {
  assert.deepEqual(stepSchema.parse({ skill: "set_home" }), { skill: "set_home" });
  for (const extra of [{ x: 1 }, { house: "mine" }, { name: "home" }]) assert.equal(stepSchema.safeParse({ skill: "set_home", ...extra }).success, false);
  assert.ok((SKILL_NAMES as readonly string[]).includes("set_home"));
  assert.equal(describeStep({ skill: "set_home" }), "make this house your home");
  assert.deepEqual(SKILL_TRAITS.set_home, {});
  assert.equal(skillUsage("set_home", "europe"), '{"skill":"set_home"}  make the house of yours you stand in (or the nearest within 16 blocks) your home: the house your situation calls home, where improve_house works first');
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
  assert.equal(skillUsage("light_zone", "europe"), '{"skill":"light_zone","zone":"interior"}  put light blocks you carry on the floor of your home\'s room; "zone":"area" does the ground around your home and your areas near it; "block" picks which you carry');
  assert.doesNotMatch(skillUsage("light_zone", "europe"), /spacing|\d+ blocks/u, "the line shows no spacing");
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
  const usage = skillUsage("get_items", "europe");
  assert.ok(usage.includes(`keep carried items, then return here; it first takes what the chests you know of within ${CHEST_FETCH_RANGE} blocks hold; it fetches within`), usage);
  assert.equal(CHEST_FETCH_RANGE, 1024);
});

test("the store_items line says what the code does, in the spec's words", () => {
  assert.equal(skillUsage("store_items", "europe"), '{"skill":"store_items","items":[{"item":"<item id>","count":<n>}, ...]}  walk home and put items you carry into a chest there (no "count": all of that item), so they are kept, not buried; with no chest there with room, it places a chest you carry inside your home');
});

// Plan 2026-12-05-pvp-by-relationship-w2 T1: the two fight steps over the runtime's `fight_player` and `call_off_fight`.
test("fight_player takes a player and optional stop_when fields in the runtime's ranges; call_off_fight takes a player", () => {
  const bare = stepSchema.parse({ skill: "fight_player", player: "Tom" });
  assert.deepEqual(bare, { skill: "fight_player", player: "Tom" });
  const stops = { target_farther_than: 12, my_health_at_most: 8, target_health_at_most: 4, hits_landed: 3, game_seconds: 30 };
  assert.deepEqual(stepSchema.parse({ skill: "fight_player", player: "Tom", stop_when: stops }), { skill: "fight_player", player: "Tom", stop_when: stops });
  assert.deepEqual(stepSchema.parse({ skill: "call_off_fight", player: "Tom" }), { skill: "call_off_fight", player: "Tom" });
  assert.equal(describeStep(stepSchema.parse({ skill: "fight_player", player: "Tom", stop_when: stops })), "fight Tom until the first stop holds (target_farther_than 12, my_health_at_most 8, target_health_at_most 4, hits_landed 3, game_seconds 30)");
  assert.equal(describeStep(bare), "fight Tom until one of you dies, runs out of reach or you call it off");
  assert.equal(describeStep(stepSchema.parse({ skill: "call_off_fight", player: "Tom" })), "call off the fight with Tom");
  assert.notEqual(stepKey(bare), stepKey(stepSchema.parse({ skill: "fight_player", player: "Ann" })), "the key tells the players apart");
});

test("a fight_player stop_when field out of the runtime's range, an unknown field or a missing player is refused", () => {
  const refused = (step: unknown) => stepSchema.safeParse(step).success === false;
  assert.ok(refused({ skill: "fight_player" }), "a fight names its player");
  assert.ok(refused({ skill: "fight_player", player: "not a name!" }), "the player is a Minecraft username");
  // Each bound of the runtime's ranges (`src/actions/fight-player/contract.ts`), both sides of it (T10): the edge is taken, the next value is not.
  const bounds: [string, accepted: number[], refused: number[]][] = [
    ["target_farther_than", [3, 64], [2.9, 64.1]], // from just above one hit's knockback
    ["my_health_at_most", [0, 20], [-1, 20.1]],
    ["target_health_at_most", [0, 20], [-1, 20.1]],
    ["hits_landed", [1, 7], [0, 1.5]],
    ["game_seconds", [1, 600], [0.9, 601]],
  ];
  for (const [field, accepted, notAccepted] of bounds) {
    for (const value of accepted) assert.ok(!refused({ skill: "fight_player", player: "Tom", stop_when: { [field]: value } }), `${field} ${value} is in range`);
    for (const value of notAccepted) assert.ok(refused({ skill: "fight_player", player: "Tom", stop_when: { [field]: value } }), `${field} ${value} is out of range`);
  }
  assert.ok(refused({ skill: "fight_player", player: "Tom", stop_when: { forever: true } }), "an unknown stop field");
  assert.ok(refused({ skill: "fight_player", player: "Tom", mercy: true }), "an unknown step field");
  assert.ok(refused({ skill: "call_off_fight" }));
  assert.ok(refused({ skill: "call_off_fight", player: "Tom", stop_when: {} }));
});

test("the fight_player and call_off_fight usage lines are the plan's exact words, with no condition on who is fought", () => {
  assert.equal(skillUsage("fight_player", "europe"), '{"skill":"fight_player","player":"<name>","stop_when":{"target_farther_than":<3-64>,"my_health_at_most":<0-20>,"target_health_at_most":<0-20>,"hits_landed":<n>,"game_seconds":<1-600>}}  fight that player or bot (it walks up first if they are within 64 blocks) until the first stop you set holds, or one of you dies, runs out of reach or you call it off; every stop is optional; your health floor (set_survival_policy engage_min_health) comes first; they stay marked afterwards (if they hit you, you hit back) until call_off_fight');
  assert.equal(skillUsage("call_off_fight", "europe"), '{"skill":"call_off_fight","player":"<name>"}  stop fighting that player and drop the mark: a later hit from them only tells you');
});
