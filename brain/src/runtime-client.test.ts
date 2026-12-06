import assert from "node:assert/strict";
import test, { mock, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";
import { viewProtectedRegionsResultSchema } from "#src/actions/view-protected-regions/contract.ts";
import { sameDimensionSql } from "./bot-data-sql.ts";
import { everyArea } from "./protected-areas.ts";
import { BodyDown, McpBotRuntime, newToolClient, parsePlaceSign, type ToolClient } from "./runtime-client.js";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/** A runtime over a stub client, as the bot Ayla: every test here names her, the rows and areas it reads are hers. */
const runtimeOver = (client: ToolClient, reopen?: () => Promise<ToolClient>): McpBotRuntime => McpBotRuntime.over(client, "Ayla", reopen);

test("readSigns parses four lines a side and preserves unknown text", async () => {
  const position = { x: 3, y: 64, z: -2 };
  for (const known of [true, false]) {
    const reading = { position, block: "oak_sign", known, front: ["owner", "home", "", ""], back: ["back", "", "", ""] };
    const client: ToolClient = {
      callTool: async (input) => {
        assert.equal(input.name, "read_signs");
        assert.deepEqual({ x: input.arguments?.x, y: input.arguments?.y, z: input.arguments?.z }, position);
        return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", signs: [reading] } } } } };
      }, close: async () => {},
    };
    assert.deepEqual(await runtimeOver(client).readSigns(position), [reading]);
  }
  for (const length of [3, 5]) for (const side of ["front", "back"]) {
    const reading = { position, block: "oak_sign", known: true, front: ["", "", "", ""], back: ["", "", "", ""], [side]: Array(length).fill("") };
    const client: ToolClient = { callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: { status: "succeeded", signs: [reading] } } } } }), close: async () => {} };
    await assert.rejects(runtimeOver(client).readSigns(position));
  }
});

test("callOffFight calls call_off_fight with the player and reads wasMarked and fightEnded; a failed result throws its error (plan pvp-by-relationship-w2 T1)", async () => {
  const answers: unknown[] = [
    { result: { status: "succeeded", player: "Tom", wasMarked: true, fightEnded: false } },
    { result: { status: "failed", error: "[ACTION_FAILED] the fight registry is gone" } },
    { result: { status: "cancelled" } },
  ];
  const sent: { name: string; arguments?: Record<string, unknown> }[] = [];
  const client: ToolClient = {
    callTool: async (input) => {
      sent.push(input);
      return { structuredContent: { response: { format: "json", data: answers.shift() } } };
    }, close: async () => {},
  };
  const runtime = runtimeOver(client);
  assert.deepEqual(await runtime.callOffFight("Tom"), { wasMarked: true, fightEnded: false });
  assert.equal(sent[0]?.name, "call_off_fight");
  assert.equal(sent[0]?.arguments?.player, "Tom");
  await assert.rejects(runtime.callOffFight("Tom"), /\[ACTION_FAILED\] the fight registry is gone/u);
  await assert.rejects(runtime.callOffFight("Tom"), /call_off_fight cancelled/u);
});

test("peerRegions calls view_protected_regions with a floored center, the radius and peers_only, and maps its rows", async () => {
  const row = { regionId: null, dimension: "minecraft:overworld", min: { x: -26, y: 70, z: 1 }, max: { x: -20, y: 82, z: 8 }, owner: "Tester", label: "small rustic house", heldBy: "Bruno", peer: true };
  const answer = { status: "succeeded", regions: [row], truncated: false };
  assert.doesNotThrow(() => viewProtectedRegionsResultSchema.parse(answer), "the fake answer is the tool's own contract");
  const sent: Record<string, unknown>[] = [];
  const client: ToolClient = {
    callTool: async (input) => {
      assert.equal(input.name, "view_protected_regions");
      sent.push({ ...input.arguments });
      return { structuredContent: { response: { format: "json", data: { result: answer } } } };
    }, close: async () => {},
  };
  const areas = await runtimeOver(client).peerRegions({ x: 0.5, y: 64, z: -3.7 }, 96);
  assert.deepEqual(sent.map(({ x, y, z, radius, peers_only }) => ({ x, y, z, radius, peers_only })), [{ x: 0, y: 64, z: -4, radius: 96, peers_only: true }]);
  assert.deepEqual(areas, [{ regionId: -1, holder: "Bruno", label: "small rustic house", owner: "Tester", min: row.min, max: row.max }]);
});

test("parsePlaceSign preserves confirmation, fill evidence and every refusal", () => {
  const sign = { target: { x: 3, y: 64, z: -2 }, block: "oak_sign", facing: "north", attach: "ground", lines: ["owner", "", "", ""], confirmed: true, placed: true };
  assert.deepEqual(parsePlaceSign({ status: "succeeded", sign }), { status: "succeeded", error: null, code: null, sign });
  const fill = { ...sign, confirmed: false, placed: false };
  assert.deepEqual(parsePlaceSign({ status: "succeeded", sign: { ...sign, placed: false } }).sign, { ...sign, placed: false });
  assert.deepEqual(parsePlaceSign({ status: "partial", error: "[PLACE_SIGN_TEXT_UNCONFIRMED] Read it.", sign: fill }),
    { status: "partial", error: "[PLACE_SIGN_TEXT_UNCONFIRMED] Read it.", code: "PLACE_SIGN_TEXT_UNCONFIRMED", sign: fill });
  for (const code of ["NO_SIGN_ITEM", "CELL_TAKEN", "NO_SUPPORT", "LINES", "UNLOADED", "TEXT_UNKNOWN", "NO_EDITOR", "FAILED"]) {
    const error = `[PLACE_SIGN_${code}] Refused.`;
    const existing = { block: "oak_sign", front: ["other", "", "", ""], back: ["", "", "", ""] };
    const outcome = parsePlaceSign({ status: "failed", error, sign: fill, existing, members: ["oak_sign"] });
    assert.equal(outcome.code, `PLACE_SIGN_${code}`);
    assert.deepEqual(outcome.existing, existing);
    assert.deepEqual(outcome.members, ["oak_sign"]);
  }
  for (const length of [3, 5]) {
    const invalid = Array(length).fill("");
    assert.throws(() => parsePlaceSign({ status: "succeeded", sign: { ...sign, lines: invalid } }));
    for (const side of ["front", "back"]) {
      assert.throws(() => parsePlaceSign({ status: "failed", error: "[PLACE_SIGN_CELL_TAKEN] Refused.", sign, existing: { block: "oak_sign", [side]: invalid } }));
    }
  }
});

test("itemFamily parses members", async () => {
  let request: unknown;
  const client: ToolClient = {
    callTool: async (input) => {
      request = input;
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", family: "sign", members: ["oak_sign", "spruce_sign"] } } } } };
    },
    close: async () => {},
  };
  assert.deepEqual(await runtimeOver(client).itemFamily("sign"), ["oak_sign", "spruce_sign"]);
  assert.equal((request as { name: string }).name, "view_item_family");
  assert.equal((request as { arguments: { family: string } }).arguments.family, "sign");
});

