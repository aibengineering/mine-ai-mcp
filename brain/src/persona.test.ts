import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skillUsage } from "./actions.ts";
import { STYLES } from "./building/styles.ts";
import { workSystemPrompt } from "./llm-mind.ts";
import { loadPersona, personaSchema, personaSkills, preferencesSchema } from "./persona.ts";

/** The characters are not shipped with the code (`personas/`): checked only where they are present. */
const PERSONAS = new URL("../../personas/", import.meta.url);
const PERSONAS_DIR = fileURLToPath(PERSONAS);
const noPersonas = { skip: existsSync(PERSONAS) ? false : "no personas/ in this checkout" };

test("sign line length defaults to 15", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  assert.equal(personaSchema.parse(base).settings.signLineChars, 15);
  assert.equal(personaSchema.safeParse({ ...base, settings: { signLineChars: 4 } }).success, false);
  assert.equal(personaSchema.safeParse({ ...base, settings: { signLineChars: 46 } }).success, false);
});

test("food reserve accepts whole points from 0 to 64", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  for (const foodReserve of [0, 64]) assert.equal(personaSchema.safeParse({ ...base, foodReserve }).success, true);
  for (const foodReserve of [-1, 65, 2.5]) assert.equal(personaSchema.safeParse({ ...base, foodReserve }).success, false);
});

test("the personas are valid and build in a shipped style", noPersonas, async () => {
  for (const name of ["ayla", "vex", "real-world/ayla", "real-world/vex"]) {
    const persona = await loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
    assert.equal(persona.id, name.split("/").at(-1));
    assert.ok(persona.style !== undefined && STYLES.has(persona.style), `${name} style ${persona.style}`);
  }
});

test("a persona with an impossible Minecraft username is rejected", () => {
  const result = personaSchema.safeParse({
    id: "x", username: "no spaces allowed", displayName: "X", stance: "companion", description: "d", voice: "v",
  });
  assert.equal(result.success, false);
});

test("per-tier models are optional overrides", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  assert.deepEqual(personaSchema.parse(base).models, {});
  assert.equal(personaSchema.parse({ ...base, models: { planner: "big-model" } }).models.planner, "big-model");
  assert.equal(personaSchema.safeParse({ ...base, models: { dialogue: "rules" } }).success, false);
});

test("preferences name four different activities: one loved, one liked, one disliked, one hated", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const preferences = { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" };
  assert.deepEqual(personaSchema.parse({ ...base, preferences }).preferences, preferences);
  assert.equal(personaSchema.parse(base).preferences, undefined);
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, hates: "farming" } }).success, false, "the same activity twice");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { loves: "farming", likes: "building", dislikes: "mob_combat" } }).success, false, "all four");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, loves: "knitting" } }).success, false, "an activity of ours");
  assert.equal(personaSchema.safeParse({ ...base, preferences: { ...preferences, hates: "travelling" } }).success, false, "travelling is neutral");
  assert.equal(personaSchema.parse({ ...base, preferences: { ...preferences, loves: "following" } }).preferences?.loves, "following");
  assert.equal(personaSchema.safeParse({ ...base, aptitudes: { farmer: 0.5 } }).success, false, "aptitudes are gone");
  for (const slot of ["loves", "hates"] as const) {
    assert.equal(personaSchema.parse({ ...base, preferences: { ...preferences, [slot]: "caring" } }).preferences?.[slot], "caring");
  }
});

test("sheltering cannot be a preference", () => {
  const result = preferencesSchema.safeParse({ loves: "sheltering", likes: "building", dislikes: "farming", hates: "mining" });
  assert.equal(result.success, false);
  if (!result.success) assert.equal(result.error.issues[0]?.message, "travelling and sheltering are nobody's love or hate: name another activity");
});

test("the characters live differently: Ayla farms and builds", noPersonas, async () => {
  const load = (name: string) => loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
  assert.deepEqual((await load("ayla")).preferences, { loves: "farming", likes: "building", dislikes: "mob_combat", hates: "mining" });
});

