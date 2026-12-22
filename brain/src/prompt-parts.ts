// The work, goal and narrate tiers' user messages (and the chat situation block) as parts with shrink levels.
import { SIGN_LINE_MAX } from "#src/actions/place-sign/contract.ts";
import { sameDimension } from "./bot-data-sql.ts";
import type { MindTier } from "./brain-log.ts";
import { nowCarried } from "./carried-now-note.ts";
import { describeWay } from "./gathering/fetch-farther.ts";
import { boatMaterials } from "./boats.ts";
import { STAY_RADIUS, type StayView, type StayTry } from "./agent/stay.ts";
import { INVENTORY_SLOTS, carriesFamily } from "./inventory-room.ts";
import { animalsNearby } from "./animals-nearby.ts";
import { SHELTER_OPTION_LABEL } from "./agent/situation-options.ts";
import { carriedChange, type MadeSoFar } from "./agent/made-so-far.ts";
import { conditionLine } from "./condition.ts";
import { describeActivity } from "./activities.ts";
import { MAX_STEP_FAILURES, PROMPT_STEPS, type ChatLine, type EarlierFailure, type GoalInput, type KnownPlace, type NarrateInput, type Objective, type StepRecord, type WorkInput } from "./mind.ts";
import { describeOpportunities, drawnFirst, opportunityLine, type Opportunity } from "./opportunities.ts";
import { capLines, cut, HINTS, type PromptPart } from "./prompt-budget.ts";
import type { CombatStanceView } from "./combat-stances.ts";
import type { BotSnapshot, ProtectedArea, SignClaimFact } from "./runtime-client.ts";
import { describeTime } from "./time-spent.ts";

/**
 * The user message of the work, goal and narrate tiers (and the situation block of the chat tier) as parts with shrink
 * levels (spec 2026-11-06-p4-02a-prompt-budget, D2). Level 0 of every part is the text the tier always sent; the shrink
 * is by list length and characters only, never by item, block or word (Rule #0). The checks of `LlmMind` read the inputs,
 * never this text.
 */

/** The latest steps whose detail is never cut: the reason the model must follow is in the last ones. */
const WHOLE_DETAIL_STEPS = 2;

/** What each level keeps of a list: its first entry is level 0 (`Infinity`: all). */
const STEPS_SHOWN = [PROMPT_STEPS, 6, 3];
export const STEP_DETAIL_CHARS = 160;
const FAILURES_NOT_REFUSED_SHOWN = [Infinity, 3, 1];
export const FAILURE_DETAIL_CHARS = [Infinity, 300, 160];
const PLAYERS_SHOWN = [Infinity, 8, 3];
const AREAS_SHOWN = [10, 5, 2];
/** Others' claims shown per level: the nearest; the brain reads at most 200, nearest first. */
export const CLAIMS_SHOWN = [6, 3, 1];
const PAUSED_SHOWN = [Infinity, 2, 1];
const LATELY_SHOWN = [Infinity, 3, 1];
const LATELY_LINE_CHARS = 300;
const HINT_LINES_SHOWN = [HINTS.lines, 4, 2];
const HISTORY_SHOWN = [Infinity, 6, 3];
const ANIMALS_SHOWN = [Infinity, 3, 1];

/** Which parts shrink first, per tier (spec D2); a part absent from its tier's list is never shrunk. */
export const SHRINK_ORDER: Readonly<Record<MindTier, readonly string[]>> = {
  work: ["steps", "made", "failures", "players", "areas", "claims", "paused", "situation-event", "animals", "stay"],
  goal: ["lately", "players", "areas", "claims", "hints", "stay"],
  chat: ["players", "areas", "claims", "history"],
  narrate: ["history"],
  sign: [],
  conversation: [],
  check: ["steps"],
};

/** The level's cap on a list (the last level's value for a level past the table). */
function shownAt(table: readonly number[], level: number): number {
  return table[Math.min(level, table.length - 1)] ?? Infinity;
}

