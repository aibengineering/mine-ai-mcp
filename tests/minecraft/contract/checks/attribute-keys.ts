/**
 * Every attribute the client holds for its own body is the server's own value (stuck a3 Task 10, plan 2026-12-04-stuck-a3).
 * Mineflayer files an entry of `entity_update_attributes` under the label the protocol's key mapper gives the packet's id
 * (`entities.js:599-603`). With a stale id table the entry of one attribute lands under another one's label (`max_health` as
 * `generic.safe_fall_distance`), and the fall rule read a health of 20 as a safe fall of 20 blocks. The check writes three attribute bases through
 * the operator's `/attribute`, waits until the client holds each under the label of its own name, then reads the server's total of every
 * key the client holds (`attribute @s <name> get`) and requires the same value: a label swap anywhere fails it, naming the key.
 * `max_health` goes first, so a swapped value is the first red; `safe_fall_distance` goes last because on an id the mapper lacks the key is a raw number.
 * No id and no label is typed: the names are the registry's (`attributesArray`), the label is the mapper's entry with that suffix.
 */
import assert from "node:assert/strict";
import minecraftData from "minecraft-data";
import type { Bot } from "mineflayer";
import { DEFAULT_MINECRAFT_VERSION } from "../../../../src/server/config.ts";
import { type Attribute, attributeValue } from "../../../../src/world/entity-attribute.ts";
import { waitServerTicks } from "../../drivers/server-ticks.ts";
import type { ContractCheck } from "../checks.ts";
import { type MeasureReader, attributeCommand, attributeOf, createMeasureReader } from "./combat-data-measure.ts";

const registry = minecraftData(DEFAULT_MINECRAFT_VERSION);
/** The reader's scale is `ATTRIBUTE_SCALE` (1e5) and its rounding four decimals: a difference above this is a different value. */
const TOLERANCE = 1e-4;
/** Server ticks a base-set command gets to reach the client before the wait ends (as the drivers' `ATTRIBUTE_APPLY_TICKS`). */
const ATTRIBUTE_APPLY_TICKS = 40;

type Field = { name: string; type: unknown };
type OwnAttributeBot = Pick<Bot, "time" | "entity">;

/** The `key` mapper of `packet_entity_update_attributes`: packet id to the label Mineflayer files the entry under. */
function attributeKeyLabels(): readonly string[] {
  const container = registry.protocol.play.toClient.types.packet_entity_update_attributes[1] as Field[];
  const properties = container.find((field) => field.name === "properties")!;
  const element = (properties.type as [string, { type: [string, Field[]] }])[1].type[1];
  const key = element.find((field) => field.name === "key")!;
  return Object.values((key.type as [string, { mappings: Record<string, string> }])[1].mappings);
}

/** The label of a registry name: the one mapper label whose text after the prefix is that name. */
export function attributeLabelOf(attribute: string): string {
  const labels = attributeKeyLabels().filter((label) => label.split(".").slice(1).join(".") === attribute);
  if (labels.length !== 1) throw new Error(`the packet key mapper has ${labels.length} labels for the attribute ${attribute}, expected one`);
  return labels[0]!;
}

/** The registry's default base of an attribute name. */
function registryDefault(attribute: string): number {
  const entry = registry.attributesArray.find(({ resource }) => resource === `minecraft:${attribute}`);
  if (entry === undefined) throw new Error(`no attribute ${attribute} in the ${DEFAULT_MINECRAFT_VERSION} registry`);
  return entry.default;
}

/** The operator command (no leading slash: `MeasureReader.send` adds it, a driver's chat gets `/`) that sets the own body's base of a registry name. */
export function attributeBaseSetCommand(attribute: string, value: number): string {
  return `attribute @s minecraft:${attribute} base set ${value}`;
}

/** The total value of each entry the own entity holds, by the key Mineflayer filed it under. */
function heldAttributes(bot: OwnAttributeBot): Record<string, number> {
  const attributes = (bot.entity as unknown as { attributes?: Record<string, Attribute> }).attributes ?? {};
  return Object.fromEntries(Object.entries(attributes).map(([key, attribute]) => [key, attributeValue(attribute)]));
}

