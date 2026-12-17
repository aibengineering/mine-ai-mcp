// Shared frozen input arrangement for supported staging controls.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { residualDigest } from "./residual-verification.ts";

/** Build the recorded floor, column and crystal support in the shared fake's cell format. */
export function stagingCells(minZ: number, column: boolean): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -15; x <= 15; x++) for (let z = minZ; z <= 36; z++) cells[`${x},60,${z}`] = "end_stone";
  if (column) for (let y = 61; y <= 63; y++) cells[`12,${y},0`] = "end_stone";
  for (let x = -1; x <= 1; x++) for (let z = 19; z <= 21; z++)
    for (let y = 55; y <= 62; y++) cells[`${x},${y},${z}`] = "obsidian";
  cells["0,63,20"] = "bedrock";
  return cells;
}

/** Deliver software-control input through the same external manifest boundary as native runs. */
export function stagingInput(artifacts: string, scenario: string, rate: number): void {
  const input = path.join(artifacts, "input"), frozen = path.join(input, "residual-source");
  mkdirSync(frozen, { recursive: true });
  const source = readFileSync(path.join(import.meta.dirname, "supported-staging-condition.ts"), "utf8");
  writeFileSync(path.join(frozen, "supported-staging-condition.ts"), source);
  const manifest = JSON.stringify({ version: 1, sourceHead: "a".repeat(40), scenario, rate,
    conditionEntry: "supported-staging-condition.ts", files: { "supported-staging-condition.ts": residualDigest(source) } });
  process.env.MINE_AI_RESIDUAL_INPUT = path.join(input, "manifest.json");
  writeFileSync(process.env.MINE_AI_RESIDUAL_INPUT, manifest);
  process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST = residualDigest(manifest);
}
