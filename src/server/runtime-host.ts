/** Connect one Mineflayer bot and host the Mine AI MCP server. */
import { createMinecraftMcpHttpApplication } from "./http.js";
import { attachHighlighter } from "@aibengineering/minecraft-block-highlighter";
import mineflayer, { type Bot } from "mineflayer";
import type { Express } from "express";
import { once } from "node:events";
import { createServer, type Server as HttpServer } from "node:http";
import { BOT_PHYSICS_OPTIONS, assertBotPluginsLoaded, loadBotPlugins } from "../bot-capabilities.js";
import {
  deriveMinecraftBotDataIdentity,
  type BotDataScope,
  type MinecraftBotDataIdentity,
  type SqlBotDataOptions,
} from "../bot-data/index.js";
import { snapshotInventory } from "../bot-data/bot-status.js";
import type { SourceIdentity } from "../diagnostics/incident-recorder.js";
import { createMinecraftRuntime, type MinecraftRuntime, type MinecraftRuntimeOptions } from "../runtime/minecraft-runtime.js";
import { watchHeightHints } from "../world/height-hints.js";
import { armTimeout } from "../utils/wall-timers.js";
import type { HostOptions } from "./config.js";
import { sendMessage } from "../actions/send-message/send-message.js";
import { handleChatCommandRoute } from "./chat-commands-route.js";
import { registerIncidentCaptureRoute } from "./incident-route.js";
import type { Server as McpSessionServer } from "@modelcontextprotocol/sdk/server/index.js";
import type { LinkStats } from "./ipc-transport.js";
import { createMinecraftMcpServer } from "./mcp.js";
import { joinAsNeoForgeClient, readNeoForgeComponents } from "./neoforge-client.js";
import { watchServerTags } from "../world/server-tags.js";
import { watchAirHistory } from "../world/air-supply.js";
import { watchPlacedLights } from "../world/placed-lights.js";
import { watchSyncSections } from "../diagnostics/sync-sections.js";

const DEBUG_CONNECTION_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
/** `send_message` itself gives up on the echo after 5 s; this bounds a call that never settles at all. */
const CHAT_COMMAND_WHISPER_TIMEOUT_MS = 10_000;

/**
 * A kick reason is a text component, an object since 1.20.3: logged whole (live 2026-10-07 on a real server, the
 * only trace of a kick was "[object Object]").
 */
export function kickReason(reason: unknown): string {
  if (typeof reason === "string") return reason;
  return JSON.stringify(reason, (_key, value: unknown) => (typeof value === "bigint" ? String(value) : value));
}

interface ConnectedBot extends Disposable {
  readonly bot: Bot;
  readonly identity: MinecraftBotDataIdentity;
}

interface SpawnedActionHost {
  readonly bot: Bot;
  readonly loginPacket: unknown;
}

type LoginPacketCapture = { readonly kind: "waiting" } | { readonly kind: "received"; readonly packet: unknown };

type ConnectionSettlement =
  | { readonly kind: "ready"; readonly connection: SpawnedActionHost }
  | { readonly kind: "failed"; readonly error: Error };

/** What `/health` publishes: the connection, the bot's body and inventory, the runtime's status and the observer's overlay. */
function healthSnapshot(
  bot: Bot,
  runtime: MinecraftRuntime,
  configuration: HostOptions,
  state: { readonly connected: boolean; readonly watching: boolean },
) {
  const position = bot.entity?.position;
  const feet = position?.floored();
  return {
    connected: state.connected,
    username: bot.username,
    // Reported so a caller can prove an action took no damage, which is
    // the invariant hardest to check from an action's own result.
    health: bot.health ?? null,
    food: bot.food ?? null,
    gamemode: bot.game?.gameMode ?? bot.players?.[bot.username]?.gamemode ?? null,
    position: position ? { x: position.x, y: position.y, z: position.z } : null,
    standingOn: feet ? bot.blockAt(feet.offset(0, -1, 0))?.name || null : null,
    // The client is sent only another player's six equipment slots, so
    // an observer can draw a real inventory only from the host that owns
    // the connection.
    inventory: snapshotInventory(bot),
    ...runtime.status(),
    recentCalls: runtime.recentCalls(),
    debug: {
      executeJavaScript: configuration.debugExecuteJavaScript,
      suspendConnectionTimeouts: configuration.debugExecuteJavaScript,
    },
    overlay: {
      watching: state.watching,
    },
  };
}

