import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot, itemOf } from "../../test-support/fake-bot/index.js";
import { collectBlockResultSchema, parseCollectBlockRequest } from "./contract.js";
import { caveAdmitRadius, caveCollectionLines, cavePolicyFigures, createCollectionCaves, createCollectionSubstitutes } from "./collection-caves.js";

test("cave input bounds, exclusivity and defaults are enforced", () => {
  for (const cave_caution of [0, 1]) assert.equal(parseCollectBlockRequest({ block_name: "stone", cave_caution }).caveCaution, cave_caution);
  for (const cave_caution of [-0.01, 1.01]) assert.throws(() => parseCollectBlockRequest({ block_name: "stone", cave_caution }));
  for (const cave_boldness of ["cautious", "steady", "bold"]) assert.equal(parseCollectBlockRequest({ block_name: "stone", cave_boldness }).caveBoldness, cave_boldness);
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", cave_boldness: "invalid" }));
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", cave_boldness: "bold", cave_caution: 0 }));
  assert.equal(parseCollectBlockRequest({ block_name: "stone" }).allowSameNeed, true);
  assert.equal(parseCollectBlockRequest({ block_name: "stone", allow_same_need: false, for_item: "oak_planks" }).forItem, "oak_planks");
  assert.equal(parseCollectBlockRequest({ block_name: "stone", allow_same_need: false }).allowSameNeed, false);
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", allow_same_need: "false" }));
  assert.throws(() => parseCollectBlockRequest({ block_name: "stone", for_item: "not an item" }));
});

test("inherited draws choose the whole cave penalty at the precise chance boundary; numeric policy stays deterministic", () => {
  for (const [boldness, chance] of [["cautious", 0.6], ["steady", 0.3], ["bold", 0.05]] as const) {
    for (const [draw, weight] of [[chance - 1e-8, 1], [chance, 0], [chance + 1e-8, 0]] as const) {
      const figures = cavePolicyFigures({ caveBoldness: boldness }, 0.52, draw);
      assert.equal(figures.effectiveCaution, weight);
      assert.deepEqual(figures.risk, { curveVersion: "overworld-v1", danger: 1, factor: 1, chance, draw, playSafe: weight === 1 });
    }
  }
  assert.equal(cavePolicyFigures({ caveBoldness: "cautious" }, 0.24, 0.8).effectiveCaution * 64, 0);
  assert.equal(cavePolicyFigures({ caveBoldness: "cautious" }, 1, 0).effectiveCaution * 64, 64);
  assert.equal(cavePolicyFigures({ caveBoldness: "bold" }, 0.19, 0).effectiveCaution, 0);
  assert.equal(cavePolicyFigures({ caveBoldness: "cautious" }, 0.53, 0).risk?.chance, 0.60625);
  assert.equal(cavePolicyFigures({ caveCaution: 0.5 }, 0.52).effectiveCaution, 0.26);
  assert.ok(Math.abs(cavePolicyFigures({ caveCaution: 0.5 }, 0.52).effectiveCaution * 64 - 16.64) < 1e-9);
  assert.equal(cavePolicyFigures({ caveCaution: 0.5 }, 0.52).risk, undefined);
});

test("legacy request creates no cave policy", () => {
  const { bot } = createFakeBot();
  const added = bot.listenerCount("blockUpdate");
  assert.equal(createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone" }), undefined, () => assert.fail("legacy RNG")), undefined);
  assert.equal(bot.listenerCount("blockUpdate"), added);
  assert.equal(createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0.5 }), undefined, () => assert.fail("numeric RNG"))!.receipt([]).risk, undefined);
});

