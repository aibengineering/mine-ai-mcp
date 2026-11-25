// Claims read from signs beside doors: stored with their sign, kept in memory for the bot that reads them.
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { sameOwner } from "../world/protected-regions.js";
import type { SignClaim } from "../world/sign-claim.js";
import { forgetSign, guardedSignWrite, signKey, signWriteCount, writeSignRow, type SignObservation, type SignPosition } from "./sign-observations.js";
import type { SqlBotData } from "./sql-bot-data.js";

export interface StoredSign {
  readonly key: string;
  readonly dimension: string;
  readonly position: SignPosition;
  readonly block: string;
  readonly front: readonly string[];
  readonly back: readonly string[];
  readonly placedBy: string | null;
  readonly observedAt: string;
}

/** A claim as stored; whether it is the reading bot's own is `isOwnClaim`, never stored (a shared file serves two bots). */
export interface StoredClaim extends SignClaim {
  readonly dimension: string;
  readonly sign: SignPosition;
  readonly placedBy: string | null;
  readonly claimedAt: string;
  readonly checkedAt: string;
}

/** Own for `botId`: the owner line names it (usernames are case-insensitive), or it placed the sign. */
export function isOwnClaim(claim: Pick<StoredClaim, "owner" | "placedBy">, botId: string): boolean {
  return sameOwner(claim.owner, botId) || claim.placedBy === botId;
}

function writeClaimRow(database: DatabaseSync, sign: SignObservation, claim: SignClaim | null, at: Date): void {
  const key = signKey(sign.dimension, sign.position);
  if (claim === null) {
    database.prepare("DELETE FROM observed_claims WHERE sign_key = ?").run(key);
    return;
  }
  // A recomputed claim keeps when it was first seen; a new owner line is a new claim.
  database.prepare(`
    INSERT INTO observed_claims (sign_key, dimension, owner, kind, pending, min_x, min_y, min_z, max_x, max_y, max_z,
      door_x, door_y, door_z, claimed_at, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (sign_key) DO UPDATE SET
      claimed_at = CASE WHEN owner = excluded.owner THEN claimed_at ELSE excluded.claimed_at END,
      dimension = excluded.dimension, owner = excluded.owner, kind = excluded.kind, pending = excluded.pending,
      min_x = excluded.min_x, min_y = excluded.min_y, min_z = excluded.min_z,
      max_x = excluded.max_x, max_y = excluded.max_y, max_z = excluded.max_z,
      door_x = excluded.door_x, door_y = excluded.door_y, door_z = excluded.door_z, checked_at = excluded.checked_at
  `).run(key, sign.dimension, claim.owner, claim.kind, claim.pending ? 1 : 0,
    claim.min.x, claim.min.y, claim.min.z, claim.max.x, claim.max.y, claim.max.z,
    claim.door?.x ?? null, claim.door?.y ?? null, claim.door?.z ?? null, at.toISOString(), at.toISOString());
}

/**
 * Write a seen sign and its claim (or the claim's removal, `claim` null) in one transaction, so a crash leaves both
 * or neither. The sign row is written as `observeSign` writes it; failures are logged, never thrown.
 */
export function recordSignAndClaim(data: SqlBotData, sign: SignObservation, claim: SignClaim | null, at: Date): void {
  guardedSignWrite(data, "recordSignAndClaim", (database) => {
    writeSignRow(database, sign, null, at);
    writeClaimRow(database, sign, claim, at);
  });
}

const signRowSchema = z.object({
  sign_key: z.string(),
  dimension: z.string(),
  block_x: z.number().int(),
  block_y: z.number().int(),
  block_z: z.number().int(),
  block_name: z.string(),
  front_json: z.string(),
  back_json: z.string(),
  placed_by_bot_id: z.string().nullable(),
  observed_at: z.string(),
});
const signLines = z.array(z.string());