/** Mounts the launcher's chat command routes; a whisper goes out through `send_message`, whose echo is the proof. */
function mountChatCommandRoutes(app: Express, runtime: MinecraftRuntime, bot: Bot): void {
  app.use((request, response, next) => {
    const answered = handleChatCommandRoute(request, response, {
      ring: runtime.chatCommands,
      whisper: async (to, message) => {
        using deadline = armTimeout(CHAT_COMMAND_WHISPER_TIMEOUT_MS);
        const result = await sendMessage(bot, { to, message }, { signal: deadline.signal });
        return result.status === "succeeded" ? { ok: true } : { ok: false, error: result.error };
      },
    });
    if (!answered) next();
  });
}

/** Attach tag capture before the connection reaches configuration state. */
function createWatchedBot(configuration: HostOptions): Bot {
  const bot = mineflayer.createBot({
    host: configuration.minecraftHost,
    port: configuration.minecraftPort,
    username: configuration.username,
    auth: configuration.auth,
    version: configuration.version,
    ...BOT_PHYSICS_OPTIONS,
  });
  attachBotWatchers(bot);
  return bot;
}

/** The watchers of a new bot: its listeners under sync sections first (a freeze names the listener it sat in), then the captures. */
export function attachBotWatchers(bot: Bot): void {
  watchSyncSections(bot);
  watchServerTags(bot);
  watchAirHistory(bot);
  watchPlacedLights(bot);
  watchHeightHints(bot);
}

async function connectBot(configuration: HostOptions): Promise<ConnectedBot> {
  using resources = new DisposableStack();
  const neoforgeComponents =
    configuration.neoforgeComponents === null ? null : readNeoForgeComponents(configuration.neoforgeComponents);
  const bot = createWatchedBot(configuration);
  if (neoforgeComponents !== null) joinAsNeoForgeClient(bot, neoforgeComponents);
  // Survival perception, navigation, and diagnostics each keep a permanent
  // respawn and physicsTick listener; the steady-state count sits just past
  // Node's default cap of ten, so raise it while keeping a finite ceiling
  // so a genuine listener leak still warns.
  bot.setMaxListeners(40);
  resources.defer(() => bot.quit("Minecraft MCP server stopped."));
  loadBotPlugins(bot);

  using listeners = new DisposableStack();
  const connection = await new Promise<SpawnedActionHost>((resolve, reject) => {
    let capture: LoginPacketCapture = { kind: "waiting" };
    const loggedIn = (packet: unknown) => {
      capture = { kind: "received", packet };
    };
    const finish = (settlement: ConnectionSettlement) => {
      listeners.dispose();
      if (settlement.kind === "failed") {
        reject(settlement.error);
        return;
      }
      resolve(settlement.connection);
    };
    const spawned = () => {
      try {
        assertBotPluginsLoaded(bot);
        if (capture.kind === "waiting") {
          throw new Error("Minecraft spawned before supplying its login packet for bot data.");
        }
        finish({ kind: "ready", connection: { bot, loginPacket: capture.packet } });
      } catch (cause) {
        finish({ kind: "failed", error: cause instanceof Error ? cause : new Error(String(cause)) });
      }
    };
    const failed = (error: Error) => finish({ kind: "failed", error });
    const kicked = (reason: unknown) =>
      finish({
        kind: "failed",
        error: new Error(`Minecraft kicked ${configuration.username}: ${kickReason(reason)}`),
      });
    const timer = setTimeout(
      () =>
        finish({
          kind: "failed",
          error: new Error(`Minecraft connection timed out after ${configuration.connectTimeoutMs} ms.`),
        }),
      configuration.connectTimeoutMs,
    );
    listeners.defer(() => clearTimeout(timer));
    bot._client.once("login", loggedIn);
    listeners.defer(() => {
      bot._client.off("login", loggedIn);
    });
    bot.once("spawn", spawned);
    listeners.defer(() => {
      bot.off("spawn", spawned);
    });
    bot.once("error", failed);
    listeners.defer(() => {
      bot.off("error", failed);
    });
    bot.once("kicked", kicked);
    listeners.defer(() => {
      bot.off("kicked", kicked);
    });
  });

  const identity = deriveMinecraftBotDataIdentity({
    host: configuration.minecraftHost,
    port: configuration.minecraftPort,
    playerUuid: connection.bot.player?.uuid ?? connection.bot._client.uuid,
    loginPacket: connection.loginPacket,
  });
  const lifetime = resources.move();
  return { bot: connection.bot, identity, [Symbol.dispose]: () => lifetime.dispose() };
}

