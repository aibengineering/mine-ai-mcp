/** Pure observed-footing predicate, usable by a frozen residual witness. */
export interface StagingFooting {
  readonly live: boolean;
  readonly groundedAtColumn: boolean;
  readonly removed: 0 | 1 | 2;
  readonly column: readonly ("support" | "air" | "unknown")[];
  readonly clear: boolean;
}

export function matchesStagingFooting(input: StagingFooting): boolean {
  return input.live && input.groundedAtColumn && input.clear && input.column.length === 3 &&
    input.column.every((cell, index) => cell === (index < 3 - input.removed ? "support" : "air"));
}

/** The server query shared by the driver and the frozen stream judge. */
export function stagingFootingQuery(column: readonly [number, number, number], removed: 0 | 1 | 2): string {
  const [x, y, z] = column, feet = y + 3 - removed;
  const blocks = [0, 1, 2].map(i => `block ${x} ${y + i} ${z} minecraft:${i < 3 - removed ? "end_stone" : "air"}`);
  return ["entity @s[nbt={OnGround:1b}]", ...blocks,
    `block ${x} ${feet} ${z} minecraft:air`, `block ${x} ${feet + 1} ${z} minecraft:air`].join(" if ");
}

interface Row { readonly kind: string; readonly data: unknown }
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value)) : {};

/** A lost item is not a failed break, provided the exact cell is in the real collection receipt. */
export function confirmsCollection(result: unknown, cell: { x: number; y: number; z: number }): boolean {
  const data = object(result);
  if (data.status === "succeeded") return true;
  const broken = object(data.collected).brokenAt;
  return data.status === "partial" && Array.isArray(broken) && broken.some(value => {
    const position = object(value);
    return position.x === cell.x && position.y === cell.y && position.z === cell.z;
  });
}

/** A query belongs to its exact earlier send and is true only on its recorded server answer. */
function queryAnswer(rows: readonly Row[], start: number, id: string, query: string, feet?: number): number {
  const sent = rows.findIndex((row, i) => i > start && row.kind === "query" && object(row.data).id === id && object(row.data).condition === query);
  if (sent < 0) return -1;
  const index = rows.findIndex((row, i) => i > sent && row.kind === "answer" && object(row.data).id === id);
  if (index < 0) return -1;
  const answer = object(object(rows[index]!.data).answer), position = object(answer.position);
  if (answer.matched !== true || (feet !== undefined &&
    (typeof position.x !== "number" || Math.floor(position.x) !== 12 || position.y !== feet ||
     typeof position.z !== "number" || Math.floor(position.z) !== 0))) return -1;
  return index;
}

/** Find the native call, its air packet, succeeded response and correlated post-packet query. */
function removal(rows: readonly Row[], start: number, y: number): number {
  const call = rows.findIndex((row, i) => {
    const data = object(row.data), input = object(data.input);
    return i > start && row.kind === "call" && data.action === "collect_block" &&
      input.block_name === "end_stone" && input.x === 12 && input.y === y && input.z === 0;
  });
  if (call < 0) return -1;
  const id = object(rows[call]!.data).id;
  const packet = rows.findIndex((row, i) => {
    const data = object(row.data), value = object(data.value), location = object(value.location);
    return i > call && row.kind === "packet" && data.name === "block_change" && value.type === 0 &&
      location.x === 12 && location.y === y && location.z === 0;
  });
  if (packet < 0) return -1;
  const response = rows.findIndex((row, i) => i > packet && row.kind === "response" && object(row.data).id === id &&
    confirmsCollection(object(object(row.data).result).result, { x: 12, y, z: 0 }));
  return response < 0 ? -1 : queryAnswer(rows, response, `staging${y}`, `block 12 ${y} 0 minecraft:air`);
}

/** Initial footing comes from the recorder's loaded client view, never a candidate assertion. */
function initialFooting(rows: readonly Row[]): boolean {
  if (rows[0]?.kind !== "start" || rows.some(row => row.kind === "death")) return false;
  const snapshot = object(object(rows[0].data).snapshot), position = object(snapshot.position);
  const cells = snapshot.cells;
  if (snapshot.dimension !== "the_end" || typeof snapshot.health !== "number" || snapshot.health <= 0 ||
    snapshot.onGround !== true || typeof position.x !== "number" || Math.floor(position.x) !== 12 ||
    position.y !== 64 || typeof position.z !== "number" || Math.floor(position.z) !== 0 ||
    !Array.isArray(cells) || cells.length !== 5) return false;
  return cells.every((value, i) => {
    const cell = object(value), point = object(cell.position);
    return point.x === 12 && point.y === 61 + i && point.z === 0 &&
      cell.name === (i < 3 ? "end_stone" : "air") && Number.isSafeInteger(cell.stateId);
  });
}

