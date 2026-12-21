import assert from "node:assert/strict";
import test from "node:test";
import { stepSchema, type Step } from "./actions.ts";
import type { Objective } from "./mind.ts";
import { consentRefusal, describeTrust, isTrusted, LetGoTally, letGo, NOT_TRUSTED, trustedNames, withStartTrust, type ConsentInput } from "./order-consent.ts";
import { personaSchema, type Persona } from "./persona.ts";
import type { ProtectedArea } from "./runtime-regions.ts";

const MINUTE = 60_000;

function persona(authority: readonly string[], safety: Record<string, unknown> = {}): Persona {
  return personaSchema.parse({ id: "ayla", username: "Ayla", displayName: "Ayla", stance: "companion", description: "d", voice: "v", authority, settings: { safety } });
}

const order = (requester: string | null): Objective => ({ text: "do it", requester, purpose: null });
const give = (count: number, item = "oak_log"): Step => ({ skill: "give_item", player: "Mia", item, count });
const stacks = (...pairs: readonly (readonly [string, number])[]) => pairs.map(([name, count]) => ({ name, count }));
const area = (regionId: number, owner: string, label: string): ProtectedArea => ({ regionId, owner, label, min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } });

/** The guard's input for Mia asking Ayla (authority Server) with 40 oak_log carried; each case overrides what it tests. */
function input(overrides: Partial<ConsentInput>): ConsentInput {
  return {
    persona: persona(["Server", "*"]), otherAgents: [], derived: false, objective: order("Mia"), step: give(1),
    inventory: stacks(["oak_log", 40]), gained: () => 0, areas: [], tally: new LetGoTally(), now: 0, ...overrides,
  };
}

test("trusted names default to the authority without * and without the other bots, an explicit list is kept as written", () => {
  assert.deepEqual(trustedNames(persona(["Server", "Tom", "*"]), ["Tom"]), ["Server"]);
  assert.deepEqual(trustedNames(persona(["Server", "Tom", "*"]), []), ["Server", "Tom"]);
  assert.deepEqual(trustedNames(persona(["Server", "Tom", "*"]), ["tom"]), ["Server"], "the other bots compare without case");
  assert.deepEqual(trustedNames(persona(["Server", "*"], { trusted: ["Tom"] }), ["Tom"]), ["Tom"]);
  assert.deepEqual(trustedNames(persona(["*"]), []), []);
});

test("isTrusted ignores case, * trusts anyone, and a start-derived list loses the bots known now", () => {
  assert.equal(isTrusted(persona(["Server", "*"]), [], "server", false), true);
  assert.equal(isTrusted(persona(["Server"], { trusted: ["*"] }), [], "anyone", false), true);
  const resolved = persona(["Server", "Tom"], { trusted: ["Server", "Tom"] });
  assert.equal(isTrusted(resolved, ["tom"], "Tom", true), false, "derived: Tom joined the other bots after the start");
  assert.equal(isTrusted(resolved, ["tom"], "Tom", false), true, "explicit: a bot named by the file is trusted");
  assert.equal(isTrusted(resolved, ["tom"], "Server", true), true);
});

test("withStartTrust resolves a missing list at start and keeps an explicit one", () => {
  const unresolved = persona(["Server", "Tom", "*"]);
  const started = withStartTrust(unresolved, ["Tom"]);
  assert.deepEqual(started.persona.settings.safety.trusted, ["Server"]);
  assert.equal(started.derived, true);
  assert.equal(unresolved.settings.safety.trusted, undefined, "the input persona unchanged");
  const explicit = persona(["Server", "*"], { trusted: ["Tom"] });
  const kept = withStartTrust(explicit, ["Tom"]);
  assert.equal(kept.persona, explicit);
  assert.equal(kept.derived, false);
});

test("an own goal, a trade hand-off and a trusted speaker are never checked", () => {
  const dropAll: Step = { skill: "drop_item", items: [{ item: "oak_log" }] };
  assert.equal(consentRefusal(input({ objective: order(null), step: dropAll })), null, "own goal is never checked");
  const handoff: Objective = { ...order(null), handoff: { kind: "give", tradeId: "t1", partner: "Mia", items: [{ item: "oak_log", count: 64 }] } };
  assert.equal(consentRefusal(input({ objective: handoff, step: give(64) })), null, "hand-off give is never checked");
  assert.equal(consentRefusal(input({ objective: order("server"), step: dropAll })), null, "trusted server");
});

