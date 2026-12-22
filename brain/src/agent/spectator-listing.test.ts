import assert from "node:assert/strict";
import test from "node:test";
import { Vec3 } from "vec3";
import { createFakeBot } from "../../../src/test-support/fake-bot/index.ts";
import { temporaryBotData } from "../../../src/test-support/bot-data.ts";
import { createViewStatusAction } from "../../../src/actions/view-status/view-status.ts";
import { viewStatusSchema } from "../status-schema.ts";
import { snapshotOf } from "../status-snapshot.ts";
import { claimsPart } from "../prompt-parts.ts";
import { FakeRuntime } from "../testing.ts";
import { agentFor, onClock, say } from "./agent-fixtures.test.ts";

const idle = () => ({ owner: "idle" as const, activeAction: null });

/** The players a real `view_status` lists when Steve, 100 blocks off, watches in spectator mode, as the brain's snapshot holds them. */
async function playersWithASpectator(t: { after(fn: () => Promise<void>): void }) {
  const harness = createFakeBot({});
  const { bot } = harness;
  harness.otherPlayers.join("Steve", new Vec3(100, 64, 0)).setGameMode("spectator");
  await harness.clock.advance(1_000);
  assert.equal(bot.players.Steve?.gamemode, 3);
  assert.ok(!bot.players.Steve?.entity);
  const result = await createViewStatusAction(bot, temporaryBotData({ botId: bot.username, closeAfter: { after: (fn: () => void) => t.after(async () => fn()) } }), idle).execute({}, {});
  return snapshotOf(viewStatusSchema.parse({ result: JSON.parse(JSON.stringify(result)) })).players;
}

test("a spectating owner's shout reaches the chat model as from far away", onClock(async (_clock, scope) => {
  const players = await playersWithASpectator(scope);
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players };
  const { agent, chat } = agentFor(scope, runtime);
  chat.reply({ say: "Hi.", route: "talk", request: "" });
  await agent.handle(say("Steve", "Ayla, hello"));
  assert.equal(chat.requests.length, 1, "one shout, one chat call");
  assert.match(chat.requests[0]?.at(-1)?.content ?? "", /naming you from far away/u);
}));

test("the owner of a claimed place who watches is not said to be offline", async (t) => {
  const players = await playersWithASpectator(t);
  const snapshot = { ...new FakeRuntime().snapshot, players };
  const claim = {
    owner: "Steve", kind: "structure" as const, pending: false, dimension: snapshot.dimension,
    min: { x: 28, y: 64, z: -2 }, max: { x: 32, y: 70, z: 2 }, sign: { x: 27, y: 65, z: 0 }, lines: ["Steve", "keep out", "", ""],
  };
  assert.match(claimsPart(snapshot, [claim]).render(0), /"Steve" is not around now\)/u);
});
