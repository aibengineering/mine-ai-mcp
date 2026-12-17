/** Places tried, nearest first, in one gathering. */
export const FAR_TRIES = 5;

/**
 * How far (horizontally) a fetch goes for what it gathers, from where each collect starts (spec 2026-10-03
 * fetch-range): never a trip by itself (live 2026-10-03: unbounded, a fetch for a scarce wood walked 900 blocks across
 * an ocean). Farther is a decision of the model: a `go_to` of its own.
 */
export const FETCH_RANGE = 64;

/**
 * How far (horizontally) `get_items` walks to a chest it knows holds what it fetches (owner 2026-12-11: "only when it's
 * more than 1024 blocks away then we can go for mining"): a chest this far or nearer is walked to before gathering;
 * farther, gathering wins and the result notes the chest. The number is the owner's, not measured. It overrides, on
 * purpose, {@link FETCH_RANGE}'s "never a trip by itself" (live 2026-10-03: a fetch for a scarce wood walked 900 blocks
 * across an ocean): the owner chose it knowing that incident, for a chest the bot knows stands there. A crossing of
 * water on the way is not measured.
 */
export const CHEST_FETCH_RANGE = 1024;

/** The most chests one `get_items` step visits (an estimate): they are ordered nearest from where the step began, not as a route, so one leg between two stops can be up to twice {@link CHEST_FETCH_RANGE}. */
export const MAX_CHEST_STOPS = 6;

/** Rows of the any-chest read (one row per chest and item); it is bounded, not measured. */
export const CHEST_STOCK_ROWS = 64;
