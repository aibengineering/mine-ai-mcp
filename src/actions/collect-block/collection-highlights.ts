// Show the viewer what a collection is working on: its candidate blocks and the drops it pursues.
import { getAmbientHighlighterContext, type HighlightFrame } from "@aibengineering/minecraft-block-highlighter";
import type { MineTarget } from "../../navigation/processes/mining/mine-process.js";
import { HIGHLIGHT_COLOURS } from "./contract.js";

/** Target highlights are live state, retained until replaced or `signal` aborts. The viewer reads them lazily: no polling viewer means no display work. */
export function showTargets(pursued: () => readonly MineTarget[], signal: AbortSignal): void {
  let shown: readonly MineTarget[] | undefined;
  let frame: HighlightFrame = { label: "", blocks: [], entities: [] };
  getAmbientHighlighterContext()?.highlighter?.followHighlights(() => {
    if (shown !== pursued()) {
      shown = pursued();
      frame = targetHighlights(shown);
    }
    return frame;
  }, signal);
}

/** Blocks are work sites; live drops are entities whose bounds the viewer follows. */
function targetHighlights(targets: readonly MineTarget[]): HighlightFrame {
  const frame: HighlightFrame = { label: "", blocks: [], entities: [] };
  for (const target of targets) {
    if (target.kind === "drop") {
      frame.entities.push({ entityId: target.entityId, colour: HIGHLIGHT_COLOURS.accepted });
    } else if (target.kind !== "anticipated_drop" && target.kind !== "settling_drop") {
      frame.blocks.push({ ...target.position, colour: HIGHLIGHT_COLOURS.candidate });
    }
  }
  if (frame.entities.length > 0) frame.label = `Collecting: ${frame.entities.length} dropped item targets`;
  else if (frame.blocks.length > 0) frame.label = `Mining: ${frame.blocks.length} work targets`;
  return frame;
}
