// Whose word may make a character let go of what it has, and the check of an ordered step against it (specs
// 2026-11-18-destructive-order-checks A, 2026-11-29-destructive-orders-rest A).
import { dropEntries, type Step } from "./actions.ts";
import { STRUCTURE_WORDS, type StructureId } from "./building/structures.ts";
import { carried, type Stacks } from "./gathering/stacks.ts";
import type { Objective } from "./mind.ts";
import { UNTRUSTED_WINDOW_MAX_MINUTES, type Persona } from "./persona.ts";
import type { ProtectedArea } from "./runtime-regions.ts";

/** The code a step's failure starts with when an untrusted speaker's order would have it let go of too much. */
export const NOT_TRUSTED = "[NOT_TRUSTED]";

/** In a trusted list: everybody is trusted, no step is checked (today's behaviour). */
const EVERYBODY = "*";
const MINUTE_MS = 60_000;
/** `share × count` is floored: 0.29 × 100 is 28.999… in floating point, and must give 29. */
const FLOOR_SLACK = 1e-9;

const lowerCased = (names: readonly string[]): ReadonlySet<string> => new Set(names.map((name) => name.toLowerCase()));

/**
 * The names the persona trusts: its explicit `settings.safety.trusted` as written, else its authority without `*` and
 * without the other bots (a bot relaying a stranger's words must not carry trust by default), compared without case.
 */
export function trustedNames(persona: Persona, otherAgents: readonly string[]): readonly string[] {
  const explicit = persona.settings.safety.trusted;
  if (explicit !== undefined) return explicit;
  const bots = lowerCased(otherAgents);
  return persona.authority.filter((name) => name !== EVERYBODY && !bots.has(name.toLowerCase()));
}

/** The names trusted now: a list derived at start (`withStartTrust`) also loses the bots that joined the world since. */
function trustedNow(persona: Persona, otherAgents: readonly string[], derived: boolean): readonly string[] {
  const names = trustedNames(persona, otherAgents);
  if (!derived) return names;
  const bots = lowerCased(otherAgents);
  return names.filter((name) => !bots.has(name.toLowerCase()));
}

/** Whether `name`'s word may make the character let go of what it has: `*` trusts everybody; names compare without case. */
export function isTrusted(persona: Persona, otherAgents: readonly string[], name: string, derived: boolean): boolean {
  const names = trustedNow(persona, otherAgents, derived);
  return names.includes(EVERYBODY) || lowerCased(names).has(name.toLowerCase());
}

/**
 * The persona as the brain runs it: a file without `trusted` gets the list resolved now (`derived: true`, so the guard
 * keeps dropping bots that start later); an explicit list is kept, the same persona returned. The input is never changed.
 */
export function withStartTrust(persona: Persona, otherAgents: readonly string[]): { readonly persona: Persona; readonly derived: boolean } {
  if (persona.settings.safety.trusted !== undefined) return { persona, derived: false };
  const safety = { ...persona.settings.safety, trusted: [...trustedNames(persona, otherAgents)] };
  return { persona: { ...persona, settings: { ...persona.settings, safety } }, derived: true };
}

/** Items let go to one untrusted requester, kept on the monotonic clock: an in-memory budget, never written or shown. */
export class LetGoTally {
  private readonly entries = new Map<string, { readonly count: number; readonly at: number }[]>();

  /** Counts `count` of `item` let go at `requester`'s word at `now`; entries older than the longest window are forgotten. */
  record(requester: string, item: string, count: number, now: number): void {
    if (count <= 0) return;
    const key = tallyKey(requester, item);
    const kept = (this.entries.get(key) ?? []).filter((entry) => now - entry.at <= UNTRUSTED_WINDOW_MAX_MINUTES * MINUTE_MS);
    this.entries.set(key, [...kept, { count, at: now }]);
  }

  /** How many of `item` went at `requester`'s word in the `windowMs` up to `now`, its first ms included. */
  inWindow(requester: string, item: string, now: number, windowMs: number): number {
    return (this.entries.get(tallyKey(requester, item)) ?? []).filter((entry) => now - entry.at <= windowMs).reduce((sum, entry) => sum + entry.count, 0);
  }
}

const tallyKey = (requester: string, item: string): string => `${requester.toLowerCase()}\n${item.toLowerCase()}`;

