import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import type { Item } from "prismarine-item";
import { type FakeBot, createFakeBot, createFakeClock, itemOf } from "../../test-support/fake-bot/index.js";
import { beginEquip, formatEquipResult, equip } from "./equip.js";
import { familyIndexOf } from "../../world/item-families.js";
import { watchServerTags } from "../../world/server-tags.js";
import { inferEquipmentDestination, parseEquipRequest } from "./contract.js";
import { Vec3 } from "vec3";
import { createNavigationRuntime } from "../../navigation/index.js";
import { collectBlock } from "../collect-block/collect-block.js";
import { parseCollectBlockRequest } from "../collect-block/contract.js";

const HEAD = 5;
const OFF_HAND = 45;
const itemLoader = createRequire(import.meta.url)("prismarine-item") as (registry: FakeBot["registry"]) => typeof Item;

/** Put `item` in a window slot, or empty it, as the server's set_slot does. */
function setSlot(bot: FakeBot, slot: number, item: Item | null): void {
  (bot.inventory.updateSlot as (slot: number, item: Item | null) => void).call(bot.inventory, slot, item);
}

/** The name of what `bot.equip` is handed: an item, or an item type id. */
function equippedName(bot: FakeBot, item: Item | number): string | undefined {
  return typeof item === "number" ? bot.registry.items[item]?.name : item.name;
}

/** A shield with its durability used, in the stack the server sends. */
function shieldWorn(bot: FakeBot, durabilityUsed: number): Item {
  const shield = itemOf(bot.registry, "shield");
  shield.durabilityUsed = durabilityUsed;
  return shield;
}

/**
 * A bot carrying `carried` in its main inventory, hand empty. Its `clickWindow` is Mineflayer's, answered by the fake
 * server (a number-key click swaps the clicked slot with hotbar slot `button`: contract `click-window-hotbar-swap`);
 * its equip throws for the one item named in `rejects`.
 */
function equipBot(carried: readonly string[], rejects: string | null = null) {
  const { bot } = createFakeBot({ slots: Object.fromEntries(carried.map((name, index) => [9 + index, { name }])) });
  const equipOwn = bot.equip.bind(bot);
  bot.equip = async (item, destination) => {
    if (equippedName(bot, item) === rejects) throw new Error("server refused");
    await equipOwn(item, destination);
  };
  return bot;
}

/** A request parsed with the bot's own family index, as the action does. */
function parseFor(bot: FakeBot, input: unknown) {
  return parseEquipRequest(input, familyIndexOf(bot));
}

/** The slot rule the code had before families (contract.ts:45-52 of 2026-11-06), copied as the reference. */
function slotBySuffix(itemName: string): string {
  if (itemName.endsWith("_helmet") || itemName === "carved_pumpkin") return "head";
  if (itemName.endsWith("_chestplate") || itemName === "elytra") return "torso";
  if (itemName.endsWith("_leggings")) return "legs";
  if (itemName.endsWith("_boots")) return "feet";
  if (itemName === "shield") return "off-hand";
  return "hand";
}

for (const version of ["1.19.4", "1.20.1", "1.20.4", "1.20.6", "1.21.1", "1.21.4"]) {
  test(`every vanilla item today's suffixes place keeps its slot (${version})`, () => {
    const { bot } = createFakeBot({ version });
    const families = familyIndexOf(bot);
    const differences = bot.registry.itemsArray
      .map((item) => ({ name: item.name, from: slotBySuffix(item.name), to: inferEquipmentDestination(item.name, families) }))
      .filter((slot) => slot.from !== slot.to)
      .map((slot) => `${slot.name}: ${slot.from} -> ${slot.to}`);
    assert.deepEqual(differences, []);
  });
}

