// The pedestal scene's verdict orders events by arrival, never by the world age, which moves in steps of 20 ticks.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadScenario } from "mine-labs";
import { FIRST_BLOW_BOUND_TICKS, footingFightVerdict, paramsSchema, type FootingRecord } from "./footing-cooldown-fight.ts";

type Kind = FootingRecord["kind"];
/** `[kind, server ticks since the run's mark]` in arrival order; the order number is the index. */
const records = (...entries: readonly (readonly [Kind, number])[]): FootingRecord[] =>
  entries.map(([kind, serverTicks], order) => ({ kind, order, serverTicks }));
const alive = { actorDied: false, zombieDied: true, finalHealth: 14 };

test("the scene's YAML params parse", async () => {
  const yaml = fileURLToPath(new URL("../scenarios/combat/footing-cooldown-axe-pedestal.yaml", import.meta.url));
  assert.ok(readFileSync(yaml, "utf8").includes("footing-cooldown-fight.ts"), "the scene names its driver");
  const scenario = await loadScenario(yaml);
  assert.deepEqual(paramsSchema.parse(scenario.params), { observeTicks: 400 });
  assert.throws(() => paramsSchema.parse({ observeTicks: 400, skipFootingRestart: "yes" }));
});

test("observeTicks is a positive whole number of ticks: one passes, none, a negative and a fraction do not", () => {
  assert.deepEqual(paramsSchema.parse({ observeTicks: 1 }), { observeTicks: 1 });
  for (const observeTicks of [0, -1, 1.5]) assert.throws(() => paramsSchema.parse({ observeTicks }), Error, `observeTicks ${observeTicks}`);
});

test("a first blow at the bound passes and one tick later fails", () => {
  const at = (delay: number) => footingFightVerdict({
    records: records(["knockback", 20], ["hurt", 20], ["blow", 20 + delay]), ...alive });
  const pass = at(FIRST_BLOW_BOUND_TICKS);
  assert.equal(pass.situation, "reached");
  assert.equal(pass.pass, true, pass.detail);
  const fail = at(FIRST_BLOW_BOUND_TICKS + 1);
  assert.equal(fail.situation, "reached");
  assert.equal(fail.pass, false);
  assert.match(fail.detail, new RegExp(`no blow within ${FIRST_BLOW_BOUND_TICKS} ticks of the first hit: the swing cooldown is restarted after each knockback`));
});

test("the old code's shape fails: a death, no blow, the hurts 20 ticks apart", () => {
  const verdict = footingFightVerdict({
    records: records(["hurt", 2], ["knockback", 2], ["knockback", 22], ["hurt", 22], ["knockback", 42], ["hurt", 42]),
    actorDied: true, zombieDied: false, finalHealth: 0 });
  assert.equal(verdict.situation, "reached");
  assert.equal(verdict.pass, false);
  assert.match(verdict.detail, new RegExp(`no blow within ${FIRST_BLOW_BOUND_TICKS} ticks of the first hit`));
});

test("a first blow 120 ticks after the first hurt fails", () => {
  const verdict = footingFightVerdict({ records: records(["knockback", 5], ["hurt", 5], ["blow", 125]), ...alive });
  assert.equal(verdict.pass, false);
  assert.match(verdict.detail, new RegExp(`no blow within ${FIRST_BLOW_BOUND_TICKS} ticks`));
});

test("hurt and blow read the same world age: the arrival order decides which came first", () => {
  const hurtFirst = footingFightVerdict({ records: records(["hurt", 40], ["knockback", 40], ["blow", 40]), ...alive });
  assert.equal(hurtFirst.situation, "reached");
  assert.equal(hurtFirst.pass, true, hurtFirst.detail);
  const blowFirst = footingFightVerdict({ records: records(["blow", 40], ["hurt", 40], ["knockback", 40]), ...alive });
  assert.equal(blowFirst.situation, "missed");
  assert.equal(blowFirst.pass, true, "a missed situation passes with its own detail");
  assert.match(blowFirst.detail, /missed/);
});

test("the knockback packet one step before or after the hurt counts, two steps off does not", () => {
  const pass = (order: readonly Kind[]) => footingFightVerdict({
    records: order.map((kind, index) => ({ kind, order: index, serverTicks: 10 * index })), ...alive });
  assert.equal(pass(["knockback", "hurt", "blow"]).situation, "reached", "one step before");
  assert.equal(pass(["hurt", "knockback", "blow"]).situation, "reached", "one step after");
  assert.equal(pass(["knockback", "blow", "hurt"]).situation, "missed", "the blow came first");
  assert.equal(pass(["hurt", "blow", "knockback"]).situation, "missed", "two steps after");
  assert.equal(pass(["knockback", "blow", "blow", "hurt", "blow"]).situation, "missed", "the first blow came first");
  assert.equal(pass(["hurt", "blow"]).situation, "missed", "no knockback at all");
});

test("a death after the situation was reached fails with its own message", () => {
  const verdict = footingFightVerdict({
    records: records(["knockback", 10], ["hurt", 10], ["blow", 30]), actorDied: true, zombieDied: false, finalHealth: 0 });
  assert.equal(verdict.situation, "reached");
  assert.equal(verdict.pass, false);
  assert.match(verdict.detail, /the actor died/);
});

test("a death in a missed run fails too, and a missed run that lived passes", () => {
  const died = footingFightVerdict({ records: records(["hurt", 10]), actorDied: true, zombieDied: false, finalHealth: 0 });
  assert.equal(died.situation, "missed");
  assert.equal(died.pass, false);
  assert.match(died.detail, /the actor died before the situation was reached/);
  const lived = footingFightVerdict({ records: records(["blow", 10], ["hurt", 12]), ...alive });
  assert.equal(lived.situation, "missed");
  assert.equal(lived.pass, true);
});

test("a reached run with a blow in the bound and the actor alive passes whether or not the zombie died", () => {
  for (const zombieDied of [true, false]) {
    const verdict = footingFightVerdict({
      records: records(["knockback", 10], ["hurt", 10], ["blow", 30]), actorDied: false, zombieDied, finalHealth: 11 });
    assert.equal(verdict.situation, "reached");
    assert.equal(verdict.pass, true, `zombieDied ${zombieDied}`);
    assert.equal((JSON.parse(verdict.detail) as { zombieDied: boolean }).zombieDied, zombieDied, "the detail says it");
  }
});

test("the detail carries the numbers the gate reads", () => {
  const verdict = footingFightVerdict({
    records: records(["knockback", 20], ["hurt", 20], ["blow", 44], ["blow", 70]), actorDied: false, zombieDied: true, finalHealth: 11 });
  const detail = JSON.parse(verdict.detail) as Record<string, unknown>;
  assert.deepEqual({ situation: detail.situation, firstBlowDelayTicks: detail.firstBlowDelayTicks, blows: detail.blows,
    knockbacks: detail.knockbacks, finalHealth: detail.finalHealth, order: detail.order },
  { situation: "reached", firstBlowDelayTicks: 24, blows: 2, knockbacks: 1, finalHealth: 11, order: ["knockback", "hurt", "blow"] });
});