test("one inherited draw survives weather and scans while disabled policies still classify sources", async () => {
  for (const draw of [0, 0.99]) {
    const { bot, server, clock } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
    let draws = 0;
    const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "cautious" }), undefined, () => { draws++; return draw; })!;
    const position = { x: 1, y: 66, z: 0 };
    for (const weather of ["clear", "thunder"] as const) {
      server.setDayTime(weather === "clear" ? 1_000 : 13_000);
      server.setWeather(weather);
      await clock.advance(50);
      caves.targetCost.beginScan();
      assert.equal(caves.targetCost.enabled(), draw === 0);
      if (caves.targetCost.enabled()) assert.equal(caves.targetCost.cost(position), 64);
      caves.onScan({ candidates: [{ position }], passedOver: [] });
    }
    const receipt = caves.receipt([position]);
    assert.equal(draws, 1);
    assert.deepEqual([receipt.effectiveCaution, receipt.notWeighed, receipt.brokeCave, receipt.eligibleScans, receipt.appliedScans],
      draw === 0 ? [1, null, 1, 2, 2] : [0, "chance draw", 1, 2, 0]);
    assert.equal(receipt.risk?.draw, draw);
  }
});

test("inherited skips keep their draw, reason and source class", () => {
  for (const [options, input, reason] of [
    [{ difficulty: "peaceful" }, {}, "peaceful"],
    [{}, { x: 1, y: 66, z: 0 }, "exact target"],
    [{ server: { timePacketYet: false } }, {}, "unknown conditions"],
  ] as const) {
    const { bot } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" }, ...options });
    const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady", ...input }), undefined, () => 0.99)!;
    const position = { x: 1, y: 66, z: 0 };
    caves.targetCost.beginScan();
    caves.onScan({ candidates: [{ position }], passedOver: [] });
    const receipt = caves.receipt([position]);
    assert.deepEqual([receipt.notWeighed, receipt.brokeCave, receipt.risk?.draw, receipt.eligibleScans, receipt.appliedScans], [reason, 1, 0.99, 0, 0]);
  }
});

test("scan counters retain observed eligibility and application across difficulty changes and unevaluated scans", () => {
  for (const start of ["normal", "peaceful"] as const) for (const evaluated of [false, true]) {
    const { bot } = createFakeBot({ difficulty: start });
    const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!;
    assert.deepEqual([caves.receipt([]).eligibleScans, caves.receipt([]).appliedScans], [0, 0]);
    const position = { x: 0, y: 63, z: 0 };
    const scan = { candidates: [{ position }], passedOver: [] };
    caves.targetCost.beginScan();
    if (caves.targetCost.enabled()) caves.targetCost.cost(position);
    caves.onScan(scan);
    caves.onScan(scan); // A repeated callback is still the same scan.
    bot.game.difficulty = start === "normal" ? "peaceful" : "normal";
    caves.targetCost.beginScan();
    if (evaluated) {
      if (caves.targetCost.enabled()) caves.targetCost.cost(position);
      caves.onScan(scan);
    }
    assert.deepEqual([caves.receipt([]).eligibleScans, caves.receipt([]).appliedScans], start === "normal" || evaluated ? [1, 1] : [0, 0]);
    caves.targetCost.beginScan();
    caves.onScan(scan);
    assert.equal(caves.receipt([]).appliedScans, start === "normal" || evaluated ? 1 : 0, "classification alone never proves application");
  }
  const { bot } = createFakeBot({ loadedColumns: [] });
  const unknown = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!;
  unknown.targetCost.beginScan();
  unknown.targetCost.cost({ x: 0, y: 63, z: 0 });
  unknown.onScan({ candidates: [{ position: { x: 0, y: 63, z: 0 } }], passedOver: [] });
  assert.deepEqual([unknown.receipt([]).eligibleScans, unknown.receipt([]).appliedScans], [0, 0]);
});

