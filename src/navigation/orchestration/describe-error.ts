// The text of an internal error in a navigation outcome.

/** Preserve both failures when a resource throws while unwinding another error. */
export function describeError(cause: unknown): string {
  if (cause instanceof SuppressedError) {
    return `${describeError(cause.suppressed)}; cleanup failed: ${describeError(cause.error)}`;
  }
  return cause instanceof Error ? cause.message : String(cause);
}
