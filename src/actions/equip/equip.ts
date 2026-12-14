import { equipCheckpointSchema } from "../checkpoint-schemas.js";
import type { Bot } from "mineflayer";
import { isDeepStrictEqual } from "node:util";
import { defineAction, type ActionContext, type RequestExecution } from "../action.js";
import type { ObserveRequest } from "../../session/request.js";
import { raceSignal } from "../../utils/index.js";
import { familyIndexOf } from "../../world/item-families.js";
import { itemVariantKey } from "../../world/item-variant.js";
import { bestGear, gearCandidates, gearDataFor } from "../../world/gear-rank.js";
import {
  equipAnnotations,
  equipOutcomes,
  parseEquipRequest,
  EQUIP,
  EQUIP_DESCRIPTION,
  equipInputSchema,
  equipResultSchema,
  type EquipEvidence,
  type EquipmentDestination,
  type EquipmentSlots,
  type EquipRequest,
  type EquipRequestItem,
  type EquipResult,
} from "./contract.js";

function equippedItem(bot: Bot, destination: EquipmentDestination) {
  return destination === "hand" ? bot.heldItem : bot.inventory.slots[bot.getEquipmentDestSlot(destination)];
}

function slot(bot: Bot, destination: EquipmentDestination): string | null {
  return equippedItem(bot, destination)?.name ?? null;
}

/** Keep the variant without damage, which a reflex can add while using this copy (D5, 2026-11-27). */
function itemProperties(item: NonNullable<ReturnType<typeof equippedItem>>) {
  const nbt = structuredClone(item.nbt);
  if (nbt?.type === "compound") delete nbt.value.Damage;
  const components: unknown = Reflect.get(item, "components");
  const variant = {
    type: item.type, metadata: item.metadata, nbt,
    components: Array.isArray(components) ? components.filter((component) => component.type !== "damage") : [],
    removedComponents: Reflect.get(item, "removedComponents") as unknown,
  };
  return { name: item.name, durabilityUsed: item.durabilityUsed ?? null, variant: itemVariantKey(variant) };
}

/** A used copy still matches; a fresher replacement or a different variant does not. */
function sameCopy(item: ReturnType<typeof equippedItem> | undefined, kept: ReturnType<typeof itemProperties>): boolean {
  if (!item) return false;
  const current = itemProperties(item);
  return current.name === kept.name && current.variant === kept.variant
    && (current.durabilityUsed ?? 0) >= (kept.durabilityUsed ?? 0);
}

interface SelectedEquip {
  readonly properties: ReturnType<typeof itemProperties>;
  hotbarSlot?: number;
}

/**
 * Number-key swaps address slots without item merging. Prismarine Item.equal
 * currently ignores modern components, so its ordinary pickup clicks mistake
 * a fresh shield for the worn destination shield and leave the latter in place.
 * Remove this workaround when component-aware pickup clicks pass the native fixture.
 */
async function equipFromSlot(bot: Bot, sourceSlot: number, destination: EquipmentDestination, selected: SelectedEquip): Promise<void> {
  if (bot.currentWindow) throw new Error("Close the container before selecting a player inventory slot.");
  if (bot.inventory.selectedItem) throw new Error("The inventory cursor must be empty before equipping.");
  const destinationSlot = bot.getEquipmentDestSlot(destination);
  if (sourceSlot === destinationSlot) return;
  if (sourceSlot >= 36 && sourceSlot <= 44) {
    if (destination === "hand") bot.setQuickBarSlot(sourceSlot - 36);
    else await bot.clickWindow(destinationSlot, sourceSlot - 36, 2);
    return;
  }
  const hotbarButton = bot.quickBarSlot;
  if (destination === "hand") selected.hotbarSlot = 36 + hotbarButton;
  await bot.clickWindow(sourceSlot, hotbarButton, 2);
  if (destination === "hand") return;
  // Restore the temporary hand slot and preserve both failures if cleanup also fails.
  await using restoreHand = new AsyncDisposableStack();
  restoreHand.defer(() => bot.clickWindow(sourceSlot, hotbarButton, 2));
  await bot.clickWindow(destinationSlot, hotbarButton, 2);
}

