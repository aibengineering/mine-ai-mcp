/**
 * The boundary between shared test infrastructure and replaceable test logic.
 * Drivers receive scenario data and recorded action calls so they can express
 * a test without managing the bot, runtime, cancellation or recording themselves.
 */
import type { ClientCompletion, ScenarioDefinition } from "mine-labs/client";
import type { Bot } from "mineflayer";
import type { ActionOutput, ActionResult } from "@aibengineering/mine-ai-mcp";
import type { ArenaFrame } from "./arena/frame.ts";
import type { SurvivalReceipt } from "../../src/survival/evidence/contract.ts";
import type { NavigationEvent } from "../../src/navigation/telemetry/index.ts";

/** Action evidence, independent of the test's expectation. */
export interface ScenarioCall extends ActionOutput<string, ActionResult> {
  readonly summary: string;
  readonly requestId?: number;
}

export interface ScenarioContext {
  /** The name this client plays under, so one driver can give each declared player its own part. */
  readonly username?: string;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
  readonly onSurvivalReceipt?: (observer: (receipt: SurvivalReceipt) => void) => () => void;
  readonly onNavigationEvent?: (observer: (event: NavigationEvent, owner?: { requestId: number | null; current: string | null }) => void) => () => void;
  readonly scenario: ScenarioDefinition;
  /**
   * The lane this client runs in (`MINE_AI_ARENA`; the zero offset on a plain `mine-labs run`). A scenario's YAML `params`
   * hold arena-local coordinates: a driver reads them through `tests/minecraft/arena/params.ts` and passes action inputs
   * from params through `arenaActionInput`, so every coordinate it sends or compares is a world coordinate.
   */
  readonly arena: ArenaFrame;
  /** The bot, for reading state only (vehicle, position, inventory); every action goes through `call`. */
  readonly bot: Bot;
  /** Server-confirmed productive evidence resets the trial's still watchdog. */
  progress(reason: string): void;
  /** Let a fixture settle after the trial starts, before taking action. */
  waitForTicks(ticks: number): Promise<void>;
  /**
   * Stop and restart the bot's client physics, as a ride or an unloaded chunk does: no physics tick is emitted
   * while paused, so `waitForTicks` never ends. A driver that pauses uses wall-clock delays.
   */
  readonly physics: { pause(): void; resume(): void };
  /**
   * The bot's own copy of the world, for a scenario that makes it disagree with the server (ghost air): a write here changes
   * only what the client believes, the server keeps its block.
   */
  readonly client: {
    setCell(cell: readonly [number, number, number], stateId: number): Promise<void>;
    body(): { readonly x: number; readonly y: number; readonly z: number; readonly onGround: boolean };
    /** Container windows the server opened for the bot since the trial started. */
    windowsOpened(): number;
  };
  /**
   * Run a registered action; the host owns cancellation, recording and cleanup. `options.signal` cancels this request
   * alone, as an MCP client's cancel does: a reflex holding the body is left to finish (`cancel_foreground_action`
   * cancels whatever holds the body, the reflex too).
   * An unexpected connection end rejects before invoking the runtime or delivering its recorded response, so a driver
   * never parses a disconnect as action-owned evidence. Ordinary refusals and request cancellations still return.
   */
  call(action: string, input: Record<string, unknown>, options?: { readonly signal?: AbortSignal }): Promise<ScenarioCall>;
}

export type ScenarioRun = (context: ScenarioContext) => Promise<ClientCompletion>;
