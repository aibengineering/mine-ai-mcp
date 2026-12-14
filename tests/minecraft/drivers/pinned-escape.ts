import type { Bot } from "mineflayer";
import minecraftData from "minecraft-data";
import type { ClientCompletion } from "mine-labs/client";
import type { ScenarioContext } from "../scenario.ts";
import { pinnedWindowParamsIn } from "./pinned-window-params.ts";
import { forbidDigStraightDown } from "./styled-navigate.ts";
import { waitServerTicks } from "./server-ticks.ts";
import { attributeBaseSetCommand } from "../contract/checks/attribute-keys.ts";
import { createMeasureReader } from "../contract/checks/combat-data-measure.ts";
import type { ArenaFrame } from "../arena/frame.ts";
import { arenaPoint } from "../arena/params.ts";
import { z as schema } from "zod";
import { DEFAULT_MINECRAFT_VERSION } from "../../../src/server/config.ts";

/** `data get ... <scale>` answers an integer: thousandths keep the health and the position. */
const NBT_SCALE = 1_000;

/** Server ticks each attribute command gets to reach the body before the next one: the server answers within a tick or two. */
const ATTRIBUTE_APPLY_TICKS = 40;

/** The names of the server's attribute registry (`minecraft:` dropped), read from the minecraft-data the server's version uses. */
const ATTRIBUTE_NAMES: ReadonlySet<string> = new Set(
  minecraftData(DEFAULT_MINECRAFT_VERSION).attributesArray.map(({ resource }) => resource.replace("minecraft:", "")));

export interface AttributeStep {
  /** A name of the attribute registry, without `minecraft:` (`max_health`). */
  readonly attribute: string;
  readonly value: number;
}

/**
 * The driver's params: where to, how long to stand pinned, and what the escape must do. `escaped` may name a next
 * destination and the text its summary must hold; `refused` names the text of the escape's failure and of the `[PINNED]`
 * refusal after it. `attributes` set the operator's attribute bases before the routes, in order.
 */
function escapeParamsIn(arena: ArenaFrame) {
  const legacy = pinnedWindowParamsIn(arena).extend({
    followUpTarget: arenaPoint(arena).optional(),
    expect: schema.enum(["escaped", "refused"]).default("escaped"),
    escapeErrorContains: schema.string().min(1).optional(),
    pinnedErrorContains: schema.string().min(1).optional(),
    escapeSummaryContains: schema.string().min(1).optional(),
    attributes: schema.array(schema.strictObject({
      attribute: schema.string().refine((name) => ATTRIBUTE_NAMES.has(name), "a name of the server version's attribute registry, without minecraft:"),
      value: schema.number(),
    })).optional(),
  });
  const serverTicks = legacy.omit({ waitTicks: true }).extend({ waitServerTicks: schema.number().int().positive() })
    .transform(({ waitServerTicks, ...rest }) => ({ ...rest, waitTicks: waitServerTicks }));
  return legacy.or(serverTicks).superRefine((params, issue) => {
    const texts = [params.escapeErrorContains, params.pinnedErrorContains].filter((text) => text !== undefined).length;
    if (params.expect === "refused" && (texts !== 2 || params.followUpTarget !== undefined || params.escapeSummaryContains !== undefined))
      issue.addIssue({ code: "custom", message: "expect: refused needs escapeErrorContains and pinnedErrorContains, and takes no followUpTarget or escapeSummaryContains" });
    if (params.expect === "escaped" && texts !== 0)
      issue.addIssue({ code: "custom", message: "escapeErrorContains and pinnedErrorContains belong to expect: refused" });
  });
}

/**
 * Each attribute command goes out as an operator's chat, then a wait of at least 40 server ticks: a wait by world age only, no
 * label read, because the rule under test is what the client holds afterwards. `null` when every step was waited out; a
 * failure when the server clock stops. An aborted signal rejects before the next send.
 */
export async function applyAttributeSteps(bot: Pick<Bot, "time" | "chat">, steps: readonly AttributeStep[], signal: AbortSignal | undefined,
  send: (command: string) => void = (command) => bot.chat(command)): Promise<ClientCompletion | null> {
  for (const { attribute, value } of steps) {
    signal?.throwIfAborted();
    send(`/${attributeBaseSetCommand(attribute, value)}`);
    const waited = await waitServerTicks(bot, ATTRIBUTE_APPLY_TICKS, { signal });
    if (waited !== "moved") return { status: "failed", detail: `the server clock stopped after ${attribute} was set; retry when it advances` };
  }
  return null;
}

const walkTo = (context: ScenarioContext, [x, y, z]: readonly [number, number, number]) => () =>
  context.call("navigate", { x, y, z, range: 0 });

