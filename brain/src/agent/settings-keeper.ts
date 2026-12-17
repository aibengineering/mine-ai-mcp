// Applies between-step runtime settings and returns the facts read after successful policy edits.
import type { Persona } from "../persona.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";
import type { StanceKeeper } from "./stance-keeper.ts";

/** Each successful policy edit retires its revision; later edits and model inputs need a fresh read. */
export async function keepAgentSettings(snapshot: BotSnapshot, host: {
  readonly runtime: BotRuntime;
  readonly persona: Persona;
  readonly keeper?: StanceKeeper;
  readonly log: (line: string) => void;
}): Promise<BotSnapshot> {
  const { runtime, persona, keeper, log } = host;
  // The incoming revision is read under the stance in force before the dig edit below moves it on.
  keeper?.view(snapshot);
  const wanted = persona.settings.digStraightDown;
  if (snapshot.policy !== null && snapshot.policy.digStraightDown !== wanted) {
    const applied = await runtime.setDigStraightDown(wanted, snapshot.policy.revision).catch(() => false);
    log(`${wanted ? "may" : "never"} dig straight down: ${applied ? "set" : "not set yet"}`);
    if (applied) snapshot = await runtime.status();
  }
  if (!keeper) return snapshot;
  if (await keeper.keep(snapshot) === "sent") snapshot = await runtime.status();
  return { ...snapshot, combatStance: keeper.view(snapshot) };
}
