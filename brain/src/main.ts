import { dirname, join } from "node:path";
import { Agent } from "./agent.ts";
import { chatSlotsFor, otherAgentsFor, parseBrainArgs, speakerBudgetLimits } from "./brain-args.ts";
import { BRAIN_LOG_FILE, BrainLog } from "./brain-log.ts";
import { OpenAiCompatibleModel } from "./chat-model.ts";
import { readLocalizedChat } from "./chat-range.ts";
import { ConversationBudget, maxConversations } from "./conversation/controller.ts";
import { LlmMind, type LocalizedChat } from "./llm-mind.ts";
import { EveryoneLines } from "./everyone-lines.ts";
import { TradeBoard } from "./relations/board.ts";
import { ModelQueue, MODEL_QUEUE_FILE, startStaggered } from "./model-queue.ts";
import { OtherAgents } from "./other-agents.ts";
import { withStartTrust } from "./order-consent.ts";
import { SpeakerBudget } from "./speaker-budget.ts";
import { parseStopWords } from "./stop-line.ts";
import { loadPersona, type Persona, type Tier } from "./persona.ts";
import { McpBotRuntime } from "./runtime-client.ts";
import { TillFacts } from "./farming/site.ts";

const USAGE = `Usage: bun brain/src/main.ts --agent <persona.json>=<mcp url> [--agent ...] [--chat-model <id>] [--action-model <id>] [--planner-model <id>] [--model-slots <n>] [--chat-slots <n>] [--stop-words <list>] [--speaker-chat-per-minute <n>] [--speaker-chat-burst <n>] [--start-gap <seconds>] [--start-when-free] [--other-agent <username>] [--other-agents-file <path>] [--max-conversations <n>]

  --agent            A persona file and the MCP endpoint of the bot host playing it (repeat for more agents).
                     The persona's username must match that host's --username.
  --other-agent      Username of an AI agent run by another brain process (repeat for more): this brain's agents never
                     answer it, so two bots in separate brains cannot reply to each other forever.
  --other-agents-file
                     A JSON file { "usernames": string[] } the launcher keeps up to date with the bots playing (and its
                     chat listener): read again when it changes, so a bot started later is ignored at once. Without it
                     only --agent and --other-agent names are ignored.
  --known-names      Comma list of people the agents are talked to who are not players here (e.g. Opus): a message opening
                     a sentence with one of these names and a comma or colon is read as spoken to them.
  --<tier>-model     Model id for that tier, for every agent (overrides personas and environment).
  --model-slots      How many model calls the server runs at once (Ollama's OLLAMA_NUM_PARALLEL; default: env MODEL_SLOTS,
                     else unknown). Once known, a call takes a slot before it is sent and waits in the brain beyond them, so
                     the model timeout covers inference only; the monitor's "Model queue" panel shows how many wait.
  --chat-slots       How many of the model slots are kept for replies to a person's line (default: env MODEL_CHAT_SLOTS, else 1
                     with 2 or more slots, else 0). Every other call runs on the rest; a reply may also use an idle slot.
                     Needs --model-slots, and fewer than the slots (else the brain refuses to start, [BAD_CHAT_SLOTS]).
                     Lanes order the calls of this one brain process.
  --stop-words       Comma list of words (default: env MINE_AI_STOP_WORDS, else none): a line that is only one of them (the
                     names it holds and its punctuation left out; "stop it" may be a word) stops the work of its speaker
                     and the character's own goals in the poll that reads it, without a model call, when the line is the
                     character's: it names her, or it is a whisper naming nobody, or its speaker has an order on her and
                     did not lately talk to another character. The chat tier still answers the line.
  --speaker-chat-per-minute, --speaker-chat-burst
                     One player's lines can cost the whole brain at most this many chat-tier decisions: --speaker-chat-burst
                     at once (default 15), then --speaker-chat-per-minute a minute (default 6; 0 turns the bound off), however
                     many bots they talk to (env MINE_AI_SPEAKER_CHAT_PER_MINUTE, MINE_AI_SPEAKER_CHAT_BURST). A held line
                     is read at the next token: 60 / per-minute seconds after the last one (the bots share the tokens, so the
                     last of N bots reading the same player waits up to N times that).
  --start-gap        Seconds between one agent's start and the next one's (default 0: all at once). The model server
                     queues first calls from many bots at once for a minute or more.
  --start-when-free  Also start the next agent only once a model slot is free (needs --model-slots).
  --max-conversations  How many conversations this brain's characters may have opened at once (default 2; 0: none opens one).
                     Conversations are spec 2026-10-18-conversations-design.

Each agent thinks with three LLM tiers (ADR-008): chat (fast: answers and routes every message), action (turns a
request into skill steps) and planner (bigger jobs). They may all use the same model.

LLM environment (Bun also reads a .env file in the working directory):
  MINE_AI_LLM_BASE_URL          OpenAI-compatible base URL, e.g. https://openrouter.ai/api/v1 or http://127.0.0.1:11434/v1
  MINE_AI_LLM_API_KEY           API key if the provider needs one
  MINE_AI_LLM_MODEL             default model id for every tier
  MINE_AI_LLM_<TIER>_MODEL      per tier (CHAT, ACTION, PLANNER); a persona's "models" wins over these
  MINE_AI_LLM_<TIER>_BASE_URL   per-tier provider, e.g. a fast host for CHAT (falls back to MINE_AI_LLM_BASE_URL)
  MINE_AI_LLM_<TIER>_API_KEY    key for that provider (falls back to MINE_AI_LLM_API_KEY)
  MINE_AI_LLM_JSON_MODE         "false" if the provider rejects response_format json_object (default true)
  MINE_AI_LLM_TIMEOUT_MS        per request, default 90000: with --model-slots it times the inference only (a call waits for a slot
                                in the brain first), without it the server's queue wait counts too
  MINE_AI_LLM_CONTEXT_TOKENS    the model's context window (also per tier), for the monitor's "context full" warning;
                                unset: read from Ollama (its OpenAI API cuts a longer prompt silently)
  MINE_AI_LLM_REASONING_EFFORT  thinking models (also per tier): sent as reasoning_effort, "none" turns thinking off
                                (much faster; recent Ollama models think by default); unset: the model's default

Chat range (the server's Localized Chat mod):
  MC_LOCALIZED_CHAT             "true" when the server limits how far talk carries (default false): the chat tier is told,
                                and may shout
  MC_CHAT_RANGE                 blocks talk carries (Manhattan; default 64)
  MC_SHOUT_FOOD_COST            hunger a shout costs, told to the chat tier (optional)`;

