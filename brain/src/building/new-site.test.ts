// Tests of a new house's site check against others' sign claims (spec 2026-11-25-sign-claims D6): the refusal names
// the claim and the nearest site clear of it, and the steps it names start.
import assert from "node:assert/strict";
import test from "node:test";
import { overlapsBox, type Box } from "../protected-areas.ts";
import { runStep, type UnfinishedHouse } from "../skills.ts";
import type { ProtectedArea, SignClaimFact } from "../runtime-client.ts";
import { FakeRuntime, SMALL_MEDIEVAL_HOUSE as SMALL_MEDIEVAL } from "../testing.ts";
import { contextFor, MEDIEVAL_SMALL_RECORD } from "../skills/skill-fixtures.test.ts";
import { siteBox } from "./house-site.ts";
import { planTemplate, siteAt } from "./plan.ts";
import { classicTemplate } from "./templates.ts";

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
