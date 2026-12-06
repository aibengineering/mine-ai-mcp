// The players this bot's own brain chose to fight, by username (spec 2026-12-05-pvp-by-relationship D2).

/** One name entering or leaving the marks. */
export interface FoeMarkChange {
  readonly username: string;
  readonly marked: boolean;
}

/** The marks of a context built without a bot's own: no player is a foe in it. */
export const NO_FOES: Pick<FoeMarks, "has" | "list"> = { has: () => false, list: () => [] };

/** In memory, one per bot: a mark is a choice to fight, so no score, stance, name or hit sets one. */
export class FoeMarks {
  readonly #names = new Set<string>();
  readonly #listeners = new Set<(change: FoeMarkChange) => void>();

  /** Mark a player as someone this bot fights; marking them again changes nothing. */
  mark(username: string): void {
    if (this.#names.has(username)) return;
    this.#names.add(username);
    this.#report({ username, marked: true });
  }

  /** Drop a player's mark; true when they were marked. */
  unmark(username: string): boolean {
    if (!this.#names.delete(username)) return false;
    this.#report({ username, marked: false });
    return true;
  }

  has(username: string): boolean {
    return this.#names.has(username);
  }

  /** The marked names, sorted. */
  list(): readonly string[] {
    return [...this.#names].sort();
  }

  /** Drop every mark, reporting each name. */
  clear(): void {
    for (const username of this.list()) this.unmark(username);
  }

  /** Hear each mark and unmark; returns the stop. */
  onChange(listener: (change: FoeMarkChange) => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  #report(change: FoeMarkChange): void {
    for (const listener of this.#listeners) listener(change);
  }
}