test("an item a datapack adds to head_armor goes to the head slot, and back to the hand when the next packet drops it", () => {
  const harness = createFakeBot();
  watchServerTags(harness.bot);
  const id = harness.bot.registry.itemsByName.stick!.id;
  assert.equal(inferEquipmentDestination("stick", familyIndexOf(harness.bot)), "hand");
  harness.emitTags([{ tagType: "minecraft:item", tags: [{ tagName: "minecraft:head_armor", entries: [id] }] }]);
  assert.equal(inferEquipmentDestination("stick", familyIndexOf(harness.bot)), "head");
  const request = parseFor(harness.bot, { items: [{ item_name: "stick" }] });
  assert.ok("items" in request);
  assert.equal(request.items[0]!.destination, "head");
  harness.emitTags([{ tagType: "minecraft:item", tags: [{ tagName: "minecraft:head_armor", entries: [] }] }]);
  assert.equal(inferEquipmentDestination("stick", familyIndexOf(harness.bot)), "hand");
});

test("normalizes item names, infers their slot, and accepts a destination override", () => {
  const { bot } = createFakeBot();
  assert.deepEqual(
    parseFor(bot, { items: [{ item_name: "Shield" }, { item_name: "torch", destination: "off-hand" }] }),
    {
      items: [
        { itemName: "shield", destination: "off-hand" },
        { itemName: "torch", destination: "off-hand" },
      ],
    },
  );
});

test("equips a full set and reports every slot afterwards", async () => {
  const bot = equipBot(["iron_helmet", "iron_chestplate", "shield", "iron_sword"]);
  const result = await equip(
    bot,
    parseFor(bot, {
      items: [
        { item_name: "iron_helmet" },
        { item_name: "iron_chestplate" },
        { item_name: "shield" },
        { item_name: "iron_sword" },
      ],
    }),
    {},
  );
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.equip.equipment, {
    hand: "iron_sword",
    offHand: "shield",
    head: "iron_helmet",
    torso: "iron_chestplate",
    legs: null,
    feet: null,
  });
  assert.match(formatEquipResult(result), /Now holding `iron_sword`; off-hand `shield`/);
});

test("reports each item that is not carried or was refused, and the rest as equipped", async () => {
  const bot = equipBot(["iron_sword", "shield"], "shield");
  const result = await equip(
    bot,
    parseFor(bot, {
      items: [{ item_name: "iron_sword" }, { item_name: "shield" }, { item_name: "iron_boots" }],
    }),
    {},
  );
  assert.equal(result.status, "partial");
  assert.match(result.error, /EQUIP_INCOMPLETE\] 2 of 3/);
  assert.deepEqual(
    result.equip.equipped.map((entry) => [entry.item, entry.equipped]),
    [
      ["iron_sword", true],
      ["shield", false],
      ["iron_boots", false],
    ],
  );
  assert.match(result.equip.equipped[1]!.error ?? "", /EQUIP_REJECTED/);
  assert.match(result.equip.equipped[2]!.error ?? "", /EQUIP_NOT_CARRIED/);
});

test("already equipped armor and shield succeed when absent from carried inventory", async () => {
  const bot = equipBot(["iron_helmet", "shield"]);
  const request = parseFor(bot, { items: [{ item_name: "iron_helmet" }, { item_name: "shield" }] });
  await equip(bot, request, {});
  assert.deepEqual(bot.inventory.items(), [], "worn, the armor and the shield are out of the inventory's carried slots");
  bot.equip = async () => {
    throw new Error("already equipped items must not move");
  };
  const result = await equip(bot, request, {});
  assert.equal(result.status, "succeeded");
  assert.ok(result.equip.equipped.every((entry) => entry.equipped));
  assert.equal(result.equip.equipment.offHand, "shield");
});

test("an explicit source slot replaces a worn shield with the selected copy", async () => {
  const bot = equipBot(["shield"]);
  const worn = shieldWorn(bot, 319);
  const fresh = shieldWorn(bot, 0);
  setSlot(bot, OFF_HAND, worn);
  setSlot(bot, 24, fresh);
  const result = await equip(bot, parseFor(bot, { items: [{ item_name: "shield", source_slot: 24 }] }), {});
  assert.equal(result.status, "succeeded");
  assert.equal(bot.inventory.slots[OFF_HAND], fresh);
  assert.equal(result.equip.equipped[0]!.sourceSlot, 24);
  assert.equal(result.equip.equipped[0]!.durabilityUsed, 0);
});

