// Tests of a new house's site check against others' sign claims (spec 2026-11-25-sign-claims D6): the refusal names
// the claim and the nearest site clear of it, and the steps it names start.
import assert from "node:assert/strict";
import test from "node:test";
import { describeSiteBlocker, earlierProtections, newSiteNote, overlapsBox, PEER_AREA_RADIUS, type Box } from "../protected-areas.ts";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import type { ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE as SMALL_MEDIEVAL } from "../testing.ts";
import { contextFor, MEDIEVAL_SMALL_RECORD } from "../skills/skill-fixtures.test.ts";
import { replacedHouseNote } from "./new-site.ts";
import { siteBox } from "./house-site.ts";
import { planTemplate, siteAt } from "./plan.ts";
import { classicTemplate, templateFor } from "./templates.ts";

/** The box a small medieval house built from 0.5 64 0.5 protects: where a claim or an area is put in the way. */
async function defaultHouseBox(): Promise<Box> {
  const first = new FakeRuntime();
  first.snapshot = { ...first.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory: SMALL_MEDIEVAL };
  await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(first, { style: "medieval" }));
  const { min, max } = first.areas[0]!;
  return { min, max };
}

function claimOver(box: Box, owner = "Tom"): SignClaimFact {
  return { owner, kind: "structure", pending: false, dimension: "minecraft:overworld", min: box.min, max: box.max, sign: { x: box.min.x - 1, y: 65, z: box.min.z }, lines: [owner, "keep out", "", ""] };
}

/** A bot at 0.5 64 0.5; `inventory` empty makes a build that passed the site check stop at its first stage's shortfall. */
function botAtOrigin(inventory = SMALL_MEDIEVAL): FakeRuntime {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: 0.5 }, inventory };
  return runtime;
}

/** The door the refusal of the south-facing step suggests, pasted from the run (checked by hand against `siteBox`: the south box shifted there clears the claim). */
const PASTED_SOUTH_SPOT = { x: 0, z: -3 }; // the default facing's search gives z -7: this is what turns red if the step's facing is not passed on

const failure = (result: Awaited<ReturnType<typeof runStep>>) => result.status === "failed" ? result.detail : "";

test("a house site overlapping a claim is refused with the claim named and the nearest clear site; a build there, or with ignore_claims here, passes the site check", async () => {
  const claim = claimOver(await defaultHouseBox());
  const runtime = botAtOrigin();
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", claims: [claim] })));
  assert.match(detail, /^the site of a small medieval house \(door at -?\d+ 64 -?\d+\) overlaps a place claimed by a sign \("Tom", sign at -?\d+ 65 -?\d+\)/u);
  assert.match(detail, /"ignore_claims":true/u);
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
  const [, x, z] = /at (-?\d+) 64 (-?\d+): build there/u.exec(detail)!;
  const named = siteBox(planTemplate(classicTemplate("medieval", "small")!, siteAt({ x: Number(x), y: 64, z: Number(z) }, null)));
  assert.equal(overlapsBox(named, claim), false, "the named site keeps clear of the claim");

  // Next actions. Nothing carried: past the site check, the build stops at the first stage's shortfall before any runtime write.
  for (const step of [
    { skill: "build", structure: "house", size: "small", x: Number(x), y: 64, z: Number(z) },
    { skill: "build", structure: "house", size: "small", ignore_claims: true },
  ] as const) {
    const next = botAtOrigin([]);
    const stopped = failure(await runStep(step, contextFor(next, { style: "medieval", self: "Ayla", claims: [claim] })));
    assert.doesNotMatch(stopped, /^the site of/u, `${JSON.stringify(step)}: ${stopped}`);
    assert.match(stopped, /get_items/u, `${JSON.stringify(step)} stops at the first stage's shortfall`);
    assert.deepEqual(next.submitted, [], "nothing protected or dug before the blocks are carried");
  }
});

