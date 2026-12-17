/** The actual exported caller rechecks selected cloud work after asynchronous admission boundaries. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { endTrial, isolatedDriverTest, isolatedDriverCases } from "./end-driver-fixtures.test.ts";
import { run } from "./ender-dragon.ts";

const refusal = '[CRYSTAL_STAIRCASE_INCOMPLETE] 1 cells remain; refused at {"x":0,"y":70,"z":0}: no path. Dragon breath #433 at -27.3, 63.0, -20.4 (radius 7.0) meets the staircase\'s work box.';
function receipt(error?: string) {
  return { result: { status: error ? "failed" : "succeeded", ...(error ? { error, blockingCloudIds: [433] } : {}), combat: {
    outcome: error ? "stopped" : "crystal_destroyed", attacks: 0, healthBefore: null, healthAfter: null, reason: error ?? null,
  } } };
}

isolatedDriverTest(import.meta.filename, "exported caller parses both safe-integer budget boundaries", async () => {
  for (const ticks of [0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, -1, 0.1, Infinity, NaN]) {
    await using h = await endTrial(); let calls = 0;
    for (let i = 0; i < 10; i++) h.spawnTower(i * 5);
    const pending = h.start(run, "crystals", (_name, input) => {
      assert.equal(h.clock.pendingGlobalTimers(), 0, "ready work must not eagerly allocate the cloud window");
      calls++; h.entities.remove((input as { entity_id: number }).entity_id); return receipt();
    }, () => false, "melee", { crystal_cloud_wait_ticks: ticks });
    if (Number.isSafeInteger(ticks) && ticks >= 0) {
      assert.equal((await h.clock.settle(pending, 4_000)).status, "succeeded");
      assert.equal(calls, 10); await h.assertClosed();
    } else {
      await assert.rejects(pending); assert.equal(calls, 0); await h.assertClean(h.controller.signal);
    }
  }
});

const admissionCases = [20, 10].flatMap(rate => ["gap", "busy"].map(boundary => ({ rate, boundary })));
isolatedDriverCases(import.meta.filename, "exported run rejects reverted named admissions", admissionCases, async ({ rate, boundary }) => {
    await using h = await endTrial(rate);
    const towers = Array.from({ length: 10 }, (_, i) => h.spawnTower(i * 5)); const cloud = h.spawnCloud();
    const requests: number[] = []; let busy = false;
    const pending = h.start(run, "crystals", (_name, input) => {
      const id = (input as { entity_id: number }).entity_id; requests.push(id);
      if (id === towers[9]!.id && requests.length === 10) return receipt(refusal);
      if (requests.length > 10) assert.equal(cloud.position.x, -22, "stale runtime.run must not be submitted after its named stamp reverted");
      h.entities.remove(id); return receipt();
    }, () => busy, "melee", { crystal_cloud_wait_ticks: 1240, call_gap_ticks: boundary === "gap" ? 20 : 0 });
    // The first nine admissions need no stamp; put the positive value in place until the final refusal.
    cloud.position.x = -20;
    const outcome = pending.catch(error => error);
    for (let steps = 0; requests.length < 10 && steps < 1_000; steps++) await h.clock.advance(50);
    assert.equal(requests.length, 10);
    cloud.position.x = -20; // refusal stamped this value; another value selects the deferred job.
    cloud.position.x = -21; busy = boundary === "busy";
    await h.clock.advance(25);
    cloud.position.x = -20;
    await h.clock.advance(boundary === "gap" ? 40_000 / rate + 50 : 50);
    assert.equal(busy, boundary === "busy", "revocation does not finish the reflex");
    busy = false; await h.clock.advance(50);
    assert.equal(requests.length, 10, "zero stale runtime.run calls after stamp reversion");
    cloud.position.x = -22;
    const result = await h.clock.settle(outcome, 120_000 / rate + 100);
    assert.equal(result.status, "succeeded"); assert.equal(requests.length, 11);
    assert.equal(h.logs.filter(line => line.startsWith("CALL ")).length, 11);
    assert.equal(readFileSync(`${h.artifacts}/calls.jsonl`, "utf8").trim().split("\n").length, 22);
    assert.deepEqual(h.progress, []); await h.assertClosed();
});

const exitCases = admissionCases.flatMap(sample => ["cancel", "death", "dimension", "missing", "stopped"].map(end => ({ ...sample, end })));
isolatedDriverCases(import.meta.filename, "exported admission exits without physics", exitCases, async ({ rate, boundary, end }) => {
    await using h = await endTrial(rate);
    const towers = Array.from({ length: 10 }, (_, i) => h.spawnTower(i * 5)); const cloud = h.spawnCloud();
    let calls = 0, busy = false;
    const pending = h.start(run, "crystals", (_name, input) => {
      calls++; if (calls === 10) return receipt(refusal);
      h.entities.remove((input as { entity_id: number }).entity_id); return receipt();
    }, () => busy, "melee", { crystal_cloud_wait_ticks: 1240, call_gap_ticks: boundary === "gap" ? 20 : 0 });
    const caught = pending.catch(error => error);
    for (let steps = 0; calls < 10 && steps < 1_000; steps++) await h.clock.advance(50);
    assert.equal(calls, 10);
    cloud.position.x++; busy = boundary === "busy";
    await h.clock.advance(25); h.bot.physicsEnabled = false;
    if (end === "cancel") h.controller.abort(new Error("cancel without physics"));
    if (end === "death") h.combat.setHealth(0);
    if (end === "dimension") h.bot.game.dimension = "overworld";
    if (end === "missing") h.entities.remove(towers[9]!.id);
    if (end === "stopped") h.server.stop();
    const result = await h.clock.settle(caught, end === "stopped" ? 30_100 : 50);
    assert.match(end === "cancel" ? String(result) : result.detail, end === "cancel" ? /cancel without physics/u :
      end === "death" ? /died/u : end === "dimension" ? /left the End/u : end === "missing" ? /missing without observed/u : /stalled/u);
    assert.equal(calls, 10); assert.equal(busy, boundary === "busy");
    assert.deepEqual(h.progress, []); await h.assertClosed();
});
