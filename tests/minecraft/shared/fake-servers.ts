// Servers that answer nothing and start instantly, for the pool, scheduler and daemon tests (the game is never run).
import type { ServerFactory, ServerRequest } from "./pool.ts";
import type { ScenarioServer } from "./scenario-server.ts";
import { FRESH_SERVER_GAMERULES } from "../arena/gamerule-defaults.ts";

/** Fresh-server gamerule responses measured for the scenario settings census. */
export function freshGameruleReply(command: string): string {
  if (!command.startsWith("gamerule ")) return "";
  const rule = command.slice(9);
  const value = FRESH_SERVER_GAMERULES[rule];
  return value === undefined ? "Unknown or incomplete command" : `Gamerule ${rule} is currently set to: ${value}`;
}

export class FakeServer implements ScenarioServer {
  private readonly stoppedSignal = Promise.withResolvers<void>();
  readonly commands: string[] = [];
  stopped = false;
  /** What `command` answers, by command; a command not listed answers nothing. */
  readonly replies = new Map<string, string | Error>();
  /** The answer to a command with no entry in `replies`. */
  defaultReply: (command: string) => string = () => "";
  readonly kind: ScenarioServer["kind"];
  readonly heapMb: number;
  readonly gamePort: number;

  constructor(readonly id: string, request: ServerRequest, port: number) {
    this.kind = request.kind;
    this.heapMb = request.heapMb;
    this.gamePort = port;
  }

  async command(command: string): Promise<string> {
    this.commands.push(command);
    const reply = this.replies.get(command) ?? this.defaultReply(command);
    if (reply instanceof Error) throw reply;
    return reply;
  }

  javaPid(): number | null { return 4242; }

  async stop(): Promise<void> { this.stopped = true; this.stoppedSignal.resolve(); }
  whenStopped(): Promise<void> { return this.stoppedSignal.promise; }
}

export class FakeFactory implements ServerFactory {
  readonly created: FakeServer[] = [];
  /** Every request `create` got, in order (a test calls `onWorldCopied` on one to end a copy by hand). */
  readonly requests: ServerRequest[] = [];
  failNextStart = false;
  /** Called with each server right after it is made. */
  onCreate: ((server: FakeServer) => void) | null = null;
  /** When set, `create` waits for it: a server that is still starting. */
  startGate: Promise<void> | null = null;

  async create(request: ServerRequest): Promise<ScenarioServer> {
    this.requests.push(request);
    await this.startGate;
    if (this.failNextStart) { this.failNextStart = false; throw new Error("no port"); }
    const server = new FakeServer(request.id, request, 25_400 + this.created.length * 2);
    this.created.push(server);
    this.onCreate?.(server);
    return server;
  }
}
