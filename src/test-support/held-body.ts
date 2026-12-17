import type { EffectHandle } from "../navigation/bot.js";
import type { PlannedOperation, PlannedStep } from "../navigation/movements/movement.js";
import type { MemoryWorld } from "../navigation/world/memory-world.js";
import { FakeNavigationBot, flatWorld, observation } from "./navigation.js";

/** The ceiling a held body stands under: a big dripleaf's flat leaf over the start cell. */
export const LEAF = { x: 0, y: 64, z: 0 };
/** A slab from 0.6875 to 0.9375: above a crouch, below a stand. */
export const LEAF_SHAPE = [{ minX: 0, minY: 0.6875, minZ: 0, maxX: 1, maxY: 0.9375, maxZ: 1 }];

/**
 * How every break effect is answered: `confirm` shows the cell as air (when `deliver` runs it, at once by default),
 * `refuse` fails the effect, and `unconfirmed` accepts it while the cell stays as it was (the confirmation deadline
 * then expires).
 */
export type BreakAnswer = "confirm" | "refuse" | "unconfirmed";

/** A body under the leaf cannot move until the leaf is gone; its effects are accepted at once. */
export class HeldBot extends FakeNavigationBot {
  readonly breaks: PlannedOperation[] = [];
  constructor(
    private readonly world: MemoryWorld,
    private readonly answer: BreakAnswer = "confirm",
    private readonly deliver: (show: () => void) => void = (show) => show(),
  ) {
    super();
    this.current = observation(0, 63, 0);
  }
  #held() {
    const leaf = this.world.blockAt(LEAF.x, LEAF.y, LEAF.z);
    return leaf.kind === "loaded" && leaf.collisionShapes.length > 0;
  }
  override async prepareMovement(step: PlannedStep) {
    if (this.#held()) return { kind: "failed", observation: "the body did not move" } as const;
    this.arrive(step.to);
    return { kind: "completed", arrival: step.to } as const;
  }
  override startEffect(operation: Exclude<PlannedOperation, { kind: "move" }>): EffectHandle {
    this.breaks.push(operation);
    if (this.answer === "refuse")
      return { issued: true, completion: Promise.resolve({ kind: "failed", observation: "the server refused the dig" }), cancel: () => undefined };
    if (operation.kind === "break" && this.answer === "confirm")
      this.deliver(() => {
        this.world.load(operation.position, { stateId: 0 });
        // The live bot reads the world's revision; this fake's observation carries its own.
        this.current = { ...this.current, worldRevision: this.current.worldRevision + 1 };
      });
    return { issued: true, completion: Promise.resolve({ kind: "accepted" }), cancel: () => undefined };
  }
}

/** Flat ground with the leaf over the start cell: the body is held until the leaf is broken. */
export function heldWorld(safeToBreak = true) {
  const world = flatWorld();
  world.load(LEAF, { stateId: 7, collisionShapes: LEAF_SHAPE, traits: { empty: false, safeToBreak } });
  return world;
}