function dropsClient(sources: readonly Record<string, unknown>[]): ToolClient {
  const data = { result: { drops: { items: [{ item: "wheat", sources, mobs: [] }], blocks: [] } } };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

test("drop sources preserve planted seeds, wild sources and replies from an older runtime", async () => {
  for (const { sources, expected } of [
    { sources: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }, { block: "grass", chance: 0.1, planted: false }],
      expected: [{ block: "wheat", chance: 1, planted: true, seed: "wheat_seeds" }, { block: "grass", chance: 0.1, planted: false }] },
    { sources: [{ block: "wheat", chance: 1, planted: true }], expected: [{ block: "wheat", chance: 1, planted: true }] },
  ]) {
    assert.deepEqual((await runtimeOver(dropsClient(sources)).blockSources(["wheat"]))["wheat"], expected);
  }
});

function boxClient(kinds: Record<string, unknown>): ToolClient {
  const data = { result: { blocks: { box: { layers: [{ y: 64, rows: [{ z: 0, blocks: ["dirt", "water"] }] }], kinds }, find: null } } };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

test("box kinds preserve new runtime facts and the exact shape of older replies", async () => {
  for (const { kinds, expected } of [
    { kinds: {
      dirt: { tool: "shovel", solid: true, full_cube: true, harvest: null, hardness: 0.5, fluid: false, tags: ["mineable/shovel"], known: true },
      water: { tool: null, solid: false, full_cube: false, harvest: null, hardness: null, fluid: true, tags: [], known: true },
    }, expected: {
      dirt: { tool: "shovel", solid: true, fullCube: true, harvest: null, hardness: 0.5, fluid: false, tags: ["mineable/shovel"], known: true },
      water: { tool: null, solid: false, fullCube: false, harvest: null, hardness: null, fluid: true, tags: [], known: true },
    } },
    { kinds: { dirt: { tool: "shovel", solid: true, full_cube: true, harvest: null } },
      expected: { dirt: { tool: "shovel", solid: true, fullCube: true, harvest: null } } },
  ]) {
    const area = await runtimeOver(boxClient(kinds)).blocksIn({ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 });
    assert.deepEqual(area.kinds, expected);
  }
});

/** A client that records the `view_blocks` input and answers with `cells` (the order the runtime reads them in). */
function cellsClient(cells: readonly Record<string, unknown>[]): ToolClient & { inputs: unknown[] } {
  const client = {
    inputs: [] as unknown[],
    callTool: async (request: { arguments?: Record<string, unknown> }) => {
      client.inputs.push(request.arguments);
      return { structuredContent: { response: { format: "json", data: { result: { blocks: { box: null, find: null, cells } } } } } };
    },
    close: async () => {},
  };
  return client;
}

test("cellsAt reads the exact cells and says per cell whether it holds water and whether it is loaded", async () => {
  const client = cellsClient([
    { x: 1, y: 61, z: 0, name: "oak_stairs", shape: "solid", waterlogged: true, holds_water: true },
    { x: 0, y: 61, z: 0, name: "dirt", shape: "solid" },
    { x: 2, y: 61, z: 0, name: "unloaded", shape: "open" },
  ]);
  const cells = await runtimeOver(client).cellsAt([{ x: 0, y: 61, z: 0 }, { x: 1, y: 61, z: 0 }, { x: 2, y: 61, z: 0 }]);
  assert.deepEqual(cells, [
    { name: "dirt", holdsWater: false, loaded: true },
    { name: "oak_stairs", holdsWater: true, loaded: true },
    { name: "unloaded", holdsWater: false, loaded: false },
  ], "in the order asked, whatever order the runtime answers in");
  assert.match(JSON.stringify(client.inputs), /"cells":\[\{"x":0,"y":61,"z":0\},\{"x":1,"y":61,"z":0\},\{"x":2,"y":61,"z":0\}\]/u);
});

test("cellsAt: a cell the runtime does not answer is not loaded", async () => {
  const cells = await runtimeOver(cellsClient([])).cellsAt([{ x: 0, y: 61, z: 0 }]);
  assert.deepEqual(cells, [{ name: "unloaded", holdsWater: false, loaded: false }]);
});

function craftingClient(plan: Record<string, unknown>): ToolClient {
  const data = { result: { status: "succeeded", requirements: { plan } } };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

test("craftingNeeds reads the carried materials the plan takes, intermediates included (plan 2026-11-12-house-build-fixes Task 4)", async () => {
  const runtime = runtimeOver(craftingClient({ status: "ready", missingMaterials: [], carriedMaterials: [{ item: "packed_mud", count: 16 }] }));
  assert.deepEqual((await runtime.craftingNeeds([{ item: "mud_bricks", count: 16 }])).carried, [{ item: "packed_mud", count: 16 }]);
});

test("craftingNeeds from a runtime that lists no carried materials answers none", async () => {
  const runtime = runtimeOver(craftingClient({ status: "missing_materials", missingMaterials: [{ item: "mud", count: 16 }] }));
  const needs = await runtime.craftingNeeds([{ item: "mud_bricks", count: 16 }]);
  assert.deepEqual(needs.carried, []);
  assert.deepEqual(needs.missing, [{ item: "mud", count: 16 }]);
});

function sessionClient(replies: readonly (() => Promise<Record<string, unknown>>)[]): ToolClient & { calls: number; closed: boolean } {
  const client = {
    calls: 0,
    closed: false,
    callTool: async () => replies[client.calls++]!(),
    close: async () => {
      client.closed = true;
    },
  };
  return client;
}

test("findBlocks carries under-water and roofed situations and leaves an open entry unchanged", async () => {
  const listed = [
    { x: 1, y: 60, z: 0, name: "oak_log", situation: "under_water" },
    { x: 2, y: 60, z: 0, name: "oak_log", situation: "roofed" },
    { x: 3, y: 64, z: 0, name: "oak_log" },
  ];
  const client: ToolClient = {
    callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: { blocks: { box: null, find: [{ listed }] } } } } } }),
    close: async () => {},
  };
  assert.deepEqual(await runtimeOver(client).findBlocks("oak_log", 8), listed);
});

// check-reads: src/bot-data/bot-data.sql
const dropsReply = () => ({ structuredContent: { response: { format: "json", data: { result: { drops: { items: [{ item: "wheat", sources: [], mobs: [] }], blocks: [] } } } } } });
const lost = () => Promise.reject(new Error("Streamable HTTP error: 404 session not found"));

test("a call that met a lost session reconnects and fails as a restarted body; the next call goes through the new client", async () => {
  const old = sessionClient([lost]);
  const fresh = sessionClient([async () => dropsReply()]);
  const runtime = runtimeOver(old, async () => fresh);
  await assert.rejects(runtime.blockSources(["wheat"]), /^Error: \[BODY_RESTARTED\] the body restarted: view_block_drops was not done/u);
  assert.equal(old.closed, true);
  assert.deepEqual(await runtime.blockSources(["wheat"]), { wheat: [] });
  assert.equal(fresh.calls, 1);
});