/** Recipe quantities, unlike wood-source matching, are synchronous prompt facts (the newest registry, read by boats.ts). */
const BOAT_MATERIALS = boatMaterials();
const STAY_TRIES_SHOWN = [6, 3, 1];

/** Only a recorded deep-water refusal and an absent carried boat warrant the recipe fact. */
function stayBoatClause(view: StayView, carried: BotSnapshot["inventory"]): string {
  if (!view.tried.some((entry) => (entry.codes.NAVIGATION_DEEP_WATER ?? 0) > 0)
    || carriesFamily(carried, "boat") || carried.some((stack) => stack.count > 0 && BOAT_MATERIALS.boats.has(stack.name))) return "";
  const counts = [...BOAT_MATERIALS.counts].sort((a, b) => a - b).join(" or ");
  if (counts === "") return "";
  const planks = carried.filter((stack) => BOAT_MATERIALS.planks.has(stack.name)).reduce((total, stack) => total + stack.count, 0);
  return ` No boat carried; a boat needs ${counts} planks of one wood (carried planks: ${planks}).`;
}

/** Each step's result remains data, quoted so a result cannot create another prompt paragraph. */
function describeStayTry(entry: StayTry): string {
  const outcomes: string[] = [];
  if (entry.done > 0) outcomes.push(`done ${entry.done}`);
  if (entry.unchanged > 0) outcomes.push(`inventory unchanged${entry.unchanged === entry.done ? "" : ` ${entry.unchanged}`}: ${JSON.stringify(cut(entry.lastUnchangedDetail ?? "", 80))}`);
  const codes = Object.entries(entry.codes).map(([code, count]) => `${code} ${count}`).join(", ");
  if (entry.failed > 0) outcomes.push(`failed ${entry.failed}${codes === "" ? "" : `: ${codes}`}`);
  const interrupted = entry.count - entry.done - entry.failed;
  if (interrupted > 0) outcomes.push(`interrupted ${interrupted}`);
  return `${JSON.stringify(entry.step)} ${entry.count}x (${outcomes.join(", ")})`;
}

/** Facts about this stay across objectives, shortened by tried-entry count only. */
export function stayPart(view: StayView, carried: BotSnapshot["inventory"]): PromptPart {
  const render = (level: number): string => {
    const tried = view.tried.slice(0, shownAt(STAY_TRIES_SHOWN, level)).map(describeStayTry).join("; ");
    return `- You have stayed within ${STAY_RADIUS} blocks of ${Math.floor(view.x)} ${Math.floor(view.y)} ${Math.floor(view.z)} for ${view.minutes} min across ${view.objectives} objectives. Tried here: ${tried || "none"}.${stayBoatClause(view, carried)}`;
  };
  return { key: "stay", maxLevel: 2, render, label: (level) => `stay: ${Math.min(view.tried.length, shownAt(STAY_TRIES_SHOWN, level))} of ${view.tried.length} tried entries`, before: "\n" };
}

/** "and N more" after the shown entries, when some were left out. */
function andMore(left: number, suffix = ""): string {
  return left > 0 ? `and ${left} more${suffix}` : "";
}

/** Whether `names` has `name`, ignoring case (player names are compared that way throughout the brain). */
function sameNameIn(names: readonly string[], name: string): boolean {
  return names.some((other) => other.toLowerCase() === name.toLowerCase());
}

// ---- the situation block --------------------------------------------------------------------------------------------

function distanceBetween(from: { readonly x: number; readonly y: number; readonly z: number }, to: { readonly x: number; readonly y: number; readonly z: number }): number {
  return Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
}

function describePlayer(player: BotSnapshot["players"][number], from: BotSnapshot["position"]): string {
  if (player.position === null) return `${player.username} (far away)`;
  const { x, y, z } = player.position;
  return `${player.username} (${Math.round(distanceBetween(from, player.position))} blocks, at ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)})`;
}

/**
 * The players to show at a level: the nearest `shown` (a player out of sight counts as the farthest) and every name in
 * `keep`, in the snapshot's own order.
 */
