/** Connection evidence outlives driver completion, through the session's measurement stop. */
import type { Bot } from "mineflayer";
import type { ClientCompletion, NodeClientSession } from "mine-labs/client";

export type ScenarioTransport = ReturnType<typeof observeScenarioTransport>;

/** Preserve disposal members as well as the original error when several resources fail. */
export function scenarioFailureDetail(cause: unknown, seen = new Set<unknown>()): string {
  if (seen.has(cause)) return "[repeated cause]";
  seen.add(cause);
  if (cause instanceof SuppressedError)
    return `${scenarioFailureDetail(cause.suppressed, seen)}; cleanup failed: ${scenarioFailureDetail(cause.error, seen)}`;
  if (cause instanceof AggregateError)
    return `${cause.message}; ${cause.errors.map(error => scenarioFailureDetail(error, seen)).join("; ")}`;
  return cause instanceof Error ? cause.message : String(cause);
}

/** Record actual owned disposal errors before cancellation can replace the driver's return path. */
export function reportScenarioCleanup(resource: AsyncDisposable | undefined, session: NodeClientSession): AsyncDisposable {
  return {
    async [Symbol.asyncDispose](): Promise<void> {
      try { await resource?.[Symbol.asyncDispose](); }
      catch (cause) { session.log(`scenario cleanup failed: ${scenarioFailureDetail(cause)}`); throw cause; }
    },
  };
}

/**
 * Emit the first unexpected connection end immediately, even while the owner's work is pending.
 * A close this client asked for (`bot.end`, so `bot.quit` too) is not one: the trial's goals judge it.
 */
export function observeScenarioTransport(bot: Bot, session: NodeClientSession) {
  let failure: string | undefined, disposed = false, askedClose: string | undefined;
  const lossOf = (reason: string): string =>
    reason.startsWith("Minecraft connection ended: ") ? reason : `Minecraft connection ended: ${reason}`;
  const note = (reason: string): void => {
    if (disposed || session.signal.aborted || failure !== undefined || lossOf(reason) === askedClose) return;
    failure = lossOf(reason);
    session.transportFailure?.(failure);
  };
  const ended = (reason: string) => note(reason);
  // Mineflayer and minecraft-protocol end a failed connection through the protocol client; `bot.end` is the owner's call.
  const end = bot.end;
  const askedEnd: Bot["end"] = reason => {
    // minecraft-protocol `client.js`: a close without a reason ends as `socketClosed`.
    askedClose = lossOf(reason || "socketClosed");
    session.log(`the scenario's client closed its own connection: ${reason}`);
    end(reason);
  };
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    if (bot.end === askedEnd) bot.end = end;
    bot.off("end", ended);
    session.signal.removeEventListener("abort", dispose);
  };
  if (!session.signal.aborted) {
    bot.end = askedEnd;
    bot.on("end", ended);
    session.signal.addEventListener("abort", dispose, { once: true });
  }
  const detailOf = (detail = ""): string => failure === undefined || detail.startsWith(failure)
    ? detail : [failure, detail].filter(Boolean).join("; ");
  return {
    note,
    assertConnected(summary?: string): void {
      session.signal.throwIfAborted();
      if (failure !== undefined) throw new Error(detailOf(summary));
    },
    finish(completion: ClientCompletion): ClientCompletion {
      if (failure === undefined) return completion;
      return { status: "failed", detail: detailOf(completion.detail) };
    },
    dispose,
  };
}

/** Keep observation through final world reads; the session owns stopping and joining the work. */
export async function runObservedScenario(
  bot: Bot, session: NodeClientSession,
  work: (transport: ScenarioTransport) => Promise<ClientCompletion>, close: () => void,
): Promise<void> {
  const transport = observeScenarioTransport(bot, session);
  try {
    const completion = transport.finish(await work(transport));
    session.signal.throwIfAborted();
    if (completion.status === "failed") session.log(`scenario driver failed: ${completion.detail}`);
    session.finish(completion);
    await waitForSessionStop(session.signal);
  } catch (cause) {
    if (!session.signal.aborted) {
      transport.assertConnected(scenarioFailureDetail(cause));
      throw cause;
    }
  } finally { transport.dispose(); close(); }
}

/** No new deadline: Mine Labs' existing stop ends the observer's lifetime. */
function waitForSessionStop(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
}