test("a failed reconnect preserves the original session or connection error, then retries on the next call", async () => {
  for (const { error, expected } of [
    { error: new Error("Streamable HTTP error: 404 session not found"), expected: /404 session not found/u },
    { error: new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }), expected: /fetch failed/u },
  ]) {
    let attempts = 0;
    const runtime = runtimeOver(sessionClient([() => Promise.reject(error)]), async () => {
      if (++attempts === 1) throw new Error("connection refused");
      return sessionClient([async () => dropsReply()]);
    });
    await assert.rejects(runtime.blockSources(["wheat"]), expected);
    assert.deepEqual(await runtime.blockSources(["wheat"]), { wheat: [] });
    assert.equal(attempts, 2);
  }
});

test("a reply that names an unresponsive or exited runtime is a lost body too", async () => {
  const text = "[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent";
  const runtime = runtimeOver(sessionClient([async () => ({ isError: true, content: [{ type: "text", text }] })]), async () => sessionClient([]));
  await assert.rejects(runtime.blockSources(["wheat"]), /\[BODY_RESTARTED\]/u);
});

test("a tool failure the runtime answered never reconnects", async () => {
  let reconnects = 0;
  const runtime = runtimeOver(sessionClient([async () => ({ isError: true, content: [{ type: "text", text: "invalid input" }] })]), async () => {
    reconnects++;
    return sessionClient([]);
  });
  await assert.rejects(runtime.blockSources(["wheat"]), /\[MCP_CALL_FAILED\]/u);
  assert.equal(reconnects, 0);
});

test("only a gone session, a lost connection or a killed runtime reconnects; other thrown errors are rethrown", async () => {
  const lostWith = async (error: Error): Promise<{ message: string; reopened: number }> => {
    let reopened = 0;
    const runtime = runtimeOver(sessionClient([() => Promise.reject(error)]), async () => {
      reopened++;
      return sessionClient([]);
    });
    const message = await runtime.blockSources(["wheat"]).then(() => "", (thrown: Error) => thrown.message);
    return { message, reopened };
  };
  assert.match((await lostWith(new StreamableHTTPError(404, "session not found"))).message, /^\[BODY_RESTARTED\]/u);
  assert.match((await lostWith(new TypeError("fetch failed", { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) }))).message, /^\[BODY_RESTARTED\]/u);
  assert.match((await lostWith(new McpError(ErrorCode.ConnectionClosed, "Connection closed"))).message, /^\[BODY_RESTARTED\]/u);
  assert.match((await lostWith(new McpError(ErrorCode.InternalError, "[RUNTIME_EXITED] Runtime exited"))).message, /^\[BODY_RESTARTED\]/u);
  for (const error of [new McpError(ErrorCode.RequestTimeout, "Request timed out"), new McpError(ErrorCode.InvalidParams, "bad input"), new Error("boom")]) {
    const { message, reopened } = await lostWith(error);
    assert.equal(message, error.message);
    assert.equal(reopened, 0, `${error.message} must not reopen a live session`);
  }
});

// Plan 2026-11-08-runtime-restart-recovery Task 3: the supervisor's saved failure rides in the JSON-RPC error's `data`.
const supervisorFailure = (restart: unknown) =>
  new McpError(ErrorCode.InternalError, "[RUNTIME_UNRESPONSIVE] Runtime event-loop heartbeat absent; this runtime has been stopped", { code: "RUNTIME_UNRESPONSIVE", observedAt: "2026-11-08T10:00:00.000Z", ...(restart === undefined ? {} : { restart }) });
const restartAt = (attempt: number) => ({ at: "2026-11-08T10:00:30.000Z", attempt, of: 6 });
const thrownBy = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => null, (thrown: unknown) => thrown);

test("a reconnect refused by the supervisor throws BodyDown with the latest restart time", async () => {
  const runtime = runtimeOver(sessionClient([() => Promise.reject(supervisorFailure(restartAt(1)))]), async () => {
    throw supervisorFailure(restartAt(2));
  });
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof BodyDown, "the call says the body is down");
  assert.deepEqual(error.restart, restartAt(2));
  assert.match(error.message, /\[RUNTIME_UNRESPONSIVE\]/u);
});

for (const [name, restart] of [["a supervisor that gave up", null], ["an older host without restart data", undefined]] as const) {
  test(`${name} gives BodyDown with no restart`, async () => {
    const runtime = runtimeOver(sessionClient([() => Promise.reject(supervisorFailure(restart))]), async () => {
      throw supervisorFailure(restart);
    });
    const error = await thrownBy(runtime.blockSources(["wheat"]));
    assert.ok(error instanceof BodyDown);
    assert.equal(error.restart, null);
  });
}

test("a reconnect refused by the network keeps the supervisor's earlier failure", async () => {
  const runtime = runtimeOver(sessionClient([() => Promise.reject(supervisorFailure(restartAt(1)))]), async () => {
    throw new Error("connection refused");
  });
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof BodyDown, "the first error was the supervisor's");
  assert.deepEqual(error.restart, restartAt(1));
});

test("a restart the supervisor could not spawn answers BodyDown with no restart, without reopening the session", async () => {
  let reopened = 0;
  const failed = new McpError(ErrorCode.InternalError, "[RUNTIME_RESTART_FAILED] spawn failed", { code: "RUNTIME_RESTART_FAILED" });
  const runtime = runtimeOver(sessionClient([() => Promise.reject(failed)]), async () => {
    reopened++;
    return sessionClient([]);
  });
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof BodyDown);
  assert.equal(error.restart, null);
  assert.equal(reopened, 0, "not a lost session");
});

test("a 503 while the supervisor starts the body stays a plain error", async () => {
  const runtime = runtimeOver(sessionClient([() => Promise.reject(new StreamableHTTPError(503, "starting"))]), async () => sessionClient([]));
  const error = await thrownBy(runtime.blockSources(["wheat"]));
  assert.ok(error instanceof Error && !(error instanceof BodyDown));
});

test("a rationale longer than the contract's 200 characters is cut before it is sent", async () => {
  // Run 12: `[MCP_CALL_FAILED] craft_item: ... Too big: expected string to have <=200 characters at rationale`.
  const sent: Record<string, unknown>[] = [];
  const client: ToolClient = {
    callTool: async (call) => {
      sent.push(call.arguments as Record<string, unknown>);
      return { structuredContent: { response: { format: "json", data: { result: {} } } } };
    },
    close: async () => {},
  };
  const runtime = runtimeOver(client);
  await runtime.submit("craft_item", {}, "x".repeat(300), 1000).catch(() => undefined); // the empty reply is not a state; only what was sent counts
  assert.equal((sent[0]?.["rationale"] as string).length, 200);
  await runtime.submit("craft_item", {}, "short", 1000).catch(() => undefined); // the empty reply is not a state; only what was sent counts
  assert.equal(sent[1]?.["rationale"], "short");
});

test("the values a tool's input property accepts are read from the tool's schema, once", async () => {
  let listed = 0;
  const client: ToolClient = {
    callTool: async () => ({}),
    listTools: async () => {
      listed += 1;
      return { tools: [{ name: "use_bucket", inputSchema: { type: "object", properties: { liquid: { type: "string", enum: ["water", "lava"], default: "water" }, action: { type: "string" } } } }] };
    },
    close: async () => {},
  };
  const runtime = runtimeOver(client);
  assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), ["water", "lava"]);
  assert.deepEqual(await runtime.toolEnum("use_bucket", "action"), [], "a property with no enum");
  assert.deepEqual(await runtime.toolEnum("use_bucket", "nothing"), [], "an unknown property");
  assert.deepEqual(await runtime.toolEnum("nothing", "liquid"), [], "an unknown tool");
  assert.equal(listed, 1);
});