test("an area is released on its owner's or a trusted word only; an unknown id is left to the skill", () => {
  const areas = [area(4, "Kev", "the patch")];
  const release: Step = { skill: "release_area", area: 4 };
  assert.equal(consentRefusal(input({ objective: order("kev"), step: release, areas })), null);
  assert.equal(consentRefusal(input({ step: release, areas })), `${NOT_TRUSTED} Mia is not someone you trust with that: only Kev or someone you trust may have you release area #4 'the patch'`);
  assert.equal(consentRefusal(input({ step: { skill: "release_area", area: 9 }, areas })), null);
  const own = consentRefusal(input({ step: release, areas: [area(4, "Ayla", "my field")] }));
  assert.match(own ?? "", /only you or someone you trust may have you release area #4 'my field'/u);
});

test("giving up the house on an untrusted word is refused", () => {
  assert.equal(consentRefusal(input({ step: { skill: "abandon_house" } })), `${NOT_TRUSTED} Mia is not someone you trust with that: you give up your house only for your own goal or on the word of someone you trust (Server)`);
  const nobody = persona(["Server"], { trusted: [] });
  assert.equal(consentRefusal(input({ persona: nobody, step: { skill: "abandon_house" } })), `${NOT_TRUSTED} Mia is not someone you trust with that: you give up your house only for your own goal`);
});

// Plan 2026-11-29-destructive-orders-rest T1b, owner Q1 yes: the player a house is built for may have it given up.
test("the player a house is built for may have it given up; anyone else untrusted may not, her own house included", () => {
  const abandon: Step = { skill: "abandon_house" };
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "Mia", objective: order("mia") })), null, "the house's owner, in another case");
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "Mia", objective: order("Tom") })), `${NOT_TRUSTED} Tom is not someone you trust with that: you give up the house you build for Mia only on Mia's word or on the word of someone you trust (Server)`);
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "ayla", objective: order("Tom") })), `${NOT_TRUSTED} Tom is not someone you trust with that: you give up your house only for your own goal or on the word of someone you trust (Server)`, "her own house, its owner in another case");
  assert.equal(consentRefusal(input({ step: abandon, objective: order("Mia") }))?.startsWith(`${NOT_TRUSTED} `), true, "an older record names no owner");
  assert.equal(consentRefusal(input({ step: abandon, houseOwner: "Ayla", objective: order("Server") })), null, "a trusted speaker");
});

// Plan 2026-11-29-build-engine-stages-order-registry-a3 T19: a wall's give-up refusal names a wall, not a house.
test("giving up a wall on an untrusted word is refused in the wall's words", () => {
  const abandon: Step = { skill: "abandon_house" };
  assert.equal(consentRefusal(input({ step: abandon, houseStructure: "wall", houseOwner: "Mia", objective: order("Tom") })), `${NOT_TRUSTED} Tom is not someone you trust with that: you give up the wall you build for Mia only on Mia's word or on the word of someone you trust (Server)`);
  assert.equal(consentRefusal(input({ step: abandon, houseStructure: "wall", objective: order("Mia") })), `${NOT_TRUSTED} Mia is not someone you trust with that: you give up your wall only for your own goal or on the word of someone you trust (Server)`, "an older wall record names nobody");
});

test("a give is allowed up to the share of each item kind, one more is refused", () => {
  assert.equal(consentRefusal(input({ step: give(10) })), null);
  const refused = consentRefusal(input({ step: give(11) }));
  assert.equal(refused, `${NOT_TRUSTED} Mia is not someone you trust with that: on their word you may give or drop at most 10 more oak_log for now (ask Server, or give fewer)`);
  const rare = stacks(["dirt", 64], ["diamond_pickaxe", 1]);
  assert.match(consentRefusal(input({ inventory: rare, step: give(1, "diamond_pickaxe") })) ?? "", /no more diamond_pickaxe/u, "one pickaxe is not a quarter of 65 items");
  assert.equal(consentRefusal(input({ inventory: rare, step: give(16, "dirt") })), null);
  assert.match(consentRefusal(input({ inventory: rare, step: give(17, "dirt") })) ?? "", /at most 16 more dirt/u);
});