test("scan weighing ignores time and weather but respects difficulty, exact target and unknown conditions", async () => {
  const request = parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 });
  const { bot, server, clock } = createFakeBot();
  const caves = createCollectionCaves(bot, request)!;
  server.setDayTime(11_999);
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.enabled!(), true);
  server.setDayTime(12_000);
  caves.targetCost.beginScan();
  assert.deepEqual([caves.targetCost.enabled(), caves.receipt([]).weighed, caves.receipt([]).notWeighed], [true, true, null]);
  server.setDayTime(1_000);
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.enabled(), true);
  server.setWeather("thunder");
  await clock.advance(50);
  caves.targetCost.beginScan();
  assert.deepEqual([caves.targetCost.enabled(), caves.receipt([]).weighed, caves.receipt([]).notWeighed], [true, true, null]);
  server.setWeather("clear");
  await clock.advance(50);
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.enabled(), true);
  const thunder = createFakeBot({ server: { weather: "thunder" } });
  thunder.server.setDayTime(1_000);
  const unknownWeather = createFakeBot().bot;
  Object.defineProperty(unknownWeather, "thunderState", { value: undefined });
  const storm = createCollectionCaves(thunder.bot, request)!;
  assert.deepEqual([storm.targetCost.enabled(), storm.receipt([]).weighed, storm.receipt([]).notWeighed], [true, true, null]);
  for (const [subject, reason] of [
    [createCollectionCaves(createFakeBot({ difficulty: "peaceful" }).bot, request)!, "peaceful"],
    [createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0 }))!, "caution 0"],
    [createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1, x: 0, y: 64, z: 0 }))!, "exact target"],
    [createCollectionCaves(createFakeBot({ server: { timePacketYet: false } }).bot, request)!, "unknown conditions"],
    [createCollectionCaves(unknownWeather, request)!, "unknown conditions"],
  ] as const) assert.deepEqual([subject.targetCost.enabled(), subject.receipt([]).weighed, subject.receipt([]).notWeighed], [false, false, reason]);
});

test("source labels survive a dig and unknown is never counted as open", () => {
  const { bot, world } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0 }))!;
  const position = { x: 1, y: 66, z: 0 };
  const target = { position };
  const scan = { candidates: [target], passedOver: [] };
  caves.targetCost.beginScan();
  caves.onScan(scan);
  assert.equal(caves.classOf(position), true);
  world.setCell(new Vec3(0, 64, 0), "stone");
  assert.equal(caves.classOf(position), true);
  const receipt = caves.receipt([position, { x: 900, y: 64, z: 900 }]);
  assert.deepEqual([receipt.brokeCave, receipt.brokeOpen, receipt.brokeUnknown], [1, 0, 1]);
  const frozen = caves.receipt([{ x: 9, y: 66, z: 9 }], () => true);
  assert.deepEqual([frozen.brokeCave, frozen.brokeOpen, frozen.brokeUnknown], [1, 0, 0]);
});

test("a known cave target receives the numeric caution cost", () => {
  const { bot, server, inventory } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  server.setDayTime(1_000);
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0.5 }))!;
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.cost({ x: 1, y: 66, z: 0 }), 32);
  assert.deepEqual([caves.receipt([]).mode, caves.receipt([]).caution, caves.receipt([]).exposure, caves.receipt([]).effectiveCaution], ["numeric", 0.5, 1, 0.5]);
  inventory.updateSlot(36, itemOf(bot.registry, "wooden_sword"));
  const next = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0.5 }))!;
  next.targetCost.beginScan();
  assert.deepEqual([next.receipt([]).mode, next.receipt([]).caution, next.receipt([]).exposure, next.receipt([]).effectiveCaution], ["numeric", 0.5, 0.98, 0.49]);
  assert.ok(Math.abs(next.targetCost.cost({ x: 1, y: 66, z: 0 })! - 31.36) < 1e-9);
  const inherited = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!;
  inherited.targetCost.beginScan();
  assert.deepEqual([inherited.receipt([]).mode, inherited.receipt([]).boldness, inherited.receipt([]).exposure], ["inherited", "steady", 0.98]);
  assert.equal(inherited.receipt([]).effectiveCaution, 1);
  assert.equal(inherited.targetCost.cost({ x: 1, y: 66, z: 0 }), 64);
});

