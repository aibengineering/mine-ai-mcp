import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gameVersionArgument, mergeArmourOnly, mergeCombatData } from "./combat-data-write.js";

const MOBS = {
  mobs: {
    zombie: { maxHealth: 20, attackDamage: 3, armor: 2, armorToughness: 0, movementSpeed: 0.23, followRange: 35, explosion: null, rangedExplosionPower: null },
    slime: { maxHealth: null, attackDamage: null, armor: 0, armorToughness: 0, movementSpeed: 0.2, followRange: 16, explosion: null, rangedExplosionPower: null },
  },
  varies: { slime: ["maxHealth", "attackDamage"] },
  skipped: ["evoker_fangs"],
};
const MOBS_MORE = {
  mobs: { creeper: { maxHealth: 20, attackDamage: 2, armor: 0, armorToughness: 0, movementSpeed: 0.25, followRange: 16, explosion: { radius: 3, fuseTicks: 30 }, rangedExplosionPower: null } },
  varies: {},
  skipped: ["area_effect_cloud"],
};
const ITEMS = { bareHand: { attackDamage: 1, attackSpeed: 4 }, items: { iron_sword: { attackDamage: 6, attackSpeed: 1.6 } } };
const ITEMS_MORE = { bareHand: { attackDamage: 1, attackSpeed: 4 }, items: { diamond_axe: { attackDamage: 9, attackSpeed: 1 } } };
const ARMOUR = { armour: { iron_chestplate: { slot: "torso" as const, armor: 6, toughness: 0 } } };

test("mergeArmourOnly refuses no armour part and two different armour parts", () => {
  const shipped = mergeCombatData("1.21.4", [MOBS, ITEMS], {});
  assert.throws(() => mergeArmourOnly(shipped, []), /one armour part expected, got 0/u);
  const other = { armour: { iron_chestplate: { ...ARMOUR.armour.iron_chestplate, armor: 5 } } };
  assert.throws(() => mergeArmourOnly(shipped, [ARMOUR, other]), /one armour part expected, got 2/u);
  const missingPiece = { armour: {} };
  assert.throws(() => mergeArmourOnly(shipped, [ARMOUR, missingPiece]), /one armour part expected, got 2/u);
});

test("mergeArmourOnly accepts identical repeats regardless of JSON property order and preserves other sections", () => {
  const shipped = { ...mergeCombatData("1.21.4", [MOBS, ITEMS], { mob_attack: { scaling: "always" } }),
    armour: { old_piece: { slot: "head" as const, armor: 1, toughness: 0 } } };
  const repeat = { armour: { iron_chestplate: { toughness: 0, armor: 6, slot: "torso" as const } } };
  assert.deepEqual(mergeArmourOnly(shipped, [ARMOUR, MOBS, repeat]), { ...shipped, ...ARMOUR });
});

