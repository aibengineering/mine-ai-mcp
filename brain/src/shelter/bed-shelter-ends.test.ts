// The bed shelter's interruptions and ends: pushes, stops, cut or refused sleeps, and what is said of the bed.
import assert from "node:assert/strict";
import test from "node:test";
import { sleepOutcomes } from "#src/actions/sleep/contract.ts";
import type { ActOutcome } from "../body.ts";
import {
  answerNoMorning,
  BUSY,
  detailOf,
  FLOOR,
  intercept,
  isCell,
  POCKET,
  type Rig,
  rig,
  run,
  sleepEvidence,
  TAKEN,
  takeBack,
} from "./bed-shelter-fixtures.test.ts";

for (const unreadable of [false, true]) {
  test(`pushed out after a refused sleep${unreadable ? ", the cells now unreadable" : ""}: the placed bed is not dug`, async () => {
    const r = rig();
    r.refuseSleep("[BED_HOSTILES_NEARBY] a zombie", () => {
      r.placeBed();
      if (unreadable) r.runtime.cellsAt = async () => { throw new Error("[MCP_CALL_FAILED] view_blocks: no answer"); };
    });
    let waits = 0;
    const result = await run({ ...r.context, alive: () => {
      if (r.calls("sleep").length === 0) return;
      waits += 1;
      if (waits === 1) r.moveTo(0.5, 64, 3.5); else if (waits > 2) r.night.over = true;
    } });
    assert.equal(result.status, "done", detailOf(result));
    assert.match(detailOf(result), /resumes: 1/u);
    assert.deepEqual(r.digs().slice(3, -1), POCKET, "each pocket cell is dug once, before the bed stood");
  });
}

test("a later shelter at a hole where a bed still stands sleeps without digging the bed", async () => {
  const r = rig();
  for (const x of [1, 2]) r.runtime.world.set(`${x},62,0`, "air");
  for (const y of [61, 62, 63]) r.runtime.world.set(`0,${y},0`, "air");
  r.placeBed();
  r.answerSleep();
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.calls("sleep").length, 1);
  assert.deepEqual(r.digs().filter((cell) => cell.x !== 0), []);
});

test("a cooperative exit asked during the step to the shaft floor: no sleep call, she climbs out", async () => {
  const r = rig(); r.answerSleep();
  r.after((input) => isCell(input, POCKET[3]!), () => r.moveTo(1.5, 61, 0.5));
  let finish = false;
  const walk = r.runtime.succeedEffects.navigate!;
  r.runtime.succeedEffects.navigate = (input) => { walk(input); if (input.range === 0) finish = true; };
  const result = await run(r.context, () => finish);
  assert.equal(result.status, "done", detailOf(result));
  assert.deepEqual(r.calls("sleep"), []);
  assert.match(detailOf(result), /the bed: not used, the shelter ended before I slept; .*climbed out/u);
});

test("a plain shelter reached by a new search keeps the resumes and the time already spent", async () => {
  const r = rig({ timeOfDay: 12_100 });
  for (let x = 20; x <= 40; x += 1) for (let z = -9; z <= 9; z += 1) r.runtime.world.set(`${x},60,${z}`, "oak_slab");
  let slices = 0;
  let now = 0;
  const result = await run({ ...r.context, now: () => now, alive: () => {
    slices += 1;
    now += 60_000;
    if (slices === 1) r.moveTo(30.5, 64, 0.5);
    else if (slices > 2) r.night.over = true;
  } });
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /^no room for a bed beside a hole here: dug a plain shelter; .* for 3 min; climbed out; resumes: 1 \(left the hole/u);
});

for (const [name, end, status, dug] of [
  ["the day coming between two digs", "day", "done", 2],
  ["a busy body until the day", "busy", "done", 0],
  ["a stop", "stop", "stopped", 1],
] as const) {
  test(`${name} during the pocket digs ends with no sleep call: ${status}`, async () => {
    const r = rig();
    if (end === "day") r.after((input) => isCell(input, POCKET[1]!), () => { r.night.over = true; });
    else intercept(r, (tool, input) => {
      if (tool !== "raw_action" || !isCell(input, POCKET[dug]!)) return null;
      if (end === "busy") return BUSY;
      r.controller.abort(); return { status: "cancelled", error: "stopped", code: null, preempted: false };
    });
    const result = await run({ ...r.context, alive: () => { r.night.over = true; } });
    assert.equal(result.status, status, detailOf(result));
    assert.deepEqual(r.raw("dig").filter((input) => input.x !== 0).length, dug);
    assert.deepEqual(r.calls("sleep"), []);
    if (status === "done") assert.match(detailOf(result), /climbed out; resumes: 0$/u);
  });
}

