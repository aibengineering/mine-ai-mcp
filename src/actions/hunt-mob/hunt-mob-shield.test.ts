// hunt_mob: the shield gate of a hostile hunt.
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import assert from "node:assert/strict";
import test from "node:test";
import type { NavigationRuntime } from "../../navigation/index.js";
import { SurvivalPolicyState } from "../../survival/state/survival-policy.js";
import { carriedCountField } from "../../test-support/carried-counts.js";
import { itemOf } from "../../test-support/fake-bot/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import { assessContacts, assessSpecies } from "../../survival/control/combat/observation.js";
import { createDiscardedItems } from "../../world/discarded-items.js";
import { CombatPerception } from "../../survival/perception/combat/observations.js";
import { huntAdmissionChecks } from "./margin-gate.js";
import { parseHuntMobRequest, type HuntMobRequest } from "./contract.js";
import { createCollectMobDropAction, huntMob, huntMobDependencies, type HuntMobDependencies } from "./hunt-mob.js";
import { shieldRefusal } from "./shield-gate.js";
import { died, dependencies, pursueLoaded, fakeCombat, huntBot, harnesses, mob, fakeNavigation, unseen } from "./hunt-mob-fixtures.test.js";
import { FoeMarks, NO_FOES } from "../../survival/state/foe-marks.js";

// The shield gate. The refusal's whole value is that it lands before the bot
// walks up to the thing, so the first test counts pursuits as well as reading
// the verdict; a stop reported after the approach would be a later, lesser fact.

/** The bot's carried shields, in its harness's inventory window. */
const shields = (bot: Bot) => carriedCountField(harnesses.get(bot)!, "shield");

/** A shield loose in the inventory, which is what the loadout equips from. */
function carryingShield(bot: Bot): Bot {
  shields(bot).count = 1;
  return bot;
}

/** The carried shield gone (broken), as the server empties its slot. */
function loseShield(bot: Bot): void {
  shields(bot).count = 0;
}

function huntRequest(mobName: string, allowWithoutShield = false): HuntMobRequest {
  return { campSpawner: false, allowBelowMargin: false, allowWithoutShield, observeForMs: 0, mobName, dropName: "white_wool", count: 1 };
}

/** A zombie hunt whose policy reads the production default margin rather than isolating shield behavior. */
function marginScene() {
  const inventory = { count: 0 };
  const bot = carryingShield(huntBot([mob(7, minecraftData("1.21.4").entitiesByName.zombie.id, "zombie", 3)], inventory));
  const combat = { ...fakeCombat, policy: new SurvivalPolicyState(bot) };
  const effects = {
    ...dependencies(bot, inventory, [died(2, 3)]),
    fightMargin: () => combat.policy.combat.fight_margin,
    combatPolicy: () => combat.policy.combat,
    declareQuarry: (signal: AbortSignal, species: string) => combat.policy.declareQuarry(signal, species),
  };
  return { bot, inventory, combat, effects };
}

test("a shielded bare-handed zombie hunt needs explicit margin consent, and shield refusal still wins", async () => {
  for (const allow of [false, true]) {
    const { bot, effects } = marginScene();
    let pursued = false;
    const result = await huntMob(bot, parseHuntMobRequest({ mob_name: "zombie", drop_name: "white_wool", allow_below_margin: allow }), {}, {
      ...effects,
      pursue: async () => { pursued = true; return { status: "no_targets", reason: null }; },
    });
    assert.equal(pursued, allow);
    if (!allow) {
      assert.equal(result.termination, "outmatched");
      assert.equal(stopText(result), "[HUNT_OUTMATCHED] Refused before approaching: a fresh zombie leaves a melee margin of 0.61, under fight_margin 1.5, with bare hands and armour 0; a better weapon or armour raises it.");
    }
  }
  const { bot, effects } = marginScene();
  loseShield(bot);
  const result = await huntMob(bot, huntRequest("zombie"), {}, effects);
  assert.equal(result.termination, "shield_required");
});