test("D6: three personas love caring and three hate it, one slot each; the rest of each persona is kept", noPersonas, async () => {
  const load = (name: string) => loadPersona(fileURLToPath(new URL(`${name}.json`, PERSONAS)));
  assert.deepEqual((await load("anselm")).preferences, { loves: "caring", likes: "crafting", dislikes: "mob_combat", hates: "exploring" });
  assert.deepEqual((await load("mira")).preferences, { loves: "caring", likes: "farming", dislikes: "mining", hates: "mob_combat" });
  assert.deepEqual((await load("nora")).preferences, { loves: "caring", likes: "hunting", dislikes: "mining", hates: "exploring" });
  assert.deepEqual((await load("vex")).preferences, { loves: "mining", likes: "exploring", dislikes: "building", hates: "caring" });
  assert.deepEqual((await load("lena")).preferences, { loves: "hunting", likes: "mob_combat", dislikes: "building", hates: "caring" });
  assert.deepEqual((await load("finn")).preferences, { loves: "mining", likes: "crafting", dislikes: "woodcutting", hates: "caring" });
  const boldness = { anselm: "cautious", mira: "cautious", nora: "cautious", vex: "bold", lena: "bold", finn: "bold" } as const;
  for (const [name, level] of Object.entries(boldness)) assert.equal((await load(name)).boldness, level, `${name} boldness is kept`);
});

test("a persona file that still carries the removed step time limit parses; the setting does nothing", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  assert.equal(personaSchema.parse(base).settings.maxStepMinutes, undefined);
  assert.equal(personaSchema.safeParse({ ...base, settings: { maxStepMinutes: 10 } }).success, true);
});

test("feeling multipliers default to the owner's pick and each may be set from 0 to 10 (spec 2026-10-09-activity-draw)", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const defaults = { loves: 2, likes: 1.5, neutral: 1, dislikes: 0.6, hates: 0.3 };
  assert.deepEqual(personaSchema.parse(base).settings.feelingMultipliers, defaults);
  assert.deepEqual(personaSchema.parse({ ...base, settings: {} }).settings.feelingMultipliers, defaults);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { feelingMultipliers: { loves: 5, hates: 0 } } }).settings.feelingMultipliers, { ...defaults, loves: 5, hates: 0 }, "the others keep their defaults");
  assert.equal(personaSchema.parse({ ...base, settings: { feelingMultipliers: { neutral: 10 } } }).settings.feelingMultipliers.neutral, 10);
  assert.equal(personaSchema.safeParse({ ...base, settings: { feelingMultipliers: { loves: 11 } } }).success, false, "above 10");
  assert.equal(personaSchema.safeParse({ ...base, settings: { feelingMultipliers: { hates: -0.1 } } }).success, false, "below 0");
  assert.equal(personaSchema.safeParse({ ...base, settings: { feelingMultipliers: { adores: 3 } } }).success, false, "a feeling of ours");
});

test("a persona allowed to build may improve its house, give it up and look up other families' houses too", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["go_to", "build"] })), ["go_to", "build", "improve_house", "abandon_house", "list_houses", "wait"]);
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["go_to"] })), ["go_to", "wait"]);
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["build", "abandon_house"] })), ["build", "abandon_house", "improve_house", "list_houses", "wait"]);
  assert.ok(personaSkills(personaSchema.parse(base)).includes("list_houses"));
  assert.ok(personaSkills(personaSchema.parse(base)).includes("abandon_house"));
  assert.ok(personaSkills(personaSchema.parse(base)).includes("improve_house"));
});

test("every character may wait, whatever its own list says, and its work prompt shows how", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const own = personaSchema.parse({ ...base, skills: ["build", "go_to"] });
  assert.ok(workSystemPrompt(own, false).includes(`- ${skillUsage("wait", "europe")}`));
  // A list that names it, and the whole catalog, hold it once.
  assert.deepEqual(personaSkills(personaSchema.parse({ ...base, skills: ["wait", "go_to"] })), ["wait", "go_to"]);
  assert.equal(personaSkills(personaSchema.parse(base)).filter((skill) => skill === "wait").length, 1);
});

test("conversation settings default", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const defaults = {
    sociability: 0.3, checkEverySeconds: 30, pairCooldownMinutes: 10, maxLines: 24, maxMinutes: 6, outOfRangeSeconds: 20,
    silenceSeconds: 60, groupReplyJitterMs: [1_000, 4_000], openingDistance: 16, stayingDistance: 32, gistLines: 60,
  };
  assert.deepEqual(personaSchema.parse(base).settings.conversation, defaults);
  assert.equal(personaSchema.safeParse({ ...base, settings: { conversation: { sociability: 1.5 } } }).success, false);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { conversation: { sociability: 0.6 } } }).settings.conversation, { ...defaults, sociability: 0.6 });
  assert.equal(personaSchema.safeParse({ ...base, settings: { conversation: { groupReplyJitterMs: [5, 1] } } }).success, false);
  assert.equal(personaSchema.safeParse({ ...base, settings: { conversation: { gistLines: 11 } } }).success, false);
  assert.equal(personaSchema.safeParse({ ...base, settings: { conversation: { gistLines: 201 } } }).success, false);
  assert.equal(personaSchema.parse({ ...base, settings: { conversation: { gistLines: 200 } } }).settings.conversation.gistLines, 200);
});

