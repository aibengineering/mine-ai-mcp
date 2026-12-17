/** Writes the complete gravity sweep from contract logs: bun src/world/block-classes-write.ts <version> <log>... */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import minecraftData from "minecraft-data";
import { z } from "zod";
import { isAir, isLiquid } from "./block-classification.js";
import { measuredResultObjects } from "./measured-lines.js";

const measurementSchema = z.strictObject({
  kind: z.literal("block-classes-falling"), version: z.string(), registryBlocks: z.number().int().positive(),
  slice: z.number().int().nonnegative(), slices: z.number().int().positive(),
  covered: z.array(z.string()), falling: z.array(z.string()), landed: z.array(z.string()),
  broke: z.array(z.string()), stayed: z.array(z.string()),
  timing: z.strictObject({
    fallTicks: z.array(z.strictObject({ name: z.string(), ticks: z.number().int().nonnegative() })),
    longestStillTicks: z.number().int().nonnegative(),
  }).optional(),
});

export type FallingMeasurement = z.infer<typeof measurementSchema>;

/** The measured answers a runtime can read without replaying the sweep. */
export interface BlockClassesFile {
  readonly version: string;
  readonly registryBlocks: number;
  readonly falling: readonly string[];
  readonly landed: readonly string[];
  readonly broke: readonly string[];
}

/** Registry blocks eligible for the gravity measurement, in id order. */
export function sweptBlocks(registry: Pick<ReturnType<typeof minecraftData>, "blocksArray">) {
  return registry.blocksArray.filter((block) => !isAir(block) && !isLiquid(block)).sort((a, b) => a.id - b.id);
}

/** Validate and merge one complete registry measurement. */
export function mergeBlockClasses(version: string, parts: readonly unknown[]): BlockClassesFile {
  const measurements = parts.filter((part) => typeof part === "object" && part !== null && "kind" in part && part.kind === "block-classes-falling")
    .map((part) => measurementSchema.parse(part));
  if (measurements.length === 0) throw new Error("no falling measurements");
  const expected = sweptBlocks(minecraftData(version)).map(({ name }) => name).sort();
  const first = measurements[0]!;
  const seen = new Set<number>();
  for (const part of measurements) {
    validatePart(version, part, first, expected.length);
    if (seen.has(part.slice)) throw new Error(`duplicate slice ${part.slice}`);
    seen.add(part.slice);
  }
  for (let index = 0; index < first.slices; index += 1) if (!seen.has(index)) throw new Error(`missing slice ${index}`);
  const covered = measurements.flatMap((part) => part.covered).sort();
  if (JSON.stringify(covered) !== JSON.stringify(expected)) throw new Error("covered names do not match one complete registry sweep");
  return {
    version, registryBlocks: expected.length,
    falling: measurements.flatMap((part) => part.falling).sort(),
    landed: measurements.flatMap((part) => part.landed).sort(),
    broke: measurements.flatMap((part) => part.broke).sort(),
  };
}

/** Refuse inconsistent metadata or answers not belonging to this slice's coverage. */
function validatePart(version: string, part: FallingMeasurement, first: FallingMeasurement, size: number): void {
  if (part.version !== version) throw new Error(`version ${part.version} differs from argument ${version}`);
  if (part.registryBlocks !== size) throw new Error(`registryBlocks ${part.registryBlocks} differs from registry ${size}`);
  if (part.slices !== first.slices) throw new Error("slices disagree");
  if (part.slice >= part.slices) throw new Error(`slice ${part.slice} outside slices ${part.slices}`);
  const covered = new Set(part.covered);
  for (const field of ["falling", "landed", "broke", "stayed"] as const) {
    if (new Set(part[field]).size !== part[field].length || part[field].some((name) => !covered.has(name))) {
      throw new Error(`${field} must contain unique covered names`);
    }
  }
  if (part.timing) {
    const samples = part.timing.fallTicks.map(({ name }) => name);
    if (new Set(samples).size !== samples.length || samples.length !== part.falling.length || samples.some((name) => !part.falling.includes(name))) {
      throw new Error("timing must contain one unique sample per falling name");
    }
  }
}

/** Validate logs before creating or replacing the output file. */
export function writeBlockClasses(version: string, logs: readonly string[], target: string): BlockClassesFile {
  if (!/^\d+\.\d+(\.\d+)?$/u.test(version)) throw new Error(`not a game version: ${JSON.stringify(version)}`);
  const file = mergeBlockClasses(version, logs.flatMap(measuredResultObjects));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `${JSON.stringify(file)}\n`);
  return file;
}

if (import.meta.main) {
  const [version, ...logs] = process.argv.slice(2);
  if (version === undefined || logs.length === 0) {
    console.error("Usage: bun src/world/block-classes-write.ts <version> <log>...");
    process.exit(2);
  }
  const target = new URL(`./data/block-classes/${version}.json`, import.meta.url);
  const file = writeBlockClasses(version, logs.map((path) => readFileSync(path, "utf8")), target.pathname);
  console.log(`${file.registryBlocks} blocks measured, ${file.falling.length} falling; wrote ${target.pathname}`);
}