test("a client that cannot list its tools gives no values", async () => {
  const runtime = runtimeOver({ callTool: async () => ({}), close: async () => {} });
  assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), []);
});

test("an unreadable tool listing is asked for once and logged once, not on every call", async () => {
  // Run 14 review N12: gathering asks toolEnum every round; a failing listTools was retried each time, silently.
  let listed = 0;
  const client: ToolClient = {
    callTool: async () => ({}),
    listTools: async () => {
      listed += 1;
      throw new Error("tools/list is not supported");
    },
    close: async () => {},
  };
  const warnings: string[] = [];
  const warn = mock.method(console, "warn", (line: string) => { warnings.push(line); });
  try {
    const runtime = runtimeOver(client);
    assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), []);
    assert.deepEqual(await runtime.toolEnum("use_bucket", "liquid"), []);
    assert.equal(listed, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /tools\/list is not supported/u);
  } finally {
    warn.mock.restore();
  }
});

function queryClient(rows: readonly (readonly (string | number | null)[])[]): ToolClient & { readonly queries: string[] } {
  const queries: string[] = [];
  return {
    queries,
    callTool: async (call) => {
      queries.push(String((call.arguments as { sql: string }).sql));
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows } } } } } };
    },
    close: async () => {},
  };
}

const AT = { x: 8, y: 64, z: 0 };

test("knownContainers reads the rows of a real Minecraft username (letters, digits, underscore, 1-16)", async () => {
  // Review 2026-10-18 #4: the check was /^w{1,16}$/ (the letter w), so every real name got [] and the chest deposit never ran live.
  const client = queryClient([[10, 64, -3, "chest", 27, 4]]);
  const runtime = runtimeOver(client);
  for (const owner of ["Tester", "Dirk_77", "a", "x".repeat(16)]) {
    assert.deepEqual(await runtime.knownContainers(owner, AT, 32, "overworld"), [{ x: 10, y: 64, z: -3, blockName: "chest", slotCount: 27, usedSlots: 4 }], owner);
  }
});

test("knownContainers refuses a name or a dimension that could break the SQL literal, without querying", async () => {
  const client = queryClient([[10, 64, -3, "chest", 27, 4]]);
  const runtime = runtimeOver(client);
  for (const owner of ["O'Neil", "x'; DROP TABLE observed_containers; --", "", "x".repeat(17), "two words", "a\"b", "a\b"]) {
    assert.deepEqual(await runtime.knownContainers(owner, AT, 32, "overworld"), [], JSON.stringify(owner));
  }
  for (const dimension of ["", "over'world", "x".repeat(65), "a b"]) {
    assert.deepEqual(await runtime.knownContainers("Tester", AT, 32, dimension), [], JSON.stringify(dimension));
  }
  assert.deepEqual(client.queries, []);
});

test("sameDimensionSql strips minecraft: on both sides and refuses a value that could break the literal", () => {
  assert.equal(sameDimensionSql("p.dimension", "minecraft:the_nether"), "replace(p.dimension, 'minecraft:', '') = 'the_nether'");
  assert.equal(sameDimensionSql("dimension", "overworld"), "replace(dimension, 'minecraft:', '') = 'overworld'");
  for (const value of ["", "o'x", "a;b", "x".repeat(65), "a b", "\"x\""]) assert.equal(sameDimensionSql("dimension", value), null, JSON.stringify(value));
  assert.equal(sameDimensionSql("dimension", "custom:the_deep-1.5/x"), "replace(dimension, 'minecraft:', '') = 'custom:the_deep-1.5/x'");
});

function statusClient(situation: Record<string, unknown>, survivalPolicy?: Record<string, unknown>): ToolClient {
  const data = { result: { situation: { position: { x: 0, y: 64, z: 0 }, vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] }, ...situation } }, ...(survivalPolicy === undefined ? {} : { survivalPolicy }) };
  return { callTool: async () => ({ structuredContent: { response: { format: "json", data } } }), close: async () => {} };
}

test("status rejects malformed optional cover reports from a newer runtime", async () => {
  const at = { x: 4, y: 64, z: 0 };
  await assert.rejects(runtimeOver(statusClient({ navigation: { coverExit: { at, plannedAt: "now", reached: "yes" } } })).status());
});

function policyClient(): ToolClient & { readonly calls: { readonly name: string; readonly arguments: Record<string, unknown> }[] } {
  const client = {
    calls: [] as { readonly name: string; readonly arguments: Record<string, unknown> }[],
    callTool: async (request: { name: string; arguments?: Record<string, unknown> }) => {
      client.calls.push({ name: request.name, arguments: request.arguments ?? {} });
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded" } } } } };
    },
    close: async () => {},
  };
  return client;
}

test("setReportOpenSky sends navigation.report_open_sky with the revision it read (plan 2026-11-07-p4-05a-shelter T9a)", async () => {
  for (const [on, revision] of [[true, "r7"], [false, "r8"]] as const) {
    const client = policyClient();
    assert.equal(await runtimeOver(client).setReportOpenSky(on, revision), true);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0]!.name, "set_survival_policy");
    assert.equal(client.calls[0]!.arguments.expected_revision, revision);
    assert.deepEqual(client.calls[0]!.arguments.changes, { navigation: { report_open_sky: on } });
  }
});

test("status reads coverExit and the policy's reportOpenSky (plan 2026-11-07-p4-05a-shelter T9a)", async () => {
  const exit = { at: { x: 6, y: -60, z: 512 }, plannedAt: "2026-11-09T00:00:00.000Z", reached: true };
  for (const [reportOpenSky, navExit] of [[true, exit], [false, null]] as const) {
    const policy = { revision: "r3", effective: { navigation: { dig_straight_down: false, scaffold_blocks: ["cobblestone"], report_open_sky: reportOpenSky } } };
    const status = await runtimeOver(statusClient({ navigation: { coverExit: navExit } }, policy)).status();
    assert.deepEqual(status.coverExit, navExit);
    assert.deepEqual(status.policy, { revision: "r3", digStraightDown: false, scaffoldBlocks: ["cobblestone"], reportOpenSky });
  }
});

test("status reads the condition facts", async () => {
  const worn = [{ slot: "head", item: "iron_helmet" }, { slot: "torso", item: null }];
  const carried = [{ item: "iron_chestplate", count: 2 }];
  const light = { sky: 0, block: null, openSkyAbove: 85 };
  const combat = { melee: "iron_sword", bow: "bow", arrows: 12, shield: "shield" };
  const respawn = { kind: "bed", position: { x: 100, y: 64, z: 0 }, distance: null };
  const burn = { ticks: 70, hp: 3 };
  const result = await runtimeOver(statusClient({ vitals: { health: 6.5, food: 8, saturation: 0.5, armour: 7, armourToughness: 8, burn }, armourWorn: worn, armourCarried: carried, light, combat, respawn })).status();
  assert.deepEqual({ saturation: result.saturation, armourPoints: result.armourPoints, armourToughness: result.armourToughness, burn: result.burn, armour: result.armour, light: result.light, combat: result.combat, respawn: result.respawn }, { saturation: 0.5, armourPoints: 7, armourToughness: 8, burn, armour: { worn, carried }, light, combat, respawn });
});

