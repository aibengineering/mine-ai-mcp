/**
 * Runs a navigation scene (plan 2026-12-11-l5-death-trips-a2 Task 0): asserts what the scene stands on first (S6: the hour,
 * the Actor's cell, the cells and light under test, the entities a hunt needs), then each leg: blocks the server is asked for,
 * one action, and what the walk did (the cell it ended in, and the way its sampled positions stood in). Every wait counts
 * server ticks and stops at the stalled-clock bound (S1).
 */
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { chunkLightAt, lightAt } from "../../../src/world/light.ts";
import { dayPhase } from "../../../src/world/daylight.ts";
import type { ScenarioContext } from "../scenario.ts";
import { callInput, countDarkCells, isDarkLight, navSceneParams, stateProblem, wayTouched, type NavLeg, type NavScene, type Point } from "./nav-scene.ts";
import { createSearchLog, type SearchStart } from "./nav-scene-searches.ts";
import { waitServerTicks } from "./server-ticks.ts";

type LightRule = NavScene["light"][number];

const vec = ([x, y, z]: readonly number[]) => new Vec3(x!, y!, z!);

function lightProblem(context: ScenarioContext, rule: LightRule, read: typeof lightAt = lightAt): string | null {
  const light = read(context.bot, vec(rule.at));
  const show = `${rule.at.join(",")} reads sky ${light.sky} block ${light.block}`;
  if (rule.sky !== undefined && light.sky !== rule.sky) return `${show}, wanted sky ${rule.sky}`;
  if (rule.block !== undefined && light.block !== rule.block) return `${show}, wanted block ${rule.block}`;
  if (rule.blockMin !== undefined && (light.block === null || light.block < rule.blockMin)) return `${show}, wanted block at least ${rule.blockMin}`;
  return null;
}

/** How many cells along the scene's dark line read block 0 (and sky 0 by day): the count the plan asks the driver to state. */
const darkCells = (context: ScenarioContext, run: NonNullable<NavScene["darkRun"]>) => countDarkCells(run, (cell) => lightAt(context.bot, vec(cell)));

const emptyAt = (context: ScenarioContext, cell: Point) => context.bot.blockAt(vec(cell))?.boundingBox === "empty";
const solidAtCell = (context: ScenarioContext, cell: Point) => context.bot.blockAt(vec(cell))?.boundingBox === "block";

/** Everything the scene needs before its first leg, as problems; empty when the scene stands as written. */
function problemsOf(context: ScenarioContext, scene: NavScene): string[] {
  const { bot } = context;
  const problems: string[] = [];
  const phase = dayPhase(bot.time.timeOfDay);
  if (phase !== scene.hour) problems.push(`the hour is ${phase} (time of day ${bot.time.timeOfDay}), the scene is ${scene.hour}`);
  const feet = [Math.floor(bot.entity.position.x), Math.floor(bot.entity.position.y + 0.01), Math.floor(bot.entity.position.z)];
  if (feet.join(",") !== scene.start.join(",")) problems.push(`the Actor's feet are in ${feet.join(",")}, not ${scene.start.join(",")}`);
  for (const cell of scene.air) if (!emptyAt(context, cell)) problems.push(`${cell.join(",")} is not empty`);
  for (const cell of scene.solid) if (!solidAtCell(context, cell)) problems.push(`${cell.join(",")} is not solid`);
  for (const rule of scene.states) { const problem = stateProblem(context.bot.blockAt(vec(rule.at))?.getProperties(), rule); if (problem) problems.push(problem); }
  for (const rule of scene.light) { const problem = lightProblem(context, rule); if (problem) problems.push(problem); }
  if (scene.darkRun) {
    const dark = darkCells(context, scene.darkRun);
    if (dark < scene.darkRun.atLeast) problems.push(`${dark} cells of the dark line read block 0${scene.darkRun.rule === "day" ? " and sky 0" : ""}, ${scene.darkRun.atLeast} wanted`);
  }
  for (const wanted of scene.entities) {
    const seen = Object.values(bot.entities).some((entity) => entity.name === wanted.name && entity.isValid && entity.position.distanceTo(vec(wanted.at)) <= wanted.radius);
    if (!seen) problems.push(`no ${wanted.name} loaded within ${wanted.radius} blocks of ${wanted.at.join(",")}`);
  }
  return problems;
}

