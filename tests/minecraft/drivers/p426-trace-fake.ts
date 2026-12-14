import type { FakeBot } from "../../../src/test-support/fake-bot/index.ts";

/**
 * The fake's stand-in for the P4-26 trace patch (`p426-temporary-trace.patch`, `attachP426Trace`): a listener on the bot's
 * `physicsTick`, one sample per client physics tick until `stop()` is true or the returned disposable is disposed. The fake's
 * physics emits `physicsTick` every 50 ms of fake clock with Mineflayer's gates (no tick on an unloaded feet chunk, none while
 * physics is off), so the cadence and the gating are the fake's own, with no second timer. `busy: true` with no owner, so it
 * is never a takeover and never the release. The driver's seam wait (`SEAM_TICKS`) needs one sample before its navigate; a
 * frame test whose own samples start after its summon attaches this before `run` and stops it at `admitted`.
 */
export function traceFromPhysics(bot: FakeBot, stop: () => boolean = () => false): Disposable {
  const onTick = (): void => {
    if (stop()) return;
    globalThis.__p426Trace?.({ ordinal: 0, worldAge: bot.time.age, monotonicMs: 0, requestId: null, session: { busy: true } as never, footing: null, phase: null });
  };
  bot.on("physicsTick", onTick);
  return { [Symbol.dispose]: () => { bot.removeListener("physicsTick", onTick); } };
}
