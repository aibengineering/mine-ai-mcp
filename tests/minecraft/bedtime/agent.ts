// Real Agent and MCP runtime owned by a bedtime scenario.
import path from "node:path";
import type { Bot } from "mineflayer";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Agent } from "../../../brain/src/agent.ts";
import { INSTANT_TYPING } from "../../../brain/src/body.ts";
import type { BrainEvent } from "../../../brain/src/brain-log.ts";
import { McpBotRuntime, newToolClient } from "../../../brain/src/runtime-client.ts";
import { scriptedMind, testPersona } from "../../../brain/src/testing-model.ts";
import type { Persona } from "../../../brain/src/persona.ts";
import { createMinecraftRuntime } from "../../../src/runtime/minecraft-runtime.ts";
import { createMinecraftMcpServer } from "../../../src/server/mcp.ts";

/** Own the runtime, protocol and scripted Agent for one physical scene; `quitBot: false` leaves the bot connected for the host's stop, which closes it (a quit would be harmless too: the host reads an asked close as no lost client, `scenario-transport.ts`). */
export async function createBedtimeAgent(bot: Bot, artifacts: string, signal?: AbortSignal, persona: Partial<Persona> = {}, options: { quitBot: boolean } = { quitBot: true }) {
  const cleanups: (() => Promise<void>)[] = [];
  const releases = new Set<() => void>();
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  cleanups.push(async () => signal?.removeEventListener("abort", abort));
  if (options.quitBot) cleanups.push(async () => bot.quit());
  let running: Promise<void> | undefined;
  let agent: Agent | undefined;
  let settleDecisions: () => Promise<void> = async () => {};
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    controller.abort();
    for (const release of releases) release();
    releases.clear();
    const errors: unknown[] = [];
    for (const cleanup of [async () => { await running; }, settleDecisions, async () => {
      await (agent as unknown as { situations: { settled(): Promise<void> } } | undefined)?.situations.settled();
    }, ...cleanups.reverse()]) {
      try { await cleanup(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Bedtime scene cleanup failed");
  })();
  try {
    const minecraft = await createMinecraftRuntime(bot, {
      incidents: { directory: path.join(artifacts, "incidents") },
      botData: { storage: { kind: "temporary" }, identity: { worldId: "bedtime-scene", scope: { kind: "bot", botId: bot.username } } },
    });
    cleanups.push(() => minecraft.close());
    const server = createMinecraftMcpServer(minecraft, bot.username);
    cleanups.push(() => server.close());
    const client = newToolClient("bedtime-scene");
    cleanups.push(() => client.close());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const calls: { request: unknown; response?: unknown; error?: unknown }[] = [];
    const runtime = McpBotRuntime.over({
      callTool: async (request) => {
        const record: { request: unknown; response?: unknown; error?: unknown } = { request };
        calls.push(record);
        try { return record.response = await client.callTool(request); }
        catch (error) { record.error = error; throw error; }
      },
      listTools: () => client.listTools(),
      close: () => client.close(),
    }, bot.username);
    const tiers = scriptedMind();
    const pending = new Set<Promise<unknown>>();
    const next = tiers.mind.next.bind(tiers.mind);
    tiers.mind.next = (...args) => {
      const decision = next(...args); pending.add(decision);
      void decision.then(() => pending.delete(decision), () => pending.delete(decision));
      return decision;
    };
    settleDecisions = async () => { await Promise.allSettled([...pending]); };
    const events: BrainEvent[] = [];
    const logs: string[] = [];
    agent = new Agent({ persona: testPersona({ ...persona, username: bot.username }), runtime, mind: tiers.mind,
      otherAgents: { names: () => [] }, typing: INSTANT_TYPING, pollMs: 500, random: () => 0,
      journal: (event) => events.push(event), log: (line) => logs.push(line) });
    const hold = (tier: "action" | "planner" | "chat" = "action") => {
      const release = tiers[tier].hold();
      const once = () => { releases.delete(once); release(); };
      releases.add(once);
      return once;
    };
    return { agent, minecraft, runtime, calls, events, logs, ...tiers, hold, start: () => running ??= agent!.run(controller.signal), close };
  } catch (error) {
    try { await close(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Bedtime scene setup and cleanup failed"); }
    throw error;
  }
}