test("a drop without a count asks for all carried, and one kind over the share refuses the whole drop", () => {
  const all = consentRefusal(input({ inventory: stacks(["oak_log", 30]), step: { skill: "drop_item", item: "oak_log" } }));
  assert.match(all ?? "", /at most 7 more oak_log .*or drop fewer\)$/u);
  const inventory = stacks(["oak_log", 40], ["dirt", 8]);
  const twoKinds: Step = { skill: "drop_item", items: [{ item: "oak_log", count: 10 }, { item: "dirt", count: 3 }] };
  assert.match(consentRefusal(input({ inventory, step: twoKinds })) ?? "", /at most 2 more dirt/u);
  assert.equal(consentRefusal(input({ inventory, step: { skill: "drop_item", items: [{ item: "oak_log", count: 10 }, { item: "dirt", count: 2 }] } })), null);
});

test("what the requester was given counts for the window, and stops counting one ms after it", () => {
  const tally = new LetGoTally();
  tally.record("mia", "oak_log", 10, 0);
  const inventory = stacks(["oak_log", 30], ["dirt", 40]);
  const at = (now: number, step: Step) => consentRefusal(input({ inventory, tally, now, step }));
  assert.match(at(30 * MINUTE, give(1)) ?? "", /no more oak_log/u, "floor(0.25 x (30 + 10)) - 10 = 0 at the window's end");
  assert.equal(at(30 * MINUTE, give(10, "dirt")), null, "another kind unaffected");
  assert.equal(at(30 * MINUTE + 1, give(7)), null, "the 10 given left the window: floor(0.25 x 30) = 7");
  assert.match(at(30 * MINUTE + 1, give(8)) ?? "", /at most 7 more oak_log/u);
});

test("the tally keys requester and item without case and keeps a window's entries only", () => {
  const tally = new LetGoTally();
  tally.record("Mia", "oak_log", 4, 0);
  tally.record("mia", "OAK_LOG", 3, MINUTE);
  assert.equal(tally.inWindow("MIA", "oak_log", MINUTE, 30 * MINUTE), 7);
  assert.equal(tally.inWindow("tom", "oak_log", MINUTE, 30 * MINUTE), 0);
});

test("items the order's own work fetched may all go to it, plus the share of the rest", () => {
  const inventory = stacks(["oak_log", 25]);
  const gained = (item: string) => (item === "oak_log" ? 20 : 0);
  assert.equal(consentRefusal(input({ inventory, gained, step: give(21) })), null, "20 + floor(0.25 x 5)");
  assert.match(consentRefusal(input({ inventory, gained, step: give(22) })) ?? "", /at most 21 more oak_log/u);
});

test("share 0 refuses any give, share 1 lets everything go", () => {
  assert.match(consentRefusal(input({ persona: persona(["Server"], { untrustedShare: 0 }), step: give(1) })) ?? "", /no more oak_log/u);
  assert.equal(consentRefusal(input({ persona: persona(["Server"], { untrustedShare: 1 }), step: give(40) })), null);
  const nobodyNothing = persona(["Server"], { trusted: [], untrustedShare: 0 });
  assert.match(consentRefusal(input({ persona: nobodyNothing, step: give(1) })) ?? "", /no more oak_log for now \(tell them no\)$/u, "no name to ask, nothing to give fewer of");
});

test("an ask above what is carried names what is carried, and no trusted name to ask", () => {
  assert.equal(consentRefusal(input({ inventory: [], step: give(1) })), `${NOT_TRUSTED} Mia is not someone you trust with that: on their word you may give or drop no more oak_log (you carry none) for now (tell them no)`);
  const all = persona(["Server"], { untrustedShare: 1 });
  assert.equal(consentRefusal(input({ persona: all, step: give(41) })), `${NOT_TRUSTED} Mia is not someone you trust with that: on their word you may give or drop at most 40 more oak_log (you carry 40) for now (give fewer)`);
  const inventory = stacks(["oak_log", 40], ["dirt", 2]);
  const both: Step = { skill: "drop_item", items: [{ item: "oak_log", count: 11 }, { item: "dirt", count: 3 }] };
  assert.match(consentRefusal(input({ inventory, step: both })) ?? "", /at most 10 more oak_log and no more dirt \(you carry 2\) for now \(ask Server, or drop fewer\)$/u, "a kind within what is carried still names whom to ask");
});