test("status reads the players marked to fight; a status without the list has none", async () => {
  const marked = await runtimeOver(statusClient({ foes: ["Kevin", "Steve"] })).status();
  assert.deepEqual(marked.foes, ["Kevin", "Steve"]);
  const older = await runtimeOver(statusClient({})).status();
  assert.equal(older.foes, undefined);
});

test("status retains gear exposure and accepts older combat readouts without it", async () => {
  const combat = { melee: "iron_sword", bow: null, arrows: 0, shield: "shield" };
  const current = await runtimeOver(statusClient({ combat: { ...combat, exposure: 0.53 } })).status();
  assert.equal(current.combat?.exposure, 0.53);
  const older = await runtimeOver(statusClient({ combat })).status();
  assert.equal(older.combat?.exposure, undefined);
});

test("status accepts last wake and world spawn respawn records", async () => {
  for (const kind of ["last_wake", "world_spawn"] as const) {
    const respawn = { kind, position: { x: 1, y: 64, z: 2 }, distance: 12.4 };
    assert.deepEqual((await runtimeOver(statusClient({ respawn })).status()).respawn, respawn);
  }
});

test("an older view_status parses; nullable condition facts stay unknown", async () => {
  const older = await runtimeOver(statusClient({})).status();
  assert.equal(older.position.y, 64);
  for (const field of ["saturation", "armourPoints", "armourToughness", "burn", "armour", "light", "combat", "respawn"]) assert.equal(field in older, false, field);
  const unknown = await runtimeOver(statusClient({ vitals: { health: 20, food: 20, armour: null, armourToughness: null, burn: null }, armourWorn: null, armourCarried: null, light: null, combat: null, respawn: null })).status();
  assert.equal(unknown.armourPoints, null);
  assert.equal(unknown.armourToughness, null);
  assert.equal(unknown.burn, null);
  assert.equal(unknown.respawn, null);
  assert.equal(unknown.armour, undefined);
  assert.equal(unknown.light, undefined);
  assert.equal(unknown.combat, undefined);
  // An older view_status without coverExit or report_open_sky: both stay unset (plan 2026-11-07-p4-05a-shelter T9a).
  const olderPolicy = await runtimeOver(statusClient({}, { revision: "r1", effective: { navigation: { dig_straight_down: true, scaffold_blocks: [] } } })).status();
  assert.equal("coverExit" in olderPolicy, false);
  assert.equal(olderPolicy.policy?.revision, "r1");
  assert.equal("reportOpenSky" in (olderPolicy.policy ?? {}), false);
});

test("status reads time of day, sleeping, vehicle and footing; an older status without them parses and leaves them unset (plan 2026-11-15-p4-18-night-reflex-l2 T1)", async () => {
  // 12100 is day; the night (12542) is 442 ticks, 0.4 minutes, on (`src/world/daylight.ts:11-12,37-38`).
  const clock = { phase: "day", minutesUntilChange: 0.4, timeOfDay: 12100, sleeping: false };
  const position = { x: 0, y: 64, z: 0, onGround: false, inWater: true, inLava: null };
  const status = await runtimeOver(statusClient({ clock, vehicle: { name: "oak_boat", id: 7 }, position })).status();
  assert.deepEqual(status.clock, clock);
  assert.deepEqual(status.vehicle, { name: "oak_boat" });
  assert.deepEqual(status.footing, { onGround: false, inWater: true, inLava: null });
  assert.deepEqual(status.position, { x: 0, y: 64, z: 0 }, "position keeps x, y and z only");
  const onLand = await runtimeOver(statusClient({ vehicle: null, position: { x: 0, y: 64, z: 0, onGround: true, inWater: false } })).status();
  assert.equal(onLand.vehicle, null, "no vehicle is null, not unset");
  assert.deepEqual(onLand.footing, { onGround: true, inWater: false, inLava: null }, "inLava defaults to null");
  const older = await runtimeOver(statusClient({ clock: { phase: "day", minutesUntilChange: 9 } }, { revision: "r1", effective: { navigation: { dig_straight_down: true, scaffold_blocks: [] } } })).status();
  assert.deepEqual(older.clock, { phase: "day", minutesUntilChange: 9 });
  for (const field of ["vehicle", "footing"]) assert.equal(field in older, false, field);
  assert.equal("criticalHealth" in (older.policy ?? {}), false);
  for (const field of ["timeOfDay", "sleeping"]) assert.equal(field in (older.clock ?? {}), false, field);
});

test("status reads the effective critical health (plan 2026-11-15-p4-18-night-reflex-l2 T1)", async () => {
  const policy = { revision: "r4", effective: { navigation: { dig_straight_down: true, scaffold_blocks: [] }, combat: { critical_health: 12 } } };
  assert.equal((await runtimeOver(statusClient({}, policy)).status()).policy?.criticalHealth, 12);
});

test("families parse from the runtime's stacks; a runtime that sends none means empty", async () => {
  const stacks = [{ name: "diamond_sword", count: 1, families: ["sword"] }, { name: "cobblestone", count: 3 }];
  const status = await runtimeOver(statusClient({ inventory: { stacks } })).status();
  assert.deepEqual(status.inventory.map(({ name, families }) => [name, families]), [["diamond_sword", ["sword"]], ["cobblestone", []]]);
});

test("status carries the dimension view_status names; a runtime that names none is the overworld", async () => {
  assert.equal((await runtimeOver(statusClient({ dimension: "the_nether" })).status()).dimension, "the_nether");
  assert.equal((await runtimeOver(statusClient({})).status()).dimension, "minecraft:overworld");
});

test("status carries view_status's lastDeath with its age; null stays null; a runtime that sends none leaves it unset (plan 2026-11-07-p4-02c T2)", async () => {
  const lastDeath = { dimension: "overworld", position: { x: 1, y: 70, z: -2 }, observedAt: "2026-11-07T10:00:00.000Z", cause: "Zombie" };
  const died = await runtimeOver(statusClient({ observedAt: "2026-11-07T10:07:30.000Z", lastDeath })).status();
  assert.deepEqual(died.lastDeath, { ...lastDeath, minutesAgo: 7 });
  assert.equal((await runtimeOver(statusClient({ lastDeath: null })).status()).lastDeath, null);
  const older = await runtimeOver(statusClient({})).status();
  assert.equal("lastDeath" in older, false, "no key: the death watch stays off");
});

