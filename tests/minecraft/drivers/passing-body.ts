// A tagged body holds a cell while an action wants it. Once the server shows the action's own witness block the body is
// teleported away, with the action still running; the finished blocks and one next walk are then read on the server.
// The scenario's setup puts the body there and tags it; the body is killed on every exit.
import type { ClientCompletion } from "mine-labs/client";
import { Vec3 } from "vec3";
import { z } from "zod";
import type { Position3 } from "../../../src/utils/geometry.ts";
import { occupiedCell } from "../../../src/world/placement.ts";
import { SERVER_ANSWER_TICKS } from "../../../src/world/world-age.ts";
import { arenaActionInput, type ArenaFrame } from "../arena/frame.ts";
import { arenaCell } from "../arena/params.ts";
import { createMeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ScenarioCall, ScenarioContext } from "../scenario.ts";
import { waitServerTicks } from "./server-ticks.ts";

const TAG = "passing_body";
/** Both selectors reach from the actor only, so another lane's body is never touched. */
const MOVE_AWAY = `/execute at @s run tp @e[tag=${TAG},distance=..48] ~ ~40 ~`;
const KILL = `/execute at @s run kill @e[tag=${TAG},distance=..64]`;

/** A block state the server is asked to show at a cell. */
function arenaBlock(frame: ArenaFrame) {
  return z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int(), state: z.string().min(1) })
    .transform(({ state, ...cell }) => ({ ...arenaCell(frame).parse(cell), state }));
}

/** The scenario's params with every cell and the action's input moved into the lane. */
export function passingBodyParams(context: Pick<ScenarioContext, "scenario" | "arena">) {
  const { arena } = context;
  return z.strictObject({
    action: z.string().min(1),
    input: z.record(z.string(), z.unknown()).transform((input) => arenaActionInput(input, arena)),
    /** The cell the body holds. */
    body: arenaCell(arena),
    /** The block that shows the action went on to other work: the body leaves once the server holds it. */
    removeWhen: arenaBlock(arena),
    removeWithinTicks: z.number().int().positive(),
    expect: z.strictObject({
      status: z.enum(["succeeded", "partial", "failed"]).default("succeeded"),
      blocks: z.array(arenaBlock(arena)).min(1),
    }),
    /** Where the one walk after the action goes. */
    next: arenaCell(arena),
  }).parse(context.scenario.params);
}
type Params = ReturnType<typeof passingBodyParams>;

/** The server condition that a cell holds a block state. */
const blockRead = ({ x, y, z, state }: Position3 & { state: string }) => `if block ${x} ${y} ${z} ${state}`;
/** Selector arguments that match an entity whose box reaches into the cell. */
const cellSelector = ({ x, y, z }: Position3) => `x=${x},y=${y},z=${z},dx=0,dy=0,dz=0`;

/** What the server and the client show of the scene, and the waits between two looks, all on the server's clock. */
function watchScene(context: ScenarioContext, params: Params) {
  const { bot, signal } = context;
  const reader = createMeasureReader({ bot });
  const serverShows = async (commands: readonly string[]) => (await reader.read(commands, signal)).map(({ present }) => present);
  // The client cannot read the tag: any body another actor's placement would be refused for counts, a drop does not.
  const clientHolds = () => occupiedCell(bot, params.body, bot.entity.id) !== null;
  const { x, y, z, state } = params.removeWhen, witness = new Vec3(x, y, z), witnessName = state.split("[")[0];
  return {
    serverShows,
    clientHolds,
    /** A wake-up only: the server's read decides. */
    clientShowsWitness: () => bot.blockAt(witness)?.name === witnessName,
    /** The body as both sides hold it now. */
    async body() {
      const [server] = await serverShows([`if entity @e[tag=${TAG},${cellSelector(params.body)}]`]);
      return { server: server!, client: clientHolds() };
    },
    async wait(ticks: number, until: () => boolean) {
      if (await waitServerTicks(bot, ticks, { signal, until }) === "stalled") throw new Error("the server clock stalled while the body was watched");
    },
  };
}
type Scene = ReturnType<typeof watchScene>;

/** The action under test, with whether it has returned. A rejection is read through `done`. */
function startAction(context: ScenarioContext, params: Params, cancel: AbortSignal) {
  let returned = false;
  const done = context.call(params.action, params.input, { signal: cancel }).finally(() => { returned = true; });
  done.catch(() => {});
  return { done, returned: () => returned };
}
type Action = ReturnType<typeof startAction>;

/** Why the action's return ends the trial, before or after the teleport; a call that rejected rejects here too. */
async function returnedTooSoon(action: Action, teleported: boolean): Promise<string> {
  const output = await action.done;
  const why = teleported
    ? "before the cell was seen free, so the removal came after its result"
    : "before the body could be removed, so no teleport was sent";
  return `the action returned ${why}: ${output.summary}`;
}

