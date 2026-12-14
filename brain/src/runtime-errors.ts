// Runtime transport errors and lost-session detection.
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

/** Identify structured transport errors that permit retrying a combat policy call. */
export function isTransientTransportError(error: unknown): boolean {
  const object = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const codes = [object?.code, object?.cause?.code];
  return codes.some((code) => code === 404 || code === ErrorCode.ConnectionClosed || code === ErrorCode.RequestTimeout || code === "ECONNREFUSED" || code === "ECONNRESET");
}

/** A lost session needs a reconnect; a request timeout alone does not. */
export function isLostSession(error: Error): boolean {
  if (error instanceof StreamableHTTPError && error.code === 404) return true;
  if (error instanceof McpError && error.code === ErrorCode.ConnectionClosed) return true;
  if (/\[RUNTIME_(?:UNRESPONSIVE|EXITED)\]|session not found|\b404\b|fetch failed|ECONNREFUSED|ECONNRESET/iu.test(error.message)) return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return code === "ECONNREFUSED" || code === "ECONNRESET";
}