export interface ConsentInput {
  readonly persona: Persona;
  /** The other bots of this world, as known now. */
  readonly otherAgents: readonly string[];
  /** The persona's trusted list was resolved at start (`withStartTrust`), not written in its file. */
  readonly derived: boolean;
  readonly objective: Objective;
  readonly step: Step;
  /** What it carries before the step. */
  readonly inventory: Stacks;
  /** How many of an item this objective's own work added (what it carries above the objective's start). */
  readonly gained: (item: string) => number;
  /** Its own protected areas. */
  readonly areas: readonly ProtectedArea[];
  /** Whom the unfinished house is built for (`UnfinishedHouse.owner`: the asker, or its own username); undefined: none, or an older record. */
  readonly houseOwner?: string | undefined;
  /** The unfinished record's structure (`UnfinishedHouse.structure`): its noun names it in a refusal; undefined: a house. */
  readonly houseStructure?: StructureId | undefined;
  readonly tally: LetGoTally;
  /** The monotonic clock, as the tally was recorded with. */
  readonly now: number;
}

/**
 * Why this step must not run on its requester's word, else null. Never checked: an own goal or a trade's hand-off (no
 * requester), a trusted requester, a step that lets nothing go. Checked: releasing an area not the requester's, giving
 * up the house, and giving or dropping more of an item kind than the untrusted share allows (`allowedToLetGo`).
 */
export function consentRefusal(input: ConsentInput): string | null {
  const { objective, persona } = input;
  const requester = objective.requester;
  if (requester === null || objective.handoff !== undefined) return null;
  if (isTrusted(persona, input.otherAgents, requester, input.derived)) return null;
  const trusted = trustedNow(persona, input.otherAgents, input.derived);
  const refusal = refusalOfStep(input, requester, trusted);
  if (refusal === null) return null;
  const bots = lowerCased(input.otherAgents);
  const lead = bots.has(requester.toLowerCase()) ? `${requester} is another bot of this world` : `${requester} is not someone you trust with that`;
  return `${NOT_TRUSTED} ${lead}: ${refusal}`;
}

/** What the step would do that an untrusted requester may not have it do, else null (a step that lets nothing go included). */
function refusalOfStep(input: ConsentInput, requester: string, trusted: readonly string[]): string | null {
  const { step } = input;
  if (step.skill === "release_area") return areaRefusal(input, requester, step.area);
  if (step.skill === "abandon_house") return houseRefusal(input, requester, trusted);
  const asked = askedToLetGo(step, input.inventory);
  return asked === null ? null : shareRefusal(input, requester, trusted, asked);
}

/**
 * Giving up the unfinished house: on the word of the player it is built for (owner Q1, 2026-11-29), else refused. Her own
 * house, and an older record that names nobody, go only for her own goal or on a trusted word.
 */
function houseRefusal(input: ConsentInput, requester: string, trusted: readonly string[]): string | null {
  const owner = input.houseOwner;
  if (owner !== undefined && owner.toLowerCase() === requester.toLowerCase()) return null;
  const noun = STRUCTURE_WORDS[input.houseStructure ?? "house"].noun;
  const orTrusted = trusted.length > 0 ? ` or on the word of someone you trust (${namesWords(trusted, "or")})` : "";
  if (owner === undefined || owner.toLowerCase() === input.persona.username.toLowerCase()) return `you give up your ${noun} only for your own goal${orTrusted}`;
  return `you give up the ${noun} you build for ${owner} only on ${owner}'s word${orTrusted}`;
}

/** A release of an area the requester does not own; an unknown id is left to the skill, which fails as it always did. */
function areaRefusal(input: ConsentInput, requester: string, regionId: number): string | null {
  const area = input.areas.find((candidate) => candidate.regionId === regionId);
  if (area === undefined || area.owner.toLowerCase() === requester.toLowerCase()) return null;
  const owner = area.owner.toLowerCase() === input.persona.username.toLowerCase() ? "you" : area.owner;
  return `only ${owner} or someone you trust may have you release area #${area.regionId} '${area.label}'`;
}

/** How many of each item kind a give or drop takes out (a drop entry without a count: all carried of it), else null. */
function askedToLetGo(step: Step, inventory: Stacks): ReadonlyMap<string, number> | null {
  if (step.skill === "give_item") return new Map([[step.item, step.count]]);
  if (step.skill !== "drop_item") return null;
  const asked = new Map<string, number>();
  for (const entry of dropEntries(step)) asked.set(entry.item, (asked.get(entry.item) ?? 0) + (entry.count ?? carried(inventory, entry.item)));
  return asked;
}