test("a stale source slot refuses rather than choosing another matching shield", async () => {
  const bot = equipBot(["shield"]);
  setSlot(bot, 24, itemOf(bot.registry, "torch"));
  const result = await equip(bot, parseFor(bot, { items: [{ item_name: "shield", source_slot: 24 }] }), {});
  assert.equal(result.status, "failed");
  assert.match(result.equip.equipped[0]!.error!, /EQUIP_SOURCE_MISMATCH/);
  assert.equal(result.equip.equipment.offHand, null);
});

test("a matching name alone cannot confirm an explicitly selected item's equip", async () => {
  const bot = equipBot(["shield"]);
  setSlot(bot, OFF_HAND, shieldWorn(bot, 319));
  setSlot(bot, 24, shieldWorn(bot, 0));
  bot.clickWindow = async () => {};
  const result = await equip(bot, parseFor(bot, { items: [{ item_name: "shield", source_slot: 24 }] }), {});
  assert.equal(result.status, "failed");
  assert.match(result.equip.equipped[0]!.error!, /EQUIP_NOT_OBSERVED/);
  assert.throws(() => parseFor(bot, { items: [{ item_name: "shield", source_slot: 0 }] }));
});

/** One request's attempts: `begin` once, then an executor call per attempt with its own signal. */
function equipAttempts(bot: FakeBot, items: readonly object[]) {
  const run = beginEquip(bot, parseFor(bot, { items }), () => {});
  return (signal?: AbortSignal) => run({ signal });
}

/** A server item with damage components, as item-variant-components and Prismarine's fromNotch read them. */
function damagedItem(bot: FakeBot, name: string, damage: number): Item {
  return itemLoader(bot.registry).fromNotch({
    itemId: bot.registry.itemsByName[name]!.id, itemCount: 1,
    components: [{ type: "damage", data: damage }], removeComponents: [],
  })!;
}

for (const ticksPerSecond of [20, 10]) {
  test(`a hand equip from the main inventory resumes by selecting the kept copy after a reflex (${ticksPerSecond} tps)`, async () => {
    const { bot, clock, server } = createFakeBot({
      slots: { 12: { name: "iron_sword" }, 38: { name: "apple" } },
      server: { ticksPerSecond, startAge: 0 }, lagMs: 200,
    });
    const selected = bot.inventory.slots[12];
    const owner = new AbortController();
    const click = bot.clickWindow.bind(bot);
    bot.clickWindow = async (...args: Parameters<typeof click>) => {
      await click(...args);
      await new Promise<void>((resolve) => server.answer(resolve));
      owner.abort(new Error("fight reflex"));
    };
    const attempt = equipAttempts(bot, [{ item_name: "iron_sword", source_slot: 12 }]);
    await assert.rejects(clock.settle(attempt(owner.signal), 1_000), /fight reflex/);
    assert.equal(clock.now(), 200);
    assert.equal(server.gameTime, ticksPerSecond / 5);
    bot.setQuickBarSlot(2);

    const result = await clock.settle(attempt(), 1_000);

    assert.equal(result.status, "succeeded", result.equip.equipped[0]?.error ?? "");
    assert.equal(bot.heldItem, selected);
    assert.equal(bot.quickBarSlot, 0);
  });
}

for (const version of ["1.20.4", "1.21.4"]) {
  test(`the copy used by the reflex is still the copy after the server reports more wear (${version})`, async () => {
    const { bot } = createFakeBot({ version, slots: { 12: { name: "iron_sword" } } });
    const selected = version === "1.21.4" ? damagedItem(bot, "iron_sword", 5) : itemOf(bot.registry, "iron_sword");
    if (version === "1.20.4") selected.durabilityUsed = 5;
    setSlot(bot, 12, selected);
    const owner = new AbortController();
    const click = bot.clickWindow.bind(bot);
    bot.clickWindow = async (...args: Parameters<typeof click>) => {
      await click(...args);
      owner.abort(new Error("fight reflex"));
    };
    const attempt = equipAttempts(bot, [{ item_name: "iron_sword", source_slot: 12 }]);
    await assert.rejects(attempt(owner.signal), /fight reflex/);
    const used = version === "1.21.4" ? damagedItem(bot, "iron_sword", 6) : itemOf(bot.registry, "iron_sword");
    if (version === "1.20.4") used.durabilityUsed = 6;
    bot._client.emit("set_slot", { windowId: 0, stateId: 2, slot: 36, item: itemLoader(bot.registry).toNotch(used) });
    assert.equal(bot.inventory.slots[36]!.durabilityUsed, 6);
    bot.setQuickBarSlot(2);

    const result = await attempt();

    assert.equal(result.status, "succeeded", result.equip.equipped[0]?.error ?? "");
    assert.equal(bot.heldItem?.durabilityUsed, 6);
    assert.equal(bot.quickBarSlot, 0);
  });
}