/** Three navigates that must fail, then the pinned window on the server's clock; a completion when either goes otherwise. */
export async function failUntilPinned(context: ScenarioContext, target: readonly [number, number, number], waitTicks: number): Promise<ClientCompletion | null> {
  const walk = walkTo(context, target);
  for (let attempt = 1; attempt <= 3; attempt++) {
    const failed = await walk();
    if (failed.result.status !== "failed") return { status: "failed", detail: `attempt ${attempt} should fail in the corridor: ${failed.summary}` };
  }
  const waited = await waitServerTicks(context.bot, waitTicks, { signal: context.signal });
  return waited === "moved" ? null
    : { status: "failed", detail: "the server clock stopped during the pinned window; retry when it advances" };
}

/** The body's health and feet as the server holds them (the actor must be an operator). */
export async function readServerBody(context: ScenarioContext): Promise<{ health: number; feet: readonly [number, number, number] }> {
  const readings = await createMeasureReader({ bot: context.bot }).read(
    ["Health", "Pos[0]", "Pos[1]", "Pos[2]"].map((path) => `run data get entity @s ${path} ${NBT_SCALE}`), context.signal);
  if (readings.some(({ present }) => !present)) throw new Error("the server answered no Health or Pos for the actor; is it an operator?");
  const [health, x, y, z] = readings.map(({ raw }) => raw / NBT_SCALE) as [number, number, number, number];
  return { health, feet: [x, y, z] };
}

/**
 * The escape, which must fail, then the next travel request, which must be refused as `[PINNED]`; the server must show
 * the body unhurt and in place across both.
 */
export async function expectRefusedEscape(context: ScenarioContext, target: readonly [number, number, number],
  texts: { readonly escapeErrorContains?: string; readonly pinnedErrorContains: string }): Promise<ClientCompletion> {
  const walk = walkTo(context, target);
  const before = await readServerBody(context);
  const escape = await walk();
  if (escape.result.status !== "failed") return { status: "failed", detail: `the escape should fail from the perch: ${escape.summary}` };
  if (!escape.result.error.includes(texts.escapeErrorContains ?? ""))
    return { status: "failed", detail: `the escape's failure lacks ${JSON.stringify(texts.escapeErrorContains)}: ${escape.result.error}` };
  const refused = await walk();
  const error = refused.result.status === "failed" ? refused.result.error : "";
  if (!error.startsWith("[PINNED]") || !error.includes(texts.pinnedErrorContains))
    return { status: "failed", detail: `expected [PINNED] with ${JSON.stringify(texts.pinnedErrorContains)}: ${error || refused.summary}` };
  // From the expected text to its end, the escape's failure must reach the model again in the refusal.
  const { error: escapeError } = escape.result;
  const evidence = texts.escapeErrorContains === undefined ? "" : escapeError.slice(escapeError.indexOf(texts.escapeErrorContains));
  if (!error.includes(evidence))
    return { status: "failed", detail: `the refusal does not quote the escape's ${JSON.stringify(evidence)}: ${error}` };
  const after = await readServerBody(context);
  const moved = Math.hypot(...after.feet.map((value, axis) => value - before.feet[axis]!));
  if (after.health !== before.health || moved > 1)
    return { status: "failed", detail: `the body changed across the refused escape: ${JSON.stringify({ before, after })}` };
  return { status: "succeeded", detail: `health ${after.health} at ${after.feet.join(" ")}; ${error}` };
}

/**
 * Three failed routes and the pinned window trigger an escape. It gets out, and an optional next destination proves the
 * body is reusable; or, expected refused, it fails and the request after it is refused as `[PINNED]`.
 */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const params = escapeParamsIn(context.arena).parse(context.scenario.params);
  const { target, waitTicks, followUpTarget } = params;
  const refusedForbid = await forbidDigStraightDown(context);
  if (refusedForbid) return refusedForbid;
  const attributed = await applyAttributeSteps(context.bot, params.attributes ?? [], context.signal);
  if (attributed) return attributed;
  const unpinned = await failUntilPinned(context, target, waitTicks);
  if (unpinned) return unpinned;
  if (params.expect === "refused")
    return expectRefusedEscape(context, target, { escapeErrorContains: params.escapeErrorContains, pinnedErrorContains: params.pinnedErrorContains! });
  const escape = await walkTo(context, target)();
  if (escape.result.status !== "succeeded") return { status: "failed", detail: `the escape did not get out: ${escape.summary}` };
  if (params.escapeSummaryContains !== undefined && !escape.summary.includes(params.escapeSummaryContains))
    return { status: "failed", detail: `the escape's summary lacks ${JSON.stringify(params.escapeSummaryContains)}: ${escape.summary}` };
  if (followUpTarget) {
    const next = await walkTo(context, followUpTarget)();
    if (next.result.status !== "succeeded") return { status: "failed", detail: `the next navigate failed: ${next.summary}` };
  }
  return { status: "succeeded", detail: escape.summary };
}