function playersShown(snapshot: BotSnapshot, shown: number, keep: readonly string[]): BotSnapshot["players"] {
  const nearest = snapshot.players
    .map((player, index) => ({ index, distance: player.position === null ? Infinity : distanceBetween(snapshot.position, player.position) }))
    .sort((a, b) => a.distance - b.distance || a.index - b.index)
    .slice(0, shown)
    .map((entry) => entry.index);
  return snapshot.players.filter((player, index) => nearest.includes(index) || sameNameIn(keep, player.username));
}

function playersPart(snapshot: BotSnapshot, keep: readonly string[]): PromptPart {
  const render = (level: number): string => {
    if (snapshot.players.length === 0) return "- Players online: none.";
    const shown = playersShown(snapshot, shownAt(PLAYERS_SHOWN, level), keep);
    const list = shown.map((player) => describePlayer(player, snapshot.position)).join(", ");
    const more = andMore(snapshot.players.length - shown.length);
    return `- Players online: ${more === "" ? list : `${list}, ${more}`}.`;
  };
  const label = (level: number) => `players: ${playersShown(snapshot, shownAt(PLAYERS_SHOWN, level), keep).length} of ${snapshot.players.length} shown (the nearest, and those named)`;
  return { key: "players", render, maxLevel: PLAYERS_SHOWN.length - 1, label, before: "\n" };
}

/** Distance from a point to the box of an area: 0 inside it. */
function distanceToArea(from: BotSnapshot["position"], area: ProtectedArea): number {
  const outside = (at: number, low: number, high: number) => Math.max(low - at, 0, at - high);
  return Math.hypot(outside(from.x, area.min.x, area.max.x), outside(from.y, area.min.y, area.max.y), outside(from.z, area.min.z, area.max.z));
}

/** The areas nearest first (the one she stands in first), ties by region id. */
function nearestAreasFirst(from: BotSnapshot["position"], areas: readonly ProtectedArea[]): ProtectedArea[] {
  return areas
    .map((area) => ({ area, distance: distanceToArea(from, area) }))
    .sort((a, b) => a.distance - b.distance || a.area.regionId - b.area.regionId)
    .map((entry) => entry.area);
}

/**
 * Her own area as `#4 the patch (owner Ayla, 1 60 0 to 9 80 8)`; another bot's with no id, its words quoted (any MCP client
 * may write a label): `"Tom's house" of another bot (held by "Tom", owner "Tom", 1 60 0 to 9 80 8)`.
 */
function describeAreaForModel(area: ProtectedArea): string {
  const box = `${area.min.x} ${area.min.y} ${area.min.z} to ${area.max.x} ${area.max.y} ${area.max.z}`;
  if (area.holder !== undefined) return `${JSON.stringify(area.label)} of another bot (held by ${JSON.stringify(area.holder)}, owner ${JSON.stringify(area.owner)}, ${box})`;
  return `#${area.regionId} ${area.label} (owner ${area.owner}, ${box})`;
}

function areasPart(snapshot: BotSnapshot, areas: readonly ProtectedArea[]): PromptPart {
  const ordered = nearestAreasFirst(snapshot.position, areas);
  const render = (level: number): string => {
    const shown = ordered.slice(0, shownAt(AREAS_SHOWN, level));
    const described = shown.map(describeAreaForModel);
    const more = andMore(ordered.length - shown.length, ", farther away");
    const list = ordered.length === 0 ? "none" : [...described, ...(more === "" ? [] : [more])].join("; ");
    return `- Protected areas (you never dig or place blocks there): ${list}.`;
  };
  const label = (level: number) => `areas: nearest ${Math.min(ordered.length, shownAt(AREAS_SHOWN, level))} of ${ordered.length}`;
  return { key: "areas", render, maxLevel: AREAS_SHOWN.length - 1, label, before: "\n" };
}

/** The middle of a claim's box, across the ground. */
function claimCentre(claim: SignClaimFact): { readonly x: number; readonly z: number } {
  return { x: (claim.min.x + claim.max.x) / 2, z: (claim.min.z + claim.max.z) / 2 };
}