/** The answer of a wait on a server whose clock stopped: an infrastructure cause, never read as a problem of the scene (S6). */
const CLOCK_STOPPED = "the server's clock stood still";

/** Wait until `problems()` is empty or the bound passes; the last answer, or `[CLOCK_STOPPED]` when the world age stood still. */
async function settled(context: ScenarioContext, ticks: number, problems: () => string[]): Promise<string[]> {
  const waited = await waitServerTicks(context.bot, ticks, { signal: context.signal, until: () => problems().length === 0 });
  return waited === "stalled" ? [CLOCK_STOPPED] : problems();
}

/** Ask the server for a leg's blocks (the Actor is op) and wait until the client reads them. */
async function buildLegBlocks(context: ScenarioContext, scene: NavScene, leg: NavLeg): Promise<string[]> {
  for (const { from, to, block } of leg.fills) context.bot.chat(`/fill ${from.join(" ")} ${to.join(" ")} ${block}`);
  for (const { at, block } of leg.place) context.bot.chat(`/setblock ${at.join(" ")} ${block}`);
  const read = () => [
    ...leg.fills.flatMap(({ from, to, block }) => [from, to].filter((cell) => context.bot.blockAt(vec(cell))?.name !== block).map((cell) => `${cell.join(",")} is not ${block} yet`)),
    ...leg.place.filter(({ at, block }) => context.bot.blockAt(vec(at))?.name !== block).map(({ at, block }) => `${at.join(",")} is not ${block} yet`),
  ];
  const problems = await settled(context, scene.settleTicks, read);
  if (problems.length > 0 || leg.staleLight.length === 0) return problems;
  // The premise of a placed light: the client was sent no light for it, so the chunk's own value still reads (`lightAt` adds the placed torches, Task 2b).
  if (await waitServerTicks(context.bot, scene.settleTicks, { signal: context.signal }) === "stalled") return [CLOCK_STOPPED];
  return leg.staleLight.flatMap((rule) => lightProblem(context, rule, chunkLightAt) ?? []);
}

/** What the client's light says as a search starts: at the bot's feet, and along the scene's dark line (how many cells are dark, how many read no data). */
function searchStart(context: ScenarioContext, scene: NavScene): SearchStart {
  const { x, y, z } = context.bot.entity.position;
  const feet: Point = [Math.floor(x), Math.floor(y + 0.01), Math.floor(z)];
  const run = scene.darkRun;
  const line = run ? Array.from({ length: run.to[0] - run.from[0] + 1 }, (_, i) => lightAt(context.bot, vec([run.from[0] + i, run.from[1], run.from[2]]))) : null;
  return {
    feet, light: lightAt(context.bot, vec(feet)),
    darkCells: line && line.filter((light) => isDarkLight(light, run!.rule)).length,
    unknownCells: line && line.filter((light) => light.sky === null || light.block === null).length,
  };
}

interface LegOutcome { readonly ok: boolean; readonly detail: Record<string, unknown> }

function walkSampler(context: ScenarioContext) {
  const samples: [number, number, number][] = [];
  const onTick = () => { const { x, y, z } = context.bot.entity.position; samples.push([x, y, z]); };
  context.bot.on("physicsTick", onTick);
  return { samples, stop: () => context.bot.off("physicsTick", onTick) };
}