test("a stop during the step to the shaft floor answers stopped: no sleep call", async () => {
  const r = rig();
  r.after((input) => isCell(input, POCKET[3]!), () => r.moveTo(1.5, 61, 0.5));
  r.runtime.failNext.navigate = { error: "cancelled by caller", effect: () => r.controller.abort() };
  const result = await run(r.context);
  assert.equal(result.status, "stopped");
  assert.deepEqual(r.calls("sleep"), []);
});

test("a body busy at the sleep call until the day: the bed is told as not used", async () => {
  const r = rig();
  intercept(r, (tool) => (tool === "sleep" ? BUSY : null));
  const result = await run({ ...r.context, alive: () => { r.night.over = true; } });
  assert.equal(result.status, "done", detailOf(result));
  assert.match(detailOf(result), /^sheltered at 0 61 0; the bed: not used, the shelter ended before I slept; .*climbed out/u);
});

const STAYS = "; the bed stays at 1 61 0";
/** A sleep the runtime cancelled under her (a reflex, a death): no result, and not the body's own `preempted`. */
const CANCELLED: ActOutcome = { status: "cancelled", error: "cancelled by caller", code: null, preempted: false };
const UNREACHABLE: ActOutcome = { status: "failed", error: "[BED_UNREACHABLE] no way", code: "BED_UNREACHABLE", preempted: false };
const sleepsAsked = (r: Rig) => r.asked.filter((tool) => tool === "sleep").length;
/** A refused night sleep that left its bed in the pocket. */
const refusedBed = (r: Rig) => r.refuseSleep("[BED_HOSTILES_NEARBY] a zombie", r.placeBed);
const unreadableCells = (r: Rig) => { r.runtime.cellsAt = async () => { throw new Error("[MCP_CALL_FAILED] view_blocks: no answer"); }; };

/** Runs `then` on the third wait after the night's sleep call. */
function afterTheSleep(r: Rig, then: () => void) {
  let waits = 0;
  return () => { if (r.calls("sleep").length > 0 && ++waits === 3) then(); };
}

/** The first `times` sleep calls end as `outcome`, as a reflex cuts them; returns how many were cut. */
function cutSleep(r: Rig, outcome: ActOutcome, meanwhile: () => void, times = 1) {
  let cuts = 0;
  intercept(r, (tool) => {
    if (tool !== "sleep" || cuts === times) return null;
    cuts += 1; meanwhile(); return outcome;
  });
  return () => cuts;
}

for (const [name, status, words, takenBack] of [
  ["a day use leaves the bed", "succeeded", sleepOutcomes.daytimeRespawnSet(100), false],
  ["the day call takes the bed back", "succeeded", TAKEN, true],
  ["the day call fails", "failed", "[BED_UNREACHABLE] no way", false],
] as const) {
  test(`a refused sleep waits for day, calls sleep once by day, then climbs out: ${name}`, async () => {
    const r = rig();
    const sleep = sleepEvidence({ morning: false, observation: words, ...(takenBack && { bedTakeBack: takeBack("taken") }) });
    r.refuseSleep("[BED_HOSTILES_NEARBY] a zombie", () => {
      r.placeBed();
      if (status === "failed") r.runtime.failNext.sleep = { error: words };
      else r.runtime.succeedNext.sleep = { result: { status, sleep } };
    });
    const result = await run({ ...r.context, alive: afterTheSleep(r, () => { r.night.over = true; }) });
    assert.deepEqual(r.order().slice(-4), ["sleep", "sleep", "dig", "navigate"]);
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(detailOf(result), `sheltered at 0 61 0; the bed: [BED_HOSTILES_NEARBY] a zombie; by day: ${words}; sheltered in a hole roofed with dirt at 0 61 0 for 0 min; climbed out; resumes: 0${takenBack ? "" : STAYS}`);
  });
}

for (const [name, outcome, standing, unreadable, calls] of [
  ["taken, the cells unreadable", "taken", false, true, 1],
  ["gone, the cells unreadable", "gone", false, true, 1],
  ["not taken back, the bed broken", "failed", false, false, 1],
  ["not taken back, the bed standing", "failed", true, false, 2],
  ["not taken back, the cells unreadable", "failed", false, true, 2],
] as const) {
  test(`a morning sleep, ${name}: ${calls} sleep call(s), the bed named only while it stands`, async () => {
    const r = rig();
    r.runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence({ bedTakeBack: takeBack(outcome) }) }, effect: () => {
      r.night.over = true;
      if (standing) r.placeBed();
      if (unreadable) unreadableCells(r);
      r.answerDayUse();
    } };
    const result = await run(r.context);
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(r.calls("sleep").length, calls);
    assert.equal(detailOf(result).endsWith(STAYS), calls === 2, detailOf(result));
  });
}

