/** The Mineflayer surface the navigation actuator reads and controls. */
import type { CellResync } from "../bot.js";
import type { holdWaterPosition } from "../steering/hold-water-position.js";
import type { BlockPosition, Position3 } from "../world/world.js";
import type { NavigationDig } from "./dig-observer.js";
import type { ServerChangeWatch } from "./server-block-changes.js";

export interface MineflayerBotSurface {
  readonly entity: {
    readonly position: Position3;
    readonly velocity?: { x: number; y: number; z: number };
    /** Set by Prismarine Physics after resolving this tick's horizontal movement. */
    readonly isCollidedHorizontally?: boolean;
    readonly onGround: boolean;
    readonly isInWater: boolean;
    /** Optional so existing fakes need no change; reported in failures when present. */
    readonly yaw?: number;
    readonly pitch?: number;
    /** Mineflayer types these as an array; both shapes are read with `Object.values`. */
    readonly effects?:
      | readonly { readonly id?: number; readonly amplifier?: number }[]
      | Readonly<Record<string, { readonly id?: number; readonly amplifier?: number } | undefined>>;
  };
  readonly game: { readonly dimension: string };
  readonly inventory: { items(): readonly { readonly type: number; readonly count: number }[] };
  readonly entities: Readonly<
    Record<
      string,
      { readonly id: number; readonly position: Position3; readonly width: number; readonly height: number }
    >
  >;
  /** Undefined until the bot has spawned. */
  readonly food?: number;
  /** The world age the client last heard, null before the first time packet. Optional so fakes need no change. */
  worldAge?(): number | null;
  setControlState(control: "forward" | "back" | "left" | "right" | "jump" | "sprint" | "sneak", state: boolean): void;
  /** Holds a water stance counted on the connected bot itself, the bot `runtime.steering` asks (review 2026-10-19 #2). */
  holdWaterStance(
    signal: AbortSignal | undefined,
    setControl: NonNullable<Parameters<typeof holdWaterPosition>[2]>,
    stance?: BlockPosition,
  ): () => void;
  /** Wait, bounded, for a body held over `stance`'s solid floor to land on it; see `landOnStanceFloor`. Optional so fakes need no change. */
  landOnStanceFloor?(stance: BlockPosition, signal: AbortSignal): Promise<boolean>;
  getControlState?(control: "jump" | "sneak"): boolean;
  waitForTicks(ticks: number, signal?: AbortSignal): Promise<void>; // the signal ends the wait when physics stopped: `waitForTicksOrCancel`
  lookAt(position: Position3, force?: boolean): Promise<void>;
  equip(item: { readonly type: number }, destination: "hand"): Promise<void>;
  /**
   * Puts a held tool (an item that wears out) away before a dig no tool speeds up: a pickaxe on dirt digs at hand
   * speed and still loses durability. Optional so fakes need no change.
   */
  putAwayHeldTool?(): Promise<void>;
  /** Registry name of an item type, for failures about an item no longer carried. Optional so fakes need no change. */
  itemName?(type: number): string | null;
  blockAt(position: Position3): unknown;
  /**
   * `forceLook: "ignore"` suppresses Mineflayer's own aim so the caller can own
   * the rotation using the observed aim point.
   */
  dig(block: unknown, forceLook?: boolean | "ignore"): Promise<void>;
  /**
   * The point to aim at within dig reach, or null when the block is occluded.
   * Required so a planned dig cannot silently skip live visibility checking.
   */
  visibleDigAim(position: Position3): Position3 | null;
  /** Absolute rotation in radians. Optional; falls back to `lookAt` when absent. */
  look?(yaw: number, pitch: number, force?: boolean): Promise<void>;
  bucketDrop?(target: BlockPosition, signal: AbortSignal): Promise<boolean>;
  stopDigging(): void;
  /** The longest the body can take to dig the block at `position` with the item type `toolType`; see `longestBreakDurationMs`. Optional so fakes need no change. */
  longestBreakDurationMs?(position: Position3, toolType: number | null): number | null;
  /** Place against a face. The port has already aimed; the surface must not re-aim. */
  placementObstacle(position: Position3): string | null;
  placeBlock(support: unknown, face: Position3): Promise<void>;
  activateBlock(block: unknown): Promise<void>;
  /** Ask the server to send `cell` again; see `cell-resync.ts`. Optional so fakes need no change. */
  requestCellResync?(cell: Position3, signal: AbortSignal): Promise<CellResync>;
  /** Listen for the server's own packet about `cell`: a break is done when the server says so, not when the dig timer ends. Optional so fakes need no change (their dig is the answer). */
  watchServerChange?(cell: Position3): ServerChangeWatch;
  combatResourceReceipt?(): void;
  /** Tell the observers of this bot's digs (`dig-observer.ts`) that a break effect dug a block. Optional so fakes need no change. */
  reportDig?(dig: NavigationDig): void;
  on(event: "physicsTick", listener: () => void): void;
  off(event: "physicsTick", listener: () => void): void;
  /** Observe a velocity packet for this player after Mineflayer applies it. */
  onSelfVelocity?(listener: () => void): () => void;
}