/** Sign text as the prompt quotes it: cut to the sign's line length in characters, then JSON-quoted (it is untrusted). */
function quotedSignText(text: string): string {
  return JSON.stringify(Array.from(text).slice(0, SIGN_LINE_MAX).join(""));
}

/** One claim: what, whose, where, the sign's words and whether its owner is here, every player word inside quotes. */
function describeClaim(claim: SignClaimFact, snapshot: BotSnapshot): string {
  const owner = quotedSignText(claim.owner);
  const lines = claim.lines.filter((line) => line.trim() !== "").map(quotedSignText).join(" / ");
  const online = sameNameIn(snapshot.players.map((player) => player.username), claim.owner) ? "is online" : "is not around now";
  const pending = claim.pending ? " (its building not seen yet)" : "";
  return `${claim.kind === "structure" ? "house" : "spot"} claimed by ${owner} ${describeWay(snapshot.position, claimCentre(claim))} (sign: ${lines}; ${owner} ${online})${pending}`;
}

/**
 * Others' sign claims, nearest box centre first (spec 2026-11-25-sign-claims D7): facts the model weighs, said to be
 * the writer's word; no line when it knows none.
 */
export function claimsPart(snapshot: BotSnapshot, claims: readonly SignClaimFact[]): PromptPart {
  const away = (claim: SignClaimFact) => Math.hypot(claimCentre(claim).x - snapshot.position.x, claimCentre(claim).z - snapshot.position.z);
  // Only the dimension it stands in: a situation raised after a portal shows the last list read, from the other side.
  const ordered = claims.filter((claim) => sameDimension(claim.dimension, snapshot.dimension)).sort((a, b) => away(a) - away(b));
  const render = (level: number): string => {
    if (ordered.length === 0) return "";
    const shown = ordered.slice(0, shownAt(CLAIMS_SHOWN, level)).map((claim) => describeClaim(claim, snapshot));
    const more = andMore(ordered.length - shown.length, ", farther away");
    return `- Places claimed by signs (a sign says who claims it; it may be false): ${[...shown, ...(more === "" ? [] : [more])].join("; ")}.`;
  };
  const label = (level: number) => `claims: nearest ${Math.min(ordered.length, shownAt(CLAIMS_SHOWN, level))} of ${ordered.length}`;
  return { key: "claims", render, maxLevel: CLAIMS_SHOWN.length - 1, label, before: "\n" };
}

/** Every item, stacks of the same item added up, and how full it is: a list cut short hid the junk she could drop (live 2026-10-02). */
function describeInventory(snapshot: BotSnapshot): string {
  if (snapshot.inventory.length === 0) return "empty";
  const totals = new Map<string, number>();
  for (const stack of snapshot.inventory) totals.set(stack.name, (totals.get(stack.name) ?? 0) + stack.count);
  return `${[...totals].map(([name, count]) => `${count} ${name}`).join(", ")} (${snapshot.inventory.length} of ${INVENTORY_SLOTS} slots used)`;
}

function fixedPart(key: string, text: string, before = "\n"): PromptPart {
  return { key, render: () => text, maxLevel: 0, before };
}

/**
 * The Situation block as parts: position, inventory, places and "doing" are never shrunk; players and areas are, and the
 * players named in `keepPlayers` (the requester, the speaker, those the message names) stay at every level.
 */
export function situationParts(snapshot: BotSnapshot, activity: string, places: readonly KnownPlace[], areas: readonly ProtectedArea[], claims: readonly SignClaimFact[], keepPlayers: readonly string[], combatStance?: CombatStanceView): PromptPart[] {
  const { x, y, z } = snapshot.position;
  return [
    fixedPart("position", `Situation:\n- Position ${Math.floor(x)} ${Math.floor(y)} ${Math.floor(z)}.`, "\n\n"),
    fixedPart("condition", conditionLine(snapshot, places, combatStance)),
    fixedPart("inventory", `- Inventory: ${describeInventory(snapshot)}.`),
    playersPart(snapshot, keepPlayers),
    fixedPart("places", `- Places you know: ${places.length === 0 ? "none" : places.map((place) => `${place.name} (${place.detail})`).join("; ")}.`),
    areasPart(snapshot, areas),
    claimsPart(snapshot, claims),
    fixedPart("doing", `- Currently doing: ${activity}.`),
  ];
}