for (const [name, cut, roofGone] of [["cancelled, the roof gone", CANCELLED, true], ["failed with another code, the roof standing", UNREACHABLE, false]] as const) {
  test(`a sleep ${name}, displaced 5 blocks: back to the floor, roofed, and sleeps again`, async () => {
    const r = rig(); r.answerSleep();
    const cuts = cutSleep(r, cut, () => { r.placeBed(); r.moveTo(5.5, 64, 0.5); if (roofGone) r.runtime.world.set("0,63,0", "air"); });
    const result = await run(r.context);
    assert.equal(result.status, "done", detailOf(result));
    assert.deepEqual([cuts(), r.calls("sleep").length], [1, 1]);
    assert.deepEqual(r.calls("navigate")[0], { ...FLOOR, range: 0 });
    assert.equal(r.raw("place").length, roofGone ? 2 : 1);
    assert.deepEqual(r.digs().slice(3, -1), POCKET, "the bed is not dug");
    assert.match(detailOf(result), /^slept in my bed in a shelter at 0 61 0: .*; resumes: 1 \([^)]*\)$/u);
  });
}

test("a sleep cut as the day comes: from the hole, one sleep by day beside the bed it placed", async () => {
  const r = rig(); r.answerDayUse();
  cutSleep(r, CANCELLED, () => { r.placeBed(); r.night.over = true; });
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.calls("sleep").length, 1);
  assert.match(detailOf(result), /^sheltered at 0 61 0; the bed: sleep interrupted \(cancelled by caller\); by day: Respawn point set at the bed[^;]*; .*climbed out; resumes: 1 \(cancelled by caller\); the bed stays at 1 61 0$/u);
});

const STOOD = `${STAYS} (go back and call sleep by day to take it back)`;
const MAY_STAND = "; a bed may stand at 1 61 0 (the pocket could not be read: go back and look)";
const unloadPocket = (r: Rig) => { for (const { x, y, z } of POCKET) r.runtime.unloadedCells.add(`${x},${y},${z}`); };
for (const [name, cut, x, hide, what] of [
  ["a refused sleep, then pushed 10 blocks", false, 10, () => undefined, `could not stay in the hole: left the hole at 10 64 0${STOOD}`],
  ["a refused sleep, then 200 blocks off with the bed unloaded", false, 200, unloadPocket, `could not stay in the hole: left the hole at 200 64 0${STOOD}`],
  ["a cancelled sleep, pushed 10 blocks", true, 10, () => undefined, `could not sleep in my bed: cancelled by caller${STOOD}`],
  ["a cancelled sleep, 200 blocks off with the pocket unloaded", true, 200, unloadPocket, `could not sleep in my bed: cancelled by caller${MAY_STAND}`],
  ["a cancelled sleep, pushed 10 blocks with the cells unreadable", true, 10, unreadableCells, `could not sleep in my bed: cancelled by caller${MAY_STAND}`],
] as const) {
  test(`${name} after the bed was placed: failed naming it, no second search, no dig`, async () => {
    const r = rig();
    const push = () => { r.moveTo(x + 0.5, 64, 0.5); hide(r); };
    if (cut) cutSleep(r, CANCELLED, () => { r.placeBed(); push(); }); else refusedBed(r);
    let searches = 0;
    const blocksIn = r.runtime.blocksIn.bind(r.runtime);
    r.runtime.blocksIn = async (min, max) => { searches += 1; return blocksIn(min, max); };
    const result = await run({ ...r.context, ...(!cut && { alive: afterTheSleep(r, push) }) });
    assert.equal(result.status, "failed", detailOf(result));
    assert.ok(detailOf(result).startsWith(`${what}; now at ${x} 64 0; resumes: 1 (`), detailOf(result));
    assert.deepEqual([searches, r.digs().length], [1, 7]);
    // Next action from the end state: no bed carried, a new shelter where she stands.
    r.answerSleep();
    const next = await run(r.context);
    assert.equal(next.status, "done", detailOf(next));
  });
}

test("a stop while the bed is looked for after a far push answers stopped", async () => {
  const r = rig(); refusedBed(r);
  let pushed = false;
  const cellsAt = r.runtime.cellsAt.bind(r.runtime);
  r.runtime.cellsAt = async (cells) => { if (pushed) r.controller.abort(); return cellsAt(cells); };
  const result = await run({ ...r.context, alive: afterTheSleep(r, () => { pushed = true; r.moveTo(10.5, 64, 0.5); }) });
  assert.equal(result.status, "stopped", detailOf(result));
});

test("a death cancels the running night sleep: resumed, and she sleeps again", async () => {
  const r = rig(); r.answerSleep();
  r.runtime.durations.sleep = 2;
  const wait = r.runtime.wait.bind(r.runtime);
  let died = false;
  r.runtime.wait = async (id) => { if (!died && r.calls("sleep").length === 1) { died = true; r.runtime.die("zombie"); } return wait(id); };
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.equal(r.calls("sleep").length, 2);
  assert.match(detailOf(result), /^slept in my bed .*resumes: 1 \(cancelled by caller\)$/u);
});

