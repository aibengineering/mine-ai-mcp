// Finite daytime shelters leave the real Agent's once-nightly decision available after dusk.
import assert from "node:assert/strict";
import test from "node:test";
import { getEventListeners } from "node:events";
import { createFakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { createFakeServer } from "../../../src/test-support/fake-bot/fake-server.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import { scriptedMind } from "../testing.ts";
import { shelterRuntime } from "../skills/dig-shelter.test.ts";
import { HOME, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

for (const tps of [20, 10]) for (const byDay of [true, false]) {
  test(`${tps} tps ${byDay ? "day shelter ends after dusk and runs its night choice" : "night shelter with minutes keeps answering until dawn"}`, async () => {
    const clock = createFakeClock({ mode: "mocked" });
    using _timers = clock.install();
    const start = byDay ? 11_000 : 13_000;
    const server = createFakeServer(clock, { ticksPerSecond: tps, timeOfDay: start });
    const runtime = shelterRuntime(start), mind = scriptedMind().mind;
    mind.next = async () => ({ kind: "step", step: HOME.step, thought: "a night choice" });
    const h = setup(clock, { runtime, mind });
    const work = ordinary(h), decisions = h.agent["situations"];
    const observe = () => {
      runtime.snapshot = { ...runtime.snapshot, clock: { phase: dayPhase(server.timeOfDay), timeOfDay: server.timeOfDay, minutesUntilChange: null } };
      decisions.observe(runtime.snapshot);
    };
    const removeTime = server.onTimePacket(observe);
    const held = runtime.holdNextStatus();
    const running = h.agent["runner"].runChosenStep(work, {
      kind: "step", step: { skill: "dig_shelter", minutes: byDay ? 5 : 9 }, thought: "",
    }, runtime.snapshot);
    const captured = work.running!;
    try {
      await clock.settle(held.started, 20_000);
      assert.equal(decisions.answeringNight(), "night", "before the flow reports, the shelter conservatively covers night");
      held.release();
      await reaches(clock, () => h.agent["memory"].shelter !== null);
      const classification = captured.shelterBegunByDay;
      const answer = decisions.answeringNight();
      const age = server.age, at = clock.now();
      await clock.advance(2_000);
      assert.equal(clock.now() - at, 2_000);
      assert.equal(server.age - age, tps * 2);
      server.setDayTime(13_400); observe();
      await decisions.watch.observe(runtime.snapshot);
      assert.equal(h.situations().filter((event) => event.event === "raised" && event.situation === "night").length, 0);
      assert.equal(runtime.snapshot.position.y, 61, "dusk comes while still sheltered");
      if (byDay) {
        server.setDayTime(17_000); server.stop(); observe();
      } else {
        server.stop();
        await clock.advance(540_000, 15_000);
        assert.equal(server.timeOfDay, 13_400, "the minutes control keeps the observed world before dawn");
        assert.equal(work.running, captured, "minutes cannot end a night shelter");
        assert.equal(runtime.snapshot.position.y, 61);
        server.setDayTime(23_459); server.stop(); observe();
      }
      const run = await clock.settle(running, byDay ? 300_000 : 15_000, 15_000);
      assert.equal(run.result.status, "done");
      assert.equal(runtime.snapshot.position.y, 63, "range-1 climb-out reaches the top dug cell");
      if (!byDay) assert.match(run.result.detail, /minutes ignored.*waits for day/u);
      assert.equal(decisions.answeringNight(), null, "an ended shelter no longer answers night");
      assert.equal(captured.shelterBegunByDay, undefined, "the start classification is cleared with its run");
      assert.equal(captured.requestShelterExit, undefined);
      // Move clear of the old roof, as the next route can after the measured range-1 climb-out.
      const next = await h.agent["body"].act("navigate", { x: 2, y: 64, z: 0, range: 0 }, "leave the shelter exit");
      assert.equal(next.status, "succeeded");
      observe();
      await decisions.watch.observe(runtime.snapshot);
      await clock.settle(decisions.settled(), 20_000);
      assert.equal(h.situations().filter((event) => event.event === "raised" && event.situation === "night").length, byDay ? 1 : 0, "the finite daytime shelter leaves this night's event unconsumed");
      assert.equal(classification, byDay);
      assert.equal(answer, byDay ? "for now" : "night");
      if (byDay) {
        const chosen = h.stack.at(-1)!;
        assert.equal(chosen.situation?.info.kind, "night");
        await clock.settle(h.agent["advance"](chosen), 20_000);
        assert.ok(h.events.some((event) => event.kind === "step" && event.step === "go to 100 64 0" && event.outcome === "done"));
      }
    } finally {
      held.release(); removeTime(); server.stop();
      captured.controller.abort();
      await clock.settle(running, 20_000);
      h.agent["stopAll"]();
      const calls = runtime.submitted.length;
      await clock.advance(600_000, 15_000);
      assert.equal(runtime.submitted.length, calls);
      assert.equal(getEventListeners(captured.controller.signal, "abort").length, 0);
      assert.equal(clock.pendingGlobalTimers(), 0);
    }
  });
}
