/**
 * Probe helper for the fishing design work: speaks Streamable HTTP MCP to a
 * running lab host. Lab-only; `tools/` is not part of the shipped build.
 *
 *   bun tools/fishing-probe.ts list
 *   bun tools/fishing-probe.ts call <tool> ['<json-args>'] [waitMs]
 */
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = process.env.MCP_URL ?? "http://127.0.0.1:25575/mcp";
const [mode, toolName, argsJson, waitMs] = process.argv.slice(2);

const client = new Client({ name: "fishing-probe", version: "1" });
const transport = new StreamableHTTPClientTransport(new URL(url));
try {
  await client.connect(transport);
  if (mode === "list") {
    const { tools } = await client.listTools();
    for (const t of tools.sort((a, b) => a.name.localeCompare(b.name))) console.log(t.name);
  } else if (mode === "call") {
    if (!toolName) throw new Error("call needs a tool name");
    const args: Record<string, unknown> = argsJson ? JSON.parse(argsJson) : {};
    args.rationale = args.rationale ?? "Fishing design probe.";
    args.response_format = "json";
    const isForeground = ![
      "note_read", "query_bot_data", "read_recent_events", "set_survival_policy",
      "view_blocks", "view_crafting_requirements", "view_frontier", "view_status",
      "wait_for_action", "cancel_foreground_action",
    ].includes(toolName);
    if (isForeground) {
      args.submission_id = args.submission_id ?? `probe-${randomUUID()}`;
      if (waitMs) args.wait_timeout_ms = Number(waitMs);
    }
    const result = await client.callTool({ name: toolName, arguments: args });
    const structured = result.structuredContent as { response?: { format: string; data?: unknown; markdown?: string } } | undefined;
    if (structured?.response?.format === "json") console.log(JSON.stringify(structured.response.data, null, 2));
    else console.log(JSON.stringify(result.structuredContent ?? result.content, null, 2));
    if (result.isError) process.exitCode = 1;
  } else {
    throw new Error("usage: fishing-probe.ts list | call <tool> [json] [waitMs]");
  }
} finally {
  await transport.terminateSession().catch(() => {});
  await client.close().catch(() => {});
}