test("a sleep cut before any bed went down, displaced 10: a new pocket is searched there", async () => {
  const r = rig(); r.answerSleep();
  cutSleep(r, CANCELLED, () => r.moveTo(10.5, 64, 0.5));
  const result = await run(r.context);
  assert.equal(result.status, "done", detailOf(result));
  assert.ok(r.digs().some((cell) => cell.x === 10 && cell.y === 61), "a second shaft");
  assert.match(detailOf(result), /^slept in my bed in a shelter at 10 61 0: /u);
});

for (const when of ["while she waits", "during the day call"] as const) {
  test(`a stop ${when} after the bed was placed answers stopped: no climb, no further sleep`, async () => {
    const r = rig();
    const atDay = when === "during the day call";
    r.refuseSleep("[BED_HOSTILES_NEARBY] a zombie", () => {
      r.placeBed();
      if (atDay) r.runtime.failNext.sleep = { error: "cancelled by caller", effect: () => r.controller.abort() };
    });
    const result = await run({ ...r.context, alive: afterTheSleep(r, () => { r.night.over = true; if (!atDay) r.controller.abort(); }) });
    assert.equal(result.status, "stopped", detailOf(result));
    assert.equal(sleepsAsked(r), atDay ? 2 : 1);
    assert.equal(r.asked.at(-1), "sleep", "nothing asked of the body after it");
  });
}

for (const [name, cut] of [["while she waits", false], ["as the sleep is cut", true]] as const) {
  test(`a cooperative exit at night ${name} after the bed was placed: no further sleep, she climbs out, the bed named`, async () => {
    const r = rig();
    let finish = false;
    const cuts = cut ? cutSleep(r, CANCELLED, () => { r.placeBed(); finish = true; }) : () => 0;
    if (!cut) refusedBed(r);
    const result = await run({ ...r.context, ...(!cut && { alive: afterTheSleep(r, () => { finish = true; }) }) }, () => finish);
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(cuts() + sleepsAsked(r), 1);
    assert.match(detailOf(result), /climbed out; resumes: \d.*; the bed stays at 1 61 0$/u);
    // Next action from the end state: no bed carried, the next night's shelter leaves the standing bed whole.
    const dug = r.digs().length;
    r.answerSleep();
    const next = await run(r.context);
    assert.equal(next.status, "done", detailOf(next));
    assert.deepEqual(r.digs().slice(dug).filter((cell) => cell.y === 61 && cell.z === 0 && (cell.x === 1 || cell.x === 2)), []);
  });
}

test("four resumes used up after the placement: failed naming the bed; the next shelter from there leaves the bed whole", async () => {
  const r = rig();
  const cuts = cutSleep(r, UNREACHABLE, r.placeBed, 5);
  const result = await run(r.context);
  assert.equal(result.status, "failed", detailOf(result));
  assert.equal(cuts(), 5);
  assert.match(detailOf(result), /^could not sleep in my bed: \[BED_UNREACHABLE\] no way; gave up after 4 resumes; now at 0 61 0; .*; the bed stays at 1 61 0$/u);
  r.answerSleep();
  const next = await run(r.context);
  assert.equal(next.status, "done", detailOf(next));
});

test("a climb that fails after the placement names the bed", async () => {
  const r = rig(); answerNoMorning(r, "failed", "[BED_HOSTILES_NEARBY] a zombie");
  r.runtime.failures.navigate = "[NO_PATH] no route";
  const result = await run({ ...r.context, alive: afterTheSleep(r, () => { r.night.over = true; }) });
  assert.equal(result.status, "failed", detailOf(result));
  assert.ok(detailOf(result).endsWith(STAYS), detailOf(result));
});

for (const morning of [false, true]) {
  test(`day reached with the bot out of the hole${morning ? " at the morning answer" : ""}: no day sleep, the bed named`, async () => {
    const r = rig();
    const leave = () => { r.moveTo(3.5, 64, 0.5); r.night.over = true; };
    if (morning) r.runtime.succeedNext.sleep = { result: { status: "succeeded", sleep: sleepEvidence({}) }, effect: () => { r.placeBed(); leave(); } };
    else refusedBed(r);
    const result = await run({ ...r.context, alive: afterTheSleep(r, leave) });
    assert.equal(result.status, "done", detailOf(result));
    assert.equal(sleepsAsked(r), 1);
    assert.ok(detailOf(result).endsWith(STAYS), detailOf(result));
    if (!morning) assert.equal(detailOf(result), `the shelter time ended; resumes: 1 (left the hole at 3 64 0)${STAYS}`);
  });
}