// ---- the chat history (chat and narrate tiers) ----------------------------------------------------------------------

/** "Recent chat": the latest lines, with whom each line spoke to as she read it then. */
export function historyPart(history: readonly ChatLine[]): PromptPart {
  const render = (level: number): string => {
    if (history.length === 0) return "Recent chat: (none)";
    // Whom each line spoke to, as she read it then ("unclear" says nothing, so it is left out).
    const to = (line: ChatLine) => line.to === undefined || line.to.length === 0 || line.to.includes("unclear") ? "" : ` to ${line.to.join(", ")}`;
    const shown = history.slice(-shownAt(HISTORY_SHOWN, level));
    return `Recent chat (with whom each line spoke to, as you read it then):\n${shown.map((line) => `${line.speaker}${to(line)}: ${JSON.stringify(line.text)}`).join("\n")}`;
  };
  const label = (level: number) => `history: last ${Math.min(history.length, shownAt(HISTORY_SHOWN, level))} of ${history.length}`;
  return { key: "history", render, maxLevel: HISTORY_SHOWN.length - 1, label };
}

// ---- the work tier --------------------------------------------------------------------------------------------------

/** Steps as a prompt numbers them, from 1; each detail cut to `detailChars`, the last two never. */
export function describeStepLines(shown: readonly StepRecord[], detailChars: number): string[] {
  return shown.map(({ step, outcome, detail }, index) => {
    const whole = index >= shown.length - WHOLE_DETAIL_STEPS;
    return `${index + 1}. ${step} -> ${outcome}: ${whole ? detail : cut(detail, detailChars)}`;
  });
}

/** The latest steps, numbered within the shown slice; at a shrunk level the older details are cut, the last two never. */
function stepsPart(steps: readonly StepRecord[]): PromptPart {
  const recent = steps.slice(-PROMPT_STEPS);
  const shownAtLevel = (level: number) => recent.slice(-shownAt(STEPS_SHOWN, level));
  const render = (level: number): string => {
    if (recent.length === 0) return "Steps so far: none yet.";
    const lines = describeStepLines(shownAtLevel(level), level > 0 ? STEP_DETAIL_CHARS : Infinity);
    return `Steps so far, oldest first:\n${lines.join("\n")}`;
  };
  const label = (level: number) => {
    const shown = shownAtLevel(level).length;
    return `steps: last ${shown} of ${recent.length}${shown > WHOLE_DETAIL_STEPS ? `, older details cut to ${STEP_DETAIL_CHARS} characters` : ""}`;
  };
  return { key: "steps", render, maxLevel: STEPS_SHOWN.length - 1, label };
}

/** Carried changes and successful steps since this objective began, independent of the recent-step list. */
function madePart(made: MadeSoFar | null | undefined): PromptPart {
  const render = (level: number): string => {
    if (made == null || made.stepsTaken === 0) return "";
    const head = `Since this objective began (${made.stepsTaken} step${made.stepsTaken === 1 ? "" : "s"}, ${made.minutes} min): `;
    const success = `${made.doneSteps} step${made.doneSteps === 1 ? "" : "s"} succeeded`;
    if (level >= 2) return head + success;
    const labels = level === 0 && made.doneLabels.length > 0 ? `: ${made.doneLabels.map((label) => JSON.stringify(cut(label, 80))).join("; ")}` : "";
    return `${head}carried now ${carriedChange(made)} compared with then; ${success}${labels}`;
  };
  return { key: "made", maxLevel: 2, render, label: (level) => `made: level ${level}` };
}

