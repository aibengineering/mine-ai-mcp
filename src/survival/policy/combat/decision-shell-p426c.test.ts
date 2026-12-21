// P4-26 part 3 (Task 1b, D2 and D3): a hide whose shell cannot close is no hide. The pure decision reads the shell
// estimate the observation passes (`facts.shelter`), falls through to the old order when it refuses, and says why in
// the words the model reads. A capture without `shelter` decides as before, byte for byte.
import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import type { NavigationRuntime } from "../../../navigation/index.js";
import { MemoryWorld } from "../../../navigation/world/memory-world.js";
import { combatTestContext } from "../../../test-support/combat.js";
import { createFakeBot, createFakeClock } from "../../../test-support/fake-bot/index.js";
import { recoverCombatHealth } from "../../control/combat/recovery.js";
import { secureCombatHandoff } from "../../control/combat/handoff.js";
import { CombatPerception } from "../../perception/combat/observations.js";
import type { ShelterEstimate } from "../../responses/shelter-estimate.js";
import { DEFAULT_COMBAT_POLICY } from "./contract.js";
import { decideCombatResponse, combatResponseExclusions, shellBuildable, shellRefusal, type CombatContact,
  type CombatDecisionFacts, type CombatPurpose } from "./decision.js";
import { decideEvadeReconsideration } from "./evade-reconsider-a3.js";
import { responsePolicyChanged } from "./permissions.js";
import { decideHostileReflex, describeDirectiveReason } from "./reflex-decision.js";
import type { EvadeReason, HostileDirective } from "./response.js";
import { FoeMarks } from "../../state/foe-marks.js";

const STONE_BARE_WHY = "no block to cap a shelter, and stone drops nothing without a pickaxe";
/** What `estimateShelter` answers for a bot on the fake's stone with no block and no pickaxe (1a test 1; `digTicks` as read from the fake bot). */
const UNBUILDABLE: ShelterEstimate = { path: "shaft", capBlocks: 0, shaftCells: 3, closes: false, digTicks: 450, why: STONE_BARE_WHY };
/** What it answers for one that carries a cap block (`observation.test.ts` asserts both against the real estimate). */
const BUILDABLE: ShelterEstimate = { path: "shaft", capBlocks: 1, shaftCells: 3, closes: true, digTicks: 450, why: null };

function contact(name: string, id: number, over: Partial<CombatContact> = {}): CombatContact {
  return {
    id, name, position: { x: 6, y: 64, z: 0 }, distance: 6,
    relationship: { avoid: true, defend: true, attention: "on_sight" },
    inContact: true, inReach: false, defendsOnContact: false, ranged: name === "skeleton",
    utility: { inReach: false, visible: true, hasHitUs: false, safeDropGround: true, distance: 6 }, ...over,
  };
}
const skeleton = (over: Partial<CombatContact> = {}) => contact("skeleton", 7, over);
const zombie = (over: Partial<CombatContact> = {}) => contact("zombie", 8, { distance: 1, inReach: true, defendsOnContact: true, ...over });

/** The r54 receipt's policy and versions, no recovery source, outmatched (margin 0.5 under fight_margin 1.5). */
function facts(over: Partial<CombatDecisionFacts> & { hide?: "when_recovery_possible" | "when_exposed" } = {}): CombatDecisionFacts {
  const { hide = "when_recovery_possible", ...rest } = over;
  const contacts = rest.contacts ?? [skeleton()];
  return {
    policy: { ...DEFAULT_COMBAT_POLICY, engage_min_health: 12, critical_health: 8, fight_margin: 1.5, recover: "when_possible", hide, bow: false },
    health: 6, burning: false,
    hideAllowed: hide === "when_exposed", protectiveHideAllowed: true,
    a2DecisionVersion: 3, a3DecisionVersion: 2, p426DecisionVersion: 1,
    recoveryAvailable: false, weapon: false, rangedWeapon: false, shield: false, contacts, fireball: null,
    answeredFights: new Map(), answered: new Set(), answeredEvade: null,
    assessment: {
      bot: { effectiveHealth: 6, armor: 0, toughness: 0 },
      weapon: { item: null, damage: 1, intervalTicks: 10 },
      contacts: contacts.map((entry) => ({ id: entry.id, species: entry.name, damagePerHit: 3, damageSource: "attribute" as const,
        unknownMelee: false, hitIntervalTicks: 20, health: 20, hitsToKill: 20, ticksToKill: 200, hitsToKillBot: 2,
        explosion: null, inContact: entry.inContact })),
      ticksToDie: 40, ticksToClear: 200, healthLostToClear: 30, margin: 0.5,
      source: { version: "1.21.4", measured: true },
    },
    ...rest,
  };
}

