// Combat stances as data: a name and a partial set of the runtime's combat policy fields (spec
// 2026-11-08-p4-06d-combat-stance, D1 and D3). The brain talks MCP only (ADR-003): it names no runtime
// import; the runtime checks field names and values when a stance is applied.

/** One field's value, as the runtime's combat policy writes it. */
export type StanceValue = string | number | boolean | { readonly dig?: boolean; readonly place?: boolean };

/** A stance: a name and the fields it sets. Fields it does not name keep the live defaults. */
export interface CombatStance {
  readonly name: string;
  readonly combat: Readonly<Record<string, StanceValue>>;
}

/** What the model sees of the chosen stance (brain-enriched, not an MCP field). */
export interface CombatStanceView {
  readonly name: string;
  readonly inForce: boolean;
  readonly refused: string | null;
  readonly configured: Readonly<Record<string, StanceValue>> | null;
  readonly fights: string | null;
}

/** The persona's own stances as `stancesOf` reads them: only the field `combatStances` is needed. */
interface StancePersona {
  readonly combatStances?: Readonly<Record<string, Readonly<Record<string, StanceValue>>>>;
}

/** The built-in stances. `balanced` is the runtime's defaults, so it names no field the defaults lack. */
export const BUILT_IN_STANCES: readonly CombatStance[] = Object.freeze([
  Object.freeze({
    name: "stand_and_fight",
    combat: Object.freeze({
      engagement: "respond_to_threats",
      hide: "when_recovery_possible",
      engage_min_health: 6,
      critical_health: 4,
      recover_to_health: 12,
      prefer_ranged: false,
      fight_margin: 1.0,
    }),
  }),
  Object.freeze({
    name: "balanced",
    combat: Object.freeze({
      engagement: "respond_to_threats",
      hide: "when_recovery_possible",
      engage_min_health: 12,
      critical_health: 8,
      recover_to_health: 18,
      prefer_ranged: false,
    }),
  }),
  Object.freeze({
    name: "defend_and_run",
    combat: Object.freeze({
      engagement: "defend_only",
      hide: "when_exposed",
      engage_min_health: 16,
      critical_health: 12,
      recover_to_health: 20,
      prefer_ranged: true,
      fight_margin: 2.5,
    }),
  }),
]);

/** The built-ins, then the persona's own stances: a persona stance of a built-in name replaces it in place. */
export function stancesOf(persona: StancePersona): readonly CombatStance[] {
  const own = Object.entries(persona.combatStances ?? {}).map(([name, combat]) => ({ name, combat }));
  const replaced = BUILT_IN_STANCES.map((built) => own.find((mine) => mine.name === built.name) ?? built);
  const appended = own.filter((mine) => !BUILT_IN_STANCES.some((built) => built.name === mine.name));
  return [...replaced, ...appended];
}

/** Lower case, with every character that is not a letter or digit dropped. */
export function normaliseStanceName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/gu, "");
}

/** The stance named exactly, else the one whose normalised name matches. */
export function findStance(stances: readonly CombatStance[], name: string): CombatStance | undefined {
  const exact = stances.find((stance) => stance.name === name);
  if (exact) return exact;
  const wanted = normaliseStanceName(name);
  return stances.find((stance) => normaliseStanceName(stance.name) === wanted);
}

/** The engagement's phrase (spec D3); null for an engagement it does not describe. */
export function engagementPhrase(value: unknown): string | null {
  if (value === "respond_to_threats") return "goes after hostile mobs near it";
  if (value === "defend_only") return "fights only what attacks it";
  return null;
}

const PHRASE_FIELDS = [
  "engagement",
  "engage_min_health",
  "critical_health",
  "recover_to_health",
  "hide",
  "prefer_ranged",
  "fight_margin",
  "melee",
  "bow",
  "shield",
  "retreat",
  "recover",
] as const;

