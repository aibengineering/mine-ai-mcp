// Tests of the work tier's decision for one objective's next step: what its input reads of the agent's memory.
import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";
import { decideStep, type DecideStepHost } from "./decide-step.ts";
import { FailedSteps } from "./failed-steps.ts";
import { newWork } from "./work.ts";

test("a claim seen since the last step is in the next decision's input", async () => {
  const runtime = new FakeRuntime();
  const { mind, action } = scriptedMind();
  const reads: { self: string; at: { readonly position: Position; readonly dimension: string } }[] = [];
  const read = runtime.signClaims.bind(runtime);
  runtime.signClaims = async (self, at) => {
    reads.push({ self, at });
    return read(self, at);
  };
  const persona = testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const signal = new AbortController().signal;
  const host: DecideStepHost = {
    options, stack: [work], memory: new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING)), failedSteps: new FailedSteps(),
    settled: async () => {}, laterInput: () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {},
  };
  const prompt = (index: number) => (action.requests[index] ?? []).map((turn) => turn.content).join("\n");
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } }, { step: { skill: "collect_block", block: "oak_log", count: 16 } });

  const first: BotSnapshot = await runtime.status();
  await decideStep(host, work, first);
  assert.doesNotMatch(prompt(0), /claimed by/u, "no claim known yet");

  // The sign watch stored Tom's house while the step ran: the next decision reads it, around where the bot stands now.
  const { x, y, z } = first.position;
  runtime.claims = [{ owner: "Tom", kind: "structure", pending: false, dimension: first.dimension, min: { x: x + 27, y, z: z - 3 }, max: { x: x + 33, y: y + 5, z: z + 3 }, sign: { x: x + 26, y: y + 1, z }, lines: ["Tom", ""] }];
  const second: BotSnapshot = { ...first, position: { x: x + 1, y, z } };
  await decideStep(host, work, second);
  assert.match(prompt(1), /house claimed by "Tom" 29 blocks east/u);
  assert.deepEqual(reads.map((entry) => entry.self), [persona.username, persona.username]);
  assert.deepEqual(reads[1]?.at, { position: second.position, dimension: second.dimension });
});
