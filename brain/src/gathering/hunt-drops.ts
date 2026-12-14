// Hunts one source per item and tells the model where the alternatives can be met and fought.
import { describePlaces, exploredLead } from "#src/world/sighting-words.js";
import { listBiomes } from "#src/world/spawn-biome-words.js";
import { errorCode, type MobSource } from "../runtime-client.ts";
import { act } from "./gather-action.ts";
import type { MobWhereabouts } from "./mob-source.ts";
import type { GatherContext, GatherResult } from "./gather-materials.ts";
import { huntSources, type Knowledge } from "./how-to-get.ts";

/** Hunts each item from its mob (`collect_mob_drop`: it finds, fights and picks up), one after the other. */
export async function huntAll(context: GatherContext, hunts: ReadonlyMap<string, { readonly mob: string; readonly count: number }>, purpose: string, knowledge: Knowledge): Promise<GatherResult> {
  const done: string[] = [];
  // No hostile mob spawns on a peaceful server (run 12: rotten_flesh and bone hunts ended in HUNT_TARGET_NOT_LOADED): refuse before walking.
  const hostile = [...hunts].find(([item]) => knowledge.mob.get(item)?.hostile === true);
  if (hostile !== undefined && (await context.runtime.status()).difficulty === "peaceful") {
    return { status: "failed", detail: `no ${hostile[1].mob} spawns on this peaceful server: ${hostile[0]} cannot be hunted here` };
  }
  for (const [item, { mob, count }] of hunts) {
    if (context.signal.aborted) return { status: "stopped" };
    const previous = knowledge.huntFailed.get(item);
    if (previous !== undefined) return previous;
    const failure = await huntOnce(context, item, mob, count, purpose);
    if (failure !== null) {
      if (failure.status === "failed" && isHuntSourceFailure(failure.detail)) knowledge.huntFailed.set(item, failure);
      return failure;
    }
    const source = (await huntSources(context.runtime, item)).find((source) => source.mob === mob);
    if (context.signal.aborted) return { status: "stopped" };
    if (source !== undefined) knowledge.mob.set(item, source);
    done.push(`got ${count} ${item} from ${mob}`);
  }
  return { status: "done", detail: done.join(", ") };
}

/** Hunts only the chosen mob, preserving unrelated failures without another world read. */
async function huntOnce(context: GatherContext, item: string, mob: string, count: number, purpose: string): Promise<GatherResult | null> {
  context.progress?.(`hunting ${mob} for ${count} ${item}, for ${purpose}`);
  const failure = await act(context, "collect_mob_drop", { mob_name: mob, drop_name: item, count }, `Hunt ${mob} for ${count} ${item}, for ${purpose}.`);
  return failure?.status === "failed" ? await assessHuntFailure(context, item, mob, failure) : failure;
}

/** Source refusals can be answered by the model choosing another mob or exploring. */
export function isHuntSourceFailure(detail: string): boolean {
  const code = errorCode(detail);
  return code === "HUNT_TARGET_NOT_LOADED" || code === "HUNT_NO_SHIELD" || code === "HUNT_OUTMATCHED"
    || code === "HUNT_DROP_NOT_GIVEN" || code === "HUNT_APPROACH_STOPPED";
}

/** Re-reads alternatives after a source refusal, allowing cancellation during the read. */
export async function assessHuntFailure(context: Pick<GatherContext, "runtime" | "signal">, item: string, mob: string, failure: Extract<GatherResult, { status: "failed" }>): Promise<GatherResult> {
  if (!isHuntSourceFailure(failure.detail)) return failure;
  const assessment = await context.runtime.mobSources([item]).catch(() => null);
  if (context.signal.aborted) return { status: "stopped" };
  if (assessment === null) return failure;
  const sources = assessment[item] ?? [];
  const hunted = sources.find((source) => source.mob === mob);
  const places = hunted === undefined ? "" : describeHuntedPlaces(hunted);
  const others = describeSources(sources, mob);
  return { ...failure, detail: `${failure.detail} (${places === "" ? "" : `${mob}: ${places}; `}hunted ${mob} for ${item}; ${others === "" ? "no other mob drops it" : `other sources: ${others}`})` };
}

/** The hunted mob's places while none is loaded: its spawn biomes or dimensions when listed (the nearest explored biome first, then the kept sightings), else its kept sightings alone. */
function describeHuntedPlaces(source: MobSource): string {
  if ((source.loaded ?? 0) > 0) return "";
  const spawnsKnown = (source.biomes?.length ?? 0) > 0 || (source.elsewhere?.length ?? 0) > 0;
  return spawnsKnown ? describeWhereabouts(source) : describeLastSeen(source);
}

/** Each alternative in the runtime's order, with its current whereabouts and species margin. */
export function describeSources(sources: readonly MobSource[], except: string): string {
  return sources.filter((source) => source.mob !== except).map((source) => `${source.mob}: ${describeWhereabouts(source)}${describeFight(source)}${source.hostile ? ", hostile" : ""}`).join("; ");
}

/** Where the bot can meet this source, distinguishing absent spawn data from absent spawners. The nearest explored biome leads. */
export function describeWhereabouts(source: MobWhereabouts): string {
  if ((source.loaded ?? 0) > 0) return `${source.loaded} loaded`;
  const sighting = describeLastSeen(source);
  const prefix = sighting === "" ? "" : `${sighting}, `;
  if (source.biomes !== undefined && source.biomes.length > 0) {
    const explored = source.explored;
    const lead = explored == null ? "" : exploredLead(explored);
    return `${lead}${prefix}none loaded, spawns in ${listBiomes(source.biomes)}${explored == null ? ", none explored" : ""}`;
  }
  if (source.elsewhere !== undefined && source.elsewhere.length > 0) return `${prefix}none loaded, spawns only in ${source.elsewhere.join(", ")}`;
  return `${prefix}${source.spawnData === true ? "none loaded, no biome spawner lists it: it may spawn only in structures" : "none loaded, no spawn data for this version"}`;
}

/** The kept places are useful only while this species is absent from the loaded world; worded as the runtime words them. */
export function describeLastSeen(source: MobWhereabouts): string {
  return (source.loaded ?? 0) > 0 ? "" : describePlaces(source.mob, source.sightings ?? []);
}

/** Species estimates are advisory; a live target is still judged by the runtime gate. */
function describeFight(source: MobSource): string {
  if (source.fight === undefined) return source.hostile ? ", melee margin not priced" : "";
  const { margin, fightMargin } = source.fight;
  return margin === null ? ", margin unknown" : `, margin ${margin.toFixed(2)} (fight_margin ${fightMargin})`;
}
