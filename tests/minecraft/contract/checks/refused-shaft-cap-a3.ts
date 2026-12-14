// Measure an Adventure cap refusal after a real shaft dig, then the same cap's Survival closure.
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { ContractCheck } from "../checks.ts";
import type { ContractSubject } from "../subject.ts";
import { answerArrives, answerArrivesWhileMoving, serverQuiet } from "../server-answer.ts";
import { settleWithin } from "../subject.ts";
import { ANSWER_WALL_MS } from "../server-answer.ts";

const CAP = [0, -58, 0] as const;
const FINAL_DIG = [0, -59, 0] as const;
const REFERENCE = [1, -58, 0] as const;
const FACE = new Vec3(-1, 0, 0);

interface Reading {
  readonly event: string;
  readonly phase: string;
  readonly ms: number;
  readonly age: number;
  readonly count: number;
  readonly data: Record<string, unknown>;
}

/** Arm both packet directions and inventory/block observers before any fixture operation. */
function watchProbe(subject: ContractSubject) {
  const { bot } = subject;
  const cap = subject.world(CAP);
  const dig = subject.world(FINAL_DIG);
  const id = bot.registry.itemsByName.cobblestone!.id;
  const log: Reading[] = [];
  let phase = "prepare";
  const stamp = (event: string, data: Record<string, unknown> = {}) => {
    log.push({ event, phase, ms: subject.now(), age: bot.time.age, count: bot.inventory.count(id, null), data });
  };
  const write = bot._client.write;
  bot._client.write = function (name, data) {
    if (name === "block_place" || name === "block_dig") stamp(`send:${name}`, data);
    return write.call(this, name, data);
  };
  const onPacket = (data: Record<string, unknown>, meta: { name: string }) => {
    if (["block_change", "multi_block_change", "acknowledge_player_digging", "set_slot", "window_items", "game_state_change"].includes(meta.name)) stamp(meta.name, data);
  };
  const onBlock = (_old: unknown, block: { name: string; position: Vec3 } | null) => {
    if (block && (block.position.equals(cap) || block.position.equals(dig))) stamp("blockUpdate", { name: block.name, cell: block.position.toString() });
  };
  const onSlot = (slot: number, old: { count: number } | null, item: { count: number } | null) => stamp("updateSlot", { slot, before: old?.count ?? 0, after: item?.count ?? 0 });
  bot._client.on("packet", onPacket);
  const fakePacketNames = ["block_change", "acknowledge_player_digging", "set_slot", "window_items", "game_state_change"] as const;
  const fakeListeners = fakePacketNames.map(name => ({ name, listener: (data: Record<string, unknown>) => onPacket(data, { name }) }));
  if (subject.chunkPackets === "not-simulated") for (const { name, listener } of fakeListeners) bot._client.on(name, listener);
  bot.on("blockUpdate", onBlock);
  bot.inventory.on("updateSlot", onSlot);
  return {
    log, stamp,
    phase: (name: string) => { phase = name; stamp("phase"); },
    stop: () => {
      bot._client.write = write;
      bot._client.off("packet", onPacket);
      if (subject.chunkPackets === "not-simulated") for (const { name, listener } of fakeListeners) bot._client.off(name, listener);
      bot.off("blockUpdate", onBlock);
      bot.inventory.off("updateSlot", onSlot);
    },
  };
}

type Probe = ReturnType<typeof watchProbe>;

/** Acknowledge the mode on the server, rather than relying on local prediction or command feedback. */
async function setMode(subject: ContractSubject, mode: "adventure" | "survival", signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  await subject.setGameMode(mode);
  signal?.throwIfAborted();
  assert.equal(subject.bot.game.gameMode, mode, "server query and client mode disagree");
}

/** Record a phase using exact server queries and monotonic wall time; no new timing limit is inferred here. */
async function measurePhase(subject: ContractSubject, probe: Probe, name: string, operation: () => Promise<void>): Promise<void> {
  probe.phase(name);
  const tick = await settleWithin(subject, subject.serverGameTime(), ANSWER_WALL_MS);
  assert.ok(tick && typeof tick.value === "number", "start game time unavailable");
  const ms = subject.now();
  await operation();
  const endTick = await settleWithin(subject, subject.serverGameTime(), ANSWER_WALL_MS);
  assert.ok(endTick && typeof endTick.value === "number", "end game time unavailable");
  probe.stamp("measured", { ticks: endTick.value - tick.value, ms: subject.now() - ms });
}

/** Complete the last real dig, then prove grounded feet on the server before attempting the overhead cap. */
async function digAndLand(subject: ContractSubject, probe: Probe, signal: AbortSignal): Promise<void> {
  const { bot } = subject;
  const target = subject.world(FINAL_DIG);
  let ended = false;
  let failure: unknown;
  const digging = bot.dig(bot.blockAt(target)!, true).catch(error => { failure = error; }).finally(() => { ended = true; });
  await answerArrivesWhileMoving(subject, () => ended || signal.aborted, () => bot.time.age, "last shaft dig");
  signal.throwIfAborted();
  await digging;
  assert.equal(failure, undefined, "last shaft dig failed");
  assert.ok(await subject.blockIs(target, "air"), "last shaft cell is not server air");
  await answerArrives(subject, () => (bot.entity.onGround && bot.entity.position.y === -60) || signal.aborted, "shaft landing", () => `${bot.entity.position} ground=${bot.entity.onGround}`);
  signal.throwIfAborted();
  const feet = subject.chunkPackets === "server" ? (await subject.readBodyOnServer()).feet : bot.entity.position;
  assert.equal(feet.y, -60, "feet did not land at shaft bottom");
  assert.ok(feet.floored().equals(subject.world([0, -60, 0])), "bot left its shaft column");
  probe.stamp("landed", { feet: feet.toString(), onGround: bot.entity.onGround });
}