test("relations settings default", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const defaults = {
    enabled: true, payBackMinutes: 10, startMinutes: 3, handoffDistance: 4, offersForgetMinutes: 60, maxOpenTrades: 3, tradeReach: 32, seekReach: 64,
    obey: { halfAt: -4, spread: 4, moodMinutes: 5, rerollOnChange: 10 },
    temperament: { firstImpression: 0, sensitivity: 1, forgiveness: 5 },
    score: {
      amounts: { tradeDone: 8, keptLate: 3, promiseBroken: -20, giftReceived: 10, requestHelped: 6, requestRefused: -3, requestIgnored: -5, hurt: -25 },
      nudgeMax: 10, ledgerSize: 10, bands: { enemy: -60, dislike: -20, like: 20, friend: 60 }, requestAnswerMinutes: 2, hurtDebounceSeconds: 60,
    },
  };
  assert.deepEqual(personaSchema.parse(base).settings.relations, defaults);
  assert.equal(personaSchema.safeParse({ ...base, settings: { relations: { payBackMinutes: 0 } } }).success, false);
  assert.deepEqual(personaSchema.parse({ ...base, settings: { relations: { payBackMinutes: 20 } } }).settings.relations, { ...defaults, payBackMinutes: 20 });
  assert.equal(personaSchema.parse({ ...base, settings: { relations: { enabled: false } } }).settings.relations.enabled, false);
});

test("bands out of order are refused", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const withBands = (bands: object) => personaSchema.safeParse({ ...base, settings: { relations: { score: { bands } } } }).success;
  assert.equal(withBands({ enemy: -10, dislike: -20 }), false);
  assert.equal(withBands({ like: 70 }), false);
  assert.equal(withBands({ enemy: -80, dislike: -30, like: 10, friend: 50 }), true);
});

test("temperament and score amounts are bounded", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const ok = (relations: object) => personaSchema.safeParse({ ...base, settings: { relations } }).success;
  assert.equal(ok({ temperament: { sensitivity: 0.1 } }), false);
  assert.equal(ok({ temperament: { firstImpression: 31 } }), false);
  assert.equal(ok({ temperament: { forgiveness: 51 } }), false);
  assert.equal(ok({ temperament: { firstImpression: -30, sensitivity: 3, forgiveness: 0 } }), true);
  assert.equal(ok({ score: { ledgerSize: 2 } }), false);
  assert.equal(ok({ score: { amounts: { hurt: -101 } } }), false);
});

test("relations tradeReach defaults to 32 and must be 1 to 256", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  assert.equal(personaSchema.parse(base).settings.relations.tradeReach, 32);
  assert.equal(personaSchema.parse({ ...base, settings: { relations: { tradeReach: 256 } } }).settings.relations.tradeReach, 256);
  assert.equal(personaSchema.safeParse({ ...base, settings: { relations: { tradeReach: 0 } } }).success, false);
  assert.equal(personaSchema.safeParse({ ...base, settings: { relations: { tradeReach: 257 } } }).success, false);
});

test("obey settings are bounded", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const ok = (obey: object) => personaSchema.safeParse({ ...base, settings: { relations: { obey } } }).success;
  assert.equal(ok({ halfAt: -101 }), false);
  assert.equal(ok({ spread: 0.5 }), false);
  assert.equal(ok({ moodMinutes: 0.1 }), false);
  assert.equal(ok({ rerollOnChange: 0 }), false);
  assert.equal(ok({ halfAt: -20, spread: 6, moodMinutes: 1, rerollOnChange: 5 }), true);
});

test("chat limits default and refuse out-of-range values", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  assert.deepEqual(personaSchema.parse(base).settings.chat, { burstMaxLines: 8, burstMaxChars: 1_000, burstMaxSeconds: 8, openOrdersPerRequester: 3 });
  assert.equal(personaSchema.parse({ ...base, settings: { chat: { burstMaxLines: 3 } } }).settings.chat.burstMaxLines, 3);
  assert.equal(personaSchema.safeParse({ ...base, settings: { chat: { burstMaxLines: 0 } } }).success, false);
  assert.equal(personaSchema.safeParse({ ...base, settings: { chat: { burstMaxChars: 10 } } }).success, false);
  assert.equal(personaSchema.safeParse({ ...base, settings: { chat: { openOrdersPerRequester: 0 } } }).success, false);
});

