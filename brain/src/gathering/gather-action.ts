// Runs one body action for a gathering and reads what its result reports (a tool that broke, blocks broken).
import { z } from "zod";
import { collectBlockResultSchema } from "#src/actions/collect-block/contract.ts";
import type { ActOutcome } from "../body.ts";
import { MAX_TOOL_LOSSES } from "../building/tool-loss.ts";
import { consumedBy, FULL_INVENTORY } from "../inventory-room.ts";
import { NO_KEEP, walkKeepInput, walkRelaxing, type WalkKeep } from "../walk-keep.ts";
import type { GatherContext, GatherResult } from "./gather-materials.ts";
import { errorCode } from "../runtime-client.ts";
import type { Knowledge } from "./how-to-get.ts";
import { carried } from "./stacks.ts";

/** Tool loss evidence from collect and navigation; older runtimes omitted what remains (2026-11-27). */
const toolLostSchema = z.object({ item: z.string(), class: z.string(), remaining: z.string().nullable().default(null) });
const collectedLossSchema = z.object({ collected: z.object({ toolLost: toolLostSchema }) });
const navigationLossSchema = z.object({ navigation: z.object({ toolsLost: z.array(toolLostSchema) }) });

/** Every tool tier lost during an action, from the runtime's structured collect and navigation evidence. */
export function lostTools(result: unknown): readonly { item: string; class: string; remaining: string | null }[] {
  const collected = collectedLossSchema.safeParse(result).data?.collected.toolLost;
  const navigation = navigationLossSchema.safeParse(result).data?.navigation.toolsLost ?? [];
  return [...(collected === undefined ? [] : [collected]), ...navigation];
}

/** The words a walking skill adds for one tool loss, including what was carried when the action settled. */
export function lostToolDetail(loss: ReturnType<typeof lostTools>[number]): string {
  return `${loss.item} broke on the way; ${loss.remaining === null ? `no ${loss.class}` : loss.remaining} remains`;
}

/** Stops a gathering once a tool class has been lost too often, including between a walk and its craft. */
export function wornOutTool(knowledge: Knowledge | undefined, remakes?: ReadonlyMap<string, number>): string | null {
  const worn = [...(knowledge?.losses ?? [])].find(([, count]) => count >= MAX_TOOL_LOSSES);
  return worn === undefined ? null : `the ${worn[0]} was lost ${worn[1]} times in this step${remakes === undefined ? "" : ` (remade ${remakes.get(worn[0]) ?? 0} times)`}`;
}

/** Learn only schema-valid seals, keeping a reflex interruption from spending the tool-backed retry. */
function recordSeal(knowledge: Knowledge | undefined, block: string, outcome: ActOutcome, retrying: boolean): string | undefined {
  if (knowledge === undefined || errorCode(outcome.error ?? "") === "HOSTILE_CONTACT") return undefined;
  const prior = knowledge.sealedBy.get(block);
  if (prior !== undefined && retrying) prior.retried = true;
  const seal = collectBlockResultSchema.safeParse(outcome.result).data?.sealed;
  if (seal == null) return undefined;
  if (seal.toolClass !== null && seal.tools.length > 0) {
    knowledge.sealedBy.set(block, { toolClass: seal.toolClass, tools: seal.tools, retried: prior?.retried ?? false });
  } else knowledge.sealedBy.delete(block);
  return block;
}

/**
 * What a failed collect carries when the receipt says it was refused for want of a carried tool: the flag, and the tools
 * that would open the seal. Nothing for a reflex interruption (as `recordSeal`).
 */
function toolRefusal(outcome: ActOutcome): { readonly toolRefused?: true; readonly sealTools?: readonly string[] } {
  if (errorCode(outcome.error ?? "") === "HOSTILE_CONTACT") return {};
  const seal = collectBlockResultSchema.safeParse(outcome.result).data?.sealed;
  if (seal?.toolRefused !== true) return {};
  return { toolRefused: true, ...(seal.tools.length > 0 && { sealTools: seal.tools }) };
}