/** Observe one real placement through settlement, correction/ack, exact server cell and the server's carried count. */
async function placeCap(subject: ContractSubject, probe: Probe, rejected: boolean, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { bot } = subject;
  const cap = subject.world(CAP);
  const before = bot.inventory.count(bot.registry.itemsByName.cobblestone!.id, null);
  const start = probe.log.length;
  let result: { error?: string } | undefined;
  const placing = bot.placeBlock(bot.blockAt(subject.world(REFERENCE))!, FACE).then(
    () => { result = {}; }, error => { result = { error: error instanceof Error ? error.message : String(error) }; },
  );
  await answerArrivesWhileMoving(subject, () => result !== undefined || signal.aborted, () => bot.time.age, "cap placement settlement");
  signal.throwIfAborted();
  await placing;
  probe.stamp("placement-settled", result);
  await serverQuiet(subject, "cap placement inventory/correction answers");
  const block = rejected ? "air" : "cobblestone";
  const confirmed = await subject.blockIs(cap, block);
  const expected = before - (rejected ? 0 : 1);
  const serverCount = await subject.carriedCountIs("cobblestone", expected);
  probe.stamp("server-query", { block, confirmed, expected, serverCount, error: result?.error });
  assert.ok(confirmed, `cap did not remain server ${block}`);
  assert.ok(serverCount, `server cobblestone stack is not ${expected}`);
  assert.equal(bot.inventory.count(bot.registry.itemsByName.cobblestone!.id, null), expected, "client stack differs from server stack");
  const events = probe.log.slice(start);
  const sent = events.find(reading => reading.event === "send:block_place");
  assert.ok(sent, "no real cap placement packet sent");
  const ack = events.find(reading => reading.event === "acknowledge_player_digging" && Number(reading.data.sequenceId) >= Number(sent.data.sequence));
  assert.ok(ack, "cap placement sequence was not acknowledged");
  if (rejected) {
    assert.ok(result?.error, "Adventure cap unexpectedly succeeded");
    assert.ok(events.some(reading => reading.event === "block_change" && cap.equals(reading.data.location as Vec3) && reading.data.type === bot.registry.blocksByName.air!.minStateId), "no post-send unchanged-air correction");
    assert.deepEqual(events.filter(reading => ["block_change", "acknowledge_player_digging", "set_slot", "window_items", "updateSlot"].includes(reading.event)).map(reading => reading.event),
      ["block_change", "block_change", "acknowledge_player_digging"], "refusal packet order or inventory changed");
  } else assert.equal(result?.error, undefined, "Survival cap placement refused");
}

export const refusedShaftCapA3: ContractCheck = {
  name: "refused-shaft-cap-a3",
  withoutRuntime: true,
  fakeTickRates: [20, 10],
  fakePhysics: true,
  fixture: {
    cells: {
      "0,-59,0": "dirt",
      "1,-60,0": "stone", "-1,-60,0": "stone", "0,-60,1": "stone", "0,-60,-1": "stone",
      "1,-59,0": "stone", "-1,-59,0": "stone", "0,-59,1": "stone", "0,-59,-1": "stone",
      "1,-58,0": "stone", "-1,-58,0": "stone", "0,-58,1": "stone", "0,-58,-1": "stone",
    },
    carried: { cobblestone: 4 }, position: [0.5, -58, 0.5],
  },
  async run(subject) {
    const { bot } = subject;
    const probe = watchProbe(subject);
    const life = new AbortController();
    const disconnected = () => life.abort(new Error("probe disconnected; Survival restoration cannot be acknowledged"));
    bot.on("end", disconnected);
    let failure: unknown;
    try {
      await setMode(subject, "survival", life.signal);
      await measurePhase(subject, probe, "dig-and-land", () => digAndLand(subject, probe, life.signal));
      await bot.equip(bot.inventory.items().find(item => item.name === "cobblestone")!, "hand");
      await measurePhase(subject, probe, "permitted-control", () => placeCap(subject, probe, false, life.signal));
      await subject.setBlock(subject.world(CAP), "air");
      assert.ok(await subject.blockIs(subject.world(CAP), "air"), "control cap removal unconfirmed");
      await measurePhase(subject, probe, "adventure-mode", () => setMode(subject, "adventure", life.signal));
      await measurePhase(subject, probe, "rejected-cap", () => placeCap(subject, probe, true, life.signal));
      await measurePhase(subject, probe, "survival-mode", () => setMode(subject, "survival", life.signal));
      await measurePhase(subject, probe, "restored-cap", () => placeCap(subject, probe, false, life.signal));
    } catch (error) {
      failure = error;
    } finally {
      try {
        probe.phase("cleanup");
        bot.stopDigging();
        await setMode(subject, "survival");
        probe.stamp("survival-restored");
      } catch (error) {
        probe.stamp("restoration-failed", { error: String(error) });
        failure = failure ? new AggregateError([failure, error], "probe and restoration failed") : error;
      } finally {
        bot.off("end", disconnected);
        probe.stop();
      }
    }
    if (failure) throw new Error(`${failure instanceof Error ? failure.message : String(failure)}; MEASURED ${JSON.stringify(probe.log)}`, { cause: failure });
    return `MEASURED ${JSON.stringify(probe.log)}`;
  },
};