/**
 * A swap from `sourceSlot` is done when the destination holds the selected item and the source slot no longer does:
 * an equal item worn before the request (the click never sent) leaves the selected one in its source slot.
 */
function isSwapDone(bot: Bot, sourceSlot: number, destination: EquipmentDestination, kept: ReturnType<typeof itemProperties>): boolean {
  const worn = equippedItem(bot, destination);
  return sameCopy(worn, kept) && !sourceStillSelected(bot, sourceSlot, kept);
}

/** Exact source properties distinguish an unsent swap from the more worn copy it would displace (2026-11-27). */
function sourceStillSelected(bot: Bot, sourceSlot: number, kept: ReturnType<typeof itemProperties>): boolean {
  const source = bot.inventory.slots[sourceSlot];
  return !!source && isDeepStrictEqual(itemProperties(source), kept);
}

/** Added wear confirms a swap only if the source stopped holding the originally selected copy. */
function isSelectedObserved(bot: Bot, sourceSlot: number, destination: EquipmentDestination, kept: ReturnType<typeof itemProperties>): boolean {
  const item = equippedItem(bot, destination);
  return sameCopy(item, kept)
    && (item!.durabilityUsed === kept.durabilityUsed || !sourceStillSelected(bot, sourceSlot, kept));
}

/** What every equipment slot holds right now, by item name. */
export function equipmentSlots(bot: Bot): EquipmentSlots {
  return {
    hand: bot.heldItem?.name ?? null,
    offHand: slot(bot, "off-hand"),
    head: slot(bot, "head"),
    torso: slot(bot, "torso"),
    legs: slot(bot, "legs"),
    feet: slot(bot, "feet"),
  };
}

type EquipEntry = EquipEvidence["equipped"][number];
type RequestedEquip = EquipRequestItem;

/** What an equip request keeps across the attempts a reflex splits it into. */
interface EquipProgress {
  /** Best mode resolves only when its first attempt starts. */
  requested?: readonly RequestedEquip[];
  /** Source-slot items a finished swap put in their destination, by request index: their source slot now holds another item. */
  readonly swapped: Map<number, EquipEntry>;
  /** A source-slot item's properties, kept before its swap so a swap cut short is recognised in the destination. */
  readonly selected: Map<number, SelectedEquip>;
  /** The entries of the attempt running (or last run), read by the progress observer. */
  attempt: EquipEntry[];
}

/** Resolve the best carried copies once, in wearing order, before any swap can move them. */
function resolveBest(bot: Bot, progress: EquipProgress): readonly RequestedEquip[] {
  const best = bestGear(bot, gearDataFor(bot.version), gearCandidates(bot));
  const destinations: readonly EquipmentDestination[] = ["head", "torso", "legs", "feet", "off-hand", "hand"];
  const requested: RequestedEquip[] = [];
  for (const destination of destinations) {
    const choice = best[destination];
    if (!choice.better || !choice.item) continue;
    progress.selected.set(requested.length, { properties: itemProperties(choice.item) });
    requested.push({ itemName: choice.item.name, destination });
  }
  return requested;
}

/** Prefer unchanged properties over another copy with more wear; a reflex may have worn the selected copy. */
function findSelectedSlot(bot: Bot, kept: ReturnType<typeof itemProperties>): number {
  const slots = bot.inventory.slots;
  const exact = slots.findIndex((_item, slot) => slot >= 5 && slot <= 45 && sourceStillSelected(bot, slot, kept));
  return exact !== -1 ? exact : slots.findIndex((item, slot) => slot >= 5 && slot <= 45 && sameCopy(item, kept));
}