/** Read the fixture condition and the actual staging and crystal calls from the sealed stream. */
export function judge(rows: readonly Row[]): { condition: boolean; exercised: boolean; success: boolean } {
  let cursor = initialFooting(rows) ? queryAnswer(rows, 0, "footing0", stagingFootingQuery([12, 61, 0], 0), 64) : -1;
  if (cursor >= 0) cursor = removal(rows, cursor, 63);
  if (cursor >= 0) cursor = queryAnswer(rows, cursor, "footing1", stagingFootingQuery([12, 61, 0], 1), 63);
  if (cursor >= 0) cursor = removal(rows, cursor, 62);
  if (cursor >= 0) cursor = queryAnswer(rows, cursor, "footing2", stagingFootingQuery([12, 61, 0], 2), 62);
  const condition = cursor >= 0;
  const nav = condition ? rows.findIndex((row, i) => i > cursor && row.kind === "call" && object(row.data).action === "navigate") : -1;
  const exercised = nav >= 0;
  const input = object(object(rows[nav]?.data).input);
  const success = exercised && input.x === 12 && input.y === 62 && input.z === 0 && input.range === 1 && input.build === true &&
    crystalSucceeded(rows, nav) && !rows.some(row => row.kind === "death");
  return { condition, exercised, success };
}

/** A succeeded next crystal requires the server's removal, both body releases and grounded handback. */
function crystalSucceeded(rows: readonly Row[], nav: number): boolean {
  const id = object(rows[nav]!.data).id;
  const released = (row: Row, requestId: unknown) => {
    const data = object(row.data), status = object(data.status), owner = object(status.owner);
    return row.kind === "receipt" && data.kind === "claim" && data.source === "body" &&
      object(status.request).requestId === requestId && owner.current === null && owner.reserved === null;
  };
  const handedBack = (start: number, end: number, requestId: unknown, action: string) => {
    let lastClaim = -1;
    for (let i = start + 1; i < end; i += 1) {
      const row = rows[i]!, data = object(row.data), status = object(data.status);
      if (row.kind === "receipt" && data.kind === "claim" && data.source === "body" &&
        object(status.request).requestId === requestId && object(status.owner).current === action) lastClaim = i;
    }
    if (lastClaim < 0) return false;
    const later = rows.slice(lastClaim + 1, end), claims = later.filter(row => {
      const data = object(row.data);
      return row.kind === "receipt" && data.kind === "claim" && data.source === "body";
    });
    return claims.filter(row => released(row, requestId)).length === 1 &&
      claims.length > 0 && released(claims[claims.length - 1]!, requestId);
  };
  const navResponse = rows.findIndex((row, i) => i > nav && row.kind === "response" && object(row.data).id === id &&
    object(object(object(row.data).result).result).status === "succeeded");
  const navRequestId = object(object(rows[navResponse]?.data).result).requestId;
  if (navResponse < 0 || !Number.isSafeInteger(navRequestId) ||
    !handedBack(nav, navResponse, navRequestId, "navigate")) return false;
  const crystal = rows.findIndex((row, i) => i > navResponse && row.kind === "call" && object(row.data).action === "destroy_end_crystal");
  if (crystal < 0) return false;
  const request = object(rows[crystal]!.data), input = object(request.input), target = input.entity_id;
  if (!Number.isSafeInteger(target) || input.weapon !== "melee" || input.approach !== "staircase") return false;
  const entities = object(object(rows[0]!.data).snapshot).entities;
  if (!Array.isArray(entities)) return false;
  const declared = entities.filter(value => {
    const entity = object(value), position = object(entity.position);
    return entity.name === "end_crystal" && position.x === 0.5 && position.y === 64 && position.z === 20.5;
  });
  if (declared.length !== 1 || object(declared[0]).id !== target) return false;
  const packet = rows.findIndex((row, i) => {
    const data = object(row.data), entities = object(data.value).entityIds;
    return i > crystal && row.kind === "packet" && data.name === "entity_destroy" && Array.isArray(entities) && entities.includes(target);
  });
  const response = rows.findIndex((row, i) => i > packet && row.kind === "response" && object(row.data).id === request.id &&
    object(object(object(row.data).result).result).status === "succeeded" &&
    object(object(object(object(row.data).result).result).combat).outcome === "crystal_destroyed");
  const crystalRequestId = object(object(rows[response]?.data).result).requestId;
  return packet >= 0 && response >= 0 && Number.isSafeInteger(crystalRequestId) &&
    handedBack(crystal, response, crystalRequestId, "destroy_end_crystal") &&
    queryAnswer(rows, response, "crystal-ground", "entity @s[nbt={OnGround:1b}]") >= 0;
}