const automatic: CombatPurpose = { kind: "automatic" };
const choice = (input: CombatDecisionFacts, purpose: CombatPurpose = automatic) => {
  const result = decideCombatResponse(input, purpose);
  return { kind: result.kind, reason: "reason" in result ? result.reason : undefined };
};
const withoutShelter = (input: CombatDecisionFacts): CombatDecisionFacts => { const { shelter: _shelter, ...rest } = input; return rest; };

test("1: health 6, a skeleton in contact, the shell cannot close: the old order's evade (hurt), no hide", () => {
  assert.deepEqual(choice(facts({ shelter: UNBUILDABLE })), { kind: "evade", reason: "hurt" });
});

test("2 and 3: the shell closes, or a capture has no `shelter`: cover as before, deep-equal; the refusal speaks only for a permitted hide", () => {
  const closing = facts({ shelter: BUILDABLE });
  assert.deepEqual(decideCombatResponse(closing, automatic), decideCombatResponse(withoutShelter(closing), automatic));
  assert.deepEqual(choice(closing), { kind: "hide", reason: "cover" });
  assert.deepEqual(choice(facts()), { kind: "hide", reason: "cover" });
  assert.equal(shellBuildable(facts()), true);
  assert.equal(shellRefusal(facts()), null);
  // `shellRefusal` speaks only for a hide the stance permits: either permission side is enough, neither says nothing.
  for (const [hideAllowed, protectiveHideAllowed, says] of [[true, false, true], [false, true, true], [false, false, false]] as const)
    assert.equal(shellRefusal(facts({ shelter: UNBUILDABLE, hideAllowed, protectiveHideAllowed })), says ? STONE_BARE_WHY : null,
      `hideAllowed ${hideAllowed}, protectiveHideAllowed ${protectiveHideAllowed}`);
  assert.equal(shellRefusal(facts({ shelter: BUILDABLE })), null);
});

// The failed hide's memory is keyed on the shelter permissions: the one that changes with `place` (a refused `place` is a
// hide the estimate no longer starts, so `hostile.test.ts` retries on `dig`) is pinned here.
test("a hide's answered scope changes with `terrain.place`, `terrain.dig`, not with an unrelated bow edit", () => {
  const before = facts().policy;
  assert.equal(responsePolicyChanged(before, { ...before, terrain: { ...before.terrain, place: !before.terrain.place } }, "hide"), true);
  assert.equal(responsePolicyChanged(before, { ...before, terrain: { ...before.terrain, dig: !before.terrain.dig } }, "hide"), true);
  assert.equal(responsePolicyChanged(before, { ...before, bow: !before.bow }, "hide"), false);
});

test("4: stance `when_exposed`, health 6, a zombie in reach, no shell: not a hide (evade hurt)", () => {
  const base = facts({ hide: "when_exposed", contacts: [zombie()] });
  assert.deepEqual(choice(base), { kind: "hide", reason: "hurt" }, "the old order hides");
  assert.deepEqual(choice({ ...base, shelter: UNBUILDABLE }), { kind: "evade", reason: "hurt" });
  assert.deepEqual(choice({ ...base, shelter: BUILDABLE }), { kind: "hide", reason: "hurt" });
});