test("a ranged-only permitted hunt bypasses its low melee estimate with a carried bow and arrows", async () => {
  const { bot, effects } = marginScene();
  carriedCountField(harnesses.get(bot)!, "bow").count = 1;
  carriedCountField(harnesses.get(bot)!, "arrow").count = 1;
  let pursued = false;
  await huntMob(bot, huntRequest("zombie"), {}, {
    ...effects, combatPolicy: () => ({ melee: false, bow: true }),
    pursue: async () => { pursued = true; return { status: "no_targets", reason: null }; },
  });
  assert.equal(pursued, true);
  carriedCountField(harnesses.get(bot)!, "arrow").count = 0;
  const withoutArrows = await huntMob(bot, huntRequest("zombie"), {}, {
    ...effects, combatPolicy: () => ({ melee: false, bow: true }),
  });
  assert.equal(withoutArrows.termination, "outmatched");
  const noAttack = await huntMob(bot, huntRequest("zombie"), {}, {
    ...effects, combatPolicy: () => ({ melee: false, bow: false }),
    pursue: async () => ({ status: "capability_blocked", reason: "No attack method is permitted." }),
  });
  assert.equal(noAttack.termination, "capability_blocked");
});

test("an armed selected zombie is refused on the live leg despite an admitted species estimate", async () => {
  for (const armedAtContact of [false, true]) {
  const { bot, effects, combat } = marginScene();
  carriedCountField(harnesses.get(bot)!, "stone_sword").count = 1;
  if (!armedAtContact) bot.entities[7]!.equipment[0] = itemOf(bot.registry, "stone_sword");
  const fresh = assessSpecies(bot, "zombie").margin!;
  let gathers = 0;
  const result = await huntMob(bot, huntRequest("zombie"), {}, { ...effects, gatherLoadedDrops: async () => {
    if (++gathers === 2 && armedAtContact) bot.entities[7]!.equipment[0] = itemOf(bot.registry, "stone_sword");
    return 0;
  } });
  const live = assessContacts(bot, [{ id: 7, name: "zombie", distance: 3, inContact: true }], { resolvedIds: new Set(), attackerIds: new Set(), foes: NO_FOES }).margin!;
  assert.equal(Number(fresh.toFixed(2)), 2.13);
  assert.ok(live < fresh);
  assert.equal(result.termination, "outmatched");
  assert.match(stopText(result), /Refused to go on: the selected zombie/);
  assert.equal(result.hunt.targetsEngaged, 0);
  assert.deepEqual(combat.policy.quarry, []);
  }
});

test("a later-leg gate reads the connection's observed hit rather than only the species damage", () => {
  const { bot, effects } = marginScene();
  carriedCountField(harnesses.get(bot)!, "stone_sword").count = 1;
  using perception = new CombatPerception(bot, new FoeMarks());
  const combatContext = { perception, resolvedIds: perception.resolvedIds, attackerIds: perception.attackerIds, foes: perception.foes };
  const checks = huntAdmissionChecks(bot, huntRequest("zombie"), { ...effects, combatContext }, () => 0, () => {});
  assert.equal(checks.admit(), null);
  harnesses.get(bot)!.combat.hurtBot(5, 7);
  assert.ok(assessSpecies(bot, "zombie").margin! >= 1.5, "species damage alone would still admit this leg");
  const refusal = checks.leg(bot.entities[7]!);
  assert.equal(refusal?.termination, "outmatched");
  assert.equal(refusal?.reason, "[HUNT_OUTMATCHED] Refused to go on: the selected zombie leaves a melee margin of 0.96, under fight_margin 1.5; 0 of 1 carried.");
});

test("a refused quarry gets no exemption and the next cow hunt can pursue on the same bot", async () => {
  const { bot, effects, combat } = marginScene();
  const action = createCollectMobDropAction(bot, fakeNavigation, combat, createDiscardedItems(), effects);
  const lifetime = new AbortController();
  try {
    const run = action.begin!(huntRequest("zombie"), lifetime.signal, () => {});
    const result = await run({});
    assert.equal(result.termination, "outmatched");
    assert.deepEqual(combat.policy.quarry, [], "refused zombie must immediately use the ordinary reflex margin");
    let pursued = false;
    const next = await huntMob(bot, huntRequest("cow"), {}, {
      ...effects, pursue: async () => { pursued = true; return { status: "no_targets", reason: null }; },
    });
    assert.equal(pursued, true);
    assert.equal(next.termination, "no_loaded_targets");
  } finally { lifetime.abort(); }
});