test("a passed-over cave keeps its witness, and an unloaded source remains unknown", () => {
  const { bot, server } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  server.setDayTime(1_000);
  const request = parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 });
  const caves = createCollectionCaves(bot, request)!;
  const target = { position: { x: 2, y: 66, z: 0 } };
  const scan = { candidates: [target], passedOver: [target] };
  caves.targetCost.beginScan();
  caves.onScan(scan);
  assert.equal(caves.receipt([]).caveInReach, true);
  assert.equal(caves.receipt([]).passedOverCave, 1);
  assert.deepEqual(caves.receipt([]).passedOverNearest, { ...target.position, distance: bot.entity.position.distanceTo(new Vec3(2.5, 66.5, 0.5)) });
  caves.onScan({ candidates: [], passedOver: [] });
  assert.equal(caves.receipt([]).passedOverCave, 1);
  assert.equal(caves.receipt([]).passedOverNearest?.x, 2);
  const second = { position: { x: 1, y: 66, z: 0 } };
  caves.onScan({ candidates: [target, second], passedOver: [target, second] });
  assert.equal(caves.receipt([]).passedOverCave, 2);
  assert.equal(caves.receipt([]).passedOverNearest?.x, 1);
  const unloaded = createCollectionCaves(createFakeBot({ loadedColumns: [] }).bot, request)!;
  unloaded.targetCost.beginScan();
  assert.equal(unloaded.targetCost.cost(target.position), null);
  unloaded.onScan(scan);
  assert.equal(unloaded.classOf(target.position), null);
  assert.equal(unloaded.receipt([target.position]).brokeUnknown, 1);
  assert.equal(unloaded.receipt([target.position]).openInReach, false);
});

test("cave result evidence rejects extra fields and invalid unknown counts", () => {
  const receipt = { mode: "numeric", caution: 1, exposure: 1, effectiveCaution: 1, weighed: true, notWeighed: null,
    brokeCave: 0, brokeOpen: 0, brokeUnknown: 1, openInReach: false, caveInReach: false,
    passedOverCave: 0, passedOverNearest: null };
  const collected = { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 1,
    brokenAt: [{ x: 0, y: 64, z: 0, distanceFromStart: 1 }], caves: { ...receipt, sameNeed: null, runs: [receipt] } };
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected }).success, true);
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: { ...collected, caves: { ...collected.caves, extra: 1 } } }).success, false);
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: { ...collected, caves: { ...collected.caves, brokeUnknown: -1 } } }).success, false);
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected: { ...collected, brokenAt: [{ ...collected.brokenAt[0], extra: 1 }] } }).success, false);
  const risk = { curveVersion: "overworld-v1", danger: 1, factor: 1, chance: 0.3, draw: 0.2, playSafe: true };
  const accepts = (fields: object) => collectBlockResultSchema.safeParse({ status: "failed", error: "x",
    collected: { ...collected, caves: { ...collected.caves, runs: [{ ...receipt, ...fields }] } } }).success;
  assert.equal(accepts({ risk, eligibleScans: 0, appliedScans: 0 }), true);
  for (const fields of [{ chance: 0 }, { chance: 1 }, { draw: 0 }, { draw: 1 - Number.EPSILON }, { danger: 0 }, { factor: 0 }])
    assert.equal(accepts({ risk: { ...risk, ...fields } }), true);
  for (const fields of [{ chance: -1e-8 }, { chance: 1 + 1e-8 }, { draw: -1e-8 }, { draw: 1 }, { danger: -1e-8 }, { factor: -1e-8 }, { factor: 1 + 1e-8 }, { curveVersion: "other" }, { extra: 1 }])
    assert.equal(accepts({ risk: { ...risk, ...fields } }), false);
  for (const fields of [{ eligibleScans: -1 }, { appliedScans: -1 }, { eligibleScans: 0.5 }, { appliedScans: 0.5 }]) assert.equal(accepts({ risk, ...fields }), false);
  for (const notWeighed of ["night", "thunder"]) assert.equal(accepts({ notWeighed }), true, "historical receipts remain readable");
});