const claimRowSchema = z.object({
  dimension: z.string(),
  owner: z.string(),
  kind: z.enum(["structure", "area"]),
  pending: z.number().int(),
  min_x: z.number().int(), min_y: z.number().int(), min_z: z.number().int(),
  max_x: z.number().int(), max_y: z.number().int(), max_z: z.number().int(),
  door_x: z.number().int().nullable(), door_y: z.number().int().nullable(), door_z: z.number().int().nullable(),
  claimed_at: z.string(),
  checked_at: z.string(),
  block_x: z.number().int(), block_y: z.number().int(), block_z: z.number().int(),
  placed_by_bot_id: z.string().nullable(),
});

function parseSign(row: Record<string, unknown>): StoredSign {
  const parsed = signRowSchema.parse(row);
  return Object.freeze({
    key: parsed.sign_key,
    dimension: parsed.dimension,
    position: { x: parsed.block_x, y: parsed.block_y, z: parsed.block_z },
    block: parsed.block_name,
    front: signLines.parse(JSON.parse(parsed.front_json)),
    back: signLines.parse(JSON.parse(parsed.back_json)),
    placedBy: parsed.placed_by_bot_id,
    observedAt: parsed.observed_at,
  });
}

function parseClaim(row: Record<string, unknown>): StoredClaim {
  const parsed = claimRowSchema.parse(row);
  const door = parsed.door_x === null || parsed.door_y === null || parsed.door_z === null
    ? null : { x: parsed.door_x, y: parsed.door_y, z: parsed.door_z };
  return Object.freeze({
    owner: parsed.owner,
    kind: parsed.kind,
    pending: parsed.pending === 1,
    min: { x: parsed.min_x, y: parsed.min_y, z: parsed.min_z },
    max: { x: parsed.max_x, y: parsed.max_y, z: parsed.max_z },
    door,
    dimension: parsed.dimension,
    sign: { x: parsed.block_x, y: parsed.block_y, z: parsed.block_z },
    placedBy: parsed.placed_by_bot_id,
    claimedAt: parsed.claimed_at,
    checkedAt: parsed.checked_at,
  });
}

/** Every stored claim with its sign's cell and placer, in sign key order. */
export function listClaims(data: SqlBotData): StoredClaim[] {
  return data.read(`
    SELECT claim.dimension, claim.owner, claim.kind, claim.pending, claim.min_x, claim.min_y, claim.min_z,
      claim.max_x, claim.max_y, claim.max_z, claim.door_x, claim.door_y, claim.door_z, claim.claimed_at,
      claim.checked_at, sign.block_x, sign.block_y, sign.block_z, sign.placed_by_bot_id
    FROM observed_claims AS claim JOIN observed_signs AS sign USING (sign_key)
    ORDER BY claim.sign_key
  `).map(parseClaim);
}

function listSigns(data: SqlBotData): StoredSign[] {
  return data.read(`
    SELECT sign_key, dimension, block_x, block_y, block_z, block_name, front_json, back_json, placed_by_bot_id,
      observed_at
    FROM observed_signs ORDER BY sign_key
  `).map(parseSign);
}

const insideBox = (claim: StoredClaim, x: number, y: number, z: number) =>
  x >= claim.min.x && x <= claim.max.x && y >= claim.min.y && y <= claim.max.y && z >= claim.min.z && z <= claim.max.z;

/**
 * One bot's signs and claims, kept in memory: the watch compares every scan against them and keep-off asks about
 * claims for each target it weighs, far too often for a query. Reloaded after its own writes, and on `refresh()` when
 * the rows may have changed: another connection committed (hosts sharing one file, `--bot-data-scope shared`), as
 * `ProtectedRegionStore`, or another sign writer of this store did (read_signs, place_sign).
 */
export class SignMemory {
  readonly #data: SqlBotData;
  readonly #botId: string;
  #signs: ReadonlyMap<string, StoredSign> = new Map();
  #claims: readonly StoredClaim[] = [];
  #others: readonly StoredClaim[] = [];
  /** `#readVersion()` when the rows were loaded. */
  #loadedVersion: string;
  /** Nested `batch` calls running: their writes wait for one reload at the end. */
  #batchDepth = 0;
  #batchWrote = false;