test("the CLI's --armour mode writes the shipped file back", () => {
  const dir = mkdtempSync(join("/dev/shm", "armour-writer-"));
  try {
    const script = join(dir, "combat-data-write.ts");
    cpSync(new URL("./combat-data-write.ts", import.meta.url), script);
    cpSync(new URL("./measured-lines.ts", import.meta.url), join(dir, "measured-lines.ts"));
    cpSync(new URL("./damage-types-extract.ts", import.meta.url), join(dir, "damage-types-extract.ts"));
    cpSync(new URL("./jar-layout.ts", import.meta.url), join(dir, "jar-layout.ts"));
    cpSync(new URL("./smelting-extract.ts", import.meta.url), join(dir, "smelting-extract.ts"));
    const data = join(dir, "data/combat-data");
    mkdirSync(data, { recursive: true });
    const target = join(data, "1.21.4.json");
    const shipped = { ...mergeCombatData("1.21.4", [MOBS, ITEMS], { mob_attack: { scaling: "always" } }),
      armour: { old_piece: { slot: "head", armor: 1, toughness: 0 } } };
    writeFileSync(target, JSON.stringify(shipped));
    const logPath = join(dir, "measurement.log");
    const measured = `all failed: ActorL1000 failed: combat-data-armour: shipped file differs: iron_chestplate. MEASURED ${JSON.stringify(ARMOUR)}; duration 4048.522156 ms`;
    writeFileSync(logPath, `FAIL  combat-data-armour  8.5s\n  cause: ${measured}\n  goal: ${measured}\nsession: 0/1 passed, 1 failed, 0 infra, 0 cancelled\n`);
    const run = spawnSync(process.execPath, [script, "--armour", "1.21.4", logPath], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { ...shipped, ...ARMOUR });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the version argument reaches a file path, so only a game version is accepted", () => {
  assert.equal(gameVersionArgument("1.21.4"), "1.21.4");
  assert.equal(gameVersionArgument("1.21"), "1.21");
  for (const bad of ["../x", "1.21.4/../x", "..\\x", "1.21.4\n", "1.21.4.1", "1.21.", "", "latest", "1.21.4.json"])
    assert.throws(() => gameVersionArgument(bad), /game version/u, JSON.stringify(bad));
});

test("the script itself refuses a path as its version: it exits non-zero and writes no file", () => {
  const script = new URL("./combat-data-write.ts", import.meta.url).pathname;
  const outside = new URL("../x.json", import.meta.url).pathname; // where "../../../x" would land from data/combat-data/
  const run = spawnSync(process.execPath, [script, "no-such.jar", "../../../x", "no-such.log"], { encoding: "utf8" });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /not a game version/u);
  assert.equal(existsSync(outside), false);
});

test("parts merge: mobs, items, varies and skipped united, keys sorted, the jar's damage types added", () => {
  const file = mergeCombatData("1.21.4", [MOBS, ITEMS, MOBS_MORE, ITEMS_MORE], { mob_attack: { scaling: "when_caused_by_living_non_player" } });
  assert.equal(file.version, "1.21.4");
  assert.deepEqual(file.bareHand, { attackDamage: 1, attackSpeed: 4 });
  assert.deepEqual(Object.keys(file.mobs), ["creeper", "slime", "zombie"]);
  assert.deepEqual(Object.keys(file.items), ["diamond_axe", "iron_sword"]);
  assert.deepEqual(file.varies, { slime: ["attackDamage", "maxHealth"] });
  assert.deepEqual(file.skipped, ["area_effect_cloud", "evoker_fangs"]);
  assert.deepEqual(file.damageTypes, { mob_attack: { scaling: "when_caused_by_living_non_player" } });
});

test("a mob measured by two runs with a different number: that field is null and listed as varying, the others stay", () => {
  const other = { mobs: { zombie: { ...MOBS.mobs.zombie, attackDamage: 4 } } };
  const file = mergeCombatData("1.21.4", [MOBS, other, ITEMS], {});
  assert.equal(file.mobs.zombie!.attackDamage, null);
  assert.equal(file.mobs.zombie!.maxHealth, 20);
  assert.deepEqual(file.varies.zombie, ["attackDamage"]);
});

test("a varying field already null in one run stays null and listed once", () => {
  const other = { mobs: { slime: { ...MOBS.mobs.slime, maxHealth: 4 } }, varies: { slime: ["maxHealth"] } };
  const file = mergeCombatData("1.21.4", [MOBS, other, ITEMS], {});
  assert.equal(file.mobs.slime!.maxHealth, null);
  assert.deepEqual(file.varies.slime, ["attackDamage", "maxHealth"]);
});

test("an item measured by two runs with different numbers is refused naming it", () => {
  const other = { bareHand: { attackDamage: 1, attackSpeed: 4 }, items: { iron_sword: { attackDamage: 7, attackSpeed: 1.6 } } };
  assert.throws(() => mergeCombatData("1.21.4", [MOBS, ITEMS, other], {}), /iron_sword/u);
});

test("no bare hand measured is refused: the item part is missing", () => {
  assert.throws(() => mergeCombatData("1.21.4", [MOBS], {}), /bare hand/u);
});

test("two bare hands that differ are refused", () => {
  const other = { bareHand: { attackDamage: 2, attackSpeed: 4 }, items: {} };
  assert.throws(() => mergeCombatData("1.21.4", [MOBS, ITEMS, other], {}), /bare hand/u);
});
