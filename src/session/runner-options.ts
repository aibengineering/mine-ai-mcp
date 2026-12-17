// What an ActionRunner is built with: its watches, clocks and observers, all optional.
import type { BlockHighlighter } from "@aibengineering/minecraft-block-highlighter";
import type { StallClock } from "../actions/stall-watch.js";
import type { RouteOutcomes } from "../navigation/index.js";
import type { TurnYieldOptions } from "../utils/turn-yield.js";
import type { ToolSnapshot } from "../world/tool-tiers.js";
import type { ReflexLimitKind } from "./abort.js";
import type { PinnedEscape, PinnedWatch } from "./pinned-watch.js";
import type { ProgressPosition } from "./progress.js";

export interface ActionRunnerOptions {
  /** Publishes an action's highlights, and decides whether any are built. */
  readonly highlighter?: BlockHighlighter;
  readonly position?: () => ProgressPosition | null;
  /** Whether the bot is in water now: bobbing there is not travel. */
  readonly inWater?: () => boolean;
  readonly tools?: () => ToolSnapshot;
  /**
   * How long an action that owns the body may go without a physics tick before it fails `RUNTIME_PHYSICS_STALLED` and
   * releases the body (ticks come 20 times a second whether the bot moves or waits). Unset: no watch.
   */
  readonly physicsStallMs?: number;
  /** How long a cancelled action may go on without a tick before it is given up on (default 5 s). */
  readonly cancelGraceMs?: number;
  /** False while the bot is a passenger: Mineflayer turns physics off for the ride, so no tick is owed. */
  readonly physicsExpected?: () => boolean;
  /**
   * Called once when an action fails `RUNTIME_PHYSICS_STALLED`, after its signal is aborted: the runtime records it and
   * turns physics back on where the bot is, so the stopped action can settle before the body is released.
   */
  readonly onPhysicsStall?: (action: string) => void;
  /**
   * Called once when a reflex claim runs into one of its limits (no physics tick, its ceiling, no progress), after its
   * signal is aborted. Default: `onPhysicsStall` for `physics_stalled`, nothing else. The runtime records the
   * incident and turns physics back on where the bot is.
   */
  readonly onBodyLimit?: (owner: string, limit: ReflexLimitKind) => void;
  /** The stall watch's clock (default monotonic); tests step it by hand. */
  readonly clock?: StallClock;
  /** Server time packets pace a held request's decision backstop. */
  readonly worldAge?: () => number | null;
  /** Counts the failures of movement actions against a bot that does not move; unset: no watch. */
  readonly pinned?: PinnedWatch;
  /** What a pinned bot's next movement action starts with; without it a pinned bot is only watched. */
  readonly pinnedEscape?: PinnedEscape;
  /** How this bot's routes ended: a movement action's failure counts toward `pinned` only when its route failed; unset: none does. */
  readonly routes?: RouteOutcomes;
  /** Test seam of the turns a resume takes while it waits for the body. */
  readonly turnYield?: TurnYieldOptions;
}
