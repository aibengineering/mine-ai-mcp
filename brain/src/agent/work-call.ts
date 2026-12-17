// The work-tier model call in flight, which a night or bedtime question can stop (spec 2026-12-13-l6fix-nightfall D2).

export interface WorkCall {
  /** Aborts when `stop` ran during this call. */
  readonly signal: AbortSignal;
  /** Clears the call once it is over (answered, failed or stopped); a newer call is left alone. */
  end(): void;
}

export class WorkCalls {
  private current: AbortController | null = null;

  begin(): WorkCall {
    const controller = new AbortController();
    this.current = controller;
    return { signal: controller.signal, end: () => { if (this.current === controller) this.current = null; } };
  }

  /** Aborts the call in flight, if any, with `reason` (the model client rethrows it, so the journal names it). */
  stop(reason: Error): void { this.current?.abort(reason); }
}
