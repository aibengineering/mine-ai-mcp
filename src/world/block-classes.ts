/**
 * Blocks measured to spawn a falling_block entity when unsupported, whether they land or break. The 1.21.4 server
 * answer is measured; using it for older versions is an extrapolation (unverified). The version-free union keeps
 * cached block observations stable (spec D1 and D2 of 2026-11-28-block-classes-from-game-data).
 */
import classes_1_21_4 from "./data/block-classes/1.21.4.json" with { type: "json" };

const SHIPPED = [classes_1_21_4];
const falling = new Set(SHIPPED.flatMap((data) => data.falling));

/** Whether a block is in any shipped measured falling class. */
export function isFallingBlock(name: string): boolean {
  return falling.has(name);
}
