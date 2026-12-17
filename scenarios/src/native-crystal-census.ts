/** Observe the native crystal entities and their complete cage volumes at the consuming boundary. */
import type { Bot } from "mineflayer";
import { waitForServerPaced } from "../../src/world/server-paced.ts";

export interface NativeCrystalTarget {
  readonly entity: Bot["entity"];
  readonly caged: boolean;
}

/** Unknown cells cannot establish either an open tower or a completely observed cage. */
export function readCrystalCage(bot: Bot, entity: Bot["entity"]): boolean | null {
  let caged = false;
  const center = entity.position.floored();
  for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = -1; y <= 3; y++) {
    const block = bot.blockAt(center.offset(x, y, z));
    if (!block) return null;
    caged ||= block.name === "iron_bars";
  }
  return caged;
}

/** Count first, then classify the same current objects without crossing an asynchronous boundary. */
function observeNativeCrystals(bot: Bot): { targets: readonly NativeCrystalTarget[] | null; detail: string } {
  const crystals = Object.values(bot.entities).filter(entity => entity.isValid && entity.name === "end_crystal");
  if (crystals.length !== 10) return { targets: null, detail: `Expected ten observed crystals, found ${crystals.length}` };
  const targets: NativeCrystalTarget[] = [];
  for (const entity of crystals) {
    const caged = readCrystalCage(bot, entity);
    if (caged === null) return { targets: null, detail: `Crystal cage area is not loaded: ${entity.id} at ${JSON.stringify(entity.position)}` };
    targets.push({ entity, caged });
  }
  return { targets, detail: "complete" };
}

/** Return one complete synchronous census, or unknown while count or cage coverage is incomplete. */
export function readNativeCrystalCensus(bot: Bot): readonly NativeCrystalTarget[] | null {
  return observeNativeCrystals(bot).targets;
}

/** Reuse the initial 400-tick observation budget, with shared clock backstops and temporary life observation. */
export async function awaitNativeCrystalCensus(bot: Bot, signal?: AbortSignal): Promise<readonly NativeCrystalTarget[]> {
  signal?.throwIfAborted();
  const dimension = bot.game.dimension;
  let died = false, left = false;
  const death = () => { died = true; };
  const game = () => { left ||= bot.game.dimension !== dimension; };
  bot.on("death", death);
  bot.on("game", game);
  let observation: ReturnType<typeof observeNativeCrystals> = { targets: null, detail: "not yet observed" };
  try {
    const end = await waitForServerPaced(bot, 400, { signal, until: () => {
      if (died || bot.health <= 0) throw new Error("Player died while awaiting native crystal census; stop this trial");
      if (left || bot.game.dimension !== dimension) throw new Error("Player left the dimension while awaiting native crystal census; stop this trial");
      observation = observeNativeCrystals(bot);
      return observation.targets !== null;
    } });
    if (observation.targets === null) throw new Error(`Native crystal census was not ready (${end}): ${observation.detail}; inspect the current entities and cage coverage before retrying`);
    return observation.targets;
  } finally {
    bot.off("death", death);
    bot.off("game", game);
  }
}
