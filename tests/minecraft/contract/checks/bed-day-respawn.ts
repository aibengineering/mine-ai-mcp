// Daytime bed-use answers, including the packets from refused uses, on the fake and real server.
import assert from "node:assert/strict";
import type { ChatMessage } from "prismarine-chat";
import { SERVER_ANSWER_TICKS } from "../../../../src/world/world-age.ts";
import type { ContractCheck } from "../checks.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";
import type { ContractSubject } from "../subject.ts";
import { BED_FIXTURE, BED_HEAD, useBed } from "./bed-scene.ts";

/** Record every incoming packet and decoded chat line during the same 40 observed server ticks the runtime waits. */
async function observeUse(subject: ContractSubject, kind: string) {
  const { bot } = subject;
  const packets: { name: string; data: unknown; age: number }[] = [];
  const messages: { key: string | undefined; position: string }[] = [];
  const onPacket = (data: unknown, meta: { name: string }) => void packets.push({ name: meta.name, data, age: bot.time.age });
  const onMessage = (line: ChatMessage, position: string) => void messages.push({ key: line.translate, position });
  // minecraft-protocol emits the general packet event; its type declarations only name individual packets.
  const client = bot._client as unknown as Pick<import("node:events").EventEmitter, "on" | "off">;
  client.on("packet", onPacket);
  bot.on("message", onMessage);
  try {
    await useBed(subject);
    assert.ok(await subject.serverTicks(SERVER_ANSWER_TICKS, ANSWER_WALL_MS), `${kind}: server stopped before the observation ended`);
    return { kind, messages, packets };
  } finally {
    client.off("packet", onPacket);
    bot.off("message", onMessage);
  }
}

export const bedDayRespawn: ContractCheck = {
  name: "bed-day-respawn",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  fixture: { ...BED_FIXTURE, timeOfDay: 6_000 },
  async run(subject) {
    using _body = subject.holdBodyStill();
    const accepted = await observeUse(subject, "free bed by day");
    const repeated = await observeUse(subject, "same bed again");
    await subject.teleportFeet(subject.world([-5.5, -60, 0.5]));
    const far = await observeUse(subject, "too far");
    await subject.teleportFeet(subject.world(BED_FIXTURE.position));
    for (const x of [1, 2]) await subject.setBlock(subject.world([x, -59, 0]), "stone");
    const blocked = await observeUse(subject, "obstructed");
    const observations = [accepted, repeated, far, blocked];
    const note = JSON.stringify(observations, (_, value) => typeof value === "bigint" ? value.toString() : value);
    assert.ok(accepted.messages.some(({ key, position }) => key === "block.minecraft.set_spawn" && position === "system"), note);
    assert.deepEqual(repeated.messages.filter(({ key }) => key?.startsWith("block.minecraft.")), [{ key: "block.minecraft.bed.no_sleep", position: "game_info" }], note);
    for (const refused of [far, blocked]) {
      assert.equal(refused.messages.some(({ key }) => key === "block.minecraft.set_spawn"), false, note);
    }
    assert.deepEqual(far.messages.filter(({ key }) => key?.startsWith("block.minecraft.")), [], note);
    assert.deepEqual(blocked.messages.filter(({ key }) => key?.startsWith("block.minecraft.")), [{ key: "block.minecraft.bed.obstructed", position: "game_info" }], note);
    assert.equal(subject.bot.isSleeping, false, "day use never sleeps");
    assert.ok(subject.bot.blockAt(subject.world(BED_HEAD)), "the bed is still present");
    return note;
  },
};