function describeEarlierFailure(failure: EarlierFailure, detailChars: number): string {
  const times = failure.count > 1 ? `failed ${failure.count} times, the last ` : "";
  const refused = failure.count >= MAX_STEP_FAILURES ? " (refused now: do not send it)" : "";
  return `- ${failure.step}, ${times}${failure.minutesAgo} minute${failure.minutesAgo === 1 ? "" : "s"} ago${refused}: ${cut(failure.detail, detailChars)}`;
}

/** The failures to show at a level: every refused one, and the latest of the others (the list is most recent first). */
function failuresShown(failures: readonly EarlierFailure[], level: number): EarlierFailure[] {
  let others = 0;
  return failures.filter((failure) => {
    if (failure.count >= MAX_STEP_FAILURES) return true;
    others += 1;
    return others <= shownAt(FAILURES_NOT_REFUSED_SHOWN, level);
  });
}

/**
 * Facts before, not corrections after (ADR-017): what already failed for this objective, and why. Other objectives'
 * failures guard by key (rule 2) but are not shown (live 2026-10-11: Theo's junk-drop hint of his own goal buried an
 * order's materials); nor is one whose cause changed (the inventory or the place differs: "no boat is carried" stayed
 * in a prompt while Vex crafted 13 boats). A refused step stays in front of the model at every level: a hidden refusal
 * would be a step sent back again and again.
 */
function failuresPart(failures: readonly EarlierFailure[]): PromptPart {
  const render = (level: number): string => {
    if (failures.length === 0) return "";
    const lines = failuresShown(failures, level).map((failure) => describeEarlierFailure(failure, shownAt(FAILURE_DETAIL_CHARS, level)));
    return `Steps that failed lately in this objective (the reason says what to do instead):\n${lines.join("\n")}`;
  };
  const label = (level: number) => `failures: ${failuresShown(failures, level).length} of ${failures.length} lines, details cut to ${shownAt(FAILURE_DETAIL_CHARS, level)} characters`;
  return { key: "failures", render, maxLevel: FAILURES_NOT_REFUSED_SHOWN.length - 1, label };
}

function pausedPart(paused: WorkInput["paused"]): PromptPart {
  const render = (level: number): string => {
    if (paused.length === 0) return "";
    const shown = paused.slice(-shownAt(PAUSED_SHOWN, level));
    const more = andMore(paused.length - shown.length);
    return `Set aside until this one ends: ${[...shown.map((objective) => JSON.stringify(objective.text)), ...(more === "" ? [] : [more])].join("; ")}`;
  };
  const label = (level: number) => `paused: latest ${Math.min(paused.length, shownAt(PAUSED_SHOWN, level))} of ${paused.length}`;
  return { key: "paused", render, maxLevel: PAUSED_SHOWN.length - 1, label };
}

/** The objective as a situation event shows it: JSON text of at most 120 characters (spec D5). */
function eventObjectiveText(objective: Objective): string {
  return JSON.stringify(cut(objective.text, 120));
}

/** The event's first line: the cause, then what runs now (deciding) or what is set aside (a later call), when there is one. */
function eventLine(situation: NonNullable<WorkInput["situation"]>): string {
  const { info, objective, running, deciding, chosen } = situation;
  let clause = "";
  if (deciding && running !== null) clause = ` Running now: ${running}${objective === null ? "" : ` for ${eventObjectiveText(objective)}`}.`;
  if (!deciding && objective !== null) clause = ` Set aside: ${eventObjectiveText(objective)}.`;
  if (chosen !== undefined) clause += ` Chosen just before, not started yet: ${chosen}. Another step replaces it; carry on lets it run.`;
  return `- Event: ${info.cause}.${clause}`;
}

