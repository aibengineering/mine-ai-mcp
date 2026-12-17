/** Bounded native crystal-return acquisition; only the frozen offline witness grants exposure credit. */
import type { Bot } from "mineflayer";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Vec3 } from "vec3";
import { z } from "zod";
import { arenaPoint } from "../arena/params.ts";
import { observeResidual } from "./residual-observation.ts";
import { installResidualInput } from "./residual-input.ts";
import type { ScenarioContext, ScenarioRun } from "../scenario.ts";
import type { ContactProof } from "./crystal-return-contact-condition.ts";
export type ContactTrace = ContactProof & { readonly observation: string;
  readonly dragon: ContactProof["dragon"] & { readonly yaw: number; readonly phaseKey: number } };
export interface ContactTraceState { attempt: number; runId: string; requestId: number; source: ContactProof["source"] }
export const contactProofHooks = new WeakMap<Bot, (row: ContactTrace) => void>();
export const contactProofState = new WeakMap<Bot, ContactTraceState>();
/** Both targets share the actor's arena frame; rate is a declared server setting. */
export function contactCoordinates(context: Pick<ScenarioContext, "scenario" | "arena">) {
  const point = arenaPoint(context.arena);
  return z.strictObject({ crystal: point, next: point, rate: z.union([z.literal(20), z.literal(10)]) }).parse(context.scenario.params);
}

/** Passive per-original source prefix and request identity; no route permission, progress or game-state writes. */
export function observeContact(context: ScenarioContext, source: ContactProof["source"]): Disposable & { readonly vetoed: boolean } {
  const { bot, signal } = context;
  signal?.throwIfAborted();
  if (!context.onNavigationEvent || !context.log || contactProofHooks.has(bot)) throw new Error("Contact tracing requires a unique host observer/logger");
  const state: ContactTraceState = { attempt: 0, runId: "", requestId: 0, source: { ...source } };
  const seen = new WeakSet<object>(); let disposed = false, vetoed = false;
  const packet = (data: unknown) => {
    if (data !== null && typeof data === "object") { if (seen.has(data)) return; seen.add(data); }
    state.source = { ...state.source, packet: state.source.packet + 1 };
  };
  const frame = () => { state.source = { ...state.source, frame: state.source.frame + 1 }; };
  const off = context.onNavigationEvent((event, owner) => {
    if (event.kind === "run_started") { state.runId = event.runId; state.requestId = owner?.requestId ?? 0; }
  });
  const dispose = () => {
    if (disposed) return; disposed = true;
    contactProofHooks.delete(bot); contactProofState.delete(bot);
    bot.off("physicsTick", frame); bot._client.off("packet", packet); signal?.removeEventListener("abort", dispose); off();
  };
  contactProofState.set(bot, state);
  contactProofHooks.set(bot, proof => {
    context.log!(JSON.stringify({ kind: "contact-proof", proof }));
    vetoed ||= proof.localVeto && proof.supported && !proof.currentContact && proof.steps.some(step => step.contact.result);
  });
  bot._client.on("packet", packet); bot.on("physicsTick", frame); signal?.addEventListener("abort", dispose, { once: true });
  if (signal?.aborted) { dispose(); signal.throwIfAborted(); }
  return { [Symbol.dispose]: dispose, get vetoed() { return vetoed; } };
}

/** Acquire exactly one native crystal/return and its successor; all qualification is recomputed offline. */
export const run: ScenarioRun = async context => {
  if (!context.signal) throw new Error("Contact acquisition requires a bounded host signal");
  context.signal.throwIfAborted();
  const fixture = contactCoordinates(context), { bot, signal } = context;
  const artifacts = process.env.MINE_LABS_ARTIFACTS_DIR, manifestDigest = process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST;
  if (!artifacts || !manifestDigest) throw new Error("Contact acquisition requires residual input/artifacts");
  installResidualInput(context, artifacts);
  const manifest = JSON.parse(readFileSync(`${artifacts}/residual-manifest.json`, "utf8"));
  const predicateHash = createHash("sha256").update(readFileSync(new URL("../../../src/world/dragon-hazards.ts", import.meta.url))).digest("hex");
  const observer = observeResidual(context, { artifacts, scenario: context.scenario.name!, rate: fixture.rate,
    manifestDigest, signal, fail: error => { throw error; } });
  try {
    using trace = observeContact(observer.context, { head: manifest.sourceHead, predicateHash, packet: 0, frame: 0, age: bot.time.age });
    const crystals = Object.values(bot.entities).filter(entity => entity.isValid && entity.name === "end_crystal" &&
      entity.position.distanceTo(new Vec3(...fixture.crystal)) < 0.1);
    if (crystals.length !== 1) throw new Error("Declared native crystal is absent or ambiguous");
    await observer.context.call("destroy_end_crystal", { entity_id: crystals[0]!.id, weapon: "melee", approach: "staircase" });
    signal.throwIfAborted();
    let returned = false;
    if (bot.health > 0) {
      const ground = await observer.probe("entity @s[nbt={OnGround:1b}]", "return-ground");
      const [x, y, z] = fixture.next;
      const next = await observer.context.call("navigate", { x, y, z, range: 1 });
      returned = ground.matched && ["succeeded", "failed"].includes(next.result.status);
    }
    return trace.vetoed && returned && bot.health > 0 ? { status: "succeeded" } :
      { status: "failed", detail: "No exercised local contact stop; original retained unqualified for the frozen witness." };
  } finally { observer.runtimeEnded(); }
};
