import assert from "node:assert/strict";
import test from "node:test";
import { describeStep, describeStepError, skillUsage, stepKey, stepSchema } from "./actions.ts";
import { STRUCTURE_IDS } from "./building/structures.ts";
import { templateFor, type Template } from "./building/templates.ts";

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
  assert.equal(skillUsage("build", "europe", fixture), `{"skill":"build","template":"<id>"}  build a house where you stand, door facing the player it is for (else north); add "x","y","z" (the door, at walking level) to build it there: it walks there itself; it levels the site first (trees, slopes, holes) and builds in stages (floor, walls, roof...). Send it first, before fetching anything: it starts once you carry the first stage's blocks, else its result names exactly what the next stage lacks (fetch exactly those items, and at least the blocks to stand on); it stops between stages the same way; the step its result gives goes on. Your europe houses: medieval-small, rustic-small; {"skill":"list_houses","family":"<family>"} gives each one's size, materials, what its first stage takes and description. Other house families you know: east-asia: {"skill":"list_houses","family":"<family>"} shows their houses. {"skill":"build","size":"<small|medium>"} is short for your own small or medium house (give template or size, not both). Add "materials":{"<role>":"<block id>"} (roles: foundation, floor, wall, pillar, trim, roof, window, door, accent, railing) to build parts with other blocks you carry (a full block for every role but a door, which must be a door block, and window, accent and railing, which may be "air"); the house is then temporary: improve_house later swaps them for the house's own; add "own":true when the house is yours (asked to build yourself one, or for your own goal), not the asker's; "for":"<player>" when it is that player's and they are not the one asking`);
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
