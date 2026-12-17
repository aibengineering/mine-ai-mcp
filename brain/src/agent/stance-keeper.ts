// Keeps the model's chosen combat stance as standing runtime policy, between steps only.
import { isDeepStrictEqual } from "node:util";
import { configuredCombat, describeStance, findStance, wantedCombat, type CombatStance, type CombatStanceView } from "../combat-stances.ts";
import { combatCallError, stanceErrorKind } from "../combat-policy.ts";
import { promptFact } from "../condition.ts";
import type { BotRuntime, BotSnapshot } from "../runtime-client.ts";

export type CombatStanceEntry = { readonly kind: "combat_stance"; readonly name: string; readonly by: "model" | "start" | "reapplied"; readonly applied: boolean; readonly refused: string | null };
export interface StanceHost {
  readonly runtime: BotRuntime;
  readonly stances: readonly CombatStance[];
  readonly log: (line: string) => void;
  readonly journal?: (entry: CombatStanceEntry) => void;
  readonly note?: (name: string) => Promise<void>;
  readonly fights?: () => string | null;
}
export type KeepResult = "in_force" | "sent" | "waiting" | "refused" | "no_combat_part";

/** Stable key for a refusal: a new runtime's defaults permit a fresh attempt. */
function refusalKey(name: string, defaults: Readonly<Record<string, unknown>>): string {
  return JSON.stringify([name, defaults]);
}

/** A runtime error is one bounded fact in model input, never a prompt separator. */
function refusalText(error: string): string {
  return promptFact(error, 80);
}

/** One queue owns reads, edits and memory notes; no setter runs from a poll or timer. */
export class StanceKeeper {
  #stance: CombatStance;
  #queue: Promise<unknown> = Promise.resolve();
  readonly #refusals = new Map<string, string>();
  readonly #unknownLogged = new Set<string>();
  readonly #transientLogged = new Set<string>();
  readonly #revisions = new Map<string, string>();
  readonly #applied = new Set<string>();
  #stale = false;

