// A standing policy survives an observed death, then the next navigation reaches a server-confirmed position.
import assert from "node:assert/strict";
import { z } from "zod";
import type { ClientCompletion } from "mine-labs/client";
import { policySnapshotSchema } from "../../../src/survival/policy/contract.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { observeDeaths } from "./deaths.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

const paramsSchema = z.strictObject({
  responseWithinTicks: z.number().int().positive(),
  input: z.strictObject({ x: z.number().int(), y: z.number().int(), z: z.number().int(),
    range: z.literal(0), dig: z.literal(false), scaffold: z.literal(false) }),
});

/** Read the runtime's policy envelope, refusing an absent or malformed snapshot. */
async function readPolicy(context: ScenarioContext) {
  const output = await context.call("view_status", {});
  assert.equal(output.result.status, "succeeded", output.summary);
  return policySnapshotSchema.parse(output.survivalPolicy);
}

/** Exercise standing and session edits through the same control surface the model uses. */
async function setLifetimes(context: ScenarioContext) {
  const before = await readPolicy(context);
  const standing = await context.call("set_survival_policy", { operation: "set", expected_revision: before.revision,
    changes: { combat: { critical_health: 12 } }, lifetime: { kind: "standing" }, reason: "Keep my stance across lives" });
  assert.equal(standing.result.status, "succeeded", standing.summary);
  const current = await readPolicy(context);
  const session = await context.call("set_survival_policy", { operation: "set", expected_revision: current.revision,
    changes: { combat: { hide: "never" } }, lifetime: { kind: "session" }, reason: "Avoid hiding during this life" });
  assert.equal(session.result.status, "succeeded", session.summary);
  const configured = await readPolicy(context);
  assert.equal(configured.effective.combat.critical_health, 12);
  assert.equal(configured.effective.combat.hide, "never");
}

/** Death and respawn are observed before reading policy; the following action must really move on the server. */
export async function run(context: ScenarioContext): Promise<ClientCompletion> {
  const { responseWithinTicks, input } = paramsSchema.parse(context.scenario.params);
  await setLifetimes(context);
  const seen = observeDeaths(context.bot);
  const age = context.bot.time.age;
  try {
    context.bot.chat("/effect give @s minecraft:instant_damage 1 5");
    const waited = await waitServerTicks(context.bot, responseWithinTicks, { signal: context.signal,
      until: () => seen.respawns.length > 0 && context.bot.health > 0 && context.bot.entity.onGround });
    assert.equal(waited, "until", `death/respawn was not observed: ${waited}; check the effect command and server clock`);
    assert.equal(seen.deaths.length, 1, "exactly one death must be observed");
    assert.equal(seen.respawns.length, 1, "exactly one spawn after death must be observed");
    const after = await readPolicy(context);
    assert.equal(after.effective.combat.critical_health, 12, "standing critical_health survives death");
    assert.equal(after.effective.combat.hide, after.defaults.combat.hide, "session hide returns to default");
    assert.deepEqual(after.overrides.map(({ path, lifetime }) => [path, lifetime.kind]), [["combat.critical_health", "standing"]]);
    context.log?.(`stance_survives_death respawnTicks=${context.bot.time.age - age}`);
    const target = arenaActionInput(input, context.arena);
    const navigate = await context.call("navigate", target);
    assert.equal(navigate.result.status, "succeeded", `next navigate: ${navigate.summary}`);
    const { x, y, z } = target as typeof input;
    const observed = await readResumeObservation(context,
      `entity @s[x=${x},y=${y},z=${z},dx=0,dy=1,dz=0]`, "stance_arrival", responseWithinTicks);
    assert.equal(observed.matched, true, "the server must place the actor in the target cell");
    assert.ok(Math.hypot(observed.position.x - x - 0.5, observed.position.y - y, observed.position.z - z - 0.5) <= 0.75,
      `server position ${observed.position} must confirm the short navigate`);
    return { status: "succeeded", detail: `one death/respawn; critical_health 12 standing, hide default; next navigate confirmed at ${observed.position}` };
  } finally { seen.dispose(); }
}