const DEFAULT_LLM_TIMEOUT_MS = 90_000;
// Chat routes as well as it speaks: at 0.7 the same line was read as for another player one time and as an order the
// next (addressee bench, 2026-10-04: the "Opus" lines 10/18 at 0.7, 14/18 at 0.4).
const TIER_TEMPERATURE: Readonly<Record<Tier, number>> = { chat: 0.4, action: 0.2, planner: 0.3 };

interface AgentSpec {
  readonly personaPath: string;
  readonly url: string;
}

function readSpecs(values: readonly string[]): AgentSpec[] {
  return values.map((value) => {
    const split = value.indexOf("=");
    if (split <= 0 || split === value.length - 1) throw new Error(`[BAD_AGENT_ARG] expected <persona.json>=<mcp url>, got ${value}`);
    return { personaPath: value.slice(0, split), url: value.slice(split + 1) };
  });
}

function env(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined || value.trim() === "" ? undefined : value.trim();
}

function createModel(persona: Persona, tier: Tier, override: string | undefined): OpenAiCompatibleModel {
  const key = tier.toUpperCase();
  const model = override ?? persona.models[tier] ?? env(`MINE_AI_LLM_${key}_MODEL`) ?? env("MINE_AI_LLM_MODEL");
  const baseUrl = env(`MINE_AI_LLM_${key}_BASE_URL`) ?? env("MINE_AI_LLM_BASE_URL");
  if (model === undefined || baseUrl === undefined) {
    throw new Error(`[LLM_NOT_CONFIGURED] ${persona.id}: no ${tier} model or base URL; set MINE_AI_LLM_BASE_URL and MINE_AI_LLM_MODEL (see --help)`);
  }
  return new OpenAiCompatibleModel({
    baseUrl,
    apiKey: env(`MINE_AI_LLM_${key}_API_KEY`) ?? env("MINE_AI_LLM_API_KEY") ?? null,
    model,
    jsonMode: env("MINE_AI_LLM_JSON_MODE") !== "false",
    timeoutMs: Number(env("MINE_AI_LLM_TIMEOUT_MS") ?? DEFAULT_LLM_TIMEOUT_MS),
    temperature: TIER_TEMPERATURE[tier],
    contextTokens: positiveInteger(env(`MINE_AI_LLM_${key}_CONTEXT_TOKENS`) ?? env("MINE_AI_LLM_CONTEXT_TOKENS")),
    reasoningEffort: env(`MINE_AI_LLM_${key}_REASONING_EFFORT`) ?? env("MINE_AI_LLM_REASONING_EFFORT") ?? null,
  });
}