test("knownContainers' SQL runs on the real bot-data schema: placed, never opened, another bot's, opened only, in an own region, other dimension", async () => {
  // A stub `call` cannot see a typo in the SQL (review 2026-10-18 #4: a regex typo passed every test and killed the deposit live).
  const { database, runtime } = botDataClient("Tester");
  const placed =(dimension: string, x: number, bot: string, block = "chest") => database.prepare("INSERT INTO placed_containers VALUES (?, ?, ?, 64, 0, ?, ?, 'now')").run(`${dimension}|${x}|64|0`, dimension, x, block, bot);
  const opened = (dimension: string, x: number, used: number) => database.prepare("INSERT INTO observed_containers VALUES (?, ?, ?, 64, 0, 'chest', 27, ?, 'Tester', 'now')").run(`${dimension}|${x}|64|0`, dimension, x, JSON.stringify(Array.from({ length: used }, () => ({}))));
  placed("minecraft:overworld", 10, "Tester");
  opened("minecraft:overworld", 10, 4);
  placed("overworld", 12, "Tester", "barrel");
  placed("overworld", 14, "Mira");
  opened("overworld", 16, 2);
  opened("overworld", 20, 5);
  placed("the_nether", 11, "Tester");
  database.exec("INSERT INTO protected_regions (dimension, min_x, min_y, min_z, max_x, max_y, max_z, owner, label, reason, created_by_bot_id, created_at) VALUES ('overworld', 18, 60, -3, 24, 70, 3, 'tester', 'house', 'x', 'Tester', 'now')");
  for (const [x, y, z] of [[25, 64, 0], [20, 71, 0], [20, 64, 4]]) {
    database.prepare("INSERT INTO observed_containers VALUES (?, 'overworld', ?, ?, ?, 'chest', 27, '[]', 'Tester', 'now')").run(`overworld|${x}|${y}|${z}`, x, y, z);
  }
  const near = { x: 8, y: 64, z: 0 };
  const overworld = await runtime.knownContainers("Tester", near, 32, "overworld");
  assert.deepEqual(overworld, [
    { x: 10, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 4 },
    { x: 12, y: 64, z: 0, blockName: "barrel", slotCount: null, usedSlots: 0 },
    { x: 20, y: 64, z: 0, blockName: "chest", slotCount: 27, usedSlots: 5 },
  ]);
  assert.deepEqual((await runtime.knownContainers("Tester", near, 32, "minecraft:overworld")).map(({ x }) => x), [10, 12, 20], "either spelling of the overworld asks the same rows");
  assert.deepEqual((await runtime.knownContainers("Tester", near, 32, "the_nether")).map(({ x }) => x), [11]);
  assert.deepEqual((await runtime.knownContainers("Tester", near, 5, "overworld")).map(({ x }) => x), [10, 12], "the reach bounds it, nearest first");
  assert.deepEqual(await runtime.knownContainers("Mira", near, 32, "overworld"), [{ x: 14, y: 64, z: 0, blockName: "chest", slotCount: null, usedSlots: 0 }]);
});

/** A bot-data file in memory on the real schema, and a client whose `query_bot_data` runs each statement on it. */
function botDataClient(username: string): { readonly database: DatabaseSync; readonly runtime: McpBotRuntime } {
  const database = new DatabaseSync(":memory:");
  database.exec(readFileSync(new URL("../../src/bot-data/bot-data.sql", import.meta.url), "utf8"));
  const client: ToolClient = {
    callTool: async (call) => {
      const rows = database.prepare(String((call.arguments as { sql: string }).sql)).all().map((row) => Object.values(row));
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows } } } } } };
    },
    close: async () => {},
  };
  return { database, runtime: McpBotRuntime.over(client, username) };
}

test("protectedRegions: a client connected as Ayla reads only the boxes she created", async () => {
  const { database, runtime } = botDataClient("Ayla");
  database.prepare("INSERT INTO protected_regions VALUES (1, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Ayla patch', 'test', 'Ayla', 'now')").run();
  database.prepare("INSERT INTO protected_regions VALUES (2, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Tom patch', 'test', 'Tom', 'now')").run();
  const areas = await runtime.protectedRegions();
  assert.deepEqual(areas.map(({ regionId, label }) => ({ regionId, label })), [{ regionId: 1, label: "Ayla patch" }]);
});

test("a build, level or farm step's area read uses the bot's name: everyArea keeps Ayla's rows only", async () => {
  const { database, runtime } = botDataClient("Ayla");
  database.prepare("INSERT INTO protected_regions VALUES (1, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Ayla patch', 'test', 'Ayla', 'now')").run();
  database.prepare("INSERT INTO protected_regions VALUES (2, 'overworld', 0, 64, 0, 4, 70, 4, 'Kev', 'Tom patch', 'test', 'Tom', 'now')").run();
  const areas = await everyArea(runtime, { x: 0, y: 64, z: 0 });
  assert.deepEqual(areas.map(({ regionId, label }) => ({ regionId, label })), [{ regionId: 1, label: "Ayla patch" }]);
});

/** A sign at `x 65 0` with its claim, a 5-wide box centred `x 0` (as `recordSignAndClaim` writes them). */
function storeClaim(database: DatabaseSync, claim: { readonly owner: string; readonly x: number; readonly dimension?: string; readonly placedBy?: string; readonly lines?: readonly string[]; readonly kind?: string; readonly pending?: number }): void {
  const dimension = claim.dimension ?? "overworld";
  const key = `${dimension}|${claim.x}|65|0`;
  database.prepare("INSERT INTO observed_signs VALUES (?, ?, ?, 65, 0, 'oak_sign', ?, '[\"\",\"\",\"\",\"\"]', ?, 'now')")
    .run(key, dimension, claim.x, JSON.stringify(claim.lines ?? [claim.owner, "keep out", "", ""]), claim.placedBy ?? null);
  database.prepare("INSERT INTO observed_claims VALUES (?, ?, ?, ?, ?, ?, 64, -2, ?, 70, 2, NULL, NULL, NULL, 'now', 'now')")
    .run(key, dimension, claim.owner, claim.kind ?? "structure", claim.pending ?? 0, claim.x - 2, claim.x + 2);
}

const OVERWORLD_ORIGIN = { position: { x: 0.5, y: 64, z: 0.5 }, dimension: "overworld" };

test("signClaims: own computed in SQL: the reader's name on line 1 in any case, or a sign it placed, is left out", async () => {
  const { database, runtime } = botDataClient("Tester");
  storeClaim(database, { owner: "Tom", x: 30 });
  storeClaim(database, { owner: "tester", x: 10 });
  storeClaim(database, { owner: "Mira", x: 12, placedBy: "Tester" });
  storeClaim(database, { owner: "Mira", x: 14, placedBy: "Other", kind: "area", pending: 1 });
  assert.deepEqual(await runtime.signClaims("Tester", OVERWORLD_ORIGIN), [
    { owner: "Mira", kind: "area", pending: true, dimension: "overworld", min: { x: 12, y: 64, z: -2 }, max: { x: 16, y: 70, z: 2 }, sign: { x: 14, y: 65, z: 0 }, lines: ["Mira", "keep out", "", ""] },
    { owner: "Tom", kind: "structure", pending: false, dimension: "overworld", min: { x: 28, y: 64, z: -2 }, max: { x: 32, y: 70, z: 2 }, sign: { x: 30, y: 65, z: 0 }, lines: ["Tom", "keep out", "", ""] },
  ]);
  assert.deepEqual((await runtime.signClaims("Tom", OVERWORLD_ORIGIN)).map(({ sign }) => sign.x), [10, 12, 14], "a shared file: each reader sees the other's claims");
});

