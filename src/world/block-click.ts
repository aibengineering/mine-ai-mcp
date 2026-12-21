// The click of an empty hand on a block's face, sent in the turn it is called.
import type { Bot } from "mineflayer";
import type { Vec3 } from "vec3";
import type { WorldBlock } from "./placement.js";

/** Mineflayer owns the prediction sequence shared by all use-on-block packets. */
const { nextInteractionSequence } = require("mineflayer/lib/interaction_sequence.js") as {
  nextInteractionSequence(bot: object): number | undefined;
};

/**
 * Click `face` of `block` with nothing in hand, at its middle: `block_place`, `onSent`, then the arm's swing, with no
 * await between (a cancel can send nothing after the check that came before). The empty-hand shapes mirror
 * `activateBlock` without its awaited look (`inventory.js:215-254`).
 */
export function clickBlockNow(bot: Bot, block: WorldBlock, face: Vec3, onSent?: () => void): void {
  const direction = face.y < 0 ? 0 : face.y > 0 ? 1 : face.z < 0 ? 2 : face.z > 0 ? 3 : face.x < 0 ? 4 : 5;
  const packet = { location: block.position, direction, cursorX: 0.5, cursorY: 0.5, cursorZ: 0.5 };
  if (bot.supportFeature("blockPlaceHasHeldItem")) {
    bot._client.write("block_place", { ...packet, heldItem: { blockId: -1 }, cursorX: 8, cursorY: 8, cursorZ: 8 });
  } else if (bot.supportFeature("blockPlaceHasHandAndIntCursor")) {
    bot._client.write("block_place", { ...packet, hand: 0, cursorX: 8, cursorY: 8, cursorZ: 8 });
  } else if (bot.supportFeature("blockPlaceHasHandAndFloatCursor")) {
    bot._client.write("block_place", { ...packet, hand: 0 });
  } else if (bot.supportFeature("blockPlaceHasInsideBlock")) {
    bot._client.write("block_place", { ...packet, hand: 0, insideBlock: false, sequence: nextInteractionSequence(bot), worldBorderHit: false });
  }
  onSent?.();
  bot.swingArm("right");
}
