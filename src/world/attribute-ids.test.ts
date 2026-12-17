import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { createDeserializer } from "minecraft-protocol";

// The entity-attribute id table the server sends (`packet_entity_update_attributes`) is minecraft-data's mapper for 1.21.4. Each
// test below reads the server's own registry (`attributesArray`, the `--reports` order of the 1.21.4 server), never a typed id.
// Stuck a3 Task 9 (plan 2026-12-04-stuck-a3): the shipped mapper held the 1.21.1 list of 22 names, so `max_health` (id 18 on the
// server) was labelled `generic.safe_fall_distance`.
const MINECRAFT_VERSION = "1.21.4";
const registry = minecraftData(MINECRAFT_VERSION);
const ATTRIBUTE_PREFIXES = ["generic", "player", "zombie"] as const;

type Field = { name: string; type: unknown };

// The 22 labels the unpatched mapper held (a copy of its `mappings` from before the patch: fixed history, data, not behaviour).
const OLD_LABELS = [
  "generic.armor",
  "generic.armor_toughness",
  "generic.attack_damage",
  "generic.attack_knockback",
  "generic.attack_speed",
  "player.block_break_speed",
  "player.block_interaction_range",
  "player.entity_interaction_range",
  "generic.fall_damage_multiplier",
  "generic.flying_speed",
  "generic.follow_range",
  "generic.gravity",
  "generic.jump_strength",
  "generic.knockback_resistance",
  "generic.luck",
  "generic.max_absorption",
  "generic.max_health",
  "generic.movement_speed",
  "generic.safe_fall_distance",
  "generic.scale",
  "zombie.spawn_reinforcements",
  "generic.step_height",
] as const;

// The attribute keys `src/` reads, each with its file: a key a new reader uses is added here.
const KEYS_READ_BY_SOURCE = [
  "generic.safe_fall_distance", // src/world/fall-damage.ts
  "generic.fall_damage_multiplier", // src/world/fall-damage.ts
  "generic.armor", // src/world/armour-points.ts
  "generic.armor_toughness", // src/world/armour-points.ts
  "generic.scale", // src/world/eyes-in-water.ts
] as const;

function attributeKeyMappings(): Record<string, string> {
  const container = registry.protocol.play.toClient.types.packet_entity_update_attributes[1] as Field[];
  const properties = container.find((field) => field.name === "properties");
  assert.ok(properties, "packet_entity_update_attributes has a properties field");
  const element = (properties.type as [string, { type: [string, Field[]] }])[1].type[1];
  const key = element.find((field) => field.name === "key");
  assert.ok(key, "the properties element has a key field");
  return (key.type as [string, { mappings: Record<string, string> }])[1].mappings;
}

function suffixOf(resource: string): string {
  return resource.replace("minecraft:", "");
}

test("the attribute key mapper lists the registry in order", () => {
  const mappings = attributeKeyMappings();
  const ids = Object.keys(mappings).map(Number).sort((a, b) => a - b);
  assert.equal(ids.length, registry.attributesArray.length);
  assert.deepEqual(ids, registry.attributesArray.map((_, index) => index));
  registry.attributesArray.forEach((attribute, index) => {
    const label = mappings[String(index)];
    const [prefix, ...rest] = label.split(".");
    assert.ok((ATTRIBUTE_PREFIXES as readonly string[]).includes(prefix), `id ${index} label ${label} has a known prefix`);
    assert.equal(rest.join("."), suffixOf(attribute.resource), `id ${index} label ${label} names ${attribute.resource}`);
  });
});

test("old labels are kept: each one sits at the registry index of its own attribute name", () => {
  const mappings = attributeKeyMappings();
  for (const oldLabel of OLD_LABELS) {
    const suffix = oldLabel.split(".").slice(1).join(".");
    const index = registry.attributesArray.findIndex((attribute) => suffixOf(attribute.resource) === suffix);
    assert.notEqual(index, -1, `${oldLabel} names a registry attribute`);
    assert.equal(mappings[String(index)], oldLabel);
  }
});

test("the real parser reads the server's ids", () => {
  const packetName = "entity_update_attributes";
  const packetMappings = (registry.protocol.play.toClient.types.packet[1] as Field[])[0].type as [string, { mappings: Record<string, string> }];
  const packetHex = Object.entries(packetMappings[1].mappings).find(([, name]) => name === packetName);
  assert.ok(packetHex, `the packet mapping holds ${packetName}`);
  const packetId = Number(packetHex[0]);
  // The package's `States` enum is not exported from its typings; its PLAY value is the string "play".
  const state = "play" as NonNullable<Parameters<typeof createDeserializer>[0]["state"]>;
  // `noErrorLogging` is not in the typings, so the options go through a variable (no excess-property check); no custom packets.
  const options = { state, version: MINECRAFT_VERSION, isServer: false, customPackets: undefined, noErrorLogging: true };
  const deserializer = createDeserializer(options);
  const parseKey = (keyId: number) => {
    const buffer = Buffer.concat([
      varint(packetId),
      varint(7), // entity id
      varint(1), // one property
      varint(keyId),
      f64(20),
      varint(0), // no modifiers
    ]);
    const packet = deserializer.parsePacketBuffer(buffer) as { data: { params: { properties: Array<{ key: string }> } } };
    return packet.data.params.properties[0].key;
  };
  const indexOf = (name: string) => registry.attributesArray.findIndex((attribute) => attribute.resource === `minecraft:${name}`);
  assert.equal(parseKey(indexOf("max_health")), "generic.max_health");
  assert.equal(parseKey(indexOf("safe_fall_distance")), "generic.safe_fall_distance");
  assert.equal(parseKey(indexOf("fall_damage_multiplier")), "generic.fall_damage_multiplier");
  assert.equal(parseKey(indexOf("movement_speed")), "generic.movement_speed");
  assert.equal(parseKey(indexOf("scale")), "generic.scale");
  assert.equal(parseKey(indexOf("armor")), "generic.armor");
  assert.equal(parseKey(indexOf("armor_toughness")), "generic.armor_toughness");
  // The limit: an id past the server's registry (a mod's attribute) has no label; the parser keeps the raw id as its key.
  assert.equal(parseKey(registry.attributesArray.length), registry.attributesArray.length);
});

test("keys the source reads are the registry's names", () => {
  const mappings = attributeKeyMappings();
  for (const key of KEYS_READ_BY_SOURCE) {
    const index = registry.attributesArray.findIndex((attribute) => attribute.resource === `minecraft:${key.split(".").slice(1).join(".")}`);
    assert.notEqual(index, -1, `${key} names a registry attribute`);
    assert.equal(mappings[String(index)], key);
  }
});

function varint(value: number): Buffer {
  const bytes: number[] = [];
  let rest = value;
  do {
    let byte = rest & 0x7f;
    rest >>>= 7;
    if (rest !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (rest !== 0);
  return Buffer.from(bytes);
}

function f64(value: number): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleBE(value);
  return buffer;
}