for (const replacement of ["fresher", "empty"] as const) {
  test(`the kept hotbar slot ${replacement === "empty" ? "emptied" : "holding a fresher same-name copy"} refuses a different copy`, async () => {
    const { bot } = createFakeBot();
    setSlot(bot, 12, damagedItem(bot, "iron_sword", 5));
    const attempt = equipAttempts(bot, [{ item_name: "iron_sword", source_slot: 12 }]);
    assert.equal((await attempt()).status, "succeeded");
    const decoy = damagedItem(bot, "iron_sword", 4);
    setSlot(bot, 36, replacement === "empty" ? null : decoy);
    setSlot(bot, 12, decoy);

    const result = await attempt();

    assert.equal(result.status, "failed");
    assert.match(result.equip.equipped[0]!.error!, /EQUIP_SOURCE_MISMATCH/);
    assert.equal(bot.inventory.slots[12], decoy, "the request must not substitute the other carried sword");
  });
}

test("an abort during the first click keeps the hotbar slot recorded before the click returns", async () => {
  const { bot } = createFakeBot({ slots: { 12: { name: "iron_sword" } } });
  const selected = bot.inventory.slots[12];
  const owner = new AbortController();
  const click = bot.clickWindow.bind(bot);
  let returnClick!: () => void;
  const returned = new Promise<void>((resolve) => { returnClick = resolve; });
  bot.clickWindow = async (...args: Parameters<typeof click>) => {
    await click(...args);
    owner.abort(new Error("fight reflex"));
    await returned;
  };
  const attempt = equipAttempts(bot, [{ item_name: "iron_sword", source_slot: 12 }]);
  try {
    await assert.rejects(attempt(owner.signal), /fight reflex/);
    bot.setQuickBarSlot(2);

    const result = await attempt();

    assert.equal(result.status, "succeeded", result.equip.equipped[0]?.error ?? "");
    assert.equal(bot.heldItem, selected);
  } finally {
    returnClick();
  }
});

test("a finished entry whose destination holds a more worn same-name copy is redone when the selected copy is back in its source", async () => {
  const bot = equipBot([]);
  const selected = shieldWorn(bot, 5);
  setSlot(bot, 24, selected);
  const attempt = equipAttempts(bot, [{ item_name: "shield", source_slot: 24 }]);
  assert.equal((await attempt()).status, "succeeded");
  setSlot(bot, 24, selected);
  setSlot(bot, OFF_HAND, shieldWorn(bot, 319));

  const result = await attempt();

  assert.equal(result.status, "succeeded");
  assert.equal(bot.inventory.slots[OFF_HAND], selected);
  assert.equal(bot.inventory.slots[24]?.durabilityUsed, 319);
});

/** Aborts the request once the named item is equipped (a reflex took the body); returns the names equipped so far. */
function abortAfterEquipping(bot: FakeBot, owner: AbortController, itemName: string): string[] {
  const equips: string[] = [];
  const equipSlot = bot.equip.bind(bot);
  bot.equip = async (item, destination) => {
    const name = equippedName(bot, item);
    equips.push(name!);
    await equipSlot(item, destination);
    if (name === itemName) owner.abort(new Error("hunger reflex"));
  };
  return equips;
}

test("an equip aborted after the helmet resumes with the rest and equips the helmet once", async () => {
  const bot = equipBot(["iron_helmet", "iron_chestplate"]);
  const owner = new AbortController();
  const equips = abortAfterEquipping(bot, owner, "iron_helmet");
  const attempt = equipAttempts(bot, [{ item_name: "iron_helmet" }, { item_name: "iron_chestplate" }]);

  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.deepEqual(equips, ["iron_helmet", "iron_chestplate"]);
  assert.deepEqual(result.equip.equipped.map((entry) => entry.item), ["iron_helmet", "iron_chestplate"]);
});

