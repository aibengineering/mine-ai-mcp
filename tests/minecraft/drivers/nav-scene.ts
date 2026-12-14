/**
 * What a navigation scene's YAML `params` hold (plan 2026-12-11-l5-death-trips-a2 Task 0) and the two pure rules a driver
 * applies to them: the call a leg sends (the `open_floor` field only when the contract under test has it) and which way
 * a walk took (the boxes its sampled positions stood in). Read through the arena frame, like every scene's coordinates.
 */
import { z } from "zod";
import { navigateInputSchema } from "../../../src/actions/navigate/contract.ts";
import { arenaActionInput } from "../arena/frame.ts";
import { arenaCell, arenaPoint } from "../arena/params.ts";
import type { ScenarioContext } from "../scenario.ts";

export type Point = readonly [number, number, number];
/** A box of block cells: `min` and `max` are the cells at its two corners, both inside it. */
export interface Box { readonly min: Point; readonly max: Point }

/** True on a `navigate` that has the `open_floor` field (Task 1): the old code's strict schema refuses a call that sends it. */
export const OPEN_FLOOR_SUPPORTED = "open_floor" in navigateInputSchema.shape;

const sorted = (a: Point, b: Point): Box => ({
  min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.min(a[2], b[2])],
  max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.max(a[2], b[2])],
});

function sceneSchema(context: Pick<ScenarioContext, "arena">) {
  const point = arenaPoint(context.arena);
  const box = z.strictObject({ from: point, to: point }).transform(({ from, to }) => sorted(from, to));
  const light = z.strictObject({ at: point, sky: z.number().int().optional(), block: z.number().int().optional(), blockMin: z.number().int().optional() });
  const call = z.strictObject({ action: z.string(), input: z.record(z.string(), z.unknown()) })
    .transform(({ action, input }) => ({ action, input: arenaActionInput(input, context.arena) }));
  const leg = z.strictObject({
    name: z.string(),
    /** Block runs the driver asks the server for before the walk (an op Actor sends `/fill`), read back before it starts. */
    fills: z.array(z.strictObject({ from: point, to: point, block: z.string() })).default([]),
    /** Single blocks the server sets during the trial, after the chunk was sent (`/setblock`). */
    place: z.array(z.strictObject({ at: point, block: z.string() })).default([]),
    /** Cells whose light must still read as the chunk held it after `place` (the premise: no light packet came). */
    staleLight: z.array(light).default([]),
    call,
    openFloor: z.boolean().default(false),
    expect: z.strictObject({
      status: z.enum(["succeeded", "failed"]).default("succeeded"),
      endY: z.number().int().optional(),
      endWithin: z.strictObject({ at: point, radius: z.number().positive() }).optional(),
      /** The one way the walk must take after the change, and the one the old code takes (the model's cheapest). */
      way: z.string().optional(),
      wayBefore: z.string().optional(),
    }),
  });
  return z.strictObject({
    hour: z.enum(["day", "night"]),
    /** The cell the Actor's feet are in when the trial starts. */
    start: point,
    air: z.array(point).default([]),
    solid: z.array(point).default([]),
    /** The state property a block must hold (S6: a door's `open`), as the game spells its value (`"true"`). */
    states: z.array(z.strictObject({ at: point, name: z.string(), value: z.string() })).default([]),
    /** A region the driver protects before the first leg (`protect_region`): the cave rule lets a house floor under a ridge stand only inside one. */
    protect: z.strictObject({ corner_a: arenaCell(context.arena), corner_b: arenaCell(context.arena), label: z.string() }).optional(),
    light: z.array(light).default([]),
    /** Cells along a line (x from `from` to `to`, at `from`'s y and z) that read block 0, and sky 0 by day. */
    darkRun: z.strictObject({ from: point, to: point, atLeast: z.number().int().positive(), rule: z.enum(["day", "night"]) }).optional(),
    /** Entities the driver must see loaded before it asks for a hunt. */
    entities: z.array(z.strictObject({ name: z.string(), at: point, radius: z.number().positive() })).default([]),
    ways: z.record(z.string(), z.array(box)).default({}),
    /** The routes' costs the author computed (the model of `nav-scene-model.ts`), kept beside the scene: leg name -> phase -> way -> ticks. */
    costs: z.record(z.string(), z.strictObject({ before: z.record(z.string(), z.number()), after: z.record(z.string(), z.number()) })).optional(),
    /** Server ticks the driver waits for light, blocks and entities to be read as expected. */
    settleTicks: z.number().int().positive(),
    legs: z.array(leg).min(1),
  });
}

export type NavScene = z.infer<ReturnType<typeof sceneSchema>>;
export type NavLeg = NavScene["legs"][number];

/** The scene's params with every coordinate in the lane's frame. */
export function navSceneParams(context: Pick<ScenarioContext, "scenario" | "arena">): NavScene {
  return sceneSchema(context).parse(context.scenario.params);
}

/** The input a leg sends: its own, plus `open_floor: true` for a navigate that asks for it on a contract that has the field. */
export function callInput(leg: Pick<NavLeg, "call" | "openFloor">, supported: boolean = OPEN_FLOOR_SUPPORTED): Record<string, unknown> {
  const withField = leg.openFloor && supported && leg.call.action === "navigate";
  return withField ? { ...leg.call.input, open_floor: true } : { ...leg.call.input };
}

/** What is wrong with a block's state property against the scene's rule, or null; `properties` is what the client's block reads (`getProperties()`). */
export function stateProblem(properties: Readonly<Record<string, unknown>> | undefined, rule: NavScene["states"][number]): string | null {
  const actual = properties?.[rule.name];
  if (actual === undefined) return `${rule.at.join(",")} has no ${rule.name} state`;
  return String(actual) === rule.value ? null : `${rule.at.join(",")} has ${rule.name}=${String(actual)}, wanted ${rule.value}`;
}

/** A cell's light as a reader gives it: null for a layer the client holds no data for. */
export interface CellLight { readonly sky: number | null; readonly block: number | null }

/** The dark cell of the plan's price (Task 2), the one rule of the driver, the model and the test: by day no light at all; at night, in the overworld, no block light. */
export function isDarkLight(light: CellLight, hour: NavScene["hour"]): boolean {
  return light.block === 0 && (hour === "night" || light.sky === 0);
}

/** How many cells on the scene's dark line (x from `from` to `to`, at `from`'s y and z) are dark. */
export function countDarkCells(run: NonNullable<NavScene["darkRun"]>, lightAtCell: (cell: Point) => CellLight): number {
  let count = 0;
  for (let x = run.from[0]; x <= run.to[0]; x++) if (isDarkLight(lightAtCell([x, run.from[1], run.from[2]]), run.rule)) count++;
  return count;
}

/** The names of the ways (sorted) whose boxes a sampled position stood in; a box holds the whole of each of its corner cells. */
export function wayTouched(samples: readonly (readonly number[])[], ways: Readonly<Record<string, readonly Box[]>>): string[] {
  const inside = ({ min, max }: Box, p: readonly number[]) => [0, 1, 2].every((axis) => p[axis]! >= min[axis]! && p[axis]! < max[axis]! + 1);
  return Object.entries(ways).filter(([, boxes]) => boxes.some((box) => samples.some((p) => inside(box, p)))).map(([name]) => name).sort();
}
