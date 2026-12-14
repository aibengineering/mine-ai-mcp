/** Refuse only matching groups whose loaded outer faces the movement policy cannot open. */
import type { Bot } from "mineflayer";
import type { Block } from "prismarine-block";
import { Vec3 } from "vec3";
import { asVec3, cellKey } from "../../../utils/index.js";
import { harvestToolsOf, toolClassOf } from "../../../world/block-kind.js";
import type { MovementPolicy, PolicyDecision } from "../../movements/policy.js";
import { isPassable } from "../../world/block-geometry.js";
import type { BlockPosition, LoadedBlock, WorldView } from "../../world/world.js";

export const SEALED_GROUP_LIMIT = 1024;

export interface SealingBlock {
  readonly name: string;
  readonly cause: string;
  readonly toolClass: ReturnType<typeof toolClassOf>;
  readonly tools: readonly string[];
}

export interface Seal {
  /** Face counts are internal evidence for combining multiple groups, not receipt fields. */
  readonly blocks: readonly (SealingBlock & { readonly faceCount: number })[];
  readonly toolClass: ReturnType<typeof toolClassOf>;
  readonly tools: readonly string[];
}

const FACES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const;
type RefusedFace = { readonly block: SealingBlock; count: number };

/** A boundary no carried tool can harvest, with the tools the game data says would. */
function unharvestableBlock(bot: Bot, name: string): SealingBlock {
  return { name, cause: "unharvestable", toolClass: toolClassOf(bot, name), tools: harvestToolsOf(bot, name) };
}

/** Preserve policy causes; only the policy's missing-harvest-tool refusal carries tool advice. */
function recordRefusal(bot: Bot, name: string, decision: Extract<PolicyDecision, { kind: "prohibited" }>, faces: Map<string, RefusedFace>): void {
  const missingTool = decision.cause === "unharvestable";
  const cause = missingTool ? "unharvestable" : decision.reason;
  const key = `${name}\0${cause}`;
  const known = faces.get(key);
  if (known) { known.count += 1; return; }
  faces.set(key, { count: 1, block: missingTool ? unharvestableBlock(bot, name) : { name, cause, toolClass: null, tools: [] } });
}

/** Sort the distinct boundary refusals and select the most frequent missing-tool block. */
function sealOf(faces: ReadonlyMap<string, RefusedFace>): Seal {
  const sorted = [...faces.values()].sort((a, b) => a.block.name.localeCompare(b.block.name) || a.block.cause.localeCompare(b.block.cause));
  let most: RefusedFace | undefined;
  for (const face of sorted) {
    if (face.block.cause === "unharvestable" && (most === undefined || face.count > most.count)) most = face;
  }
  return { blocks: sorted.map((face) => ({ ...face.block, faceCount: face.count })), toolClass: most?.block.toolClass ?? null, tools: most?.block.tools ?? [] };
}

/** The boundary words of a seal, shared by the scan's rejection and the collect refusal: each non-tool cause in brackets, then the tool-needing names, then the tool clause once. */
export function sealWallWords(seal: { readonly blocks: readonly { readonly name: string; readonly cause: string }[]; readonly toolClass: string | null }): string {
  const causes = seal.blocks.filter((block) => block.cause !== "unharvestable").map((block) => `${block.name} (${block.cause})`);
  const tools = seal.blocks.filter((block) => block.cause === "unharvestable").map((block) => block.name);
  const clause = seal.toolClass === null ? "" : `, which no carried tool can harvest (needs a ${seal.toolClass})`;
  return `${[...new Set([...causes, ...tools])].join(", ")}${clause}`;
}

/** The seal of digs refused for want of a harvest tool, from cell counts by registry block identity. */
export function unharvestableSeal(bot: Bot, cells: ReadonlyMap<number, number>): Seal {
  const faces = new Map<string, RefusedFace>();
  for (const [blockType, count] of cells) {
    const name = bot.registry.blocks[blockType]!.name;
    faces.set(name, { count, block: unharvestableBlock(bot, name) });
  }
  return sealOf(faces);
}

/** Cache the same answer for each discovered matching cell, including unknown or open groups. */
function cacheGroup(cache: Map<string, Seal | null>, group: ReadonlySet<string>, seal: Seal | null): Seal | null {
  for (const key of group) cache.set(key, seal);
  return seal;
}

/** Flood one bounded, six-connected group; unknown cells and openable outer faces never justify refusal. */
export function sealedGroup(bot: Bot, movements: MovementPolicy, world: WorldView, start: BlockPosition,
  matches: (block: Block) => boolean, cache: Map<string, Seal | null>): Seal | null {
  const key = cellKey(start);
  if (cache.has(key)) return cache.get(key)!;
  const first = bot.blockAt(asVec3(start));
  if (first === null || !matches(first)) return null;
  const group = new Set([key]);
  const queue = [asVec3(start)];
  const refused = new Map<string, RefusedFace>();
  const boundary: { name: string; position: Vec3; observation: LoadedBlock }[] = [];
  let open = false;
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const position = queue[cursor]!;
    for (const [x, y, z] of FACES) {
      const neighbor = new Vec3(position.x + x, position.y + y, position.z + z);
      const neighborKey = cellKey(neighbor);
      if (group.has(neighborKey)) continue;
      if (cache.has(neighborKey)) return cacheGroup(cache, group, cache.get(neighborKey)!);
      const observation = world.blockAt(neighbor.x, neighbor.y, neighbor.z);
      const block = observation.kind === "loaded" ? bot.blockAt(neighbor) : null;
      if (block === null) { open = true; continue; }
      if (matches(block)) {
        group.add(neighborKey);
        queue.push(neighbor);
        continue;
      }
      if (isPassable(observation)) { open = true; continue; }
      if (observation.kind === "loaded") boundary.push({ name: block.name, position: neighbor, observation });
    }
    if (group.size > SEALED_GROUP_LIMIT) return cacheGroup(cache, group, null);
  }
  if (open) return cacheGroup(cache, group, null);
  for (const face of boundary) {
    const decision = movements.evaluateBreak(face.observation, face.position, world).decision;
    if (decision.kind !== "prohibited") return cacheGroup(cache, group, null);
    recordRefusal(bot, face.name, decision, refused);
  }
  return cacheGroup(cache, group, sealOf(refused));
}