/** Follow a best entry's copy wherever preceding swaps left it; completed entries stay in the report. */
async function equipBestCopy(
  bot: Bot, requested: RequestedEquip, index: number, progress: EquipProgress, signal: AbortSignal | undefined,
): Promise<EquipEntry> {
  const done = progress.swapped.get(index);
  if (done) return done;
  const kept = progress.selected.get(index)!.properties;
  const sourceSlot = findSelectedSlot(bot, kept);
  if (sourceSlot === -1) return { item: requested.itemName, destination: requested.destination, equipped: false,
    error: equipOutcomes.notCarried(requested.itemName) };
  try {
    return await equipRequested(bot, { ...requested, sourceSlot }, index, progress, signal);
  } catch (cause) {
    // A confirmed swap still counts if a reflex aborts before raceSignal returns (D5, 2026-11-27).
    if (signal?.aborted && isSelectedObserved(bot, sourceSlot, requested.destination, kept)) {
      progress.swapped.set(index, { item: requested.itemName, destination: requested.destination, sourceSlot,
        durabilityUsed: equippedItem(bot, requested.destination)!.durabilityUsed ?? null, equipped: true });
    }
    throw cause;
  }
}

/** Equip one requested item (or find it already done) and say how it went. */
async function equipRequested(
  bot: Bot,
  requested: RequestedEquip,
  index: number,
  progress: EquipProgress,
  signal: AbortSignal | undefined,
): Promise<EquipEntry> {
  const { itemName, destination, sourceSlot } = requested;
  const done = progress.swapped.get(index);
  const selected = progress.selected.get(index);
  const kept = selected?.properties;
  if (done && kept && sourceSlot !== undefined && isSwapDone(bot, sourceSlot, destination, kept)) return done;
  if (sourceSlot === undefined && slot(bot, destination) === itemName) return { item: itemName, destination, equipped: true };
  if (selected?.hotbarSlot !== undefined && kept && sourceSlot !== undefined
    && sameCopy(bot.inventory.slots[selected.hotbarSlot], kept) && !sourceStillSelected(bot, sourceSlot, kept)) {
    bot.setQuickBarSlot(selected.hotbarSlot - 36);
  }
  if (kept && sourceSlot !== undefined && isSwapDone(bot, sourceSlot, destination, kept)) {
    const entry = { item: itemName, destination, sourceSlot, durabilityUsed: equippedItem(bot, destination)!.durabilityUsed ?? null, equipped: true };
    progress.swapped.set(index, entry);
    return entry;
  }
  const item = sourceSlot === undefined
    ? bot.inventory.items().find((candidate) => candidate.name === itemName)
    : bot.inventory.slots[sourceSlot];
  if (sourceSlot !== undefined && (item?.name !== itemName || (kept && !sameCopy(item, kept)))) {
    return { item: itemName, destination, sourceSlot, equipped: false,
      error: equipOutcomes.sourceMismatch(kept ? `the selected ${itemName} copy` : itemName, sourceSlot, item?.name ?? null) };
  }
  if (!item) return { item: itemName, destination, equipped: false, error: equipOutcomes.notCarried(itemName) };
  const selectedProperties = itemProperties(item);
  const selectionProgress = selected ?? { properties: selectedProperties };
  const selection = sourceSlot === undefined ? {} : { sourceSlot, durabilityUsed: item.durabilityUsed ?? null };
  if (sourceSlot !== undefined) progress.selected.set(index, selectionProgress);
  try {
    // A swap's clicks go on in the background after a cancel, so its restore click still puts the hand slot back.
    await raceSignal(sourceSlot === undefined ? bot.equip(item, destination) : equipFromSlot(bot, sourceSlot, destination, selectionProgress), signal);
  } catch (cause) {
    signal?.throwIfAborted();
    return { item: itemName, destination, ...selection, equipped: false, error: equipOutcomes.rejected(itemName, cause) };
  }
  const held = equippedItem(bot, destination);
  if (!held || held.name !== itemName || (sourceSlot !== undefined && !isSelectedObserved(bot, sourceSlot, destination, selectionProgress.properties))) {
    return { item: itemName, destination, ...selection, equipped: false, error: equipOutcomes.notObserved(itemName, destination) };
  }
  const entry = { item: itemName, destination, ...selection, equipped: true };
  if (sourceSlot !== undefined) progress.swapped.set(index, entry);
  return entry;
}