function startGapMs(value: string | undefined): number {
  if (value === undefined) return 0;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error(`[BAD_START_ARG] --start-gap expects seconds (0 or more), got ${value}`);
  return seconds * 1000;
}

function positiveInteger(value: string | undefined): number | null {
  const number = Number(value);
  return value !== undefined && Number.isInteger(number) && number > 0 ? number : null;
}

/**
 * The brain log of the bot an MCP url plays, next to its bot-data file (the host's `/health` says where), so the
 * monitor finds it beside the database it already reads; null when the host does not say (no log, the agent runs).
 */
async function openBrainLog(url: string): Promise<BrainLog | null> {
  try {
    const health = await (await fetch(new URL("/health", url))).json() as { minecraft?: { botData?: { file?: unknown } } };
    const file = health.minecraft?.botData?.file;
    return typeof file === "string" ? new BrainLog(join(dirname(file), BRAIN_LOG_FILE)) : null;
  } catch {
    return null;
  }
}

/** One mind per persona, its three tiers counted by the brain's model queue and reported to its brain log. */
function createMinds(
  personas: readonly Persona[],
  brainLogs: readonly (BrainLog | null)[],
  queue: ModelQueue,
  overrides: Readonly<Record<"chat" | "action" | "planner", string | undefined>>,
  localizedChat: LocalizedChat | undefined,
): LlmMind[] {
  return personas.map((persona, index) => {
    // The order check (plan 2026-12-10-order-completion-a8 T37) asks the action model, tracked once.
    const action = queue.track(createModel(persona, "action", overrides.action), persona.id);
    const models = {
      chat: queue.track(createModel(persona, "chat", overrides.chat), persona.id),
      action,
      check: action,
      planner: queue.track(createModel(persona, "planner", overrides.planner), persona.id),
    };
    console.log(`[${persona.id}] models: chat ${models.chat.name}, action ${models.action.name}, planner ${models.planner.name}`);
    const brainLog = brainLogs[index];
    console.log(`[${persona.id}] brain log: ${brainLog?.path ?? "none (the host did not say where its bot data is)"}`);
    return new LlmMind(models, brainLog === null ? undefined : (call) => brainLog?.write({ kind: "model", ...call }), localizedChat);
  });
}