/**
 * Runs one action; null when it succeeded. A tool the runtime says broke during it (`toolLost`, succeeded or not) is
 * added to `wear.lost` and counted in `wear.losses`; `observe` sees each outcome.
 */
export async function act(context: Pick<GatherContext, "runtime" | "body" | "signal" | "wear" | "toolRemakes" | "makeRoom" | "onCollectEvidence">, tool: "collect_block" | "collect_mob_drop" | "craft_item" | "smelt_item" | "navigate" | "use_bucket", input: Record<string, unknown>, rationale: string, wear?: Knowledge, observe?: (outcome: ActOutcome) => void): Promise<GatherResult | null> {
  if (context.signal.aborted) return { status: "stopped" };
  const knowledge = wear ?? context.wear;
  const worn = wornOutTool(knowledge, context.toolRemakes);
  if (worn !== null) return { status: "failed", detail: `${worn}: stopping here` };
  const seal = tool === "collect_block" ? knowledge?.sealedBy.get(String(input.block_name)) : undefined;
  const inventory = seal === undefined ? [] : (await context.runtime.status()).inventory;
  const retrying = seal !== undefined && seal.tools.some((item) => carried(inventory, item) > 0);
  let outcome = await context.body.act(tool, input, rationale, { signal: context.signal });
  if (tool === "collect_block") context.onCollectEvidence?.(outcome.result);
  for (const loss of lostTools(outcome.result)) {
    knowledge?.lost.add(loss.class);
    knowledge?.lostItems.set(loss.class, loss.item);
    knowledge?.losses.set(loss.class, (knowledge.losses.get(loss.class) ?? 0) + 1);
  }
  if (context.signal.aborted) return { status: "stopped" };
  const sealedBlock = tool === "collect_block" ? recordSeal(knowledge, String(input.block_name), outcome, retrying) : undefined;
  // A craft or a smelt with no room for its result or its workstation: room is made once, then it runs again (run 12).
  if (outcome.status !== "succeeded" && (tool === "craft_item" || tool === "smelt_item") && FULL_INVENTORY.test(outcome.error ?? "") && context.makeRoom !== undefined && (await context.makeRoom(await consumedBy(context.runtime, tool, input)))) {
    outcome = await context.body.act(tool, input, rationale, { signal: context.signal });
    if (context.signal.aborted) return { status: "stopped" };
  }
  observe?.(outcome);
  if (outcome.status === "succeeded") return null;
  return { status: "failed", detail: outcome.error ?? `${tool} ${outcome.status}`, ...(sealedBlock !== undefined && { sealedBlock }), ...(tool === "collect_block" && toolRefusal(outcome)) };
}

/**
 * A gathering's walk (to a seen block, to dry ground, home, to a station) with `input`: it carries `walkKeep` (`gatherMaterials`
 * adds the fetched items by name) as `keep_items` and `reserve_items`, and on no path is walked once more by the one retry rule
 * ({@link walkRelaxing}, `walkCounts`: the bag when the fetch began). Null when it arrived, else the failure or stop.
 */
export async function keptWalk(context: Parameters<typeof act>[0] & Pick<GatherContext, "walkKeep" | "walkCounts">, input: Record<string, unknown>, rationale: string): Promise<GatherResult | null> {
  const walk = (keep: WalkKeep) => act(context, "navigate", { ...input, ...walkKeepInput(keep) }, rationale);
  return walkRelaxing(context, context.walkKeep ?? NO_KEEP, context.walkCounts ?? [], walk, (result) => result?.status === "failed" && result.detail.startsWith("[NAVIGATION_STOPPED]"));
}

/** What a `collect_block` result reports (src/actions/collect-block/contract.ts `collected`), on success and on failure. */
const collectedSchema = z.object({ collected: z.object({ blocksBroken: z.number() }) });

/** The matching blocks a `collect_block` result reports broken; 0 when it reports none. */
export function blocksBroken(result: ActOutcome["result"]): number {
  return collectedSchema.safeParse(result).data?.collected.blocksBroken ?? 0;
}