test("every inherited invocation line distinguishes draws either side of the chance without rounding them together", () => {
  const base = createCollectionCaves(createFakeBot().bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!.receipt([]);
  const runs = [0.3 - 1e-8, 0.3 + 1e-8].map((draw) => ({ ...base, ...cavePolicyFigures({ caveBoldness: "steady" }, 0.52, draw), weighed: draw < 0.3, notWeighed: draw < 0.3 ? null : "chance draw" as const }));
  const lines = caveCollectionLines({ ...runs[1]!, sameNeed: null, runs });
  assert.equal(lines.length, 2);
  for (const [index, draw] of [0.3 - 1e-8, 0.3 + 1e-8].entries()) {
    assert.ok(lines[index]!.includes(`chance 30%, draw ${draw}: ${index === 0 ? "on" : "off"}`));
    assert.ok(lines[index]!.includes("took 0 open blocks and 0 in caves"));
    assert.ok(lines[index]!.includes("gear exposure 0.52, danger 1, factor 1"));
  }
  assert.ok(lines[1]!.includes("not weighed (chance draw)"));
  for (const [boldness, caution, percent] of [["cautious", 0.53, "60.625%"], ["steady", 0.96, "84.5454545%"]] as const) {
    const run = { ...base, ...cavePolicyFigures({ caveBoldness: boldness }, caution, 0.123456789012345), weighed: true, notWeighed: null };
    const [line] = caveCollectionLines({ ...run, sameNeed: null, runs: [run] });
    assert.ok(line!.includes(`Cave preference chance ${percent}, draw 0.123456789012345:`), line);
  }
});

test("the cave line omits absent nearest evidence and rounds numeric and inherited caution", () => {
  const receipt = { exposure: 1, effectiveCaution: 0.9733333333333334, weighed: true, notWeighed: null,
    brokeCave: 0, brokeOpen: 1, brokeUnknown: 0, openInReach: true, caveInReach: false,
    passedOverCave: 0, passedOverNearest: null };
  for (const [policy, suffix] of [
    [{ mode: "numeric" as const, caution: 0.9733333333333334 }, ""],
    [{ mode: "inherited" as const, boldness: "steady" as const, caution: 0.5 }, " inherited from steady"],
  ] as const) {
    const [line] = caveCollectionLines({ ...receipt, ...policy, sameNeed: null, runs: [] });
    assert.equal(line, `Cave caution 0.97, gear exposure 1: took 1 open blocks and 0 in caves; passed over 0 cave blocks.${suffix}`);
  }
});

test("an open source is classified without adding cave cost", () => {
  const { bot } = createFakeBot({ groundY: 63 });
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }))!;
  const position = { x: 0, y: 63, z: 0 };
  const target = { position };
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.cost(position), 0);
  caves.onScan({ candidates: [target], passedOver: [] });
  assert.equal(caves.classOf(position), false);
  assert.equal(caves.receipt([position]).brokeOpen, 1);
  assert.equal(caves.receipt([]).openInReach, true);
});

test("an open-sky block beside a pocket is taken first and never refused", () => {
  const cells: Record<string, string> = { "3,67,0": "air", "3,68,0": "air", "3,69,0": "stone", "3,70,0": "stone", "3,71,0": "stone", "3,72,0": "stone", "3,73,0": "stone", "0,70,0": "short_grass" };
  const { bot } = createFakeBot({ groundY: 70, cells });
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 1 }))!;
  const position = { x: 0, y: 70, z: 0 };
  caves.targetCost.beginScan();
  assert.equal(caves.targetCost.cost(position), 0, "open sky is no cave: no avoid cost");
  assert.equal(caves.targetCost.admits(position, 40), true);
  caves.onScan({ candidates: [{ position }], passedOver: [], refused: [{ position }] });
  assert.equal(caves.receipt([]).refusedCave, 0, "an open-sky block is not counted as a refused cave");
  assert.equal(caves.classOf(position), false);
});