test("a reflex resume keeps 2 of 5 drops and an admitted quarry until the later-leg refusal", async () => {
  const { bot, inventory, effects, combat } = marginScene();
  carriedCountField(harnesses.get(bot)!, "stone_sword").count = 1;
  let entered!: () => void;
  const firstRun = new Promise<void>((resolve) => { entered = resolve; });
  let runs = 0;
  const pursue: HuntMobDependencies["pursue"] = async (pursuit) => {
    assert.deepEqual(combat.policy.quarry, ["zombie"]);
    if (++runs > 1) return pursueLoaded(bot)(pursuit);
    inventory.count = 2;
    entered();
    await new Promise<void>((resolve) => pursuit.signal!.addEventListener("abort", () => resolve(), { once: true }));
    return { status: "stopped", reason: "reflex" };
  };
  const action = createCollectMobDropAction(bot, fakeNavigation, combat, createDiscardedItems(), { ...effects, pursue });
  const runner = new ActionRunner();
  const pending = runner.run({ ...action, execution: { kind: "resumable_task" } }, { mob_name: "zombie", drop_name: "white_wool", count: 5 });
  await firstRun;
  const claim = runner.claim("hunger_reflex", "Eating during hunt", async () => {
    assert.deepEqual(combat.policy.quarry, ["zombie"]);
    bot.entities[7]!.equipment[0] = itemOf(bot.registry, "stone_sword");
    return { value: null, continuation: { kind: "resume" as const } };
  });
  assert.equal(claim.kind, "claimed");
  const output = await pending;
  assert.ok("hunt" in output.result);
  if (!("hunt" in output.result)) throw new Error("missing hunt evidence");
  assert.equal(output.result.termination, "outmatched");
  assert.equal(output.result.hunt.gained, 2);
  assert.equal(output.result.status, "partial");
  assert.match(output.result.error ?? "", /Refused to go on:.*2 of 5 carried/);
  assert.deepEqual(combat.policy.quarry, []);
});

test("an admitted cow remains declared through its request lifetime and is cleared at its end", async () => {
  const { bot, effects, combat } = marginScene();
  const lifetime = new AbortController();
  const action = createCollectMobDropAction(bot, fakeNavigation, combat, createDiscardedItems(), {
    ...effects, pursue: async () => { assert.deepEqual(combat.policy.quarry, ["cow"]); return { status: "no_targets", reason: null }; },
  });
  try {
    const run = action.begin!(huntRequest("cow"), lifetime.signal, () => {});
    assert.deepEqual(combat.policy.quarry, [], "begin has not admitted the quarry yet");
    await run({});
    assert.deepEqual(combat.policy.quarry, ["cow"]);
  } finally { lifetime.abort(); }
  assert.deepEqual(combat.policy.quarry, []);
});

/** A skeleton by `kind`, a hoglin only by the registry category its `type` contradicts. */
for (const mobName of ["skeleton", "hoglin"])
  test(`a shieldless ${mobName} hunt is refused before the pursuit takes a step`, async () => {
    const inventory = { count: 0 };
    const registry = minecraftData("1.21.4");
    const bot = huntBot([mob(7, registry.entitiesByName[mobName]!.id, mobName, 3, "Hostile mobs")], inventory);
    let pursued = 0;
    const result = await huntMob(bot, huntRequest(mobName), {}, {
      ...dependencies(bot, inventory, []),
      pursue: async (pursuit) => {
        pursued += 1;
        return pursueLoaded(bot)(pursuit);
      },
    });

    assert.equal(result.status, "failed");
    assert.equal(result.termination, "shield_required");
    assert.match(result.error, /HUNT_NO_SHIELD/);
    assert.match(result.error, /Refused before approaching/, "a hunt that has not begun gets the admission text");
    assert.match(result.error, /allow_without_shield: true/, "the refusal names the parameter that overrides it");
    assert.equal(pursued, 0, "the refusal precedes the approach");
    assert.equal(result.hunt.targetsEngaged, 0);
  });