test("5: health 10, evade answered, a zombie in reach: the old cornered hide, with no shell the contact defence", () => {
  const base = facts({ health: 10, hide: "when_exposed", contacts: [zombie()], answered: new Set(["evade"]) });
  assert.deepEqual(choice(base), { kind: "hide", reason: "cornered" });
  const refused = decideCombatResponse({ ...base, shelter: UNBUILDABLE }, automatic);
  assert.deepEqual(refused, { kind: "fight", targetId: 8,
    threats: [{ id: 8, name: "zombie", position: { x: 6, y: 64, z: 0 }, distance: 1 }] });
});

test("6: recovery with no shell: evade (withdraw); handoff with the evade answered: constrained", () => {
  const recovery = facts({ hide: "when_exposed", recoveryAvailable: true });
  assert.deepEqual(choice(recovery, { kind: "recovery", targetId: null }), { kind: "hide", reason: "hurt" });
  assert.deepEqual(choice({ ...recovery, shelter: UNBUILDABLE }, { kind: "recovery", targetId: null }), { kind: "evade", reason: "withdraw" });
  const handoff = { ...recovery, answered: new Set(["evade"]), shelter: UNBUILDABLE };
  assert.equal(choice(handoff, { kind: "handoff" }).kind, "constrained");
  assert.equal(choice({ ...handoff, shelter: BUILDABLE }, { kind: "handoff" }).kind, "hide");
});

test("7: the reason texts, today's when no hide was refused; the hide's exclusion names the shell", () => {
  const refused = facts({ shelter: UNBUILDABLE });
  const evade = decideCombatResponse(refused, automatic) as Extract<HostileDirective, { kind: "evade" }>;
  assert.equal(evade.kind, "evade");
  const text = describeDirectiveReason(evade.reason, refused);
  assert.equal(text, `hurt: health is below the engagement minimum; no shelter: ${STONE_BARE_WHY}`);
  const decision = decideHostileReflex({ facts: refused, directive: evade, settling: false, combatOwnsBody: false, entries: [] });
  assert.ok(decision.kind === "respond" && decision.reason.includes(`; no shelter: ${STONE_BARE_WHY})`), JSON.stringify(decision));

  const closing = facts({ shelter: BUILDABLE });
  const cover = decideCombatResponse(closing, automatic) as Extract<HostileDirective, { kind: "hide" }>;
  assert.equal(describeDirectiveReason(cover.reason, closing), "cover: no recovery source, closing in against a shooter");
  for (const reason of ["hurt", "second_flight", "unreachable", "withdraw", "outmatched"] as const satisfies readonly EvadeReason[]) {
    const plain = describeDirectiveReason(reason, withoutShelter(refused));
    assert.equal(describeDirectiveReason(reason, refused), `${plain}; no shelter: ${STONE_BARE_WHY}`, reason);
    assert.equal(describeDirectiveReason(reason, closing), plain, `${reason} with a closing shell`);
    assert.equal(describeDirectiveReason(reason).includes("no shelter"), false, `${reason} with no facts`);
  }
  // A stance that permits no hide refused nothing: no suffix.
  const never = { ...refused, hideAllowed: false, protectiveHideAllowed: false };
  assert.equal(describeDirectiveReason("hurt", never), "hurt: health is below the engagement minimum");

  const entries = new Map<string, number>();
  const excluded = (input: CombatDecisionFacts) => combatResponseExclusions(input, "x", entries).find((entry) => entry.response === "hide")!.excluded;
  assert.deepEqual(excluded(refused), { kind: "missing_equipment", item: STONE_BARE_WHY });
  assert.deepEqual(excluded(closing), excluded(withoutShelter(closing)));
  assert.deepEqual(excluded({ ...refused, policy: { ...refused.policy, hide: "never" }, hideAllowed: false, protectiveHideAllowed: false }),
    { kind: "prohibited", field: "hide" });
  const noFood = excluded({ ...refused, hideAllowed: false, protectiveHideAllowed: false });
  assert.deepEqual(noFood, { kind: "missing_equipment", item: "food or an observed source of regeneration" }, "no hide permitted: today's food text");
});

