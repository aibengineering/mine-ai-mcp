import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compileScenario, loadScenario } from "mine-labs";
import { parse } from "yaml";
import { CONTRACT_CHECKS, contractCheckNamed } from "./checks.ts";
import { contractClientArgs, contractTags, setupCommands } from "./setup-commands.ts";

// check-reads: tests/minecraft/contract/scenarios/**/*.yaml, tests/minecraft/templates/flat-single-action.yaml
const SCENARIOS = path.join(path.dirname(fileURLToPath(import.meta.url)), "scenarios");

interface ContractYaml {
  readonly params: { readonly check: string };
  readonly setup: readonly string[];
  readonly reset?: readonly string[];
  readonly entities?: readonly unknown[];
  readonly players: readonly { readonly pos: unknown; readonly op: boolean; readonly inventory?: readonly unknown[] }[];
  readonly tags: readonly string[];
  readonly client: { readonly args: readonly string[] };
}

function readContractYaml(file: string): ContractYaml {
  return parse(readFileSync(path.join(SCENARIOS, file), "utf8")) as ContractYaml;
}

test("every contract check has its scenario YAML, named after it", () => {
  const files = new Set(readdirSync(SCENARIOS));
  assert.deepEqual(CONTRACT_CHECKS.filter(({ name }) => !files.has(`${name}.yaml`)).map(({ name }) => name), []);
});

test("every contract YAML arranges its check's fixture: setup lines, the op player's place and stacks, the entities", { timeout: 60_000 }, () => {
  for (const file of readdirSync(SCENARIOS)) {
    const scenario = readContractYaml(file);
    assert.equal(file, `${scenario.params.check}.yaml`, `${file} runs check ${scenario.params.check}`);
    const check = contractCheckNamed(scenario.params.check);
    const expected = setupCommands(check.fixture);
    assert.deepEqual(scenario.client.args, contractClientArgs(check), `${file}: client args`);
    assert.deepEqual(scenario.setup, expected.setup, `${file}: setup differs from setupCommands(fixture)`);
    assert.deepEqual(scenario.reset, expected.reset, `${file}: reset`);
    assert.deepEqual(scenario.entities ?? [], expected.entities, `${file}: entities`);
    assert.equal(scenario.players.length, 1, `${file}: one player`);
    const [player] = scenario.players;
    assert.deepEqual(player!.pos, expected.player.pos, `${file}: player pos`);
    assert.deepEqual(player!.inventory ?? [], expected.player.inventory, `${file}: inventory`);
    // The real subject sends op commands (`setblock`, `execute ... on vehicle`).
    assert.equal(player!.op, true, `${file}: the player is op`);
    assert.deepEqual(scenario.tags, contractTags(check), `${file}: tags`);
  }
});

/** The arena floor and air lines `setupCommands` opens with: the whole arena, whatever the fixture holds. */
const ARENA_FILL_LINES = 2;

/** Fixtures with an entity past the arena's edge: Mine Labs widens the box by its own rule around the entity, so their expected box keeps it. */
const ENTITY_PAST_ARENA_EDGE: Readonly<Record<string, string>> = {
  "boat-mount-refused.yaml": "an oak_boat at z -6.5 stands on block z -7, one past ARENA.radius 6",
};

test("every contract YAML's snapshot box is its own arena's: the template's reset does not widen it", { timeout: 60_000 }, async () => {
  for (const file of readdirSync(SCENARIOS)) {
    const loaded = await loadScenario(path.join(SCENARIOS, file));
    const { region } = compileScenario(loaded);
    const arena = setupCommands(contractCheckNamed(loaded.params!.check as string).fixture).setup.slice(0, ARENA_FILL_LINES);
    // The bare arena: the same world, player and template, with nothing but the arena's two fills (no reset), and only the entities past the arena's edge.
    const entities = file in ENTITY_PAST_ARENA_EDGE ? loaded.entities : [];
    const { region: bare } = compileScenario({ ...loaded, setup: arena, reset: [], entities });
    assert.deepEqual(region, bare, `${file}: the snapshot box is wider than the arena's`);
    if (file in ENTITY_PAST_ARENA_EDGE) {
      const { region: withoutEntities } = compileScenario({ ...loaded, setup: arena, reset: [], entities: [] });
      assert.notDeepEqual(region, withoutEntities, `${file}: listed as widened by an entity (${ENTITY_PAST_ARENA_EDGE[file]}) but its box is the arena's: drop it from the list`);
    }
  }
});

test("setupCommands writes block states in command form and refuses a cell outside the arena", () => {
  const { setup } = setupCommands({
    cells: { "0,-60,2": { name: "snow", properties: { layers: 1 } } },
    carried: { torch: 5 },
    position: [0.5, -60, 0.5],
  });
  assert.equal(setup.at(-1), "setblock 0 -60 2 snow[layers=1]");
  assert.throws(() => setupCommands({ cells: { "9,-60,0": "dirt" }, carried: {}, position: [0.5, -60, 0.5] }), /outside the contract arena/);
});

