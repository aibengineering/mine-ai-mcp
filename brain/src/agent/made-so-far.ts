// Tracks carried inventory changes and successful steps for one objective.
import type { BotSnapshot, ItemCount } from "../runtime-client.ts";
import { DONE_LABELS_KEPT, type Work } from "./work.ts";

export interface MadeSoFar {
  readonly gained: readonly ItemCount[];
  readonly used: readonly ItemCount[];
  readonly doneSteps: number;
  readonly doneLabels: readonly string[];
  readonly stepsTaken: number;
  readonly minutes: number;
}

/** Format the signed carried changes in their observed order. */
export function carriedChange(made: Pick<MadeSoFar, "gained" | "used">): string {
  const changes = [...made.gained.map(({ item, count }) => `+${count} ${item}`), ...made.used.map(({ item, count }) => `-${count} ${item}`)];
  return changes.join(", ") || "no change";
}

/** Describe the observed inventory change for a partially completed objective. */
export function madeText(made: MadeSoFar | null, doneSteps: number): string {
  const success = `${doneSteps} step${doneSteps === 1 ? "" : "s"} succeeded`;
  if (made === null) return `carried change unknown; ${success}`;
  return `carried ${carriedChange(made)} compared with the start; ${success}`;
}

/** Sum all carried stacks by item name. */
export function inventoryTotals(snapshot: BotSnapshot): Map<string, number> {
  const totals = new Map<string, number>();
  for (const { name, count } of snapshot.inventory) totals.set(name, (totals.get(name) ?? 0) + count);
  return totals;
}

/** Keep the newest known snapshot and establish the baseline only on the first observation. */
export function observe(work: Work, snapshot: BotSnapshot | null, now: number): void {
  if (snapshot === null) return;
  work.lastSnapshot = snapshot;
  work.start ??= { carried: inventoryTotals(snapshot), at: now };
}

/** Count every success while retaining a bounded set of distinct labels. */
export function noteDone(work: Work, label: string): void {
  work.doneSteps += 1;
  if (work.doneLabels.includes(label)) return;
  work.doneLabels.push(label);
  if (work.doneLabels.length > DONE_LABELS_KEPT) work.doneLabels.shift();
}

/** Compare carried totals with the baseline and report whole elapsed minutes. */
export function madeSoFar(work: Work, now: number): MadeSoFar | null {
  if (work.start === null || work.lastSnapshot === null) return null;
  const current = inventoryTotals(work.lastSnapshot);
  const gained: ItemCount[] = [], used: ItemCount[] = [];
  for (const item of new Set([...work.start.carried.keys(), ...current.keys()])) {
    const change = (current.get(item) ?? 0) - (work.start.carried.get(item) ?? 0);
    if (change > 0) gained.push({ item, count: change });
    else if (change < 0) used.push({ item, count: -change });
  }
  const order = (a: ItemCount, b: ItemCount) => b.count - a.count || a.item.localeCompare(b.item);
  gained.sort(order); used.sort(order);
  return { gained, used, doneSteps: work.doneSteps, doneLabels: [...work.doneLabels], stepsTaken: work.taken, minutes: Math.floor((now - work.start.at) / 60_000) };
}