/** One field's phrase (spec D3), or null when the field says nothing the model must read. */
function phraseOf(field: string, value: StanceValue): string | null {
  switch (field) {
    case "engagement":
      return engagementPhrase(value) ?? `engagement ${String(value)}`;
    case "engage_min_health":
      return typeof value === "number" ? `pursues only at health ${String(value)} or more` : null;
    case "critical_health":
      return typeof value === "number" ? `takes cover or runs below health ${String(value)}` : null;
    case "recover_to_health":
      return typeof value === "number" ? `heals to ${String(value)} before fighting again` : null;
    case "hide":
      if (value === "never") return "never hides";
      if (value === "when_recovery_possible") return "hides to heal when it can, and from a shooter when it cannot heal";
      if (value === "when_exposed") return "hides as soon as it is exposed";
      return `hide ${String(value)}`;
    case "prefer_ranged":
      if (value === true) return "shoots from a distance when it carries a bow and arrows, else fights up close";
      if (value === false) return "fights up close";
      return `prefer_ranged ${String(value)}`;
    case "fight_margin":
      return typeof value === "number"
        ? `takes on a mob only when its health is at least ${String(value)} times what the fight would cost`
        : null;
    case "melee":
    case "bow":
    case "shield":
      return value === false ? `no ${field}` : null;
    case "retreat":
      return value === false ? "never backs off" : null;
    case "recover":
      return value === "never" ? "never stops to heal" : null;
    default:
      return null;
  }
}

/** The stance's facts, in spec D3 order; `short` keeps the four fields the condition line shows. */
export function describeStance(stance: CombatStance, options: { readonly short?: boolean } = {}): string {
  const shortFields = ["engagement", "engage_min_health", "critical_health", "prefer_ranged"];
  const named = Object.keys(stance.combat);
  const fields = options.short ? shortFields : named;
  const known = PHRASE_FIELDS.filter((field) => fields.includes(field));
  const phrases = known.flatMap((field) => {
    const phrase = phraseOf(field, stance.combat[field] as StanceValue);
    return phrase === null ? [] : [phrase];
  });
  if (options.short) return phrases.join(", ");
  const others = named.filter((field) => !(PHRASE_FIELDS as readonly string[]).includes(field));
  for (const field of others) {
    const value = stance.combat[field] as StanceValue;
    phrases.push(
      typeof value === "object"
        ? `${field} ${Object.entries(value).map(([key, flag]) => `${key} ${String(flag)}`).join(" ")}`
        : `${field} ${String(value)}`,
    );
  }
  return phrases.join(", ");
}

/** The stance's merged fields over the live defaults, and what is wrong with them (spec D2). */
export function wantedCombat(
  stance: CombatStance,
  defaults: Readonly<Record<string, unknown>>,
): { combat: Record<string, unknown>; unknown: string[]; invalid: string | null } {
  const unknown = Object.keys(stance.combat).filter((field) => !(field in defaults));
  const combat: Record<string, unknown> = { ...defaults };
  for (const [field, value] of Object.entries(stance.combat)) {
    if (!(field in defaults)) continue;
    const base = defaults[field];
    const terrainBase = typeof base === "object" && base !== null ? base : {};
    combat[field] =
      typeof value === "object" && value !== null && field === "terrain"
        ? { ...terrainBase, ...value }
        : value;
  }
  const engage = combat.engage_min_health;
  const recover = combat.recover_to_health;
  const invalid =
    typeof engage === "number" && typeof recover === "number" && recover < engage
      ? `recover_to_health ${String(recover)} is below engage_min_health ${String(engage)}`
      : null;
  return { combat, unknown, invalid };
}

/** The live defaults with dotted overrides (`"terrain.dig": false`) laid over them. */
export function configuredCombat(
  defaults: Readonly<Record<string, unknown>>,
  set: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const configured: Record<string, unknown> = { ...defaults };
  for (const [key, value] of Object.entries(set)) {
    const [head, leaf] = key.split(".");
    if (leaf === undefined) {
      configured[key] = value;
      continue;
    }
    const base = configured[head];
    const nested = typeof base === "object" && base !== null ? base : {};
    configured[head] = { ...nested, [leaf]: value };
  }
  return configured;
}