test("a carried shield the policy forbids is refused on the same terms as no shield at all", async () => {
  const inventory = { count: 0 };
  const registry = minecraftData("1.21.4");
  const bot = carryingShield(huntBot([mob(7, registry.entitiesByName.skeleton.id, "skeleton", 3, "Hostile mobs")], inventory));
  const result = await huntMob(bot, huntRequest("skeleton"), {}, {
    ...dependencies(bot, inventory, []),
    shieldPermitted: () => false,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.termination, "shield_required");
  assert.match(result.error, /HUNT_NO_SHIELD/);
  assert.match(result.error, /set_survival_policy/, "a forbidden shield names the policy that forbade it");
});

test("the shield refusal names missing ingredients and the species damage", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([mob(7, minecraftData("1.21.4").entitiesByName.zombie.id, "zombie", 3, "Hostile mobs")], inventory);
  carriedCountField(harnesses.get(bot)!, "oak_planks").count = 6;
  const result = await huntMob(bot, huntRequest("zombie"), {}, dependencies(bot, inventory, []));
  assert.notEqual(result.status, "succeeded");
  if (result.status === "succeeded") throw new Error("expected refusal");
  assert.match(result.error ?? "", /iron_ingot/);
  assert.match(result.error ?? "", /zombie hits for ~3/);
  assert.doesNotMatch(result.error ?? "", /Craft or fetch/);
});

test("a species with varying damage gives no hit estimate", async () => {
  const inventory = { count: 0 };
  const bot = huntBot([mob(7, minecraftData("1.21.4").entitiesByName.hoglin.id, "hoglin", 3, "Hostile mobs")], inventory);
  const result = await huntMob(bot, huntRequest("hoglin"), {}, dependencies(bot, inventory, []));
  assert.notEqual(result.status, "succeeded");
  if (result.status === "succeeded") throw new Error("expected refusal");
  assert.doesNotMatch(result.error ?? "", /hits for ~/);
});

test("a hostile species absent from combat data gives no hit estimate", () => {
  const bot = huntBot([], { count: 0 });
  const name = "unmeasured_hostile";
  const registry = bot.registry.entitiesByName;
  registry[name] = { ...registry.zombie!, name };
  try {
    const error = shieldRefusal(bot, huntRequest(name), () => true);
    assert.match(error ?? "", /HUNT_NO_SHIELD/);
    assert.doesNotMatch(error ?? "", /hits for ~/);
  } finally {
    delete registry[name];
  }
});