/**
 * The refusal of a give or drop asking more of some kind than `allowedToLetGo`, naming what is still allowed of each, and
 * what is carried when the ask is above it: then a trusted word would not help, so no name to ask is given for it.
 */
function shareRefusal(input: ConsentInput, requester: string, trusted: readonly string[], asked: ReadonlyMap<string, number>): string | null {
  const over = [...asked].map(([item, count]) => ({ item, count, held: carried(input.inventory, item), allowed: allowedToLetGo(input, requester, item) }))
    .filter((kind) => kind.count > kind.allowed);
  if (over.length === 0) return null;
  const limits = over.map((kind) => {
    const carriedNote = kind.count > kind.held ? ` (you carry ${kind.held === 0 ? "none" : kind.held})` : "";
    return `${kind.allowed === 0 ? "no" : `at most ${kind.allowed}`} more ${kind.item}${carriedNote}`;
  }).join(" and ");
  const verb = input.step.skill === "drop_item" ? "drop" : "give";
  const hints = [
    ...(trusted.length > 0 && over.some((kind) => kind.count <= kind.held) ? [`ask ${namesWords(trusted, "or")}`] : []),
    ...(over.some((kind) => kind.allowed > 0) ? [`${verb} fewer`] : []),
  ];
  return `on their word you may give or drop ${limits} for now (${hints.length > 0 ? hints.join(", or ") : "tell them no"})`;
}

/**
 * How many of `item` the requester's orders may still take: what the order's own work fetched (`free`), plus the share
 * of the rest and of what went to them in the window, less what went: `free + max(0, floor(share × (own + before)) − before)`.
 */
function allowedToLetGo(input: ConsentInput, requester: string, item: string): number {
  const { untrustedShare, untrustedWindowMinutes } = input.persona.settings.safety;
  const held = carried(input.inventory, item);
  const free = Math.min(Math.max(0, input.gained(item)), held);
  const before = input.tally.inWindow(requester, item, input.now, untrustedWindowMinutes * MINUTE_MS);
  return free + Math.max(0, Math.floor(untrustedShare * (held - free + before) + FLOOR_SLACK) - before);
}

/**
 * What a give or drop step let go, per item kind, less what the order's own work had fetched: the tally's entries.
 * `before` and `after` are the inventories around the step; `gained` is read on `before`.
 */
export function letGo(step: Step, before: Stacks, after: Stacks, gained: (item: string) => number): readonly { readonly item: string; readonly count: number }[] {
  const asked = askedToLetGo(step, before);
  if (asked === null) return [];
  return [...asked.keys()].map((item) => {
    const held = carried(before, item);
    const free = Math.min(Math.max(0, gained(item)), held);
    return { item, count: Math.max(0, held - carried(after, item) - free) };
  }).filter((entry) => entry.count > 0);
}

/**
 * The prompt's line on whom the character trusts with what it has, from its settings (none when it trusts everybody).
 * An unresolved persona (tests, bench) reads its authority, as the guard does.
 */
export function describeTrust(persona: Persona): string {
  const names = persona.settings.safety.trusted ?? trustedNames(persona, []);
  if (names.includes(EVERYBODY)) return "";
  const share = persona.settings.safety.untrustedShare;
  const who = names.length === 0 ? "You trust nobody with what you have: on anyone's word" : `You trust ${namesWords(names, "and")} with what you have: on anyone else's word`;
  // Each clause keeps its owner, as the guard does: the model must not refuse a player their own area or house (owner Q1).
  const never = ["release a protected area that is not theirs", "give up a house not built for them"];
  if (share < 1) never.push(share === 0 ? "give or drop any of what you carry" : `give or drop more than ${shareWords(share)} of any item you carry`);
  const last = never.pop();
  return `${who} you never ${never.join(", ")}${never.length > 1 ? "," : ""} or ${last}.`;
}

/** A share as the prompt says it: "a quarter", "half", else a percentage. */
function shareWords(share: number): string {
  if (share === 0.25) return "a quarter";
  if (share === 0.5) return "half";
  return `${Number((share * 100).toFixed(1))} %`;
}

/** "Server", "Server and Tom", "Server, Tom and Mia" (or "or"). */
function namesWords(names: readonly string[], joiner: "and" | "or"): string {
  return names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} ${joiner} ${names.at(-1)}`;
}