/** Waits for the server to show the witness block while the action runs; the reason the trial fails, or null. */
async function witnessShown(context: ScenarioContext, params: Params, scene: Scene, action: Action): Promise<string | null> {
  const { x, y, z, state } = params.removeWhen, startAge = context.bot.time.age;
  for (;;) {
    const [shown] = await scene.serverShows([blockRead(params.removeWhen)]);
    if (action.returned()) return returnedTooSoon(action, false);
    if (shown) {
      context.log?.(`passing_body witness after ${context.bot.time.age - startAge} server ticks`);
      return null;
    }
    if (context.bot.time.age - startAge >= params.removeWithinTicks)
      return `the server did not show ${state} at ${x} ${y} ${z} within ${params.removeWithinTicks} server ticks`;
    await scene.wait(1, () => action.returned() || scene.clientShowsWitness());
  }
}

/** Teleports the body away, once, and waits for both sides to show its cell free while the action runs. */
async function moveBodyAway(context: ScenarioContext, scene: Scene, action: Action): Promise<string | null> {
  const before = await scene.body();
  if (action.returned()) return returnedTooSoon(action, false);
  if (!before.server || !before.client)
    return `the body left its cell before it was removed (server ${before.server}, client ${before.client})`;
  context.bot.chat(MOVE_AWAY);
  const sentAge = context.bot.time.age;
  for (;;) {
    const { server, client } = await scene.body();
    if (action.returned()) return returnedTooSoon(action, true);
    if (!server && !client) {
      context.log?.(`passing_body cell free ${context.bot.time.age - sentAge} server ticks after the teleport`);
      return null;
    }
    if (context.bot.time.age - sentAge >= SERVER_ANSWER_TICKS)
      return `the cell was not freed within ${SERVER_ANSWER_TICKS} server ticks (server ${server}, client ${client})`;
    await scene.wait(1, () => action.returned() || !scene.clientHolds());
  }
}

/** What the finished action left wrong: its status, and each expected block the server does not hold. */
async function wrongAfter(params: Params, scene: Scene, output: ScenarioCall): Promise<string[]> {
  const held = await scene.serverShows(params.expect.blocks.map(blockRead));
  const wrong = params.expect.blocks.filter((_, index) => !held[index])
    .map(({ x, y, z, state }) => `the server does not hold ${state} at ${x} ${y} ${z}`);
  if (output.result.status !== params.expect.status) wrong.unshift(`the action ended ${output.result.status}, not ${params.expect.status}`);
  return wrong.length === 0 ? wrong : [...wrong, `its result: ${JSON.stringify(output.result)}`];
}

/** One walk from whatever the action left, confirmed by the server's position. */
async function wrongNextWalk(context: ScenarioContext, params: Params, scene: Scene): Promise<string[]> {
  const walked = await context.call("navigate", { ...params.next, range: 0, dig: false, scaffold: false });
  if (walked.result.status !== "succeeded") return [`the next navigate failed: ${walked.summary}`];
  const [arrived] = await scene.serverShows([`if entity @s[${cellSelector(params.next)}]`]);
  return arrived ? [] : ["the server does not show the actor where the next navigate ended"];
}

/** The body held, the action started, the body moved on the witness, then everything read back. */
async function trial(context: ScenarioContext, params: Params, scene: Scene, start: () => Action): Promise<ClientCompletion> {
  await scene.wait(SERVER_ANSWER_TICKS, scene.clientHolds);
  const placed = await scene.body();
  if (!placed.server || !placed.client)
    return { status: "failed", detail: `setup: no body in the cell (server ${placed.server}, client ${placed.client})` };
  const action = start();
  const refused = await witnessShown(context, params, scene, action) ?? await moveBodyAway(context, scene, action);
  if (refused !== null) return { status: "failed", detail: refused };
  const output = await action.done;
  const wrong = [...await wrongAfter(params, scene, output), ...await wrongNextWalk(context, params, scene)];
  return wrong.length === 0
    ? { status: "succeeded", detail: `the body left its cell during the action, which finished; ${output.summary}` }
    : { status: "failed", detail: wrong.join("; ") };
}

/** One trial; whatever ends it, the body is killed and an action still running is cancelled. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = passingBodyParams(context), scene = watchScene(context, params);
  const cancel = new AbortController();
  let action: Action | undefined;
  try {
    return await trial(context, params, scene, () => (action = startAction(context, params, cancel.signal)));
  } finally {
    try {
      context.bot.chat(KILL);
    } catch (error) {
      // A closed connection must not replace what ended the trial.
      context.log?.(`passing_body kill not sent: ${String(error)}`);
    }
    cancel.abort(new Error("the passing-body trial ended"));
    if (action) await Promise.allSettled([action.done]);
  }
}