test("same-need cell permission rejects palette entries and replacements, retaining only stable removal identity", () => {
  const { bot, world } = createFakeBot({ groundY: null, cells: { "9,78,0": "stone" } });
  const substitutes = createCollectionSubstitutes(bot, parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1 }), {
    blockNames: new Set(["deepslate"]), collectable: new Set(["deepslate", "cobbled_deepslate"]), withinRange: () => true,
  });
  const asked = [{ position: { x: 1, y: 66, z: 0 } }];
  substitutes.additionalTargets(asked, () => true);
  const before = bot.blockAt(new Vec3(9, 78, 0))!;
  assert.equal(substitutes.matches(before), true);
  const palette = bot.blockAt(new Vec3(9, 78, 0))!;
  palette.position = null!; // Mineflayer palette callbacks carry no cell (mine-process.ts MineRequest.matches).
  assert.equal(substitutes.matches(palette), false);
  world.setCell(new Vec3(8, 78, 0), "stone");
  assert.equal(substitutes.matches(bot.blockAt(new Vec3(8, 78, 0))!), false);
  world.setCell(before.position, "cobblestone");
  assert.equal(substitutes.matches(bot.blockAt(before.position)!), false);
  assert.equal(substitutes.matchesTracked(bot.blockAt(before.position)!, before), false);
  substitutes.clear();
  assert.equal(substitutes.matches(before), false);
  assert.equal(substitutes.matchesTracked(before, before), true);
});

test("a drop request takes no same-need substitute", () => {
  const { bot } = createFakeBot({ groundY: null, cells: { "9,78,0": "stone" } });
  const collectable = new Set(["cobbled_deepslate"]);
  const substitutes = createCollectionSubstitutes(bot,
    parseCollectBlockRequest({ block_name: "deepslate", drop: "cobbled_deepslate", cave_caution: 1 }), {
      blockNames: new Set(["deepslate"]), collectable, withinRange: () => true,
    });
  assert.deepEqual(substitutes.additionalTargets([{ position: { x: 1, y: 66, z: 0 } }], () => true), []);
  substitutes.admit(bot.blockAt(new Vec3(9, 78, 0))!);
  assert.deepEqual(collectable, new Set(["cobbled_deepslate"]));
});

test("same-need items are protected only after admission", () => {
  const { bot } = createFakeBot({ groundY: null, cells: { "9,78,0": "stone" } });
  const substitutes = createCollectionSubstitutes(bot, parseCollectBlockRequest({ block_name: "deepslate", cave_boldness: "steady" }), {
    blockNames: new Set(["deepslate"]), collectable: new Set(["deepslate", "cobbled_deepslate"]), withinRange: () => true,
  });
  assert.equal(substitutes.protectedItems.has("cobblestone"), false);
  substitutes.admit(bot.blockAt(new Vec3(9, 78, 0))!);
  assert.equal(substitutes.protectedItems.has("stone"), true);
  assert.equal(substitutes.protectedItems.has("cobblestone"), true);
});

test("unscoped same-need text names the recipe reason and tells the model to replan carried items", () => {
  const { bot } = createFakeBot();
  const receipt = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "deepslate", cave_caution: 1 }))!.receipt([]);
  const caves = { ...receipt, sameNeed: { asked: "cobbled_deepslate", took: ["cobblestone"], forItem: null }, runs: [] };
  const text = caveCollectionLines(caves, bot.registry).join("\n");
  assert.match(text, /took cobblestone for the same need as cobbled_deepslate \(brewing_stand and 6 other recipes\)/u);
  assert.match(text, /Replan with the carried items/u);
});

test("the admit radius follows the owner's formula", () => {
  for (const [exposure, radius] of [[1, 16], [0.84, 16], [0.62, 16.4], [0.52, 34.4], [0.24, 84.8], [0.19, 93.8]] as const)
    assert.ok(Math.abs(caveAdmitRadius(exposure) - radius) < 1e-9, `exposure ${exposure}`);
});