test("a source-slot swap finished before the abort is kept as done and not swapped back", async () => {
  const bot = equipBot(["iron_sword"]);
  const worn = shieldWorn(bot, 319);
  const fresh = shieldWorn(bot, 0);
  setSlot(bot, OFF_HAND, worn);
  setSlot(bot, 24, fresh);
  const owner = new AbortController();
  const click = bot.clickWindow.bind(bot);
  let clicks = 0;
  bot.clickWindow = async (...args: Parameters<typeof click>) => {
    await click(...args);
    clicks += 1;
    if (clicks === 3) owner.abort(new Error("fall reflex"));
  };
  const attempt = equipAttempts(bot, [{ item_name: "shield", source_slot: 24 }, { item_name: "iron_sword" }]);

  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(clicks, 3, "the resumed attempt must not click the shield again");
  assert.equal(bot.inventory.slots[OFF_HAND], fresh);
  assert.equal(result.equip.equipped[0]!.equipped, true);
  assert.equal(result.equip.equipped[0]!.sourceSlot, 24);
});

test("a source-slot swap whose abort came before it was observed is recognised in its destination", async () => {
  const bot = equipBot(["shield"]);
  const fresh = shieldWorn(bot, 0);
  setSlot(bot, 24, fresh);
  const owner = new AbortController();
  const click = bot.clickWindow.bind(bot);
  let clicks = 0;
  bot.clickWindow = async (...args: Parameters<typeof click>) => {
    await click(...args);
    clicks += 1;
    if (clicks === 2) { owner.abort(new Error("fall reflex")); throw owner.signal.reason; }
  };
  const attempt = equipAttempts(bot, [{ item_name: "shield", source_slot: 24 }]);

  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(clicks, 3, "attempt 1 clicked three times (its hand restore included); the resumed attempt none");
  assert.equal(result.status, "succeeded");
  assert.equal(bot.inventory.slots[OFF_HAND], fresh);
});

test("armor taken off between attempts is equipped again from the inventory, or reported missing", async () => {
  const bot = equipBot(["iron_helmet", "iron_chestplate"]);
  const owner = new AbortController();
  abortAfterEquipping(bot, owner, "iron_helmet");
  const attempt = equipAttempts(bot, [{ item_name: "iron_helmet" }, { item_name: "iron_chestplate" }]);
  await assert.rejects(attempt(owner.signal), /hunger reflex/);
  setSlot(bot, HEAD, null);

  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "partial");
  assert.match(result.equip.equipped[0]!.error ?? "", /EQUIP_NOT_CARRIED/);
  assert.equal(result.equip.equipped[1]!.equipped, true);
});

test("a second call after a completed equip succeeds without touching the inventory", async () => {
  const bot = equipBot(["iron_sword"]);
  const attempt = equipAttempts(bot, [{ item_name: "iron_sword" }]);
  const first = await attempt();
  bot.equip = async () => { throw new Error("a finished equip must not move anything"); };

  const second = await attempt();

  assert.equal(first.status, "succeeded");
  assert.equal(second.status, "succeeded");
  assert.deepEqual(second.equip.equipped, first.equip.equipped);
});

/** Aborts the request on the first click, before the server could have seen it (a reflex took the body). */
function abortBeforeFirstClick(bot: FakeBot, owner: AbortController) {
  const click = bot.clickWindow.bind(bot);
  const clicked: number[] = [];
  let aborted = false;
  bot.clickWindow = async (...args: Parameters<typeof click>) => {
    if (!aborted) { aborted = true; owner.abort(new Error("fall reflex")); throw owner.signal.reason; }
    clicked.push(args[0]);
    await click(...args);
  };
  return clicked;
}

test("an identical item worn before the request does not mark an unsent swap done", async () => {
  const bot = equipBot(["shield"]);
  const worn = shieldWorn(bot, 0);
  const selected = shieldWorn(bot, 0);
  setSlot(bot, OFF_HAND, worn);
  setSlot(bot, 24, selected);
  const owner = new AbortController();
  const clicked = abortBeforeFirstClick(bot, owner);
  const attempt = equipAttempts(bot, [{ item_name: "shield", source_slot: 24 }]);

  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(clicked.length, 3, "the resumed attempt makes the swap the first one never sent");
  assert.equal(bot.inventory.slots[OFF_HAND], selected);
  assert.equal(bot.inventory.slots[24], worn);
  assert.equal(result.status, "succeeded");
});