test("8: the evade answered, a skeleton, no weapon, no shell: second_flight; with no answered evade kind: constrained naming the shell", () => {
  const spent = facts({ answered: new Set(["evade"]), answeredEvade: "flight_ran_out", shelter: UNBUILDABLE });
  assert.deepEqual(choice(spent), { kind: "evade", reason: "second_flight" });
  const stuck = facts({ answered: new Set(["evade"]), answeredEvade: null, shelter: UNBUILDABLE });
  const directive = decideCombatResponse(stuck, automatic);
  assert.equal(directive.kind, "constrained");
  const decision = decideHostileReflex({ facts: stuck, directive, settling: false, combatOwnsBody: false, entries: [] });
  assert.equal(decision.kind, "stand_down");
  const hide = decision.kind === "stand_down" ? decision.candidates.find((entry) => entry.response === "hide") : undefined;
  assert.deepEqual(hide?.excluded, { kind: "missing_equipment", item: STONE_BARE_WHY });
});

test("11: an evade whose joined skeleton would hand over to a hide with no shell goes on", () => {
  const selected = [8];
  const joined = [zombie({ ranged: false }), skeleton()];
  const base = facts({ contacts: joined, health: 6 });
  assert.deepEqual(decideEvadeReconsideration({ ...base, shelter: UNBUILDABLE }, automatic, selected), null);
  assert.equal(decideEvadeReconsideration({ ...base, shelter: BUILDABLE }, automatic, selected)?.kind, "hide");
});

/** Recovery and handoff on bare stone: the decision's own words reach the caller (no hide, no shelter). */
for (const recovery of [true, false]) for (const rate of [20, 10]) test(`10: ${recovery ? "recovery blocked" : "handoff unsafe"} with an unbuildable shell says why (${rate} tps)`, async () => {
  const { bot, clock } = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate, startAge: 1_000 },
    groundY: 63, position: new Vec3(0.5, 64, 0.5), health: 6,
    entities: { 7: { name: "skeleton", position: new Vec3(6.5, 64, 0.5) } } });
  using _installed = clock.install();
  using perception = new CombatPerception(bot, new FoeMarks());
  const context = { ...combatTestContext(bot), perception, attackerIds: new Set([7]) };
  const policy = { ...context.policy, hide: "when_exposed" as const };
  const world = new MemoryWorld();
  for (let y = 63; y <= 65; y++) world.load({ x: 0, y, z: 0 }, { stateId: y === 63 ? 1 : 0 });
  const navigation = { world, navigate: async () => {
    await clock.sleep(2_000);
    return { status: "stopped" as const, reason: "navigation timeout", elapsedMs: 2_000 };
  } } as unknown as NavigationRuntime;
  const seen: unknown[] = [];
  const pending = (recovery ? recoverCombatHealth : secureCombatHandoff)(
    bot, navigation, { ...context, policy }, new AbortController().signal, (evidence) => seen.push(evidence));
  const result = await clock.settle<Awaited<ReturnType<typeof recoverCombatHealth | typeof secureCombatHandoff>>>(pending, 8_000);
  const inputs = (seen[0] as { inputs: { shelter?: ShelterEstimate } }).inputs;
  assert.equal(inputs.shelter?.closes, false, "the scene's shell cannot close");
  assert.equal(result.kind, recovery ? "blocked" : "unsafe");
  const text = "observation" in result ? result.observation : "reason" in result ? result.reason : "";
  assert.match(text, new RegExp(`no shelter: ${inputs.shelter?.why?.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});