test("the shield refusal counts mixed planks toward the recipe", () => {
  const bot = huntBot([], { count: 0 });
  carriedCountField(harnesses.get(bot)!, "oak_planks").count = 3;
  carriedCountField(harnesses.get(bot)!, "birch_planks").count = 3;
  const error = shieldRefusal(bot, huntRequest("zombie"), () => true) ?? "";
  assert.match(error, /needs iron_ingot x1 \(carried:/);
});

test("a carried, permitted shield admits the hostile hunt without the override", async () => {
  const inventory = { count: 0 };
  const registry = minecraftData("1.21.4");
  const bot = carryingShield(huntBot([mob(7, registry.entitiesByName.skeleton.id, "skeleton", 3, "Hostile mobs")], inventory));
  const result = await huntMob(bot, huntRequest("skeleton"), {}, dependencies(bot, inventory, [died(2, 3)]));

  assert.equal(result.status, "succeeded");
  assert.equal(result.hunt.gained, 1);
});

test("allow_without_shield admits the hunt a missing shield would have refused", async () => {
  const inventory = { count: 0 };
  const registry = minecraftData("1.21.4");
  const bot = huntBot([mob(7, registry.entitiesByName.skeleton.id, "skeleton", 3, "Hostile mobs")], inventory);
  const result = await huntMob(bot, huntRequest("skeleton", true), {}, dependencies(bot, inventory, [died(2, 3)]));

  assert.equal(result.status, "succeeded");
  assert.equal(result.hunt.gained, 1);
});

test("passive quarry is never asked for a shield", async () => {
  const inventory = { count: 0 };
  const registry = minecraftData("1.21.4");
  const bot = huntBot([mob(7, registry.entitiesByName.chicken.id, "chicken", 3)], inventory);
  const result = await huntMob(bot, huntRequest("chicken"), {}, dependencies(bot, inventory, [died(2, 3)]));

  assert.equal(result.status, "succeeded");
  assert.equal(result.hunt.gained, 1);
});

test("a shield lost mid-hunt refuses the next leg rather than the drop already collected", async () => {
  const inventory = { count: 0 };
  const registry = minecraftData("1.21.4");
  const type = registry.entitiesByName.skeleton.id;
  const bot = carryingShield(
    huntBot([mob(7, type, "skeleton", 3, "Hostile mobs"), mob(8, type, "skeleton", 5, "Hostile mobs")], inventory),
  );
  const wanderer = unseen(bot, 8);
  const result = await huntMob(
    bot,
    { ...huntRequest("skeleton"), count: 2, observeForMs: 5_000 },
    {},
    {
      ...dependencies(bot, inventory, [died(2, 3)]),
      // The shield breaks on the kill, and a second skeleton wanders in during
      // the observation window, so the next leg re-enters the gate carrying
      // nothing to block with.
      collectDropAfterDeath: async () => {
        inventory.count += 1;
        loseShield(bot);
        setImmediate(() => {
          bot.entities[8] = wanderer;
          bot.emit("entitySpawn", wanderer);
        });
        return { kind: "collected" };
      },
    },
  );

  assert.equal(result.termination, "shield_required");
  assert.equal(result.status, "partial", "the drop already collected is not erased by the refusal");
  assert.equal(result.hunt.gained, 1);
  assert.equal(result.hunt.targetDeathsObserved, 1, "the leg fought while shielded still happened");
  // The next leg is a resumed run, whose first check is an admission check: the text says the hunt has not begun.
  assert.match(stopText(result), /Refused before approaching/);
});

// A resumed run reads the quantity its caller already carries before it admits or refuses anything (plan 2026-11-18-scenario-reds-part3-a3 T18g).
for (const gained of [true, false])
  test(`a resumed hunt run whose shield broke ${gained ? "after the quantity was carried ends succeeded" : "with no gain is refused at admission"}`, async () => {
    const inventory = { count: 0 };
    const type = minecraftData("1.21.4").entitiesByName.skeleton.id;
    const bot = carryingShield(huntBot([mob(8, type, "skeleton", 5, "Hostile mobs")], inventory));
    const wanderer = unseen(bot, 8);
    const pending = huntMob(bot, { ...huntRequest("skeleton"), observeForMs: 5_000 }, {}, dependencies(bot, inventory, []));
    // The first run ends with no loaded target and waits in its observation window; then the drop is carried
    // (by another kill) and the shield broke, and a skeleton loads, which wakes the wait into a second run.
    setImmediate(() => {
      if (gained) inventory.count += 1;
      loseShield(bot);
      bot.entities[8] = wanderer;
      bot.emit("entitySpawn", wanderer);
    });
    const result = await pending;
    if (gained) {
      assert.equal(result.status, "succeeded", `the old code answered ${result.status} ${result.termination}`);
      assert.equal(result.termination, "quantity_collected");
      assert.equal(result.hunt.gained, 1);
      assert.equal(result.hunt.targetsEngaged, 0);
    } else {
      assert.equal(result.termination, "shield_required");
      assert.equal(result.status, "failed");
      assert.match(stopText(result), /Refused before approaching/);
    }
  });

for (const loss of ["broken", "forbidden"] as const) {
  test(`a ${loss} shield stops the real pursuit before approaching the next loaded enemy`, async () => {
    const inventory = { count: 0 };
    const type = minecraftData("1.21.4").entitiesByName.skeleton.id;
    const bot = carryingShield(huntBot([
      mob(7, type, "skeleton", 3, "Hostile mobs"),
      mob(8, type, "skeleton", 20, "Hostile mobs"),
    ], inventory));
    const combat = { ...fakeCombat, policy: new SurvivalPolicyState(bot) };
    let approached = 0;
    let permitted = true;
    const navigation = {
      ...fakeNavigation,
      navigate: async () => {
        approached++;
        throw new Error("The unshielded hunt must stop before approaching the second enemy");
      },
    } as NavigationRuntime;
    const result = await huntMob(bot, { ...huntRequest("skeleton"), count: 2 }, {}, {
      ...dependencies(bot, inventory, [died(2, 3)]),
      pursue: huntMobDependencies(bot, navigation, combat).pursue,
      shieldPermitted: () => permitted,
      collectDropAfterDeath: async () => {
        inventory.count++;
        if (loss === "broken") loseShield(bot);
        else permitted = false;
        return { kind: "collected" };
      },
    });

    assert.equal(approached, 0);
    assert.equal(result.termination, "shield_required");
    assert.equal(result.status, "partial");
    assert.match(result.error ?? "", /HUNT_NO_SHIELD/);
    // A shield lost after the hunt began is named as lost; a policy that forbids shields keeps its own refusal.
    assert.match(
      result.error ?? "",
      loss === "broken"
        ? /^\[HUNT_NO_SHIELD\] Refused to go on: no shield remains after the hunt began; 1 of 2 carried; allow_without_shield: true accepts unblocked hits\./
        : /the combat policy forbids shield use/,
    );
    assert.equal(result.hunt.gained, 1);
    assert.equal(result.hunt.targetDeathsObserved, 1);
    assert.equal(result.hunt.targetsEngaged, 1);
  });
}

test("a shield lost while gathering drops at contact is checked again before engaging", async () => {
  const inventory = { count: 0 };
  const type = minecraftData("1.21.4").entitiesByName.skeleton.id;
  const bot = carryingShield(huntBot([mob(7, type, "skeleton", 3, "Hostile mobs")], inventory));
  let pickups = 0;
  const result = await huntMob(bot, huntRequest("skeleton"), {}, {
    ...dependencies(bot, inventory, []),
    gatherLoadedDrops: async () => {
      if (++pickups === 2) loseShield(bot);
      return 0;
    },
  });
  assert.equal(result.termination, "shield_required");
  assert.equal(result.hunt.targetsEngaged, 0);
});

/** The stop text of a hunt that did not succeed. */
function stopText(result: Awaited<ReturnType<typeof huntMob>>): string {
  if (result.status === "succeeded") throw new Error("expected a stop");
  return result.error ?? "";
}

/** Put a shield in the off-hand slot, or take the one there out, as the server's `set_slot` would (slot 45). */
function setOffHandShield(bot: Bot, carried: boolean): void {
  const offHand = 45;
  const inventory = harnesses.get(bot)!.inventory;
  (inventory.updateSlot as (slot: number, item: unknown) => void).call(
    inventory,
    offHand,
    carried ? itemOf(bot.registry, "shield") : null,
  );
}

test("a spare shield in the inventory lets the hunt go on after the off-hand one is gone", async () => {
  const inventory = { count: 0 };
  const type = minecraftData("1.21.4").entitiesByName.skeleton.id;
  const bot = huntBot([mob(7, type, "skeleton", 3, "Hostile mobs"), mob(8, type, "skeleton", 5, "Hostile mobs")], inventory);
  setOffHandShield(bot, true);
  shields(bot).count = 1; // the spare, in the main inventory
  const result = await huntMob(bot, { ...huntRequest("skeleton"), count: 2, observeForMs: 5_000 }, {}, {
    ...dependencies(bot, inventory, [died(2, 3), died(2, 5)]),
    collectDropAfterDeath: async () => {
      inventory.count += 1;
      setOffHandShield(bot, false);
      return { kind: "collected" };
    },
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.hunt.gained, 2);
});