test("signClaims: other dimensions left out, either spelling of this one read", async () => {
  const { database, runtime } = botDataClient("Tester");
  storeClaim(database, { owner: "Tom", x: 30 });
  storeClaim(database, { owner: "Tom", x: 40, dimension: "minecraft:overworld" });
  storeClaim(database, { owner: "Tom", x: 20, dimension: "the_nether" });
  assert.deepEqual((await runtime.signClaims("Tester", OVERWORLD_ORIGIN)).map(({ sign }) => sign.x), [30, 40]);
  assert.deepEqual((await runtime.signClaims("Tester", { ...OVERWORLD_ORIGIN, dimension: "minecraft:the_nether" })).map(({ sign }) => sign.x), [20]);
});

test("signClaims: the 200 read are the nearest box centres, nearest first", async () => {
  const { database, runtime } = botDataClient("Tester");
  // 250 claims 4 apart, stored far first: x 1000, 996, ... 4; the reader stands at x 300.
  for (let index = 0; index < 250; index += 1) storeClaim(database, { owner: "Tom", x: 1000 - 4 * index });
  const at = { position: { x: 300, y: 64, z: 0 }, dimension: "overworld" };
  const read = (await runtime.signClaims("Tester", at)).map(({ sign }) => sign.x);
  assert.equal(read.length, 200);
  const distances = read.map((x) => Math.abs(x - 300));
  assert.deepEqual(distances, [...distances].sort((a, b) => a - b), "nearest first");
  const all = Array.from({ length: 250 }, (_, index) => Math.abs(1000 - 4 * index - 300)).sort((a, b) => a - b);
  assert.equal(Math.max(...distances), all[199], "the 200th nearest is the farthest read");
});

test("signClaims: a name or a dimension with a quote is escaped, never breaks or widens the SQL", async () => {
  const { database, runtime } = botDataClient("Tester");
  storeClaim(database, { owner: "O'Neil", x: 30 });
  storeClaim(database, { owner: "Tom", x: 40 });
  assert.deepEqual((await runtime.signClaims("O'Neil", OVERWORLD_ORIGIN)).map(({ owner }) => owner), ["Tom"]);
  assert.deepEqual((await runtime.signClaims("x' OR owner = 'Tom", OVERWORLD_ORIGIN)).map(({ owner }) => owner), ["O'Neil", "Tom"]);
  assert.deepEqual(await runtime.signClaims("Tester", { ...OVERWORLD_ORIGIN, dimension: "over' OR '1'='1" }), []);
});

/** A client answering `view_status` with a bot in `dimension` and `query_bot_data` with `answer(sql)`, recording the SQL. */
function worldClient(dimension: string, answer: (sql: string) => readonly (readonly (string | number | null)[])[]): ToolClient & { readonly queries: string[] } {
  const queries: string[] = [];
  const situation = { position: { x: 0, y: 64, z: 0 }, dimension, vitals: { health: 20, food: 20 }, inventory: { stacks: [] }, nearby: { players: [] } };
  return {
    queries,
    callTool: async (call) => {
      if (call.name === "view_status") return { structuredContent: { response: { format: "json", data: { result: { situation } } } } };
      const sql = String((call.arguments as { sql: string }).sql);
      queries.push(sql);
      return { structuredContent: { response: { format: "json", data: { result: { status: "succeeded", query: { rows: answer(sql) } } } } } };
    },
    close: async () => {},
  };
}

const ORIGIN = { x: 0, y: 64, z: 0 };
const FAR = { x: 200, y: 64, z: 0 };

test("the six frontier-map queries ask the dimension the bot is in, never a literal overworld (T6 of the review #8 pattern)", async () => {
  for (const [dimension, bare] of [["the_nether", "the_nether"], ["minecraft:overworld", "overworld"], ["overworld", "overworld"]] as const) {
    const client = worldClient(dimension, () => []);
    const runtime = runtimeOver(client);
    await runtime.seenAt("oak_log", ORIGIN, 64);
    await runtime.seenPlaces("oak_log", ORIGIN, 64, 3);
    await runtime.waterAlong(ORIGIN, FAR);
    await runtime.unseenAlong(ORIGIN, FAR);
    await runtime.nearestLand(ORIGIN);
    await runtime.chunkWater(ORIGIN);
    assert.equal(client.queries.length, 6, dimension);
    for (const sql of client.queries) {
      const asksIt = sql.includes(`replace(c.dimension, 'minecraft:', '') = '${bare}'`) || sql.includes(`replace(dimension, 'minecraft:', '') = '${bare}'`);
      assert.ok(asksIt, `${dimension}: ${sql}`);
      if (bare !== "overworld") assert.doesNotMatch(sql, /overworld/u, sql);
    }
  }
});

test("seenPlaces names the dimension the places are in", async () => {
  const runtime = runtimeOver(worldClient("the_nether", () => [[24, 8]]));
  assert.deepEqual(await runtime.seenPlaces("nether_quartz_ore", ORIGIN, 0, 3), [{ dimension: "the_nether", x: 24, z: 8 }]);
});