async function main(): Promise<void> {
  const { values } = parseBrainArgs();
  if (values.help || values.agent === undefined) {
    console.log(USAGE);
    return;
  }
  const specs = readSpecs(values.agent);
  const personas = await Promise.all(specs.map((spec) => loadPersona(spec.personaPath)));
  const knownNames = (values["known-names"] ?? "").split(",").map((name) => name.trim()).filter((name) => name.length > 0);
  const usernames = personas.map((persona) => persona.username);
  const otherAgentsFile = values["other-agents-file"];
  const brainLogs = await Promise.all(specs.map((spec) => openBrainLog(spec.url)));
  const slots = positiveInteger(values["model-slots"] ?? env("MODEL_SLOTS"));
  const gapMs = startGapMs(values["start-gap"]);
  const everyone = new EveryoneLines();
  const tradeBoard = new TradeBoard((line) => console.log(`${new Date().toISOString()} [board] ${line}`));
  const budget = new ConversationBudget(maxConversations(values["max-conversations"]));
  const stopWords = parseStopWords(values["stop-words"] ?? env("MINE_AI_STOP_WORDS"));
  if (stopWords.length > 0) console.log(`stop words: ${stopWords.map((word) => JSON.stringify(word)).join(", ")}`);
  const speakerBudget = new SpeakerBudget(speakerBudgetLimits(values["speaker-chat-per-minute"] ?? env("MINE_AI_SPEAKER_CHAT_PER_MINUTE"), values["speaker-chat-burst"] ?? env("MINE_AI_SPEAKER_CHAT_BURST")));
  if (values["start-when-free"] && slots === null) throw new Error("[BAD_START_ARG] --start-when-free needs --model-slots (or MODEL_SLOTS)");
  // <server dir>/bots/<bot>/brain.jsonl: the queue file goes in the server folder, where the monitor finds it from any bot.
  const firstLog = brainLogs.find((log) => log !== null);
  const queueLog = (line: string): void => console.log(`${new Date().toISOString()} [queue] ${line}`);
  const chatSlots = chatSlotsFor(slots, values["chat-slots"], env("MODEL_CHAT_SLOTS"), queueLog);
  const queue = new ModelQueue({ slots, chatSlots, file: firstLog === undefined ? null : join(dirname(dirname(dirname(firstLog.path))), MODEL_QUEUE_FILE), log: queueLog });
  if (slots !== null) queueLog(`model slots: ${slots}, ${chatSlots} kept for chat`);
  const localizedChat = readLocalizedChat(env);
  if (localizedChat !== undefined) console.log(`localized chat: talk carries ${localizedChat.range} blocks`);
  const minds = createMinds(personas, brainLogs, queue, { chat: values["chat-model"], action: values["action-model"], planner: values["planner-model"] }, localizedChat);
  // What a till failed on is learned once for every character of the process.
  const soil = new TillFacts();
  const runtimes = await Promise.all(specs.map((spec, index) => McpBotRuntime.connect(spec.url, `agent-${personas[index]!.id}`, personas[index]!.username)));

  const shutdown = new AbortController();
  process.once("SIGINT", () => shutdown.abort());
  process.once("SIGTERM", () => shutdown.abort());

  const runs: Promise<void>[] = [];
  await startStaggered(
    personas.map((persona, index) => ({ persona, index })),
    ({ persona, index }, afterMs) => {
      const log = (line: string) => console.log(`${new Date().toISOString()} [${persona.id}] ${line}`);
      const fixedOthers = otherAgentsFor(persona.username, usernames, values["other-agent"] ?? []);
      const otherAgents = new OtherAgents(persona.username, fixedOthers, otherAgentsFile ?? null, { log });
      // A persona file without `trusted` trusts its authority minus `*` and the bots known now, and drops the bots that join later.
      const trust = withStartTrust(persona, otherAgents.names());
      const agent = new Agent({
        persona: trust.persona,
        trustDerived: trust.derived,
        runtime: runtimes[index]!,
        mind: minds[index]!,
        otherAgents,
        knownNames,
        soil,
        everyone,
        speakerBudget,
        stopWords,
        tradeBoard,
        conversations: { budget, modelFree: () => queue.freeFor(persona.id), waitForModel: (ms, signal) => queue.freeWithin(persona.id, ms, AbortSignal.any([signal, shutdown.signal])) },
        ...(localizedChat !== undefined && { localizedChat }),
        log,
        ...(brainLogs[index] !== null && { journal: (event) => brainLogs[index]?.write(event) }),
      });
      queue.started(persona.id);
      const after = afterMs === null ? "first" : `+${(afterMs / 1000).toFixed(1)}s after the previous`;
      log(`started ${persona.id} (${after}, ${queue.inFlight()} model calls in flight)`);
      runs.push(agent.run(shutdown.signal).catch((error: unknown) => log(`stopped on error: ${String(error)}`)));
    },
    { gapMs, whenFree: values["start-when-free"] ? (signal) => queue.whenFree(signal) : null, signal: shutdown.signal },
  );
  await Promise.all(runs);
  queue.flush();
  await Promise.all(runtimes.map((runtime) => runtime.close()));
}

await main();