  constructor(private readonly host: StanceHost, start: string) {
    const stance = findStance(host.stances, start);
    if (!stance) throw new Error(`no combat stance ${JSON.stringify(start)}`);
    this.#stance = stance;
  }
  get chosen(): string { return this.#stance.name; }
  setStart(name: string): boolean {
    const stance = findStance(this.host.stances, name);
    if (!stance) return false;
    this.#stance = stance;
    return true;
  }
  stanceAt(revision: string): string | null { return this.#revisions.get(revision) ?? null; }

  view(snapshot: BotSnapshot): CombatStanceView {
    const policy = snapshot.policy, defaults = policy?.combatDefaults;
    const configured = defaults ? configuredCombat(defaults, policy?.combatSet ?? {}) : null;
    const wanted = defaults ? wantedCombat(this.#stance, defaults) : null;
    const refused = defaults ? this.#refusals.get(refusalKey(this.chosen, defaults)) ?? wanted?.invalid ?? null : null;
    const inForce = wanted !== null && refused === null && isDeepStrictEqual(wanted.combat, configured);
    if (inForce && policy) this.#revisions.set(policy.revision, this.chosen);
    return { name: this.chosen, inForce, refused, configured: configured as CombatStanceView["configured"],
      fights: this.host.fights?.() ?? null };
  }

  /** Recover the queue tail while preserving this operation's rejection for its caller. */
  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation);
    this.#queue = result.catch(() => undefined);
    return result;
  }
  keep(snapshot: BotSnapshot, fresh = false): Promise<KeepResult> {
    return this.#enqueue(() => this.#keep(snapshot, fresh));
  }

  /** Internal keep never enqueues: choose already holds the queue through its one fresh retry. */
  async #keep(snapshot: BotSnapshot, fresh: boolean): Promise<KeepResult> {
    this.#stale = false;
    const policy = snapshot.policy, defaults = policy?.combatDefaults;
    if (!policy || !defaults) return "no_combat_part";
    const wanted = wantedCombat(this.#stance, defaults);
    if (wanted.unknown.length && !this.#unknownLogged.has(this.chosen)) {
      this.#unknownLogged.add(this.chosen);
      this.host.log(`combat stance ${this.chosen}: runtime lacks ${wanted.unknown.join(", ")}; those fields are omitted`);
    }
    const key = refusalKey(this.chosen, defaults);
    if (wanted.invalid) return this.#refuse(key, wanted.invalid, fresh);
    if (isDeepStrictEqual(wanted.combat, configuredCombat(defaults, policy.combatSet ?? {}))) {
      // A standing policy already holding these values voids the older refusal (2026-11-27, plan 2026-11-27-p4-level3-review-fixes-part2 S1b).
      this.#refusals.delete(key);
      this.view(snapshot);
      this.#applied.add(this.chosen);
      return "in_force";
    }
    if (this.#refusals.has(key)) return "refused";
    if (policy.responding && !fresh) return "waiting";
    let answer;
    try { answer = await this.host.runtime.setCombatPolicy(wanted.combat, policy.revision, `combat stance ${this.chosen}`); }
    catch (error) { answer = { ok: false, revision: null, error: combatCallError(error) }; }
    if (answer.ok) {
      if (answer.revision !== null) this.#revisions.set(answer.revision, this.chosen);
      if (!fresh && this.#applied.has(this.chosen)) this.#journal("reapplied", true, null);
      this.#applied.add(this.chosen);
      return "sent";
    }
    const error = answer.error ?? "runtime refused the combat policy; read the current survival policy";
    if (stanceErrorKind(error) === "refused") return this.#refuse(key, error, fresh);
    this.#stale = error.includes("[POLICY_REVISION_STALE]");
    if (!this.#transientLogged.has(policy.revision)) {
      this.#transientLogged.add(policy.revision);
      this.host.log(`combat stance ${this.chosen} waiting: ${refusalText(error)}; tried again before the next step`);
    }
    return "waiting";
  }

  #refuse(key: string, error: string, fresh: boolean): KeepResult {
    if (!this.#refusals.has(key)) {
      const reason = refusalText(error);
      this.#refusals.set(key, reason);
      this.host.log(`combat stance ${this.chosen} refused: ${reason}; choose another stance or correct its fields`);
      if (!fresh && this.#applied.has(this.chosen)) this.#journal("reapplied", false, reason);
    }
    return "refused";
  }
  #journal(by: CombatStanceEntry["by"], applied: boolean, refused: string | null): void {
    this.host.journal?.({ kind: "combat_stance", name: this.chosen, by, applied, refused });
  }
  choose(name: string): Promise<{ readonly result: KeepResult | "unknown"; readonly detail: string }> {
    return this.#enqueue(() => this.#choose(name));
  }
  async #choose(name: string): Promise<{ readonly result: KeepResult | "unknown"; readonly detail: string }> {
    const stance = findStance(this.host.stances, name);
    const fights = () => { const summary = this.host.fights?.(); return summary ? `; ${summary}` : ""; };
    if (!stance) return { result: "unknown", detail: `no combat stance ${JSON.stringify(name)}; yours are: ${this.host.stances.map((entry) => entry.name).join(", ")}${fights()}` };
    this.#stance = stance;
    this.#refusals.clear();
    await this.host.note?.(this.chosen);
    let snapshot = await this.host.runtime.status();
    let result = await this.#keep(snapshot, true);
    if (result === "waiting" && this.#stale) {
      snapshot = await this.host.runtime.status();
      result = await this.#keep(snapshot, true);
    }
    const refused = result === "refused" ? this.view(snapshot).refused : null;
    this.#journal("model", result === "sent" || result === "in_force", refused);
    const detail = result === "refused" ? `combat stance ${this.chosen} refused: ${refused}`
      : result === "sent" ? `combat stance now ${this.chosen}: ${describeStance(stance)}`
      : result === "in_force" ? `combat stance ${this.chosen} already in force: ${describeStance(stance)}`
      : `combat stance ${this.chosen} chosen; it takes effect before the next step`;
    return { result, detail: detail + fights() };
  }
}