function legVerdict(context: ScenarioContext, scene: NavScene, leg: NavLeg, status: string, samples: readonly (readonly number[])[]): string[] {
  const { expect } = leg, position = context.bot.entity.position, wrong: string[] = [];
  if (status !== expect.status) wrong.push(`the action ${status}, wanted ${expect.status}`);
  const endY = Math.floor(position.y + 0.01);
  if (expect.endY !== undefined && endY !== expect.endY) wrong.push(`the walk ended at feet y ${endY}, wanted ${expect.endY}`);
  if (expect.endWithin && Math.hypot(position.x - (expect.endWithin.at[0] + 0.5), position.z - (expect.endWithin.at[2] + 0.5)) > expect.endWithin.radius) wrong.push(`the walk ended at ${position.x.toFixed(1)},${position.z.toFixed(1)}, over ${expect.endWithin.radius} from ${expect.endWithin.at}`);
  if (expect.way !== undefined) {
    const touched = wayTouched(samples, scene.ways);
    if (touched.join("+") !== expect.way) wrong.push(`the walk went by ${touched.join("+") || "no named way"}, wanted ${expect.way} (the code before the change goes by ${expect.wayBefore ?? "?"})`);
  }
  return wrong;
}

export async function runLeg(context: ScenarioContext, scene: NavScene, leg: NavLeg): Promise<LegOutcome> {
  const built = await buildLegBlocks(context, scene, leg);
  if (built.length > 0) return { ok: false, detail: { leg: leg.name, precondition: built } };
  const sampler = walkSampler(context);
  const searches = createSearchLog(() => searchStart(context, scene));
  const unsubscribe = context.onNavigationEvent?.((event) => searches.observe(event));
  let output: Awaited<ReturnType<ScenarioContext["call"]>>;
  try { output = await context.call(leg.call.action, callInput(leg)); } finally { sampler.stop(); unsubscribe?.(); }
  const wrong = legVerdict(context, scene, leg, output.result.status, sampler.samples);
  const touched = wayTouched(sampler.samples, scene.ways);
  return { ok: wrong.length === 0, detail: { leg: leg.name, status: output.result.status, wrong, touched, searches: searches.records(), sent: callInput(leg),
    end: context.bot.entity.position.toArray().map((v) => Number(v.toFixed(2))), summary: wrong.length > 0 ? output.summary : undefined } };
}

/** Protect the scene's region before the first leg; the problem when the action does not succeed, else null. */
export async function protectScene(context: ScenarioContext, scene: NavScene): Promise<string | null> {
  if (!scene.protect) return null;
  const { corner_a, corner_b, label } = scene.protect;
  const region = await context.call("protect_region", { corner_a, corner_b, label, reason: "The scene's house stands in this region, as a bot's own house does." });
  return region.result.status === "succeeded" ? null : `protect_region failed: ${region.summary}`;
}

/** The run of every navigation scene: the same checks, the params say which. */
export async function runNavScene(context: ScenarioContext): Promise<ClientCompletion> {
  const scene = navSceneParams(context);
  const problems = await settled(context, scene.settleTicks, () => problemsOf(context, scene));
  if (problems[0] === CLOCK_STOPPED) return { status: "failed", detail: CLOCK_STOPPED };
  if (problems.length > 0) return { status: "failed", detail: `PRECONDITION: ${problems.join("; ")}` };
  const refused = await protectScene(context, scene);
  if (refused) return { status: "failed", detail: refused };
  const dark = scene.darkRun ? darkCells(context, scene.darkRun) : null;
  const outcomes: LegOutcome[] = [];
  for (const leg of scene.legs) {
    outcomes.push(await runLeg(context, scene, leg));
    context.progress(`leg ${leg.name}`);
  }
  const failed = outcomes.some((outcome) => !outcome.ok);
  return { status: failed ? "failed" : "succeeded", detail: JSON.stringify({ darkCells: dark, hour: scene.hour, costs: scene.costs, legs: outcomes.map((outcome) => outcome.detail) }) };
}
