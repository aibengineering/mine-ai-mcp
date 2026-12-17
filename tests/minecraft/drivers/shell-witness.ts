// The hide's shell round the body, confirmed on the server: shared by the combat drivers that hold a cover hide.
import { acknowledgedCommand, type ClockContext } from "./server-commands.ts";
import { shelterFeet } from "../../../src/survival/responses/shelter-cells.ts";
import { protectionShell } from "../../../src/survival/positioning/combat/planner.ts";

/** The shell round the body, confirmed by the server: every cell of it holds a block (the client's own view is no witness). */
export async function shellHoldsOnServer(context: ClockContext): Promise<boolean> {
  const feet = shelterFeet(context.bot);
  const cells = protectionShell(feet, [feet]).map(cell => `unless block ${cell.x} ${cell.y} ${cell.z} #minecraft:air`);
  return acknowledgedCommand(context, [], ["if entity @s", ...cells].join(" "));
}