test("a play-safe draw admits a cave target only within the radius", () => {
  const cave = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  const position = { x: 1, y: 66, z: 0 };
  const play = createCollectionCaves(cave.bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!;
  play.targetCost.beginScan();
  assert.equal(play.targetCost.admits(position, 15.9), true);
  assert.equal(play.targetCost.admits(position, 16.1), false);
  assert.equal(play.receipt([]).admitRadius, 16);
  play.onScan({ candidates: [{ position }], passedOver: [], refused: [] });
  assert.equal(play.receipt([]).appliedScans, 1, "a cave target classified by the admission counts as applied");

  const open = createCollectionCaves(createFakeBot({ groundY: 63 }).bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!;
  open.targetCost.beginScan();
  assert.equal(open.targetCost.admits({ x: 0, y: 63, z: 0 }, 40), true, "an open target is admitted at any distance");

  const unloaded = createCollectionCaves(createFakeBot({ loadedColumns: [] }).bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!;
  unloaded.targetCost.beginScan();
  assert.equal(unloaded.targetCost.admits(position, 40), true, "an unknown target is admitted at any distance");
});

test("a radius applies only to a play-safe, weighed, inherited draw", () => {
  const position = { x: 1, y: 66, z: 0 };
  const cells = { "0,64,0": "air", "0,65,0": "air" };
  const subjects = [
    ["an off draw", createCollectionCaves(createFakeBot({ groundY: 70, cells }).bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0.99)!],
    ["a numeric caution", createCollectionCaves(createFakeBot({ groundY: 70, cells }).bot, parseCollectBlockRequest({ block_name: "stone", cave_caution: 0.5 }))!],
    ["a peaceful game", createCollectionCaves(createFakeBot({ groundY: 70, cells, difficulty: "peaceful" }).bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!],
    ["an exact target", createCollectionCaves(createFakeBot({ groundY: 70, cells }).bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady", x: 1, y: 66, z: 0 }), undefined, () => 0)!],
  ] as const;
  for (const [label, caves] of subjects) {
    caves.targetCost.beginScan();
    assert.equal(caves.targetCost.admits(position, 40), true, label);
    assert.equal(caves.receipt([]).admitRadius, undefined, label);
  }
});

test("the draw line states the admitted radius and the refused count only on a play-safe draw", () => {
  for (const [draw, present] of [[0, true], [0.99, false]] as const) {
    const { bot } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
    const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => draw)!;
    caves.targetCost.beginScan();
    caves.onScan({ candidates: [], passedOver: [], refused: [cell(1), cell(2), cell(3)] });
    const receipt = caves.receipt([]);
    const [line] = caveCollectionLines({ ...receipt, sameNeed: null, runs: [receipt] });
    assert.equal(line!.includes("Cave blocks admitted within 16 blocks; refused 3 (nearest"), present, line);
  }
});

test("refused cave targets are counted per scan, the last scan kept apart, and passed over", () => {
  const { bot } = createFakeBot({ groundY: 70, cells: { "0,64,0": "air", "0,65,0": "air" } });
  const caves = createCollectionCaves(bot, parseCollectBlockRequest({ block_name: "stone", cave_boldness: "steady" }), undefined, () => 0)!;
  caves.targetCost.beginScan();
  caves.onScan({ candidates: [], passedOver: [], refused: [cell(1), cell(2), cell(3)] });
  assert.equal(caves.receipt([]).refusedCave, 3);
  assert.ok(caves.receipt([]).passedOverCave >= 3);
  caves.targetCost.beginScan();
  caves.onScan({ candidates: [], passedOver: [], refused: [cell(1)] });
  assert.equal(caves.lastRefusal().count, 1);
  assert.equal(caves.receipt([]).refusedCave, 3, "the largest count is kept");
  assert.equal(caves.receipt([]).refusedNearest?.x, 1);
  const receipt = caves.receipt([]);
  const collected = { requested: 1, gained: 0, gainedByItem: {}, blocksBroken: 0, brokenAt: [],
    caves: { ...receipt, sameNeed: null, runs: [receipt] } };
  assert.equal(collectBlockResultSchema.safeParse({ status: "failed", error: "x", collected }).success, true);
  assert.equal(caves.receipt([]).refusedEnd, undefined);
  caves.markRefusedEnd();
  assert.equal(caves.receipt([]).refusedEnd, true);
});

function cell(x: number) {
  return { position: { x, y: 66, z: 0 } };
}