  /** `botId`: the reading bot's username, which decides which claims are its own. */
  constructor(data: SqlBotData, botId: string) {
    this.#data = data;
    this.#botId = botId;
    this.#loadedVersion = this.#readVersion();
    this.#load();
  }

  /** Reloads when the rows may have changed since the last load; true when it did. */
  refresh(): boolean {
    const version = this.#readVersion();
    if (version === this.#loadedVersion) return false;
    this.#loadedVersion = version;
    this.#load();
    return true;
  }

  sign(key: string): StoredSign | null {
    return this.#signs.get(key) ?? null;
  }

  /**
   * Remembered signs of `dimension` within `radius` blocks horizontally (as the loaded-block scan measures it),
   * nearest first, at most `limit`.
   */
  signsNear(dimension: string, position: SignPosition, radius: number, limit: number): readonly StoredSign[] {
    const near: { sign: StoredSign; distanceSquared: number }[] = [];
    for (const sign of this.#signs.values()) {
      if (sign.dimension !== dimension) continue;
      const dx = sign.position.x - position.x;
      const dy = sign.position.y - position.y;
      const dz = sign.position.z - position.z;
      const horizontal = dx * dx + dz * dz;
      if (horizontal > radius * radius) continue;
      near.push({ sign, distanceSquared: horizontal + dy * dy });
    }
    near.sort((left, right) => left.distanceSquared - right.distanceSquared || left.sign.key.localeCompare(right.sign.key));
    return near.slice(0, Math.max(0, limit)).map((entry) => entry.sign);
  }

  /** Every stored claim, own ones included (the monitor shows them). */
  claims(): readonly StoredClaim[] {
    return this.#claims;
  }

  /** Others' claims in `dimension`: the ones keep-off and the facts use. */
  others(dimension: string): readonly StoredClaim[] {
    return this.#others.filter((claim) => claim.dimension === dimension);
  }

  /** The others' claim whose box holds this cell, or null. */
  at(dimension: string, x: number, y: number, z: number): StoredClaim | null {
    return this.#others.find((claim) => claim.dimension === dimension && insideBox(claim, x, y, z)) ?? null;
  }

  record(sign: SignObservation, claim: SignClaim | null, at: Date): void {
    recordSignAndClaim(this.#data, sign, claim, at);
    this.#reloadAfterOwnWrite();
  }

  forget(dimension: string, position: SignPosition): void {
    forgetSign(this.#data, dimension, position);
    this.#reloadAfterOwnWrite();
  }

  /**
   * Run `writes` with one reload after them instead of one per `record`/`forget` (a scan writes up to its cap: each
   * reload reads every row, 16 writes over 230 rows took 25 ms, measured 2026-11-25). Inside, the memory still shows
   * the rows as they were before the batch; the reload runs even when `writes` throws.
   */
  batch<T>(writes: () => T): T {
    this.#batchDepth += 1;
    try {
      return writes();
    } finally {
      this.#batchDepth -= 1;
      if (this.#batchDepth === 0 && this.#batchWrote) {
        this.#batchWrote = false;
        this.#reloadAfterOwnWrite();
      }
    }
  }

  /** A peer's commit before ours is read in the same load. */
  #reloadAfterOwnWrite(): void {
    if (this.#batchDepth > 0) {
      this.#batchWrote = true;
      return;
    }
    this.#loadedVersion = this.#readVersion();
    this.#load();
  }

  /**
   * `PRAGMA data_version` moves only when another connection commits; this connection's sign writes are counted apart
   * (`signWriteCount`). Read before each load, so a write landing between the two is seen at the next `refresh()`.
   */
  #readVersion(): string {
    return `${String(this.#data.read("PRAGMA data_version")[0]?.data_version)}|${signWriteCount(this.#data)}`;
  }

  #load(): void {
    this.#signs = new Map(listSigns(this.#data).map((sign) => [sign.key, sign]));
    this.#claims = Object.freeze(listClaims(this.#data));
    this.#others = Object.freeze(this.#claims.filter((claim) => !isOwnClaim(claim, this.#botId)));
  }
}