/** The options as the model answers them: `label: form` each; the stop sentence only while a running step can be stopped. */
function eventOptionsLine(situation: NonNullable<WorkInput["situation"]>): string {
  const forms = situation.view.options.map((option) => `${option.label}: ${option.form}`).join("; ");
  const stop = situation.deciding && situation.running !== null ? " Any other answer stops the running step at a safe place first." : "";
  const notListed = situation.view.noGround === undefined ? "" : ` Not listed: ${SHELTER_OPTION_LABEL}: ${situation.view.noGround}.`;
  const { refused } = situation;
  const askedAgain = refused === undefined ? "" : ` Your last answer ${refused.pick} was not offered: ${refused.reason}. Choose one of the options listed above.`;
  return `- What you can do now (your choice): ${forms}.${notListed}${stop}${askedAgain}`;
}

/**
 * The situation event of the work tier (spec D5): its cause and what runs or is set aside, its facts, its `Weigh` line
 * and the options as bare forms. Level 1 cuts the facts line to the view's kept facts, or drops it when it keeps none
 * (the shrink keeps the `Weigh` line and every form).
 */
export function situationEventPart(situation: NonNullable<WorkInput["situation"]>): PromptPart {
  const { view } = situation;
  const render = (level: number): string => {
    const facts = level === 0 ? view.facts : view.kept;
    const lines = [eventLine(situation)];
    if (facts.length > 0) lines.push(`- Facts: ${facts.join("; ")}`);
    lines.push(`- Weigh: ${view.weigh.join("; ")}`, eventOptionsLine(situation));
    return lines.join("\n");
  };
  const label = () => (view.kept.length > 0 ? "situation-event: facts cut to the kept ones" : "situation-event: facts line dropped");
  return { key: "situation-event", render, maxLevel: 1, label, before: "\n" };
}

/**
 * The animals in sight, right after "Currently doing" in the work Situation (the goal and chat tiers name none): all of
 * them at level 0, then the first 3, then the first one. Empty when no animal is loaded.
 */
function animalsPart(snapshot: BotSnapshot): PromptPart {
  const animals = animalsNearby(snapshot.mobs);
  const render = (level: number): string => {
    if (animals.length === 0) return "";
    const shown = animals.slice(0, shownAt(ANIMALS_SHOWN, level));
    const left = animals.length - shown.length;
    return `- Animals nearby: ${shown.join(", ")}${left > 0 ? `, ${andMore(left)}` : ""}.`;
  };
  const label = (level: number) => `animals: ${Math.min(animals.length, shownAt(ANIMALS_SHOWN, level))} of ${animals.length} shown`;
  return { key: "animals", render, maxLevel: ANIMALS_SHOWN.length - 1, label, before: "\n" };
}

/** The work tier's user message as parts, in the order it has always had them. */
export function workParts(input: WorkInput): PromptPart[] {
  const { objective } = input;
  const whose = input.situation !== undefined ? "an event" : objective.requester === null ? "your own goal" : `asked by ${objective.requester}`;
  return [
    ...situationParts(input.snapshot, "working on this objective", input.places, input.areas, input.claims ?? [], objective.requester === null ? [] : [objective.requester], input.combatStance),
    animalsPart(input.snapshot),
    ...(input.stay == null ? [] : [stayPart(input.stay, input.snapshot.inventory)]),
    ...(input.situation === undefined ? [] : [situationEventPart(input.situation)]),
    fixedPart("objective", `Objective (${whose}): ${JSON.stringify(objective.text)}`, "\n\n"),
    pausedPart(input.paused),
    stepsPart(input.steps),
    madePart(input.made),
    failuresPart((input.earlierFailures ?? []).filter((failure) => failure.objective === objective.text && !failure.changed)),
    fixedPart("carried", nowCarried(input), "\n\n"),
  ];
}

// ---- the goal tier --------------------------------------------------------------------------------------------------

/** The hints kept at a level, in their own order: whole lines until a cap, the first and the pressing ones always. */
function hintsKept(opportunities: readonly Opportunity[], level: number): Opportunity[] {
  const lines = opportunities.map(opportunityLine);
  const kept = capLines(lines, shownAt(HINT_LINES_SHOWN, level), HINTS.chars, (index) => opportunities[index]?.pressing === true);
  let next = 0;
  return opportunities.filter((_, index) => {
    if (lines[index] !== kept[next]) return false;
    next += 1;
    return true;
  });
}

