/** Helpers the take-back test files share: the drop bound, the bed uses and the runner and reflex. */
import type { NavigationRuntime } from "../../navigation/index.js";
import { ActionRunner } from "../../session/action-runner.js";
import type { FakeHarness } from "../../test-support/fake-bot/index.js";
import { SERVER_ANSWER_TICKS } from "../../world/world-age.js";
import { BED_DROP_SPAWN_TICKS } from "./bed-take-back.js";
import { BED, digStarts, HEAD } from "./sleep-fixtures.test.js";
import { createSleepAction } from "./sleep.js";

/** The world age the drop wait gives the dropped bed, counted from the break it saw. */
export const DROP_BOUND = BED_DROP_SPAWN_TICKS + SERVER_ANSWER_TICKS;

/** The bed uses sent: the night's own click is one; another is a day use or a placement. */
export const bedUses = (h: FakeHarness) => h.server.packets.filter((packet) => packet.name === "block_place").length;
/** The take-back's dig has started and the bed still stands. */
export const midDig = (h: FakeHarness) => () => digStarts(h) > 0 && h.bot.blockAt(HEAD)?.name === BED;

/** A `sleep` call under the runner, as live: one request, and an attempt each time a reflex hands the body back. */
export function runSleep(h: FakeHarness, navigation: NavigationRuntime) {
  const runner = new ActionRunner({ clock: h.clock });
  return { runner, pending: runner.run(createSleepAction(h.bot, navigation), {}) };
}

/** Run `act` once, on the first server tick at which `when` holds. */
export function onceWhen(h: FakeHarness, when: () => boolean, act: () => void): void {
  const remove = h.server.onTick(() => {
    if (!when()) return;
    remove();
    act();
  });
}

/** A reflex takes the body once `when` holds, lets `during` happen, and hands the body back to be resumed. */
export function reflexWhen(h: FakeHarness, runner: ActionRunner, when: () => boolean, during: () => unknown = () => undefined) {
  const reflex = { took: false, gaveBack: false, aborted: false };
  onceWhen(h, when, () => {
    const claim = runner.claim("hostile_reflex", "a reflex", async (signal) => {
      await during();
      reflex.aborted = signal.aborted;
      reflex.gaveBack = true;
      return { value: null, continuation: { kind: "resume" as const } };
    });
    reflex.took = claim.kind === "claimed";
  });
  return reflex;
}