const BOLDNESS_VALUES = ["cautious", "steady", "bold"];
const fixtureBase = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };

const TMPFS_DIRECTORY = "/dev/shm";

/** A temporary folder for fixture personas on tmpfs when the machine has one, removed when the test ends (the private catalog is never written). */
async function withFixtureFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const parent = existsSync(TMPFS_DIRECTORY) ? TMPFS_DIRECTORY : tmpdir();
  const folder = await mkdtemp(join(parent, "persona-test-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("boldness defaults to steady", () => {
  assert.equal(personaSchema.parse(fixtureBase).boldness, "steady");
});

test("boldness takes cautious, steady or bold", () => {
  for (const boldness of BOLDNESS_VALUES) {
    assert.equal(personaSchema.parse({ ...fixtureBase, boldness }).boldness, boldness);
  }
});

test("the loader takes cautious and bold, and refuses another boldness", () => withFixtureFolder(async (folder) => {
  assert.equal(personaSchema.safeParse({ ...fixtureBase, boldness: "steady" }).success, true, "a listed value is accepted");
  for (const boldness of ["cautious", "bold"]) {
    const path = join(folder, `${boldness}.json`);
    await writeFile(path, JSON.stringify({ ...fixtureBase, boldness }));
    assert.equal((await loadPersona(path)).boldness, boldness);
  }
  const path = join(folder, "brave.json");
  await writeFile(path, JSON.stringify({ ...fixtureBase, boldness: "brave" }));
  await assert.rejects(loadPersona(path), /\[PERSONA_INVALID\]/u);
}));

test("an old shelterAtNight setting parses but does nothing", () => {
  assert.equal(personaSchema.parse({ ...fixtureBase, settings: { shelterAtNight: false } }).settings.shelterAtNight, false);
  assert.equal(personaSchema.parse(fixtureBase).settings.shelterAtNight, undefined);
});

/** Every persona file of the private catalog: `personas/*.json` and `personas/real-world/*.json`, where present. */
function catalogFiles(): string[] {
  const folders = [PERSONAS_DIR, join(PERSONAS_DIR, "real-world")].filter((folder) => existsSync(folder));
  return folders.flatMap((folder) => readdirSync(folder).filter((name) => name.endsWith(".json")).map((name) => join(folder, name)));
}

test("every persona file in the private catalog states its boldness itself, one of the three values", noPersonas, async () => {
  const files = catalogFiles();
  assert.ok(files.length > 0, "the catalog has files");
  for (const file of files) {
    assert.ok(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "boldness"), file);
    assert.ok(BOLDNESS_VALUES.includes((await loadPersona(file)).boldness), file);
  }
});

test("safety settings: trust and the untrusted share default when absent, each bound refused one step past it", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  const safety = (value: Record<string, unknown>) => personaSchema.safeParse({ ...base, settings: { safety: value } }).success;
  assert.deepEqual(personaSchema.parse(base).settings.safety, { untrustedShare: 0.25, untrustedWindowMinutes: 30 });
  assert.equal(personaSchema.parse({ ...base, settings: {} }).settings.safety.trusted, undefined, "a file without safety parses");
  assert.equal(safety({ untrustedShare: 1 }), true);
  assert.equal(safety({ untrustedShare: 0 }), true);
  assert.equal(safety({ untrustedShare: 1.01 }), false);
  assert.equal(safety({ untrustedShare: -0.01 }), false);
  assert.equal(safety({ untrustedWindowMinutes: 1 }), true);
  assert.equal(safety({ untrustedWindowMinutes: 1440 }), true);
  assert.equal(safety({ untrustedWindowMinutes: 0 }), false);
  assert.equal(safety({ untrustedWindowMinutes: 1441 }), false);
  assert.equal(safety({ untrustedWindowMinutes: 1.5 }), false, "whole minutes");
  const names = (count: number) => Array.from({ length: count }, (_, index) => `Player${index}`);
  assert.equal(safety({ trusted: names(16) }), true);
  assert.equal(safety({ trusted: names(17) }), false);
  assert.equal(safety({ trusted: ["A".repeat(16)] }), true);
  assert.equal(safety({ trusted: ["A".repeat(17)] }), false);
  assert.equal(safety({ trusted: [""] }), false);
  assert.equal(safety({ trusted: [] }), true, "trusting nobody is a choice");
  assert.equal(safety({ trustAll: true }), false, "a setting of ours only");
});

/** A persona fixture with its own combat stances and, optionally, its start stance; the safe parse only. */
function personaWithStances(combatStances: Record<string, Record<string, unknown>>, combatStance?: string) {
  return personaSchema.safeParse({ ...fixtureBase, combatStances, ...(combatStance === undefined ? {} : { settings: { combatStance } }) });
}