export interface RuntimeHost extends AsyncDisposable {
  readonly server: HttpServer;
  /** What the brain's link sessions did (counted by `serveLinkSessions`; `/health` shows it from T9 on). */
  readonly links: LinkStats;
  /** A new MCP server over this runtime for one more session: what HTTP creates per client, handed to the link. */
  createMcpSession(): McpSessionServer;
  close(): Promise<void>;
}

/** What the runtime's incident recorder keeps, and which source, instance and Minecraft server its incidents name. */
function incidentOptions(source: SourceIdentity, configuration: HostOptions) {
  return {
    retention: configuration.incidentRetention,
    provenance: {
      source,
      instanceId: configuration.instanceId,
      minecraft: { host: configuration.minecraftHost, port: configuration.minecraftPort },
    },
  };
}

/** The runtime options the host's flags set. */
function configuredRuntimeOptions(source: SourceIdentity, configuration: HostOptions) {
  return {
    debugExecuteJavaScript: configuration.debugExecuteJavaScript,
    chatCommandPrefix: configuration.chatCommandPrefix,
    incidents: incidentOptions(source, configuration),
    signs: configuration.signs,
  } satisfies Partial<MinecraftRuntimeOptions>;
}

interface RuntimeHttpParts {
  readonly bot: Bot;
  readonly runtime: MinecraftRuntime;
  readonly highlighter: ReturnType<typeof attachHighlighter>["highlighter"];
  readonly configuration: HostOptions;
  readonly createMcpSession: () => McpSessionServer;
  readonly connected: () => boolean;
}

/** The HTTP server of the runtime with its MCP, health, incident, chat command and highlighter routes; not yet listening. */
function serveRuntimeHttp(resources: AsyncDisposableStack, parts: RuntimeHttpParts): HttpServer {
  const { bot, runtime, highlighter, configuration } = parts;
  // Register the listener before the application: disposal must close MCP
  // sessions (including SSE streams) before waiting for HTTP to drain.
  const httpServer = resources.adopt(createServer(), async (server) => {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  });
  const application = resources.adopt(
    createMinecraftMcpHttpApplication({
      host: configuration.listenHost,
      createServer: parts.createMcpSession,
      health: () => healthSnapshot(bot, runtime, configuration, { connected: parts.connected(), watching: highlighter.listening() }),
      clientIdleTimeoutMs: configuration.debugExecuteJavaScript ? DEBUG_CONNECTION_TIMEOUT_MS : undefined,
      log: (message) => process.stdout.write(`[mine-ai-mcp] ${message}\n`),
    }),
    (application) => application.close(),
  );
  httpServer.on("request", application.app);
  registerIncidentCaptureRoute(application.app, runtime);
  mountChatCommandRoutes(application.app, runtime, bot);
  // The highlighter answers its own feed; anything it does not own falls
  // through to the MCP routes untouched.
  application.app.use((request, response, next) => {
    const answer = highlighter.handle(request.method, request.originalUrl);
    if (!answer) return next();
    response.status(answer.status).json(answer.body);
  });
  return httpServer;
}

