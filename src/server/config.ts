import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import type mineflayer from "mineflayer";
import type { BotDataScopeKind, BotDataStorage } from "../bot-data/index.js";
import { DEFAULT_INCIDENT_RETENTION, type IncidentRetention } from "../bot-data/incident-log.js";
import { DEFAULT_SIGN_SETTINGS, type SignSettings } from "../runtime/sign-watch.js";
import { RUNTIME_RESTART, type RestartDelay, type RestartSettings } from "./runtime-liveness.js";

type Auth = NonNullable<Parameters<typeof mineflayer.createBot>[0]["auth"]>;

const AUTH_MODES = ["offline", "microsoft"] as const satisfies readonly Auth[];
const BOT_DATA_PERSISTENCE_MODES = ["persistent", "temporary"] as const satisfies readonly BotDataStorage["kind"][];
const BOT_DATA_SCOPE_KINDS = ["bot", "shared"] as const satisfies readonly BotDataScopeKind[];

export const DEFAULT_DATA_ROOT = path.join(os.homedir(), ".mine-ai", "bot-data");
/** The Minecraft version the runtime speaks unless `--version` says otherwise; test fakes default to it too. */
export const DEFAULT_MINECRAFT_VERSION = "1.21.4";

export interface HostOptions {
  readonly incidentRetention: IncidentRetention;
  readonly instanceId: string;
  readonly listenHost: string;
  readonly listenPort: number;
  readonly minecraftHost: string;
  readonly minecraftPort: number;
  readonly username: string;
  readonly auth: Auth;
  readonly version: string;
  readonly connectTimeoutMs: number;
  readonly debugExecuteJavaScript: boolean;
  /** Channel list of a NeoForge server (`--neoforge-components <file>`); null joins as a vanilla client. */
  readonly neoforgeComponents: string | null;
  /**
   * `--chat-command-prefix <text>`: chat and whisper lines that are command lines for the launcher (`!bots`) are kept
   * out of the event log and served at `/chat-commands`; null (the default) leaves every line recorded as today.
   */
  readonly chatCommandPrefix: string | null;
  /** How the supervisor starts a killed runtime again (`--restart-delays-ms`, `--restart-attempts`, `--restart-reset-after-ms`). */
  readonly restart: RestartSettings;
  readonly botData: {
    readonly storage: BotDataStorage;
    readonly scope: BotDataScopeKind;
  };
  /** The sign watch's settings (`--sign-scan-*`, `--sign-refresh-minutes`, `--claim-*`); absent: the runtime's defaults. */
  readonly signs?: SignSettings;
}

export function parseHostOptions(args: readonly string[] = process.argv.slice(2)): HostOptions {
  const { values } = parseArgs({
    args,
    options: {
      "trace-retention-days": { type: "string", default: String(DEFAULT_INCIDENT_RETENTION.days) },
      "trace-max-bytes": { type: "string", default: String(DEFAULT_INCIDENT_RETENTION.maxBytes) },
      "instance-id": { type: "string", default: "minecraft" },
      "listen-host": { type: "string", default: "127.0.0.1" },
      "listen-port": { type: "string", default: "25575" },
      "minecraft-host": { type: "string", default: "127.0.0.1" },
      "minecraft-port": { type: "string", default: "25566" },
      username: { type: "string", default: "MineAI" },
      auth: { type: "string", default: "offline" },
      version: { type: "string", default: DEFAULT_MINECRAFT_VERSION },
      "connect-timeout-ms": { type: "string", default: "45000" },
      "debug-execute-javascript": { type: "boolean", default: false },
      "neoforge-components": { type: "string" },
      "chat-command-prefix": { type: "string" },
      "restart-delays-ms": { type: "string", default: RUNTIME_RESTART.delays.map(({ minMs, maxMs }) => `${minMs}-${maxMs}`).join(",") },
      "restart-attempts": { type: "string", default: String(RUNTIME_RESTART.attempts) },
      "restart-reset-after-ms": { type: "string", default: String(RUNTIME_RESTART.healthyMs) },
      "data-root": { type: "string", default: DEFAULT_DATA_ROOT },
      "bot-data-persistence": { type: "string", default: "persistent" },
      "bot-data-scope": { type: "string", default: "bot" },
      ...SIGN_FLAG_OPTIONS,
    },
  });

  const botDataPersistence = choiceArgument(
    "--bot-data-persistence",
    values["bot-data-persistence"],
    BOT_DATA_PERSISTENCE_MODES,
  );

  return {
    incidentRetention: {
      days: positiveInteger("--trace-retention-days", values["trace-retention-days"]),
      maxBytes: positiveInteger("--trace-max-bytes", values["trace-max-bytes"]),
    },
    instanceId: values["instance-id"],
    listenHost: values["listen-host"],
    listenPort: positiveInteger("--listen-port", values["listen-port"]),
    minecraftHost: values["minecraft-host"],
    minecraftPort: positiveInteger("--minecraft-port", values["minecraft-port"]),
    username: values.username,
    auth: choiceArgument("--auth", values.auth, AUTH_MODES),
    version: values.version,
    connectTimeoutMs: positiveInteger("--connect-timeout-ms", values["connect-timeout-ms"]),
    debugExecuteJavaScript: values["debug-execute-javascript"],
    neoforgeComponents:
      values["neoforge-components"] === undefined ? null : path.resolve(values["neoforge-components"]),
    chatCommandPrefix: chatCommandPrefix(values["chat-command-prefix"]),
    restart: {
      delays: restartDelays("--restart-delays-ms", values["restart-delays-ms"]),
      attempts: positiveInteger("--restart-attempts", values["restart-attempts"]),
      healthyMs: positiveInteger("--restart-reset-after-ms", values["restart-reset-after-ms"]),
    },
    botData: {
      storage:
        botDataPersistence === "temporary"
          ? { kind: "temporary" }
          : { kind: "persistent", root: path.resolve(values["data-root"]) },
      scope: choiceArgument("--bot-data-scope", values["bot-data-scope"], BOT_DATA_SCOPE_KINDS),
    },
    ...signSettings(values),
  };
}