/** `count` stance fields named field01..fieldNN, each a number. */
function fields(count: number): Record<string, number> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`field${String(index + 1).padStart(2, "0")}`, 1]));
}

/** `count` own stances named own1..ownN, each one field. */
function stances(count: number): Record<string, Record<string, unknown>> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => [`own${index + 1}`, { hide: "never" }]));
}

test("a persona with no stance fields starts balanced", () => {
  const parsed = personaSchema.parse(fixtureBase);
  assert.equal(parsed.combatStances, undefined);
  assert.equal(parsed.settings.combatStance, "balanced");
});

test("a persona's own stance parses and its start stance may name it", () => {
  const parsed = personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 18 } }, "brawler");
  assert.equal(parsed.success, true);
  assert.equal(parsed.data?.settings.combatStance, "brawler");
});

test("a start stance naming no stance is refused; a built-in or its normalised name is accepted", () => {
  assert.equal(personaWithStances({}, "ghost").success, false, "unknown start");
  assert.equal(personaWithStances({}, "defend_and_run").success, true, "built-in start");
  assert.equal(personaWithStances({}, "DefendAndRun").success, true, "normalised built-in start");
});

test("six own stances are accepted, seven are refused", () => {
  assert.equal(personaWithStances(stances(6)).success, true, "six");
  assert.equal(personaWithStances(stances(7)).success, false, "seven");
});

test("twenty fields in one stance are accepted, twenty-one are refused", () => {
  assert.equal(personaWithStances({ brawler: fields(20) }).success, true, "twenty");
  assert.equal(personaWithStances({ brawler: fields(21) }).success, false, "twenty-one");
});

test("a stance name of 2 or 24 characters is accepted, 1 or 25 refused", () => {
  const name = (length: number) => `a${"b".repeat(length - 1)}`;
  assert.equal(personaWithStances({ [name(2)]: { hide: "never" } }).success, true, "2 characters");
  assert.equal(personaWithStances({ [name(24)]: { hide: "never" } }).success, true, "24 characters");
  assert.equal(personaWithStances({ [name(1)]: { hide: "never" } }).success, false, "1 character");
  assert.equal(personaWithStances({ [name(25)]: { hide: "never" } }).success, false, "25 characters");
});

test("a stance name must be lower-case snake case starting with a letter", () => {
  assert.equal(personaWithStances({ brawler_x: { hide: "never" } }).success, true, "snake case");
  assert.equal(personaWithStances({ Brawler: { hide: "never" } }).success, false, "capital letter");
  assert.equal(personaWithStances({ "1brawler": { hide: "never" } }).success, false, "digit first");
  assert.equal(personaWithStances({ "brawler-x": { hide: "never" } }).success, false, "hyphen");
});

test("two own stances equal after normalisation are refused", () => {
  assert.equal(personaWithStances({ defend_run: { hide: "never" }, defendrun: { hide: "never" } }).success, false, "defend_run and defendrun");
  assert.equal(personaWithStances({ balanced: { hide: "never" } }).success, true, "a built-in name is replaced, not a duplicate");
});

test("a stance naming engage_min_health above recover_to_health is refused; equal or below is accepted", () => {
  assert.equal(personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 13 } }).success, false, "recover below engage");
  assert.equal(personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 14 } }).success, true, "recover equal to engage");
  assert.equal(personaWithStances({ brawler: { engage_min_health: 14, recover_to_health: 18 } }).success, true, "recover above engage");
});

test("the block that lights a home defaults to torch, may be another, and takes no spacing key (plan 2026-12-11-l6-light-at-home Task 3, owner O2)", () => {
  const base = { id: "x", username: "Xena", displayName: "X", stance: "companion", description: "d", voice: "v" };
  assert.deepEqual(personaSchema.parse(base).settings.light, { block: "torch" });
  assert.deepEqual(personaSchema.parse({ ...base, settings: {} }).settings.light, { block: "torch" });
  assert.deepEqual(personaSchema.parse({ ...base, settings: { light: { block: "lantern" } } }).settings.light, { block: "lantern" });
  assert.equal(personaSchema.safeParse({ ...base, settings: { light: { block: "" } } }).success, false, "an empty block name");
  assert.equal(personaSchema.safeParse({ ...base, settings: { light: { spacingInterior: 6 } } }).success, false, "no interior spacing key");
  assert.equal(personaSchema.safeParse({ ...base, settings: { light: { spacingArea: 6 } } }).success, false, "no area spacing key");
});