export async function startRuntimeHost(source: SourceIdentity, configuration: HostOptions): Promise<RuntimeHost> {
  await using resources = new AsyncDisposableStack();
  const { bot, identity } = resources.use(await connectBot(configuration));
  let connected = true;
  let running = false;
  let connectionFailure: Error | null = null;
  let runtime: MinecraftRuntime | null = null;
  let stopPromise: Promise<void> | null = null;

  const connectionEnded = (failure: Error) => {
    connected = false;
    if (!running) {
      connectionFailure ??= failure;
    } else if (!stopPromise) {
      // Leave HTTP available to deliver pending failures and report the lost
      // connection. Closing SSE first strands the caller in SDK reconnection.
      // A new Minecraft connection requires an explicit service restart.
      process.stderr.write(`[mine-ai-mcp] ${failure.message}\n`);
    }
  };
  const endedDuringStartup = (reason: string) => connectionEnded(new Error(`Minecraft connection ended: ${reason}`));
  bot.once("end", endedDuringStartup);
  resources.defer(() => {
    bot.off("end", endedDuringStartup);
  });
  const failedConnection = (failure: Error) =>
    runtime ? runtime.disconnect(failure.message) : connectionEnded(failure);
  bot.on("error", failedConnection);
  const kicked = (reason: unknown) =>
    failedConnection(new Error(`Minecraft kicked ${configuration.username}: ${kickReason(reason)}`));
  bot.on("kicked", kicked);
  resources.defer(() => {
    bot.off("error", failedConnection);
    bot.off("kicked", kicked);
  });

  const assertConnected = () => {
    if (connectionFailure) throw connectionFailure;
  };

  // Routes follow the bot from here on, and the highlighter owns the feed and
  // its audience. Every presentation decision stays at the highlight call.
  const { highlighter } = resources.adopt(attachHighlighter(bot, { serveStandalone: false }), (attachment) =>
    attachment.stop(),
  );
  const scope: BotDataScope =
    configuration.botData.scope === "shared" ? { kind: "shared" } : { kind: "bot", botId: identity.botId };
  const botDataOptions = {
    storage: configuration.botData.storage,
    identity: { worldId: identity.worldId, scope },
  } satisfies SqlBotDataOptions;
  const activeRuntime = resources.use(
    await createMinecraftRuntime(bot, {
      highlighter,
      botData: botDataOptions,
      ...configuredRuntimeOptions(source, configuration),
      onDisconnect: (reason) => connectionEnded(new Error(reason)),
    }),
  );
  runtime = activeRuntime;
  bot.off("end", endedDuringStartup);
  assertConnected();

  const createMcpSession = () => createMinecraftMcpServer(activeRuntime, bot.username).server;
  const links: LinkStats = { open: 0, pushed: 0 };
  const httpServer = serveRuntimeHttp(resources, {
    bot,
    runtime: activeRuntime,
    highlighter,
    configuration,
    createMcpSession,
    connected: () => connected,
  });

  await once(httpServer.listen(configuration.listenPort, configuration.listenHost), "listening");
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("Minecraft MCP requires a TCP listener.");
  if (configuration.debugExecuteJavaScript) {
    httpServer.requestTimeout = 0;
    httpServer.timeout = 0;
  }
  assertConnected();
  running = true;

  const runtimeStatus = activeRuntime.status();
  process.stdout.write(
    `[mine-ai-mcp] ${configuration.instanceId} runtime ready on port ${address.port} as ${bot.username}; ${runtimeStatus.botData.persistence} ${runtimeStatus.botData.scope} frontier has ${runtimeStatus.frontier.observedChunks} chunks.\n`,
  );
  const lifetime = resources.move();
  const close = () => (stopPromise ??= lifetime.disposeAsync());
  return { server: httpServer, links, createMcpSession, close, [Symbol.asyncDispose]: close };
}