/** Each sign watch flag (spec 2026-11-25-sign-claims D4): its bounds and the setting it fills; the default is the runtime's. */
const SIGN_FLAGS = {
  "sign-scan-distance": { min: 1, max: 64, set: (settings, value) => ({ ...settings, scanDistance: value }) },
  "sign-scan-cap": { min: 1, max: 64, set: (settings, value) => ({ ...settings, scanCap: value }) },
  "sign-scan-move": { min: 1, max: 32, set: (settings, value) => ({ ...settings, scanMove: value }) },
  "sign-refresh-minutes": { min: 1, max: 1440, set: (settings, value) => ({ ...settings, refreshMinutes: value }) },
  "claim-radius": { min: 0, max: 16, set: (settings, value) => ({ ...settings, claim: { ...settings.claim, radius: value } }) },
  "claim-scan-side": { min: 4, max: 32, set: (settings, value) => ({ ...settings, claim: { ...settings.claim, scanSide: value } }) },
  "claim-scan-cells": { min: 64, max: 32768, set: (settings, value) => ({ ...settings, claim: { ...settings.claim, scanCells: value } }) },
} as const satisfies Record<string, { min: number; max: number; set: (settings: SignSettings, value: number) => SignSettings }>;

type SignFlag = keyof typeof SIGN_FLAGS;

const SIGN_FLAG_OPTIONS = Object.fromEntries(Object.keys(SIGN_FLAGS).map((flag) => [flag, { type: "string" }])) as Record<SignFlag, { type: "string" }>;

/** `signs` when any sign flag is given (the others at their defaults); nothing when none is, so the runtime keeps its own. */
function signSettings(values: Partial<Record<SignFlag, string | undefined>>): { signs?: SignSettings } {
  const given = (Object.keys(SIGN_FLAGS) as SignFlag[]).filter((flag) => values[flag] !== undefined);
  if (given.length === 0) return {};
  const signs = given.reduce((settings, flag) => {
    const { min, max, set } = SIGN_FLAGS[flag];
    return set(settings, boundedInteger(`--${flag}`, values[flag]!, min, max));
  }, DEFAULT_SIGN_SETTINGS);
  return { signs };
}

function boundedInteger(name: string, raw: string, min: number, max: number): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}; received ${JSON.stringify(raw)}.`);
  }
  return value;
}

/** A `/` prefix would reach the server as a command, whitespace could not start a word, and a long one is no prefix. */
function chatCommandPrefix(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (!/^[^\s/]\S{0,2}$/u.test(raw)) {
    throw new Error('--chat-command-prefix must be 1 to 3 characters, with no whitespace, not starting with "/".');
  }
  return raw;
}

function positiveInteger(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer.`);
  return value;
}

/** The longest wait a timer holds (2^31 - 1 ms, ~24.8 days): a longer one fires after 1 ms (measured in Bun, 2026-11-08). */
const MAX_TIMER_MS = 2_147_483_647;

/** A comma list of `<min>-<max>` whole milliseconds, one range per restart attempt (a shorter list repeats its last range). */
function restartDelays(name: string, raw: string): readonly RestartDelay[] {
  const delays = raw.split(",").map((range): RestartDelay | null => {
    const match = /^(\d+)-(\d+)$/.exec(range);
    if (!match) return null;
    const [minMs, maxMs] = [Number(match[1]), Number(match[2])];
    return minMs <= maxMs && maxMs <= MAX_TIMER_MS ? { minMs, maxMs } : null;
  });
  if (delays.some((delay) => delay === null)) {
    throw new Error(
      `${name} must be a comma list of <min>-<max> whole milliseconds with min <= max (e.g. 0-5000,15000-30000; max ${MAX_TIMER_MS}); received ${JSON.stringify(raw)}.`,
    );
  }
  return delays as RestartDelay[];
}

/** Narrow an argument to one of its allowed values, so no caller has to assert it later. */
function choiceArgument<Choice extends string>(name: string, value: string, choices: readonly Choice[]): Choice {
  const choice = choices.find((candidate) => candidate === value);
  if (!choice) {
    throw new Error(`${name} must be one of ${choices.join(", ")}; received ${JSON.stringify(value)}.`);
  }
  return choice;
}