/**
 * One request's executor: a source-slot swap that finished in an earlier attempt stays done (its source slot holds
 * another item now), and every other item is looked at again, so the attempt after a reflex does what is left.
 */
export function beginEquip(bot: Bot, request: EquipRequest, observe: ObserveRequest): RequestExecution<EquipResult> {
  const progress: EquipProgress = { swapped: new Map(), selected: new Map(), attempt: [],
    requested: "items" in request ? request.items : undefined };
  observe(() => ({
    baseline: null,
    checkpoint: { phase: "equipping", completed: progress.attempt.filter((entry) => entry.equipped).length,
      requested: progress.requested?.length ?? 0, equipment: { ...equipmentSlots(bot) } },
    completion: { kind: "current", observed: progress.requested !== undefined && progress.attempt.length === progress.requested.length && progress.attempt.every((entry) => entry.equipped),
      owes: "Every requested equipment operation confirmed in its destination slot." },
  }));
  return async (context) => {
    context.signal?.throwIfAborted();
    progress.requested ??= resolveBest(bot, progress);
    const equipped: EquipEntry[] = [];
    progress.attempt = equipped;
    for (const [index, requested] of progress.requested.entries()) {
      context.signal?.throwIfAborted();
      equipped.push(await ("best" in request ? equipBestCopy : equipRequested)(bot, requested, index, progress, context.signal));
    }
    const evidence: EquipEvidence = { equipped, equipment: equipmentSlots(bot) };
    const failed = equipped.filter((entry) => !entry.equipped).length;
    if (failed === 0) return { status: "succeeded", equip: evidence };
    return {
      status: failed === equipped.length ? "failed" : "partial",
      error: equipOutcomes.incomplete(failed, equipped.length),
      equip: evidence,
    };
  };
}

/** Equip each requested item in turn and report what every slot holds afterwards. */
export function equip(bot: Bot, request: EquipRequest, context: ActionContext): Promise<EquipResult> {
  return beginEquip(bot, request, context.observeProgress ?? (() => {}))(context);
}

export function formatEquipResult(result: EquipResult): string {
  const { equip } = result;
  const lines = equip.equipped.map((entry) =>
    entry.equipped
      ? `- Equipped **${entry.item}** in ${entry.destination}${entry.sourceSlot === undefined ? "" : ` from slot ${entry.sourceSlot}${entry.durabilityUsed == null ? "" : ` (${entry.durabilityUsed} durability used)`}`}.`
      : `- Could not equip **${entry.item}** in ${entry.destination}: ${entry.error ?? "unknown"}`,
  );
  if (equip.equipped.length === 0) lines.push("Nothing better is carried.");
  const slots = equip.equipment;
  lines.push(
    "",
    `Now holding \`${slots.hand ?? "nothing"}\`; off-hand \`${slots.offHand ?? "nothing"}\`; wearing head \`${slots.head ?? "-"}\`, torso \`${slots.torso ?? "-"}\`, legs \`${slots.legs ?? "-"}\`, feet \`${slots.feet ?? "-"}\`.`,
  );
  if (result.status !== "succeeded") lines.push("", `**Observed stop:** ${result.error}`);
  return lines.join("\n");
}

export function createEquipAction(bot: Bot) {
  return defineAction({
    checkpointSchema: equipCheckpointSchema,
    name: EQUIP,
    description: EQUIP_DESCRIPTION,
    inputSchema: equipInputSchema,
    resultSchema: equipResultSchema,
    formatResult: formatEquipResult,
    execution: { kind: "resumable_task" },
    annotations: equipAnnotations,
    parse: (input) => parseEquipRequest(input, familyIndexOf(bot)),
    begin: (request, _lifetime, observe) => beginEquip(bot, request, observe),
  });
}
