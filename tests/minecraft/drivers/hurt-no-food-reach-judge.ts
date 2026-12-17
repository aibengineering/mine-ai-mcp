// Qualify recorded combat trials for the in-reach comparison arms.
import { objectOf } from "./receipt-trials.ts";

/** Count only the first claim paired by the driver's responseProof with its outcome snapshot. */
export function qualifyReachArm(detail: unknown, reach: "ranged" | "mixed", hidePolicy: "when_exposed" | "never"): string {
  const data = objectOf(detail);
  if (data.responseProof !== "counted") return "not_counted";
  const events = Array.isArray(data.events) ? data.events : [];
  const receipts = events.map(event => objectOf(objectOf(event).receipt));
  const claimIndex = receipts.findIndex(receipt => receipt.source === "hostile_reflex" && receipt.kind === "claim");
  const evidence = objectOf(receipts[claimIndex]?.evidence);
  // qualifyArm's counted proof pairs the first claim with its terminal outcome.
  const end = receipts.slice(claimIndex + 1).find(receipt => receipt.source === "hostile_reflex" && receipt.kind === "outcome");
  const inputs = objectOf(objectOf(objectOf(objectOf(end?.evidence).decision).selection).inputs);
  const contacts = Array.isArray(inputs.contacts) ? inputs.contacts.map(objectOf) : [];
  const close = contacts.filter(contact => contact.inReach === true);
  const matches = reach === "ranged" ? close.length > 0 && close.every(contact => contact.ranged === true)
    : close.some(contact => contact.ranged === false) && contacts.some(contact => contact.ranged === true && contact.inContact === true);
  if (!matches) return "not_reach";
  if (evidence.response !== (hidePolicy === "never" ? "evade" : "hide")) return "not_treated";
  return "counted";
}
