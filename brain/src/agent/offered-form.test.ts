// The offered-form rule shared by the bench and the situation journal: which picks are on the menu, and which form is journalled.
import assert from "node:assert/strict";
import test from "node:test";
import { chosenOfferedForm, matchesOfferedForm } from "./offered-form.ts";

const dig = { skill: "dig_shelter" };
const go = { skill: "go_to", x: 1, y: 2, z: 3 };
const collect = { skill: "collect_block", block: "stone" };
const bread = { skill: "eat", food: "bread" };
const stance = { skill: "combat_stance", stance: "balanced" };
// The bench's matching rows, literal: `on` is whether the pick is on the menu of the offered form.
const rows: { name: string; form: unknown; pick: unknown; on: boolean }[] = [
  { name: "bare dig", form: dig, pick: dig, on: true },
  { name: "omitted minutes 1", form: dig, pick: { ...dig, minutes: 1 }, on: true },
  { name: "omitted minutes 15", form: dig, pick: { ...dig, minutes: 15 }, on: true },
  { name: "invalid minutes 0", form: dig, pick: { ...dig, minutes: 0 }, on: false },
  { name: "invalid minutes 16", form: dig, pick: { ...dig, minutes: 16 }, on: false },
  { name: "invalid minutes 1.5", form: dig, pick: { ...dig, minutes: 1.5 }, on: false },
  { name: "invalid minutes \"9\"", form: dig, pick: { ...dig, minutes: "9" }, on: false },
  { name: "unknown extra field", form: dig, pick: { ...dig, unknown: 1 }, on: false },
  { name: "explicit minutes match", form: { ...dig, minutes: 9 }, pick: { ...dig, minutes: 9 }, on: true },
  { name: "explicit minutes differ", form: { ...dig, minutes: 9 }, pick: { ...dig, minutes: 8 }, on: false },
  { name: "wrong coordinates", form: go, pick: { ...go, x: 2 }, on: false },
  { name: "missing coordinates", form: go, pick: { skill: "go_to", x: 1, y: 2 }, on: false },
  { name: "same food", form: bread, pick: bread, on: true },
  { name: "different food", form: bread, pick: { ...bread, food: "carrot" }, on: false },
  { name: "invalid food shape", form: bread, pick: { ...bread, food: ["bread"] }, on: false },
  { name: "same stance", form: stance, pick: stance, on: true },
  { name: "different stance", form: stance, pick: { ...stance, stance: "defend_and_run" }, on: false },
  { name: "unoffered dig", form: bread, pick: dig, on: false },
  { name: "unoffered raw iron", form: dig, pick: { skill: "get_items", items: [{ item: "raw_iron", count: 1 }] }, on: false },
  { name: "default count and optional caves", form: collect, pick: { ...collect, count: 3, caves: "accept" }, on: true },
  { name: "omitted default count", form: collect, pick: collect, on: true },
  { name: "explicit count stays pinned", form: { ...collect, count: 2 }, pick: { ...collect, count: 3 }, on: false },
  { name: "parsed stance values", form: { ...stance, stance: " balanced " }, pick: stance, on: true },
];
for (const row of rows) test(`offered-form matches: ${row.name}`, () => {
  assert.equal(matchesOfferedForm(row.form, row.pick), row.on, row.name);
});

test("non-step choices keep canonical exact matching", () => {
  for (const form of [{ done: "carry on" }, { give_up: "blocked" }]) {
    assert.equal(matchesOfferedForm(form, { ...form }), true);
    assert.equal(matchesOfferedForm(form, { ...form, extra: 1 }), false);
  }
  assert.equal(matchesOfferedForm({ done: "carry on" }, { done: "other" }), false);
  assert.equal(matchesOfferedForm({ done: "carry on" }, dig), false);
});

test("a step answer journals the offered form it matched, not its raw parameters", () => {
  const offered = ['{"done":"carry on"}', '{"skill":"dig_shelter"}', '{"skill":"go_to","x":1,"y":2,"z":3}'];
  assert.equal(chosenOfferedForm(offered, { skill: "dig_shelter", minutes: 5 }), '{"skill":"dig_shelter"}');
  assert.equal(chosenOfferedForm(offered, { done: "carry on" }), '{"done":"carry on"}');
});

test("a step off the menu journals its raw form", () => {
  const offered = ['{"done":"carry on"}', '{"skill":"go_to","x":1,"y":2,"z":3}'];
  assert.equal(chosenOfferedForm(offered, { skill: "go_to", x: 1, y: 2, z: 4 }), '{"skill":"go_to","x":1,"y":2,"z":4}');
});