function hintsPart(input: GoalInput): PromptPart {
  const render = (level: number): string => {
    const kept = hintsKept(input.opportunities, level);
    return `Things that could use doing, by what they are for: ${describeOpportunities([...kept.filter((hint) => hint.pressing), ...drawnFirst(kept.filter((hint) => !hint.pressing), input.drawn)])}`;
  };
  const label = (level: number) => `hints: ${hintsKept(input.opportunities, level).length} of ${input.opportunities.length} lines`;
  return { key: "hints", render, maxLevel: HINT_LINES_SHOWN.length - 1, label };
}

function latelyPart(lately: readonly string[]): PromptPart {
  const render = (level: number): string => {
    if (lately.length === 0) return "Lately: nothing yet.";
    const shown = lately.slice(-shownAt(LATELY_SHOWN, level));
    return `Lately, oldest first:\n${shown.map((line) => `- ${level > 0 ? cut(line, LATELY_LINE_CHARS) : line}`).join("\n")}`;
  };
  const label = (level: number) => `lately: last ${Math.min(lately.length, shownAt(LATELY_SHOWN, level))} of ${lately.length}`;
  return { key: "lately", render, maxLevel: LATELY_SHOWN.length - 1, label };
}

/** The goal tier's user message as parts, in the order it has always had them. */
export function goalParts(input: GoalInput): PromptPart[] {
  return [
    ...situationParts(input.snapshot, "nothing", input.places, input.areas, input.claims ?? [], [], input.combatStance),
    ...(input.stay == null ? [] : [stayPart(input.stay, input.snapshot.inventory)]),
    fixedPart("drawn", input.drawn.length === 0 ? "" : `Right now you feel most like ${input.drawn.map(describeActivity).join(", or else ")}.`, "\n\n"),
    fixedPart("basics", !input.basics?.length ? "" : `Basics you still lack: ${input.basics.join(", ")}.`, "\n\n"),
    hintsPart(input),
    fixedPart("time", `How you spent the last hour: ${describeTime(input.time)}.`, "\n\n"),
    fixedPart("relations", input.relations === undefined || input.relations.length === 0 ? "" : `What you know of the others:\n${input.relations.map((line) => `- ${line}`).join("\n")}`, "\n\n"),
    latelyPart(input.lately),
  ];
}

// ---- the narrate tier -----------------------------------------------------------------------------------------------

/** The narrate tier's user message as parts: the chat so far, what happened (`news`), and what to do about it (`tell`). */
export function narrateParts(input: NarrateInput, news: string, tell: string): PromptPart[] {
  return [historyPart(input.history), fixedPart("news", news, "\n\n"), fixedPart("tell", tell, "\n\n")];
}

/** An order outcome, new phase, thing to ask of a player or event fact, with the matching instruction to say it. */
export function narrateText(input: NarrateInput): { readonly news: string; readonly tell: string } {
  // The objective and the detail are quoted in every branch: the model's words (a give_up reason) never break a line.
  const objective = JSON.stringify(input.objective);
  const detail = JSON.stringify(input.detail);
  const working = `You are working on what you were asked (${objective}).`;
  const news = input.outcome === "event"
    ? `A situation related to the request ${objective} has this answer or end: ${detail}.`
    : input.outcome === "done"
      ? `What you were asked (${objective}) is done: ${detail}.`
      : input.outcome === "failed"
        ? `You stopped working on ${objective}: ${detail}.`
        : input.outcome === "ask" ? `${working} ${detail}.` : `${working} Now you start ${detail}.`;
  const tell = input.outcome === "progress"
    ? "If it helps the players around you follow what you do and why, tell them in one short line, in character; if it adds nothing to what was already said, reply with an empty say."
    : input.outcome === "event"
      ? "Tell the requester this event fact in one short line, in character."
      : input.outcome === "ask"
        ? "Ask that of the player it names, in one short line, in character."
        : "Tell the players around you in one short line, in character.";
  return { news, tell };
}
