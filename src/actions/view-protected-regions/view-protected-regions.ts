// List the protected regions the runtime's guards read (own and peers'), near a point of the bot's dimension.
import type { Bot } from "mineflayer";
import { defineAction } from "../action.js";
import { readProtectedRegions, type BlockCorner, type ProtectedRegion } from "../../world/protected-regions.js";
import {
  VIEW_PROTECTED_REGIONS,
  VIEW_PROTECTED_REGIONS_DESCRIPTION,
  VIEW_PROTECTED_REGIONS_LIMIT,
  parseViewProtectedRegionsRequest,
  viewProtectedRegionsAnnotations,
  viewProtectedRegionsInputSchema,
  viewProtectedRegionsResultSchema,
  type ListedProtectedRegion,
  type ViewProtectedRegionsRequest,
  type ViewProtectedRegionsResult,
} from "./contract.js";

/** Horizontal distance from a block to the nearest column of a box: 0 inside it. */
function horizontalBoxDistance(region: ProtectedRegion, center: BlockCorner): number {
  const dx = Math.max(region.min.x - center.x, 0, center.x - region.max.x);
  const dz = Math.max(region.min.z - center.z, 0, center.z - region.max.z);
  return Math.hypot(dx, dz);
}

/** A peer's id belongs to another bot's file, so it is listed as null: only an own id may be released here. */
function listedRegion(region: ProtectedRegion): ListedProtectedRegion {
  const { regionId, dimension, min, max, owner, label, heldBy, peer } = region;
  return { regionId: peer ? null : regionId, dimension, min: { ...min }, max: { ...max }, owner, label, heldBy, peer };
}

/** The point asked for, or the bot's block (floored, as every block position). */
function centerOf(bot: Bot, request: ViewProtectedRegionsRequest): BlockCorner {
  if (request.x !== undefined && request.y !== undefined && request.z !== undefined) return { x: request.x, y: request.y, z: request.z };
  const { x, y, z } = bot.entity.position.floored();
  return { x, y, z };
}

/** The regions of the bot's dimension within `radius` of the point, nearest first (own before peer when equal). */
export function viewProtectedRegions(bot: Bot, request: ViewProtectedRegionsRequest): ViewProtectedRegionsResult {
  const center = centerOf(bot, request);
  const near = readProtectedRegions(bot)
    .filter((region) => region.dimension === bot.game.dimension && (!request.peers_only || region.peer))
    .map((region) => ({ region, distance: horizontalBoxDistance(region, center) }))
    .filter(({ distance }) => distance <= request.radius)
    .sort((left, right) => left.distance - right.distance || Number(left.region.peer) - Number(right.region.peer));
  return {
    status: "succeeded",
    regions: near.slice(0, VIEW_PROTECTED_REGIONS_LIMIT).map(({ region }) => listedRegion(region)),
    truncated: near.length > VIEW_PROTECTED_REGIONS_LIMIT,
  };
}

export function createViewProtectedRegionsAction(bot: Bot) {
  return defineAction({ name: VIEW_PROTECTED_REGIONS, description: VIEW_PROTECTED_REGIONS_DESCRIPTION, inputSchema: viewProtectedRegionsInputSchema, resultSchema: viewProtectedRegionsResultSchema,
    formatResult: (result) => JSON.stringify(result), execution: { kind: "information" }, annotations: viewProtectedRegionsAnnotations,
    parse: parseViewProtectedRegionsRequest, execute: async (request, context) => { context.signal?.throwIfAborted(); return viewProtectedRegions(bot, request); } });
}