test("a swap of two identical items finished before the abort ends succeeded with both items in place", async () => {
  const bot = equipBot(["shield"]);
  const worn = shieldWorn(bot, 0);
  const selected = shieldWorn(bot, 0);
  setSlot(bot, OFF_HAND, worn);
  setSlot(bot, 24, selected);
  const owner = new AbortController();
  const click = bot.clickWindow.bind(bot);
  let clicks = 0;
  bot.clickWindow = async (...args: Parameters<typeof click>) => {
    await click(...args);
    clicks += 1;
    if (clicks === 2) { owner.abort(new Error("fall reflex")); throw owner.signal.reason; }
  };
  const attempt = equipAttempts(bot, [{ item_name: "shield", source_slot: 24 }]);

  await assert.rejects(attempt(owner.signal), /fall reflex/);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "succeeded");
  assert.equal(result.equip.equipped[0]!.equipped, true);
  assert.equal((bot.inventory.slots[OFF_HAND] as { name: string } | null)?.name, "shield");
  assert.equal((bot.inventory.slots[24] as { name: string } | null)?.name, "shield", "equal items swapped twice are where they were: neither is lost");
});

test("a death between attempts reports the items not carried", async () => {
  const bot = equipBot(["iron_helmet"]);
  const worn = shieldWorn(bot, 319);
  const fresh = shieldWorn(bot, 0);
  setSlot(bot, OFF_HAND, worn);
  setSlot(bot, 24, fresh);
  const owner = new AbortController();
  const click = bot.clickWindow.bind(bot);
  let clicks = 0;
  bot.clickWindow = async (...args: Parameters<typeof click>) => {
    await click(...args);
    clicks += 1;
    if (clicks === 3) owner.abort(new Error("lava reflex"));
  };
  const attempt = equipAttempts(bot, [{ item_name: "shield", source_slot: 24 }, { item_name: "iron_helmet" }]);
  await assert.rejects(attempt(owner.signal), /lava reflex/);

  for (const [index, stack] of bot.inventory.slots.entries()) if (stack) setSlot(bot, index, null);
  const result = await attempt(new AbortController().signal);

  assert.equal(result.status, "failed");
  assert.deepEqual(result.equip.equipped.map((entry) => entry.equipped), [false, false]);
  assert.match(result.equip.equipped[0]!.error ?? "", /EQUIP_SOURCE_MISMATCH/);
  assert.match(result.equip.equipped[1]!.error ?? "", /EQUIP_NOT_CARRIED/);
  assert.deepEqual(result.equip.equipment, { hand: null, offHand: null, head: null, torso: null, legs: null, feet: null });
});

test("two equip requests on two bots keep their own swaps", async () => {
  const bots = [equipBot(["shield"]), equipBot(["shield"])];
  const copies = bots.map((bot, index) => {
    const fresh = shieldWorn(bot, index);
    setSlot(bot, OFF_HAND, shieldWorn(bot, 300));
    setSlot(bot, 24, fresh);
    return fresh;
  });
  const owners = bots.map(() => new AbortController());
  const clicksSeen = bots.map((bot, index) => {
    const click = bot.clickWindow.bind(bot);
    const seen = { clicks: 0 };
    bot.clickWindow = async (...args: Parameters<typeof click>) => {
      await click(...args);
      seen.clicks += 1;
      if (seen.clicks === 2) { owners[index]!.abort(new Error("fall reflex")); throw owners[index]!.signal.reason; }
    };
    return seen;
  });
  const attempts = bots.map((bot) => equipAttempts(bot, [{ item_name: "shield", source_slot: 24 }]));

  await Promise.all(attempts.map((attempt, index) => assert.rejects(attempt(owners[index]!.signal), /fall reflex/)));
  const results = await Promise.all(attempts.map((attempt) => attempt(new AbortController().signal)));

  for (const [index, bot] of bots.entries()) {
    assert.equal(results[index]!.status, "succeeded");
    assert.equal(bot.inventory.slots[OFF_HAND], copies[index], "each bot wears the copy it selected");
    assert.equal(clicksSeen[index]!.clicks, 3);
  }
});

