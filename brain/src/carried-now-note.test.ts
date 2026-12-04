import assert from "node:assert/strict";
import test from "node:test";
import type { StepRecord, WorkInput } from "./mind.ts";
import { nowCarried } from "./carried-now-note.ts";
import { FakeRuntime, testPersona } from "./testing.ts";

// The inventory carries 1 oak_sign; the refusal lacked one (live 2026-12-02: stage 1, two stages later, the later build was at the same door).
const REFUSAL: StepRecord = {
  step: "build a small rustic house",
  outcome: "failed",
  detail: "missing 1 oak_sign for stage 1 of 4 (floor) of a small rustic house (the rest is carried): fetch exactly the missing items with get_items, then build again",
  site: "1,64,2",
};
const NO_SITE_REFUSAL: StepRecord = { step: REFUSAL.step, outcome: "failed", detail: REFUSAL.detail };
const NOTE = /^Everything stage 1 of 4 \(floor\) of a small rustic house was missing \(1 oak_sign\) is carried now: build it again\.$/u;

function workWith(steps: StepRecord[]): WorkInput {
  const snapshot = { ...new FakeRuntime().snapshot, inventory: [{ name: "oak_sign", count: 1 }] };
  return { persona: testPersona(), objective: { text: "build a house", requester: "Steve", purpose: null }, snapshot, places: [], areas: [], steps, paused: [] };
}

const done = (site: string | undefined): StepRecord => ({ step: "build a small rustic house", outcome: "done", detail: "stage 3 of 4 is built", ...(site !== undefined && { site }) });

// NOTE: the note is said. "": a later done at the refusal's own site has built on that structure, so it is not said.
const ROWS: [label: string, steps: StepRecord[], said: boolean][] = [
  ["a refusal alone", [REFUSAL], true],
  ["a refusal, then a done with no site", [REFUSAL, done(undefined)], true],
  ["a refusal with no site, then a done with no site", [NO_SITE_REFUSAL, done(undefined)], true],
  ["a refusal, then a done at the refusal's own site (that structure was built on)", [REFUSAL, done("1,64,2")], false],
  ["a refusal, then a done at another site", [REFUSAL, done("9,64,9")], true],
  ["a refusal, then a failed record at the same site", [REFUSAL, { ...done("1,64,2"), outcome: "failed", detail: "cancelled" }], true],
  ["a refusal, then an interrupted record at the same site", [REFUSAL, { ...done("1,64,2"), outcome: "interrupted", detail: "set aside" }], true],
  ["a done at the refusal's site before the refusal", [done("1,64,2"), REFUSAL], true],
];

test("the carried-now note stops only after a done at the refusal's own site, and is said in every other row", () => {
  for (const [label, steps, said] of ROWS) {
    const note = nowCarried(workWith(steps));
    if (said) assert.match(note, NOTE, label);
    else assert.equal(note, "", label);
  }
});

// T19: a refusal whose new-site note names a wall is the same as a house's: its first step is the old wall's, so no nudge.
test("a refusal that offered a new wall site gets no carried-now note, as a house's does", () => {
  const wallNote = `; this would be a new wall here: your unfinished stone wall is 2 blocks east (start 1 64 2), and {"skill":"build","structure":"wall","template":"stone-wall","x":1,"y":64,"z":2,"facing":"east"} goes on with it; a new wall here leaves it untracked`;
  const refusal: StepRecord = { ...REFUSAL, detail: `${REFUSAL.detail}${wallNote}` };
  assert.equal(nowCarried(workWith([refusal])), "");
});
