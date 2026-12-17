// Verify reach-arm qualification against projections of recorded trials.
import { expect, test } from "bun:test";
import { qualifyReachArm } from "./hurt-no-food-reach-judge.ts";

// First claim and its terminal decision, projected to the fields the judge reads:
// combat-l4/a2/t3/{r-exposed20,r-never20,m-exposed20-twohalf,m-never20-twohalf}/runs,
// trials t00210, t00260, t00325 and t00321; t00267 supplies the out-of-contact control.
const ranged = { name: "skeleton", distance: 1.7504919018960439, inReach: true, inContact: true, ranged: true };
const melee = { name: "zombie", distance: 1.7504919018960439, inReach: true, inContact: true, ranged: false };
const distant = { name: "skeleton", distance: 7.249508098103956, inReach: false, inContact: true, ranged: true };
const outsideContact = { name: "skeleton", distance: 10.249508098103956, inReach: false, inContact: false, ranged: true };
function detail(contacts: object[], response = "hide", responseProof = "counted") {
  return { responseProof, events: [
    { ordinal: 1, receipt: { source: "hostile_reflex", kind: "claim", evidence: { response } } },
    { ordinal: 2, receipt: { source: "hostile_reflex", kind: "outcome", evidence: { decision: { selection: { inputs: { contacts } } } } } },
  ] };
}
test("ranged and mixed reach arms count their intended treatment", () => {
  expect(qualifyReachArm(detail([ranged]), "ranged", "when_exposed")).toBe("counted");
  expect(qualifyReachArm(detail([ranged], "evade"), "ranged", "never")).toBe("counted");
  expect(qualifyReachArm(detail([melee, distant]), "mixed", "when_exposed")).toBe("counted");
  expect(qualifyReachArm(detail([melee, distant], "evade"), "mixed", "never")).toBe("counted");
});
test("exclude claims outside the requested reach class", () => {
  expect(qualifyReachArm(detail([ranged]), "mixed", "when_exposed")).toBe("not_reach");
  expect(qualifyReachArm(detail([distant]), "ranged", "when_exposed")).toBe("not_reach");
  expect(qualifyReachArm(detail([ranged, melee]), "ranged", "when_exposed")).toBe("not_reach");
  expect(qualifyReachArm(detail([melee]), "mixed", "when_exposed")).toBe("not_reach");
  expect(qualifyReachArm(detail([melee, outsideContact]), "mixed", "when_exposed")).toBe("not_reach");
});
test("exclude a different first treatment", () => {
  expect(qualifyReachArm(detail([ranged], "evade"), "ranged", "when_exposed")).toBe("not_treated");
  expect(qualifyReachArm(detail([melee, distant]), "mixed", "never")).toBe("not_treated");
});
test("exclude trials the driver did not count", () => {
  expect(qualifyReachArm(detail([ranged], "hide", "not_counted"), "ranged", "when_exposed")).toBe("not_counted");
});
