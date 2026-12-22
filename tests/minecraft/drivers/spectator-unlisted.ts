// A spectator should be left out of what the bot is told about players: the second client's phases check it (plan 2026-12-22-spectators-ignored, Task 1).
import assert from "node:assert/strict";
import { once, type EventEmitter } from "node:events";
import mineflayer, { type Bot, type Player } from "mineflayer";
import type { ClientCompletion } from "mine-labs/client";
import { viewStatusResultSchema } from "@aibengineering/mine-ai-mcp";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import { acknowledgedCommand } from "./server-commands.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** The second client's name: the scenario's tick list and its census entry name it too. */
const CAMERA = "Camera";
const SURVIVAL = 0;
const SPECTATOR = 3;
/** The server ticks a phase's state is given to arrive; a state that comes sooner ends the wait early. */
const PHASE_TICKS = 100;
/** Wall bound: a client start is not server-paced. */
const JOIN_WALL_MS = 30_000;

/** The second client, as the driver owns it: the current one, and the failure it had if it was lost unasked. */
interface CameraSession {
  current: Bot | undefined;
  /** Resolves when the current client ends, however it ended: taken at creation, so a loss before any wait is seen. */
  ended: Promise<void> | undefined;
  lost: string | undefined;
}

/** The Actor's server, read from its own connection. */
function serverAddress(actor: Bot): { host: string; port: number } {
  const socket = actor._client.socket;
  assert.ok(socket.remoteAddress && socket.remotePort, "the Actor's connection has no server address");
  return { host: socket.remoteAddress, port: socket.remotePort };
}

/** Attaches the loss handlers before any wait: an end, kick or error the driver did not ask for is the failure. */
function watchClient(session: CameraSession, client: Bot): void {
  const lose = (reason: string) => {
    if (session.current === client) session.lost ??= `${CAMERA} lost unasked: ${reason}`;
  };
  client.on("error", (error) => lose(`error ${error.message}`));
  client.on("kicked", (reason) => lose(`kicked ${JSON.stringify(reason)}`));
  client.on("end", (reason) => lose(`end ${reason}`));
}

/** Starts the second client on the Actor's server and waits for its spawn (a wall bound: a client start is not server-paced). */
async function joinCamera(context: ScenarioContext, session: CameraSession, address: { host: string; port: number }): Promise<void> {
  const client = mineflayer.createBot({ host: address.host, port: address.port, username: CAMERA, version: context.bot.version, auth: "offline" });
  session.current = client;
  session.ended = new Promise<void>((resolve) => client.once("end", () => resolve()));
  watchClient(session, client);
  // wall bound: a client start is not server-paced.
  const signals = [AbortSignal.timeout(JOIN_WALL_MS), ...(context.signal ? [context.signal] : [])];
  await once(client as unknown as EventEmitter, "spawn", { signal: AbortSignal.any(signals) });
}

/** Quits the second client on purpose: the loss handlers ignore it, as it is no longer the current client. */
async function quitCamera(session: CameraSession): Promise<void> {
  const client = session.current;
  const ended = session.ended;
  if (!client || !ended) return;
  session.current = undefined;
  client.quit();
  await ended;
}

/** The Camera entry the Actor's own client holds, as the server's player list gives it. */
function cameraEntry(actor: Bot): Player | undefined {
  return actor.players[CAMERA];
}

/** A phase's failure text: the phase, the game mode the Actor sees, whether its entity is loaded. */
function describeCameraState(phase: string, actor: Bot): string {
  const entry = cameraEntry(actor);
  return `${phase}: ${CAMERA} mode ${entry?.gamemode ?? "unknown"}, entity ${entry?.entity ? "set" : "unset"}`;
}

/** Reads what view_status tells the bot about nearby players: whether Camera is listed, and whether it has a position. */
async function readCameraListing(context: ScenarioContext): Promise<{ listed: boolean; positioned: boolean }> {
  const output = await context.call("view_status", {});
  const observed = viewStatusResultSchema.parse(output.result);
  assert.equal(observed.status, "succeeded", output.summary);
  const found = observed.situation.nearby.players.find((player) => player.username === CAMERA);
  return { listed: found !== undefined, positioned: found?.position != null };
}

