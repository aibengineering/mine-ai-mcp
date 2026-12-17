// The wait for the body to be free before a request claims it again.

/**
 * Wait for whoever holds the body to let go; nothing else runs between a holder's release and the caller's claim.
 * `turn` comes first and before each next holder: claims that settle without I/O would otherwise starve the event loop.
 * A turn on a free body lets timers and packets run, so the caller must handle a cancel and an idle baseline after it.
 */
export async function awaitFreeBody(
  holder: () => { readonly settled: Promise<void> } | null,
  turn: () => Promise<void>,
): Promise<void> {
  do {
    await turn();
    // Read after the turn: the holder before it may have released and another taken the body.
    await holder()?.settled;
  } while (holder());
}