/** A double's own error in a difference (`1.0001 - 1` is `1.0000000000331966e-4`) never pushes `10^-4` over the line. */
const FLOAT_SLACK = 1e-9;
const sameValue = (held: number, wanted: number) => Math.abs(held - wanted) <= TOLERANCE + FLOAT_SLACK;

/** The keys whose held value is not the server's (`null` or no entry: the server does not know the key). */
export function mislabeledKeys(held: Readonly<Record<string, number>>, server: Readonly<Record<string, number | null | undefined>>): string[] {
  return Object.keys(held).filter((key) => {
    const total = server[key];
    return total === null || total === undefined || !sameValue(held[key]!, total);
  });
}

/**
 * Waits until the own entity holds `label` with `value`. Ends by the server's clock (`waitServerTicks`: 40 ticks plus the time packet's margin, the stall
 * bound when the clock stops) and throws naming the label, the value wanted and what the client held; an aborted `signal` rejects.
 */
export async function waitForOwnAttribute(bot: OwnAttributeBot, label: string, value: number, signal?: AbortSignal): Promise<void> {
  const holds = () => {
    const held = heldAttributes(bot)[label];
    return held !== undefined && sameValue(held, value);
  };
  const waited = await waitServerTicks(bot, ATTRIBUTE_APPLY_TICKS, { signal, until: holds });
  // `waitForWorldAge` looks at `until` before the age each round, so a wait that ends `moved` never held the entry at its last look.
  if (waited === "until") return;
  const held = heldAttributes(bot)[label];
  throw new Error(`the client never held ${label} = ${value}: it held ${held === undefined ? "nothing" : held}${waited === "stalled" ? " (the server clock stopped)" : ""}`);
}

/** Sets the own body's base of a registry name through the reader, then waits until the client holds it under that name's label. */
export async function setOwnAttributeBase(bot: OwnAttributeBot, reader: Pick<MeasureReader, "send">, attribute: string, value: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const label = attributeLabelOf(attribute);
  reader.send(attributeBaseSetCommand(attribute, value));
  await waitForOwnAttribute(bot, label, value, signal);
}

/** The name the server knows a held key by: the label's text after its prefix; a key with no prefix (a raw id) is its own text and the server will not know it. */
function serverNameOfKey(key: string): string {
  const bare = key.replace(/^minecraft:/u, "");
  return bare.includes(".") ? bare.split(".").slice(1).join(".") : bare;
}

/** Each attribute the check changes, by how far from its registry default: the three values differ from each other and from every default. */
const CHANGES = [
  { attribute: "max_health", delta: 4, thenDefault: true },
  { attribute: "fall_damage_multiplier", delta: 2, thenDefault: false },
  { attribute: "safe_fall_distance", delta: 7, thenDefault: false },
] as const;

export const attributeKeys: ContractCheck = {
  name: "attribute-keys",
  // Our runtime would act on the health and the fall rule: the check reads the bare client.
  withoutRuntime: true,
  fixture: { cells: {}, carried: {}, position: [0.5, -60, 0.5] },
  waitsForFake: "the fake sends no entity_update_attributes beyond armour: the rule's inputs are exercised by fall-damage.test.ts",
  async run(subject) {
    const { bot } = subject;
    const reader = createMeasureReader(subject);
    const touched: string[] = [];
    try {
      for (const { attribute, delta, thenDefault } of CHANGES) {
        touched.push(attribute);
        await setOwnAttributeBase(bot, reader, attribute, registryDefault(attribute) + delta);
        if (thenDefault) await setOwnAttributeBase(bot, reader, attribute, registryDefault(attribute));
      }
      const held = heldAttributes(bot);
      const keys = Object.keys(held);
      const readings = await reader.read(keys.map((key) => attributeCommand("@s", serverNameOfKey(key), "total")));
      const server = Object.fromEntries(keys.map((key, index) => [key, attributeOf(readings[index]!)]));
      const wrong = mislabeledKeys(held, server);
      assert.deepEqual(wrong, [], `keys the client holds that are not the server's value: ${wrong.map((key) => `${key} client ${held[key]} server ${server[key]}`).join("; ")}`);
      return `${keys.length} keys equal to the server's totals: ${JSON.stringify(held)}`;
    } finally {
      for (const attribute of touched) reader.send(attributeBaseSetCommand(attribute, registryDefault(attribute)));
    }
  },
};