/** Runs one phase's commands, waits for its state (the server ticks, ending early on the state), then reads it. Returns the failure text, or undefined. */
async function confirmState(context: ScenarioContext, phase: string, commands: readonly string[], until: () => boolean): Promise<string | undefined> {
  assert.equal(await acknowledgedCommand(context, commands), true, `${phase}: the commands were not acknowledged`);
  await waitServerTicks(context.bot, PHASE_TICKS, { signal: context.signal, until });
  if (!until()) return describeCameraState(phase, context.bot);
  context.log?.(describeCameraState(phase, context.bot));
  context.progress(phase);
  return undefined;
}

/** The phases in order; the first failure ends the run. */
async function runSpectatorPhases(context: ScenarioContext, session: CameraSession, address: { host: string; port: number }): Promise<ClientCompletion> {
  const actor = context.bot;
  const inSurvival = () => cameraEntry(actor)?.gamemode === SURVIVAL && Boolean(cameraEntry(actor)?.entity);
  const inSpectator = () => cameraEntry(actor)?.gamemode === SPECTATOR;

  await joinCamera(context, session, address);
  const joined = await confirmState(context, "survival", [`gamemode survival ${CAMERA}`, `tp ${CAMERA} 3.5 -60 0.5`], inSurvival);
  if (joined) return { status: "failed", detail: joined };
  const survivalView = await readCameraListing(context);
  assert.ok(survivalView.listed && survivalView.positioned, `survival: ${CAMERA} is not listed with a position`);

  // The world age at which the Actor's entity for Camera is removed: the entityGone event comes before the list entry is nulled.
  let unsetAge: number | undefined;
  const onGone = (entity: { username?: string }) => { if (entity.username === CAMERA) unsetAge ??= actor.time.age; };
  const sentAge = actor.time.age;
  actor.on("entityGone", onGone);
  let spectating: string | undefined;
  try {
    spectating = await confirmState(context, "spectator", [`gamemode spectator ${CAMERA}`], inSpectator);
    // The server clock goes on past the switch, so an unset that comes late is still seen.
    if (!spectating) await waitServerTicks(actor, PHASE_TICKS, { signal: context.signal, until: () => false });
  } finally {
    actor.off("entityGone", onGone);
  }
  if (spectating) return { status: "failed", detail: spectating };
  context.log?.(`spectator: command sent at world age ${sentAge}, entity unset at world age ${unsetAge ?? "never"}; ${describeCameraState("spectator", actor)}`);
  const spectatorView = await readCameraListing(context);
  if (spectatorView.listed) return { status: "failed", detail: `spectator: ${CAMERA} is listed in view_status while in spectator mode` };
  context.progress("spectator");

  await quitCamera(session);
  const gone = await confirmState(context, "rejoin: left", [], () => cameraEntry(actor) === undefined);
  if (gone) return { status: "failed", detail: gone };
  // The mode the join's list entry carries, read at the moment the entry first appears.
  let joinedMode: number | undefined;
  const onJoined = (player: Player) => { if (player.username === CAMERA) joinedMode ??= player.gamemode; };
  actor.on("playerJoined", onJoined);
  try {
    await joinCamera(context, session, address);
    const rejoined = await confirmState(context, "rejoin", [], inSpectator);
    if (rejoined) return { status: "failed", detail: rejoined };
  } finally {
    actor.off("playerJoined", onJoined);
  }
  context.log?.(`rejoin: mode on the join entry ${joinedMode ?? "unknown"}`);
  const rejoinView = await readCameraListing(context);
  if (rejoinView.listed) return { status: "failed", detail: `rejoin: ${CAMERA} is listed in view_status while in spectator mode` };
  context.progress("rejoin");

  const back = await confirmState(context, "back", [`gamemode survival ${CAMERA}`], inSurvival);
  if (back) return { status: "failed", detail: back };
  const backView = await readCameraListing(context);
  assert.ok(backView.listed && backView.positioned, `back: ${CAMERA} is not listed with a position`);
  return { status: "succeeded" };
}

/** The second client's lifetime is the driver's: quit on every exit, its loss unasked is the failure. */
export const run: ScenarioRun = async (context) => {
  const session: CameraSession = { current: undefined, ended: undefined, lost: undefined };
  const address = serverAddress(context.bot);
  try {
    let completion: ClientCompletion;
    try {
      completion = await runSpectatorPhases(context, session, address);
    } catch (cause) {
      if (session.lost) return { status: "failed", detail: `${session.lost}; ${String(cause)}` };
      throw cause;
    }
    if (!session.lost) return completion;
    return { status: "failed", detail: completion.status === "failed" ? `${session.lost}; ${completion.detail}` : session.lost };
  } finally {
    await quitCamera(session);
  }
};