test("best wears four carried pieces and a shield, then holds the best sword", async () => {
  const bot = equipBot(["iron_sword", "iron_boots", "iron_leggings", "iron_chestplate", "shield", "iron_helmet", "stone_sword"]);
  const result = await equip(bot, parseFor(bot, { best: true }), {});
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.equip.equipped.map(({ item, destination }) => [item, destination]), [
    ["iron_helmet", "head"], ["iron_chestplate", "torso"], ["iron_leggings", "legs"],
    ["iron_boots", "feet"], ["shield", "off-hand"], ["iron_sword", "hand"],
  ]);
  assert.deepEqual(result.equip.equipment, {
    hand: "iron_sword", offHand: "shield", head: "iron_helmet", torso: "iron_chestplate", legs: "iron_leggings", feet: "iron_boots",
  });
});

for (const { displaced, aborted } of [
  { displaced: "iron_sword", aborted: false }, { displaced: "iron_sword", aborted: true },
  { displaced: "arrow", aborted: false },
]) {
  test(displaced === "arrow" ? "best moves arrows out of the off-hand for a shield"
    : `best follows a copy an earlier swap moved${aborted ? ", after an abort and resume" : ""}`, async () => {
    const { bot } = createFakeBot({ slots: { 45: { name: displaced, count: displaced === "arrow" ? 12 : 1 }, 12: { name: "shield" } } });
    const copy = bot.inventory.slots[45];
    const owner = new AbortController();
    const click = bot.clickWindow.bind(bot);
    let clicks = 0;
    bot.clickWindow = async (...args: Parameters<typeof click>) => {
      await click(...args);
      if (++clicks === 3 && aborted) owner.abort(new Error("fight reflex"));
    };
    const run = beginEquip(bot, parseFor(bot, { best: true }), () => {});
    if (aborted) {
      await assert.rejects(run({ signal: owner.signal }), /fight reflex/);
      assert.equal(bot.inventory.slots[12], copy);
    }
    const result = await run({});
    assert.equal(result.status, "succeeded");
    assert.equal(result.equip.equipment.offHand, "shield");
    if (displaced === "arrow") {
      assert.equal(bot.inventory.slots[12], copy);
      assert.equal(bot.inventory.slots[12]?.count, 12);
    } else {
      assert.equal(bot.heldItem, copy);
      assert.deepEqual(result.equip.equipped.map((entry) => entry.destination), ["off-hand", "hand"]);
    }
  });
}

for (const empty of [false, true]) {
  test(empty ? "best with nothing better succeeds with no entry" : "best leaves a slot already holding its best", async () => {
    const { bot } = createFakeBot({ slots: empty
      ? { 36: { name: "iron_sword" }, 45: { name: "shield" }, 5: { name: "iron_helmet" } }
      : { 5: { name: "diamond_helmet" }, 9: { name: "iron_helmet" }, 12: { name: "shield" } } });
    const helmet = bot.inventory.slots[5];
    const result = await equip(bot, parseFor(bot, { best: true }), {});
    assert.equal(result.status, "succeeded");
    assert.equal(bot.inventory.slots[5], helmet);
    assert.deepEqual(result.equip.equipped.map((entry) => entry.destination), empty ? [] : ["off-hand"]);
    if (empty) {
      assert.match(formatEquipResult(result), /Nothing better is carried\./);
      assert.match(formatEquipResult(result), /Now holding `iron_sword`; off-hand `shield`/);
    }
  });
}

test("best replaces worn armour with the fresher same-name carried copy", async () => {
  const bot = equipBot(["iron_helmet"]);
  setSlot(bot, 5, damagedItem(bot, "iron_helmet", 100));
  const fresh = bot.inventory.slots[9];
  const result = await equip(bot, parseFor(bot, { best: true }), {});
  assert.equal(result.status, "succeeded");
  assert.equal(bot.inventory.slots[5], fresh);
  assert.equal(bot.inventory.slots[9]?.durabilityUsed, 100);
});