test("the frontier-map queries run on the real bot-data schema, each in the dimension the bot is in", async () => {
  // The chunk scans are in the world file (attached read-only as `world`), this bot's sightings in its own file, and the
  // frontier names the brain reads are the TEMP views over both: the same three SQL files the runtime installs.
  const sql = (name: string) => readFileSync(new URL(`../../src/bot-data/${name}`, import.meta.url), "utf8");
  const worldDirectory = mkdtempSync(path.join(tmpdir(), "brain-world-"));
  const worldFile = path.join(worldDirectory, "world-data.sqlite");
  const world = new DatabaseSync(worldFile);
  world.exec(sql("world-data.sql"));
  const database = new DatabaseSync(":memory:");
  database.exec(sql("bot-data.sql"));
  const chunk = (dimension: string, x: number, z: number, water: number, materials: readonly string[]) => {
    const key = `${dimension}|${x}|${z}`;
    world.prepare("INSERT INTO frontier_chunks VALUES (?, ?, ?, ?, 'now', 'now', ?)").run(key, dimension, x, z, water);
    for (const material of materials) world.prepare("INSERT INTO frontier_chunk_materials VALUES (?, ?)").run(key, material);
    database.prepare("INSERT INTO frontier_seen VALUES ('Ayla', ?, ?, ?, ?, 'now')").run(key, dimension, x, z);
  };
  chunk("overworld", 5, 0, 0.9, ["oak_log"]);          // 88 blocks east: water, logs
  chunk("overworld", 6, 0, 0.9, []);
  chunk("minecraft:overworld", 12, 0, 0.1, ["oak_log"]); // stored with the prefix: land, logs
  chunk("the_nether", 3, 0, 0.0, ["nether_quartz_ore"]);
  chunk("the_nether", 4, 0, 0.0, []);
  world.close();
  database.prepare("ATTACH DATABASE ? AS world").run(`file:${worldFile}?mode=ro`);
  database.exec(sql("frontier-views.sql"));
  const asked = (dimension: string) => runtimeOver(worldClient(dimension, (sql) => database.prepare(sql).all().map((row) => Object.values(row).map((cell) => (typeof cell === "bigint" ? Number(cell) : (cell as string | number | null))))));
  const overworld = asked("minecraft:overworld");
  assert.equal(await overworld.chunkWater({ x: 88, y: -20, z: 8 }), 0.9);
  assert.equal(await overworld.chunkWater(ORIGIN), null, "no explored chunk is unknown, not dry");
  assert.deepEqual(await overworld.seenPlaces("oak_log", ORIGIN, 0, 5), [
    { dimension: "overworld", x: 88, z: 8, waterShare: 0.9 },
    { dimension: "overworld", x: 200, z: 8, waterShare: 0.1 },
  ], "seenPlaces carries the chunk's surface water share, both dimension spellings, nearest first");
  assert.deepEqual(await overworld.seenPlaces("nether_quartz_ore", ORIGIN, 0, 5), [], "a nether record is not an overworld place");
  assert.equal((await overworld.waterAlong(ORIGIN, { x: 120, y: 64, z: 8 }))?.share, 0.9);
  assert.equal(await overworld.waterAlong(ORIGIN, { x: 50, y: 64, z: 8 }), null, "chunks 0-3 of the overworld were never explored; the nether's are not counted");
  assert.deepEqual(await overworld.nearestLand(ORIGIN), { x: 200, z: 8 });
  assert.equal(await overworld.unseenAlong({ x: 90, y: 64, z: 8 }, { x: 150, y: 64, z: 8 }), 30, "chunk 7 of the overworld (30 blocks on) is the first one never seen");
  const nether = asked("the_nether");
  assert.equal(await nether.chunkWater({ x: 56, y: 64, z: 8 }), 0, "zero is known dry ground");
  assert.deepEqual((await nether.seenPlaces("nether_quartz_ore", ORIGIN, 0, 5)).map(({ x }) => x), [56]);
  assert.deepEqual(await nether.seenPlaces("oak_log", ORIGIN, 0, 5), [], "an overworld record is not a nether place");
  assert.deepEqual(await nether.seenAt("oak_log", ORIGIN, 0), { dimension: "overworld", x: 88, z: 8 }, "seen only in another dimension: that one, named");
  assert.deepEqual(await nether.seenAt("nether_quartz_ore", ORIGIN, 0), { dimension: "the_nether", x: 56, z: 8 });
  assert.equal(await nether.seenAt("nether_quartz_ore", ORIGIN, 100), null, "inside the range already searched");
  assert.equal(await nether.waterAlong(ORIGIN, { x: 56, y: 64, z: 8 }).then((water) => water?.share), 0);
  assert.deepEqual(await nether.nearestLand(ORIGIN), { x: 56, z: 8 });
  database.close();
  rmSync(worldDirectory, { recursive: true, force: true });
});

function eventsPages(pages: readonly { events: readonly { type: string; payload: unknown }[]; remainingEventCount: number }[]): ToolClient & { calls: number } {
  const client = {
    calls: 0,
    callTool: async () => ({ structuredContent: { response: { format: "json", data: { result: pages[client.calls++]! } } } }),
    close: async () => {},
  };
  return client;
}

test("readEvents returns messages and hurts in one pass, reading on while events remain", async () => {
  const said = { username: "Theo", channel: "chat", direction: "incoming", message: "hi", addressed: false };
  const client = eventsPages([
    { events: [{ type: "player_message", payload: said }, { type: "hurt_by", payload: { attacker: "Theo", direct: null, at: 5 } }], remainingEventCount: 1 },
    { events: [{ type: "hurt_by", payload: { attacker: "Ayla", direct: "arrow", at: 9 } }, { type: "player_message", payload: { ...said, direction: "outgoing" } }], remainingEventCount: 0 },
  ]);
  const { messages, hurts } = await runtimeOver(client).readEvents();
  assert.deepEqual(messages.map((m) => m.message), ["hi"]);
  assert.deepEqual(hurts, [{ attacker: "Theo", direct: null, at: 5 }, { attacker: "Ayla", direct: "arrow", at: 9 }]);
});

// Spec 2026-10-25-memory-per-bot C1: the SDK's default output-schema validator cost ~1.2 GB and 13 s per Client at listTools.
const NUMBER_OUTPUT = { type: "object", properties: { n: { type: "number" } }, required: ["n"] } as const;

/** A low-level MCP server listing one tool with `outputSchema`, answering every `tools/call` with `reply`; returns the transport for the client. */
async function serverListing(outputSchema: Record<string, unknown>, reply: Record<string, unknown>): Promise<InMemoryTransport> {
  const server = new Server({ name: "schema-server", version: "1" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [{ name: "probe", description: "probe", inputSchema: { type: "object" as const }, outputSchema: outputSchema as { type: "object" } }],
  }));
  server.setRequestHandler(CallToolRequestSchema, async () => reply as { content: [] });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  return clientTransport;
}

const mismatchedReply = { content: [], structuredContent: { response: { data: { n: "not a number" } } } };

/** `client` connected to a server listing the tool; closed when the test ends, passed or failed. */
async function connectedTo(t: TestContext, client: Client, outputSchema: Record<string, unknown>, reply: Record<string, unknown>): Promise<Client> {
  t.after(() => client.close());
  await client.connect(await serverListing(outputSchema, reply));
  return client;
}

const defaultClient = () => new Client({ name: "default-validator", version: "0.1.0" });

test("a reply that breaks the listed output schema still reaches the brain's parser", async (t) => {
  // Run twice on a fresh client: a reconnect opens a new one through the same `newToolClient`.
  for (const attempt of ["first client", "reconnected client"]) {
    const client = await connectedTo(t, newToolClient("schema-test"), NUMBER_OUTPUT, mismatchedReply);
    await client.listTools();
    const reply = await client.callTool({ name: "probe", arguments: {} });
    assert.deepEqual(reply.structuredContent, mismatchedReply.structuredContent, attempt);
  }
  const withDefault = await connectedTo(t, defaultClient(), NUMBER_OUTPUT, mismatchedReply);
  await withDefault.listTools();
  await assert.rejects(
    withDefault.callTool({ name: "probe", arguments: {} }),
    (error: unknown) => error instanceof McpError && error.code === ErrorCode.InvalidParams,
    "the SDK default validator refuses the same reply, so the first half proves the switch",
  );
});

test("a tool with an output schema that answers without structured content still throws", async (t) => {
  const client = await connectedTo(t, newToolClient("schema-test"), NUMBER_OUTPUT, { content: [{ type: "text", text: "x" }] });
  await client.listTools();
  await assert.rejects(client.callTool({ name: "probe", arguments: {} }), /has an output schema but did not return structured content/u);
});

test("listing the tools compiles nothing", async (t) => {
  const uncompilable = { type: "object", properties: { a: { $ref: "#/nowhere" } } };
  const client = await connectedTo(t, newToolClient("schema-test"), uncompilable, { content: [] });
  assert.deepEqual((await client.listTools()).tools.map((tool: { name: string }) => tool.name), ["probe"]);
  const withDefault = await connectedTo(t, defaultClient(), uncompilable, { content: [] });
  await assert.rejects(withDefault.listTools(), /can't resolve reference #\/nowhere/u, "AJV refuses the schema at listing, so the first half proves the switch");
});