test("setupCommands sets the day time, the day cycle, the weather and the tick rate after the cells, and none of them for a fixture that names none", () => {
  const bare = setupCommands({ cells: { "0,-60,2": "dirt" }, carried: {}, position: [0.5, -60, 0.5] }).setup;
  assert.equal(bare.some((line) => /^(time|weather|gamerule|tick)/u.test(line)), false);
  const { setup } = setupCommands({
    cells: { "0,-60,2": "dirt" },
    carried: {},
    position: [0.5, -60, 0.5],
    timeOfDay: 14_000,
    daylightCycle: true,
    weather: "thunder",
    tickRate: 8,
  });
  assert.deepEqual(setup.slice(bare.length), ["gamerule doDaylightCycle true", "time set 14000", "weather thunder", "tick rate 8"]);
});

test("setupCommands sets playersSleepingPercentage after the day cycle and before the day time when a fixture names one, and none when it does not (plan 2026-11-08-p4-10-upkeep-purpose-a7 T1)", () => {
  const cells = { "0,-60,2": "dirt" };
  const position: [number, number, number] = [0.5, -60, 0.5];
  assert.equal(setupCommands({ cells, carried: {}, position }).setup.some((line) => line.startsWith("gamerule playersSleepingPercentage")), false);
  const { setup } = setupCommands({ cells, carried: {}, position, daylightCycle: true, playersSleepingPercentage: 101, timeOfDay: 23_000 });
  assert.deepEqual(setup.slice(-3), ["gamerule doDaylightCycle true", "gamerule playersSleepingPercentage 101", "time set 23000"]);
});

test("setupCommands fills a container's slots from 0 after its setblock, splitting at the stack size, and a fixture without containers writes none", () => {
  const cells = { "0,-60,0": "chest" };
  const { setup } = setupCommands({ cells, carried: {}, containers: { "0,-60,0": { cobblestone: 70, torch: 3 } }, position: [0.5, -60, 0.5] });
  assert.deepEqual(setup.slice(-4), [
    "setblock 0 -60 0 chest",
    "item replace block 0 -60 0 container.0 with cobblestone 64",
    "item replace block 0 -60 0 container.1 with cobblestone 6",
    "item replace block 0 -60 0 container.2 with torch 3",
  ]);
  assert.equal(setupCommands({ cells, carried: {}, position: [0.5, -60, 0.5] }).setup.length, 3);
  assert.throws(() => setupCommands({ cells: {}, carried: {}, containers: { "0,-60,0": { dirt: 1 } }, position: [0.5, -60, 0.5] }), /no block in cells/);
});

test("setupCommands hands an entity's nbt to the YAML and leaves the key out of an entity with none", () => {
  const { entities } = setupCommands({
    cells: {},
    carried: {},
    position: [0.5, -60, 0.5],
    entities: [
      { name: "oak_boat", position: [2.5, -60, 0.5], nbt: '{Passengers:[{id:"minecraft:armor_stand"}]}' },
      { name: "oak_boat", position: [-2.5, -60, 0.5] },
    ],
  });
  assert.deepEqual(entities, [
    { type: "oak_boat", pos: [2.5, -60, 0.5], nbt: '{Passengers:[{id:"minecraft:armor_stand"}]}' },
    { type: "oak_boat", pos: [-2.5, -60, 0.5] },
  ]);
});

test("setupCommands summons an entity's passengers with it as Passengers nbt, and refuses passengers beside a raw nbt", () => {
  const boat = { name: "oak_boat", position: [2.5, -60, 0.5] as const };
  const { entities } = setupCommands({ cells: {}, carried: {}, position: [0.5, -60, 0.5], entities: [{ ...boat, passengers: ["armor_stand", "armor_stand"] }] });
  assert.deepEqual(entities, [{ type: "oak_boat", pos: [2.5, -60, 0.5], nbt: '{Passengers:[{id:"minecraft:armor_stand"},{id:"minecraft:armor_stand"}]}' }]);
  assert.throws(() => setupCommands({ cells: {}, carried: {}, position: [0.5, -60, 0.5], entities: [{ ...boat, nbt: "{}", passengers: ["armor_stand"] }] }), /nbt or passengers/);
});

test("setupCommands writes a container stack named as a variant as its command text, split at the item's stack size", () => {
  const { setup } = setupCommands({
    cells: { "0,-60,0": "chest" },
    carried: {},
    containers: { "0,-60,0": { renamed_first_cobblestone: 5, damaged_diamond_pickaxe: 2, cobblestone: 4 } },
    position: [0.5, -60, 0.5],
  });
  assert.deepEqual(setup.slice(-5), [
    "setblock 0 -60 0 chest",
    `item replace block 0 -60 0 container.0 with cobblestone[custom_name='"first"'] 5`,
    "item replace block 0 -60 0 container.1 with diamond_pickaxe[damage=5] 1",
    "item replace block 0 -60 0 container.2 with diamond_pickaxe[damage=5] 1",
    "item replace block 0 -60 0 container.3 with cobblestone 4",
  ]);
});

test("setupCommands sets the difficulty to easy when a hostile mob is summoned (a peaceful world removes it) and leaves it alone for a boat", () => {
  const base = { cells: {}, carried: {}, position: [0.5, -60, 0.5] as const };
  const withZombie = setupCommands({ ...base, entities: [{ name: "zombie", position: [2.5, -60, 0.5] }] }).setup;
  assert.ok(withZombie.includes("difficulty easy"));
  assert.equal(setupCommands({ ...base, entities: [{ name: "oak_boat", position: [2.5, -60, 0.5] }] }).setup.some((line) => line.startsWith("difficulty")), false);
  assert.equal(setupCommands(base).setup.some((line) => line.startsWith("difficulty")), false);
});