// T7 (plan 2026-11-29-build-engine-stages-order-registry-a1): the nearest clear site is searched for the step's facing.
test("the nearest clear site keeps the step's facing", async () => {
  const claim = claimOver(await defaultHouseBox());
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small", facing: "south" }, contextFor(botAtOrigin(), { style: "medieval", self: "Ayla", claims: [claim] })));
  assert.match(detail, /^the site of a small medieval house \(door at 0 64 -2\) overlaps a place claimed by a sign/u, "the south-facing house stands north of the builder: its door at -2");
  const [, x, z] = /at (-?\d+) 64 (-?\d+): build there/u.exec(detail)!;
  assert.deepEqual([Number(x), Number(z)], [PASTED_SOUTH_SPOT.x, PASTED_SOUTH_SPOT.z]);
  const template = classicTemplate("medieval", "small")!;
  const south = siteBox(planTemplate(template, siteAt({ x: Number(x), y: 64, z: Number(z) }, null, "south")));
  assert.equal(overlapsBox(south, claim), false, "the suggested door's box, planned facing south as the step asks, keeps clear of the claim");
});

// T9 (plan 2026-11-29-build-engine-stages-order-registry-a1): a wall's site is named by its start, never a door.
test("a wall's site in a protected area is refused naming its start, and the nearest clear start", async () => {
  const plan = planTemplate(templateFor("stone-wall")!, siteAt({ x: 10, y: 64, z: 3 }, null, "east"));
  const box = siteBox(plan);
  const runtime = botAtOrigin([]);
  runtime.areas = [{ ...box, regionId: 7, label: "Mira's garden", owner: "Mira" }];
  const detail = failure(await runStep({ skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" }, contextFor(runtime, { self: "Ayla" })));
  assert.match(detail, /^the site of a stone wall \(start at 10 64 3\) overlaps protected area #7 'Mira's garden'/u);
  assert.match(detail, /the nearest site clear of them has its start /u);
  assert.doesNotMatch(detail, /door/u, "a wall has no door in its refusal");
});

// T18 (plan 2026-11-29-build-engine-stages-order-registry-a3): the distance of the nearest clear site is measured from the
// site asked for, never from the bot (live scale6: "7 blocks north", then "4 blocks north" for the same spot). Literal
// expectations, worked out by hand from the coordinates each case sets (the bot stands 38.5 blocks south of the wall's
// start, 20.5 blocks north-west-ish of the house door; a measure from the bot would print 39 or 21 blocks, never these).
test("a refusal's nearest clear site is measured from the asked site, not from the bot", async () => {
  const cases: { name: string; detail: () => Promise<string>; phrase: string }[] = [
    {
      // the bot stands at 6.5 69 -35.5: from there the clear start 7 64 3 would read "39 blocks south"
      name: "a wall's start, the bot 38.5 blocks off",
      detail: async () => {
        const runtime = botAtOrigin([]);
        runtime.snapshot = { ...runtime.snapshot, position: { x: 6.5, y: 69, z: -35.5 } };
        const plan = planTemplate(templateFor("stone-wall")!, siteAt({ x: 10, y: 64, z: 3 }, null, "east"));
        runtime.areas = [{ ...siteBox(plan), regionId: 7, label: "Mira's garden", owner: "Mira" }];
        return failure(await runStep({ skill: "build", structure: "wall", template: "stone-wall", x: 10, y: 64, z: 3, facing: "east" }, contextFor(runtime, { self: "Ayla" })));
      },
      phrase: "has its start 3 blocks west of this one's start, at 7 64 3",
    },
    {
      // the bot stands at 0.5 64 -20.5: from there the clear door 11 64 0 would read "23 blocks south-east"
      name: "a house's door asked by its x y z, the bot 20.5 blocks off",
      detail: async () => {
        const runtime = botAtOrigin();
        runtime.snapshot = { ...runtime.snapshot, position: { x: 0.5, y: 64, z: -20.5 } };
        const asked = siteAt({ x: 20, y: 64, z: 0 }, null);
        runtime.areas = [{ ...siteBox(planTemplate(classicTemplate("medieval", "small")!, asked)), regionId: 7, label: "Mira's garden", owner: "Mira" }];
        return failure(await runStep({ skill: "build", structure: "house", size: "small", x: 20, y: 64, z: 0 }, contextFor(runtime, { style: "medieval", self: "Ayla" })));
      },
      phrase: "has its door 9 blocks west of this one's door, at 11 64 0",
    },
    {
      // the bot stands at 0.5 64 0.5, the chosen door 0 64 2: from the bot the clear door -9 64 2 would read "10 blocks west"
      name: "a house with no x y z",
      detail: async () => {
        const claim = claimOver(await defaultHouseBox());
        return failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(botAtOrigin(), { style: "medieval", self: "Ayla", claims: [claim] })));
      },
      phrase: "has its door 9 blocks west of this one's door, at -9 64 2",
    },
  ];
  for (const { name, detail, phrase } of cases) {
    const text = await detail();
    assert.ok(text.includes(phrase), `${name}: ${text}`);
  }
});

// T9: a wall's record, in the note of a new site and in the blocker's heading, is named by its start.
test("a new site over an unfinished wall names its start in the note and the blocker", () => {
  const wall: UnfinishedHouse = { kind: "stone wall", template: "stone-wall", structure: "wall", site: { door: { x: 10, y: 64, z: 3 }, facing: "east" }, part: 1, prepared: true, materials: {}, owner: "Ayla", dimension: "minecraft:overworld" };
  assert.match(newSiteNote(wall, "2 blocks east", "Ayla", "wall"), /your unfinished stone wall is 2 blocks east \(start 10 64 3\), and .* goes on with it; a new wall here leaves it untracked$/u);
  // The new site's noun is the new structure's: a house over an unfinished wall says "house", the wall's own start stays.
  assert.match(newSiteNote(wall, "2 blocks east", "Ayla", "house"), /^; this would be a new house here: your unfinished stone wall is 2 blocks east \(start 10 64 3\), and .* a new house here leaves it untracked$/u);
  const area = { regionId: 7, label: "stone wall", owner: "Ayla", min: { x: 9, y: 63, z: 2 }, max: { x: 11, y: 65, z: 4 } };
  assert.match(describeSiteBlocker({ self: "Ayla", unfinished: wall, places: [] }, area), /^an area of yours, that is your unfinished stone wall \(area #7, start at 10 64 3\): /u);
  // T19: a gone wall's template is named as a wall, not a house, in the blocker (protected-areas.ts `describeSiteBlocker`).
  const gone: UnfinishedHouse = { ...wall, template: "no-such-wall" };
  assert.match(describeSiteBlocker({ self: "Ayla", unfinished: gone, places: [] }, area), /^an area of yours, that is your unfinished stone wall \(area #7, start at 10 64 3\): its template is no longer a wall you know how to build: \{"skill":"abandon_house"\} gives it up$/u);
});

// T2 (plan 2026-11-29-destructive-orders-rest-a2): a wall built for another player is named with him in the note, the blocker and the replaced record.
test("an unfinished wall built for Tom is named with him in a new site's note, the blocker and the replaced record", () => {
  const wall: UnfinishedHouse = { kind: "stone wall", template: "stone-wall", structure: "wall", site: { door: { x: 10, y: 64, z: 3 }, facing: "east" }, part: 1, prepared: true, materials: {}, owner: "Tom", dimension: "minecraft:overworld" };
  assert.match(newSiteNote(wall, "2 blocks east", "Ayla", "wall"), /^; this would be a new wall here: your unfinished stone wall for Tom is 2 blocks east \(start 10 64 3\), and .* goes on with it; a new wall here leaves it untracked$/u);
  const area = { regionId: 7, label: "stone wall", owner: "Ayla", min: { x: 9, y: 63, z: 2 }, max: { x: 11, y: 65, z: 4 } };
  assert.match(describeSiteBlocker({ self: "Ayla", unfinished: wall, places: [] }, area), /^an area of yours, that is your unfinished stone wall for Tom \(area #7, start at 10 64 3\): /u);
  assert.equal(replacedHouseNote(contextFor(botAtOrigin(), { self: "Ayla" }), wall, []), "; your unfinished stone wall for Tom at 10 64 3 is no longer tracked");
});

// T5a (plan 2026-12-10-order-completion): the asker is named in both refusals when there is one, and never when there is none.
test("a new house's site refusal names the asker only when an order is on: the nearest clear site and no clear site", async () => {
  const claim = claimOver(await defaultHouseBox());
  const asked = failure(await runStep({ skill: "build", structure: "house", size: "small", facing: "south" }, contextFor(botAtOrigin(), { style: "medieval", self: "Ayla", claims: [claim], requester: "Mira" })));
  assert.match(asked, /build there with those coordinates, or give the order up saying why: Mira hears your reason/u);
  const alone = failure(await runStep({ skill: "build", structure: "house", size: "small", facing: "south" }, contextFor(botAtOrigin(), { style: "medieval", self: "Ayla", claims: [claim] })));
  assert.match(alone, /build there with those coordinates/u);
  assert.doesNotMatch(alone, /whoever asked you|ask whoever/u);
  // Claims over the whole search radius: no clear site at all.
  const everywhere = { owner: "Tom", kind: "area", pending: false, dimension: "minecraft:overworld", min: { x: -60, y: 0, z: -60 }, max: { x: 60, y: 120, z: 60 }, sign: { x: -61, y: 65, z: -60 }, lines: ["Tom", "", "", ""] } as const;
  const none = failure(await runStep({ skill: "build", structure: "house", size: "small", facing: "south" }, contextFor(botAtOrigin(), { style: "medieval", self: "Ayla", claims: [everywhere], requester: "Mira" })));
  assert.match(none, /no site clear of protected areas and claimed places within \d+ blocks: give the order up saying why: Mira hears your reason, or build somewhere else/u);
});

test("ignore_claims keeps the site clear of protected areas still, and an area's refusal does not offer ignore_claims", async () => {
  const box = await defaultHouseBox();
  const runtime = botAtOrigin();
  runtime.areas = [{ ...box, regionId: 7, label: "Mira's garden", owner: "Mira" }];
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small", ignore_claims: true }, contextFor(runtime, { style: "medieval", self: "Ayla", claims: [claimOver(box)] })));
  assert.match(detail, /overlaps protected area #7 'Mira's garden' \(owned by Mira\); the nearest site clear of them/u);
  assert.doesNotMatch(detail, /claimed by a sign/u, "the claim is not weighed under ignore_claims");
  assert.doesNotMatch(detail, /ignore_claims/u, "ignore_claims cannot clear a protected area");
});

test("a resumed house inside another's claim is not site-checked: resumed, not refused", async () => {
  // Her own signs never reach `context.claims` (runtime-client.test.ts "signClaims: own computed in SQL"); the house she
  // is building, whatever sign stands by it, is resumed without a site check.
  const box = await defaultHouseBox();
  const unfinished: UnfinishedHouse = { ...MEDIEVAL_SMALL_RECORD, site: { door: { x: 0, y: 64, z: -2 }, facing: "north" }, part: 1, owner: "Ayla", dimension: "minecraft:overworld" };
  const runtime = botAtOrigin([]);
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", claims: [claimOver(box)], building: { unfinished } })));
  assert.doesNotMatch(detail, /claimed by a sign/u, detail);
});

test("a claim with no label or regionId beside a protected area does not throw: both are named, and ignore_claims is not offered", async () => {
  const box = await defaultHouseBox();
  const runtime = botAtOrigin();
  const area: ProtectedArea = { regionId: 4, label: "Mira's garden", owner: "Mira", min: box.min, max: { ...box.max, x: box.min.x + 1 } };
  runtime.areas = [area];
  const claim = claimOver({ min: { ...box.min, x: box.max.x - 1 }, max: box.max }, "O'Neil \"the\" Builder");
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Ayla", claims: [claim] })));
  assert.match(detail, /protected area #4 'Mira's garden' \(owned by Mira\)/u);
  assert.ok(detail.includes(`a place claimed by a sign (${JSON.stringify(claim.owner)}, sign at`), detail);
  assert.doesNotMatch(detail, /ignore_claims/u, "the area would still refuse the site");
});

/** Another bot's area over `box`, as `peerRegions` answers it: no id of this bot's file, its holder named (plan 2026-11-25-sign-claims-a3 T14). */
function peerArea(box: Box, label = "small rustic house", holder = "Ayla", owner = holder): ProtectedArea {
  return { regionId: -1, holder, owner, label, min: box.min, max: box.max };
}

test("a house site inside another bot's area and a claim is refused naming both, with no ignore_claims; the nearest site offered is clear of the area", async () => {
  const box = await defaultHouseBox();
  const runtime = botAtOrigin();
  runtime.peers = [peerArea(box)];
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Bruno", claims: [claimOver(box, "Ayla")] })));
  assert.match(detail, /overlaps protected area "small rustic house" of another bot \(held by "Ayla", owner "Ayla"\)/u);
  assert.match(detail, /a place claimed by a sign \("Ayla"/u);
  assert.doesNotMatch(detail, /ignore_claims/u, "ignore_claims cannot clear another bot's area");
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
  const [, x, z] = /at (-?\d+) 64 (-?\d+): build there/u.exec(detail)!;
  const named = siteBox(planTemplate(classicTemplate("medieval", "small")!, siteAt({ x: Number(x), y: 64, z: Number(z) }, null)));
  assert.equal(overlapsBox(named, box), false, "the named site keeps clear of the other bot's area (and of the claim over the same box)");
});

test("a step with ignore_claims at a site inside another bot's area is still refused for the area", async () => {
  const box = await defaultHouseBox();
  const runtime = botAtOrigin();
  runtime.peers = [peerArea(box)];
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small", ignore_claims: true }, contextFor(runtime, { style: "medieval", self: "Bruno", claims: [claimOver(box, "Ayla")] })));
  assert.match(detail, /^the site of a small medieval house .* overlaps protected area "small rustic house" of another bot/u);
  assert.doesNotMatch(detail, /claimed by a sign/u, "the claim is not weighed under ignore_claims");
  assert.deepEqual(runtime.submitted, [], "nothing protected, nothing dug");
});

test("another bot's area made for her is never hers", async () => {
  const template = classicTemplate("medieval", "small")!;
  const plan = planTemplate(template, siteAt({ x: 0, y: 64, z: 0 }, null));
  const area = peerArea(siteBox(plan), template.kind, "Bruno", "Ayla");
  const house = { size: "small", style: "medieval", door: plan.site.door, facing: plan.site.facing, materials: {} } as const;
  const runtime = botAtOrigin();
  runtime.peers = [area];
  const context = contextFor(runtime, { style: "medieval", self: "Ayla", places: () => [{ name: "the house Bruno built for you", detail: "", own: true, house }] });
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small", x: 0, y: 64, z: 0 }, context));
  assert.match(detail, /overlaps protected area "small medieval house" of another bot \(held by "Bruno", owner "Ayla"\)/u);
  assert.doesNotMatch(detail, /an area of yours/u);
  assert.deepEqual(earlierProtections(context, template.kind, plan.site.door, -1, [area]), []);
});

test("an area in both lists (shared scope) is named once, as another bot's", async () => {
  const box = await defaultHouseBox();
  const runtime = botAtOrigin();
  runtime.areas = [{ ...box, regionId: 7, label: "small rustic house", owner: "Ayla" }];
  runtime.peers = [peerArea(box)];
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Bruno" })));
  assert.equal(detail.split("of another bot").length - 1, 1, detail);
  assert.doesNotMatch(detail, /#7/u);
});

test("another bot's leveling margin over the site does not refuse it", async () => {
  // Guard (mutant: the LEVELING_LABEL filter of overlapsOf dropped for areas with a holder).
  const box = await defaultHouseBox();
  const runtime = botAtOrigin([]);
  runtime.peers = [peerArea(box, "leveling 7x7")];
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Bruno" })));
  assert.doesNotMatch(detail, /^the site of/u, detail);
  assert.match(detail, /get_items/u, "past the site check, the build stops at the first stage's shortfall");
});

test("a site given far from the bot reads the other bots' areas around its door, not around the bot", async () => {
  // A peer read around the bot would miss a house near a site 300 blocks off (radius 96).
  const runtime = botAtOrigin([]);
  await runStep({ skill: "build", structure: "house", size: "small", x: 300, y: 64, z: 0 }, contextFor(runtime, { style: "medieval", self: "Bruno" }));
  assert.deepEqual(runtime.peerReads[0], { center: { x: 300, y: 64, z: 0 }, radius: PEER_AREA_RADIUS });
});

test("a failed peer read leaves the site check as before", async () => {
  // Guard (mutant: the .catch of everyArea removed).
  const claim = claimOver(await defaultHouseBox());
  const runtime = botAtOrigin();
  runtime.peerRegions = async () => { throw new Error("[MCP_CALL_FAILED] view_protected_regions: unknown tool"); };
  const detail = failure(await runStep({ skill: "build", structure: "house", size: "small" }, contextFor(runtime, { style: "medieval", self: "Bruno", claims: [claim] })));
  assert.match(detail, /overlaps a place claimed by a sign \("Tom"/u);
  assert.match(detail, /"ignore_claims":true/u);
});
