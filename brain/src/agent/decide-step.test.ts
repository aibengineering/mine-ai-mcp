// Tests of the work tier's decision for one objective's next step: what its input reads of the agent's memory.
import assert from "node:assert/strict";
import test from "node:test";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { BotSnapshot, Position } from "../runtime-client.ts";
import { FakeRuntime, scriptedMind, testPersona } from "../testing.ts";
import { AgentMemory } from "./agent-memory.ts";
import { decideStep, type DecideStepHost } from "./decide-step.ts";
import { FailedSteps } from "./failed-steps.ts";
import { WorkCalls } from "./work-call.ts";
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
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {},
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

test("the next decision's input holds her own areas and another bot's near her; memory.areas stays hers", async () => {
  const runtime = new FakeRuntime();
  const { mind, action } = scriptedMind();
  const persona = testPersona();
  const options = { runtime, persona, mind, otherAgents: { names: () => [] }, log: () => {} };
  const work = newWork({ text: "gather wood", requester: null, purpose: null });
  const signal = new AbortController().signal;
  const memory = new AgentMemory(options, new Body(runtime, () => {}, INSTANT_TYPING));
  const host: DecideStepHost = {
    options, stack: [work], memory, failedSteps: new FailedSteps(),
    settled: async () => {}, questionOpen: () => false, beginCall: () => new WorkCalls().begin(), laterInput: async () => undefined, runSignal: () => signal, resetModelFailures: () => {}, finish: () => {},
  };
  const own = { regionId: 4, label: "the patch", owner: "Ayla", min: { x: 0, y: 60, z: 0 }, max: { x: 9, y: 80, z: 8 } };
  memory.areas.push(own);
  const first = await runtime.status();
  const { x, y, z } = first.position;
  runtime.peers = [{ regionId: -1, holder: "Tom", label: "Tom's house", owner: "Tom", min: { x: x + 1, y, z: z - 2 }, max: { x: x + 7, y: y + 4, z: z + 2 } }];
  action.reply({ step: { skill: "collect_block", block: "oak_log", count: 16 } });
  await decideStep(host, work, first);
  const prompt = (action.requests[0] ?? []).map((turn) => turn.content).join("\n");
  assert.match(prompt, /"Tom's house" of another bot \(held by "Tom"/u, "the peer area is shown without an id");
  assert.match(prompt, /#4 the patch/u, "her own area keeps its id");
  assert.deepEqual(memory.areas, [own], "the skills' list stays her own");
});