test("a share whose product is not exact in floating point still floors to the whole number", () => {
  const share = persona(["Server"], { untrustedShare: 0.29 });
  const inventory = stacks(["oak_log", 100]);
  assert.equal(consentRefusal(input({ persona: share, inventory, step: give(29) })), null, "0.29 x 100 is 28.999999999999996");
  assert.match(consentRefusal(input({ persona: share, inventory, step: give(30) })) ?? "", /at most 29 more oak_log/u);
});

test("the tally keeps an entry a day old and forgets an older one at the next record", () => {
  const tally = new LetGoTally();
  tally.record("mia", "oak_log", 4, 0);
  tally.record("mia", "oak_log", 3, 1_440 * MINUTE);
  assert.equal(tally.inWindow("mia", "oak_log", 1_440 * MINUTE, 1_440 * MINUTE), 7, "exactly a day old: kept");
  tally.record("mia", "oak_log", 1, 1_440 * MINUTE + 1);
  assert.equal(tally.inWindow("mia", "oak_log", 1_440 * MINUTE + 1, Number.POSITIVE_INFINITY), 4, "older than a day: forgotten");
});

test("a requester who is another bot of this world is told so", () => {
  const ayla = persona(["Server", "Tom"], { trusted: ["Server", "Tom"] });
  const refused = consentRefusal(input({ persona: ayla, otherAgents: ["Tom"], derived: true, objective: order("Tom"), step: give(11) }));
  assert.match(refused ?? "", /^\[NOT_TRUSTED\] Tom is another bot of this world: /u);
});

test("steps that let nothing go are never refused", () => {
  const steps = [{ skill: "go_to", x: 1, y: 2, z: 3 }, { skill: "collect_block", block: "oak_log", count: 32 }, { skill: "protect_area", label: "the patch" }].map((raw) => stepSchema.parse(raw));
  for (const step of steps) assert.equal(consentRefusal(input({ step })), null, step.skill);
});

test("letGo counts what a give or drop took out, less what the order's work had fetched", () => {
  const none = () => 0;
  assert.deepEqual(letGo(give(5), stacks(["oak_log", 10]), stacks(["oak_log", 5]), none), [{ item: "oak_log", count: 5 }]);
  assert.deepEqual(letGo(give(20), stacks(["oak_log", 25]), stacks(["oak_log", 5]), (item) => (item === "oak_log" ? 20 : 0)), []);
  assert.deepEqual(letGo({ skill: "go_to", x: 1, y: 2, z: 3 }, stacks(["oak_log", 10]), stacks(["oak_log", 5]), none), []);
  const drop: Step = { skill: "drop_item", items: [{ item: "oak_log" }, { item: "dirt", count: 2 }] };
  assert.deepEqual(letGo(drop, stacks(["oak_log", 6], ["dirt", 9]), stacks(["dirt", 7]), none), [{ item: "oak_log", count: 6 }, { item: "dirt", count: 2 }]);
});

test("describeTrust words whom the character trusts and the share, from the settings", () => {
  const two = describeTrust(persona(["Server"], { trusted: ["Server", "Tom"] }));
  assert.match(two, /^You trust Server and Tom with what you have/u);
  assert.match(two, /a quarter of any item/u);
  assert.match(two, /that is not theirs/u);
  assert.match(describeTrust(persona(["Server"], { trusted: [] })), /^You trust nobody with what you have: on anyone's word/u);
  assert.equal(describeTrust(persona(["Server"], { trusted: ["*"] })), "");
  assert.match(describeTrust(persona(["Server"], { untrustedShare: 0.5 })), /more than half of any item/u);
  assert.match(describeTrust(persona(["Server"], { untrustedShare: 0.3 })), /more than 30 % of any item/u);
  assert.match(describeTrust(persona(["Server"], { untrustedShare: 0 })), /give or drop any of what you carry\.$/u);
  assert.doesNotMatch(describeTrust(persona(["Server"], { untrustedShare: 1 })), /more than/u);
  assert.match(describeTrust(persona(["Server", "*"])), /^You trust Server with what you have/u, "an unresolved persona");
});

// T1b review item 1: owner Q1 lets the player a house is built for have it given up; the line must not forbid it.
test("the trust line forbids giving up only a house not built for the speaker, as the guard does", () => {
  const line = describeTrust(persona(["Server", "*"]));
  assert.match(line, /never release a protected area that is not theirs, give up a house not built for them, or give or drop/u);
  assert.equal(consentRefusal(input({ step: { skill: "abandon_house" }, houseOwner: "Mia" })), null, "Mia's own house, as the line says");
});