for (const input of [{ items: [{ item_name: "shield" }], best: true }, {}, { best: false }]) {
  test(`items and best require exactly one selection: ${JSON.stringify(input)}`, () => {
    const { bot } = createFakeBot();
    assert.throws(() => parseFor(bot, input), /Give items or best: true, not both\./);
  });
}

/** Cut best after the helmet's final restore click, keeping the real inventory swaps. */
function bestAfterHelmet(bot: FakeBot) {
  const owner = new AbortController();
  const click = bot.clickWindow.bind(bot);
  let clicks = 0;
  bot.clickWindow = async (...args: Parameters<typeof click>) => {
    await click(...args);
    if (++clicks === 3) owner.abort(new Error("hunger reflex"));
  };
  return { owner, run: beginEquip(bot, parseFor(bot, { best: true }), () => {}) };
}

test("best resolved once: an abort after the helmet resumes with the rest of the same list", async () => {
  const bot = equipBot([]);
  const { owner, run } = bestAfterHelmet(bot);
  setSlot(bot, 9, itemOf(bot.registry, "iron_helmet"));
  setSlot(bot, 10, itemOf(bot.registry, "iron_chestplate"));
  await assert.rejects(run({ signal: owner.signal }), /hunger reflex/);
  setSlot(bot, 15, itemOf(bot.registry, "diamond_chestplate"));
  const result = await run({});
  assert.equal(result.status, "succeeded");
  assert.deepEqual(result.equip.equipped.map((entry) => entry.item), ["iron_helmet", "iron_chestplate"]);
  assert.equal(result.equip.equipment.torso, "iron_chestplate");
});

test("a death after the best helmet reports the rest not carried, partial progress and every slot", async () => {
  const bot = equipBot(["iron_helmet", "iron_chestplate", "shield"]);
  const { owner, run } = bestAfterHelmet(bot);
  await assert.rejects(run({ signal: owner.signal }), /hunger reflex/);
  for (const [index, item] of bot.inventory.slots.entries()) if (item) setSlot(bot, index, null);
  const result = await run({});
  assert.equal(result.status, "partial");
  assert.deepEqual(result.equip.equipped.map((entry) => entry.equipped), [true, false, false]);
  for (const entry of result.equip.equipped.slice(1)) assert.match(entry.error!, /EQUIP_NOT_CARRIED/);
  assert.deepEqual(result.equip.equipment, { hand: null, offHand: null, head: null, torso: null, legs: null, feet: null });
  assert.match(formatEquipResult(result), /wearing head `-`, torso `-`, legs `-`, feet `-`/);
});

for (const ticksPerSecond of [20, 10]) {
test(`collect_block after a best equip equips its own tool and finishes (${ticksPerSecond} tps)`, async () => {
  const clock = createFakeClock({ mode: "mocked" });
  using _timers = clock.install();
  const harness = createFakeBot({
    clock,
    server: { ticksPerSecond },
    slots: { 9: { name: "iron_sword" }, 12: { name: "iron_pickaxe" }, 13: { name: "shield" } },
    groundY: 63, cells: { "1,64,0": "stone" }, position: new Vec3(0.5, 64, 0.5),
  });
  const { bot } = harness;
  const result = await equip(bot, parseFor(bot, { best: true }), {});
  assert.equal(result.status, "succeeded");
  assert.equal(bot.heldItem?.name, "iron_sword");
  const navigation = createNavigationRuntime(bot);
  // Digging does not generate loot in the fake; its measured entity pickup still supplies the server's item answer.
  bot.once("diggingCompleted", () => {
    harness.entities.spawn({
      name: "item", position: bot.entity.position.clone(), item: { name: "cobblestone", count: 1 }, pickupDelayTicks: 0,
    });
  });
  try {
    const collected = await clock.settle(collectBlock(bot, navigation, parseCollectBlockRequest({ block_name: "stone", x: 1, y: 64, z: 0 }), {}), 10_000);
    assert.equal(collected.status, "succeeded", "error" in collected ? collected.error : "");
    assert.equal(collected.collected.gained, 1);
    assert.equal(bot.heldItem?.name, "iron_pickaxe");
  } finally {
    await navigation[Symbol.asyncDispose]();
  }
});
}
