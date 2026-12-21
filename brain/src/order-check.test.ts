import assert from "node:assert/strict";
import test from "node:test";
import type { Objective, StepRecord } from "./mind.ts";
import { ORDER_CHECK_DETAIL_CHARS, ORDER_CHECK_ORDER_CHARS, orderCheckLine } from "./order-check.ts";

const order: Objective = { text: "build a stone wall right here", requester: "Tester", purpose: null };
const built: StepRecord = { step: "build stone-wall at 6 69 -14 facing east", outcome: "done", detail: "finished a stone wall, start at 6 69 -14, facing east" };

test("an order whose last step ended done: that step, its result in its own words, the order and the question", () => {
  assert.equal(
    orderCheckLine(order, built, false),
    'The last step ended done: build stone-wall at 6 69 -14 facing east: finished a stone wall, start at 6 69 -14, facing east. The order was: "build a stone wall right here". If the steps so far did every part of it, answer done now; if a part is left, send the step for that part.',
  );
  // A wait that changed nothing and a farm done only partly are shown as their results say, not as a success.
  const others: StepRecord[] = [
    { step: "wait up to 30 s for Tester to move", outcome: "done", detail: "waited 30 s: Tester did not move (at 6 69 -14)" },
    { step: "farm wheat_seeds", outcome: "done", detail: "planted 12 wheat_seeds, partly: 4 cells have no water; bring water" },
  ];
  for (const last of others) {
    const line = orderCheckLine(order, last, false);
    assert.ok(line.startsWith(`The last step ended done: ${last.step}: ${last.detail}. The order was: `), line);
  }
});

test("the result is whole at 160 characters and cut past them, the order at 120", () => {
  assert.equal(ORDER_CHECK_DETAIL_CHARS, 160);
  assert.equal(ORDER_CHECK_ORDER_CHARS, 120);
  const line = (detail: number, text: number) => orderCheckLine({ ...order, text: "o".repeat(text) }, { ...built, detail: "d".repeat(detail) }, false);
  assert.ok(line(160, 120).includes(`: ${"d".repeat(160)}. The order was: "${"o".repeat(120)}". `), line(160, 120));
  assert.ok(line(161, 121).includes(`: ${"d".repeat(159)}…. The order was: "${"o".repeat(119)}…". `), line(161, 121));
  assert.ok(line(400, 300).includes(`: ${"d".repeat(159)}…. The order was: "${"o".repeat(119)}…". `), line(400, 300));
});

test("an order's quotes and line breaks stay inside the quoted order", () => {
  const line = orderCheckLine({ ...order, text: 'bring "the iron"\nand the coal' }, built, false);
  assert.ok(line.includes('The order was: "bring \\"the iron\\"\\nand the coal". '), line);
});

test("no order check unless it is an order's own call and its last step ended done without going on", () => {
  const cases: [string, Objective, StepRecord | undefined, boolean][] = [
    ["a step that goes on", order, { ...built, goesOn: "stage 2" }, false],
    ["a failed step", order, { ...built, outcome: "failed" }, false],
    ["an interrupted step", order, { ...built, outcome: "interrupted" }, false],
    ["an own goal", { ...order, requester: null }, built, false],
    ["a situation event", order, built, true],
    ["no step yet", order, undefined, false],
  ];
  for (const [name, objective, last, isEvent] of cases) assert.equal(orderCheckLine(objective, last, isEvent), "", name);
});
