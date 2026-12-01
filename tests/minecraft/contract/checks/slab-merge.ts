/**
 * A second slab put into a cell holding a single slab of the same block, on the 1.21.4 server (Mine Labs, 2026-12-01,
 * plan 2026-11-29-build-block-states T1; spec V2, confirmed): the cell turns `type=double` from a neighbour's face
 * pointing into it (the floor's top face under a bottom slab, a side neighbour's face, the face above a top slab), from
 * the slab's own open face (a bottom slab's top, a top slab's bottom), and from its own side face clicked in its open
 * half (a bottom slab above its middle, a top slab below it). A side face clicked in the slab's filled half (a bottom
 * slab below its middle, a top slab above it) merges nothing: a new slab of the clicked half goes in the cell beyond.
 * The answer is the clicked block's resend, the cell beyond the clicked face, the slab cell (twice when it is the cell
 * beyond), the slot, the acknowledgement (packets logged by kind, `ANSWER_PACKETS`); the slab cell's `blockUpdate` fires
 * twice, both `double`. The block type does not change, so `_placeBlockWithOptions` (`place_block.js`) never sees its
 * update: through the floor's face under the slab (a) it throws its 5 s timeout; through a bottom slab's own top face (d),
 * its destination the cell above, still air, it throws "Server processed placement, but block ... is still air" (only
 * these two measured with it). `_genericPlace` sends the click alone. The check returns the server ticks between two
 * exact readings around each click as its note: 1 or less for the `_genericPlace` clicks and (d) (measured); (a)'s
 * spans Mineflayer's 5 s timer.
 */
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import type { Block } from "prismarine-block";
import type { ContractCheck } from "../checks.ts";
import { type ContractSubject, settleWithin } from "../subject.ts";
import { stackOf } from "../window-packets.ts";
import { afterServerTicks, answerArrives } from "../server-answer.ts";
import { ANSWER_PACKETS, answerPacketNames } from "./door-hinge-and-use.ts";
import { logPackets } from "./packet-log.ts";

/** Mineflayer's own wait for the block update is 5 s (`place_block.js`); a server on time answers in a tick or two. */
const PLACEMENT_WALL_MS = 6_000;
/** An answer's packets come in the tick of its acknowledgement: one more proven tick shows nothing followed. */
const AFTER_ACK_TICKS = 1;
const ACK = "acknowledge_player_digging";
/** The hotbar's first slot in the inventory window (`inventory.js`). */
const HOTBAR_START = 36;
const UP = new Vec3(0, 1, 0);
const DOWN = new Vec3(0, -1, 0);
const WEST = new Vec3(-1, 0, 0);
const EAST = new Vec3(1, 0, 0);

type Local = readonly [number, number, number];
type PlacementOptions = { delta?: Vec3; forceLook: "ignore"; swingArm: "right" };
type Placing = {
  _placeBlockWithOptions(reference: Block, face: Vec3, options: PlacementOptions): Promise<void>;
  _genericPlace(reference: Block, face: Vec3, options: PlacementOptions): Promise<unknown>;
};

/** One click: the single slab's cell, the block clicked and its face, the click point, the Mineflayer call that sends it, and what the server answered (measured). */
interface MergeCase {
  readonly label: string;
  readonly slab: Local;
  readonly half: "bottom" | "top";
  readonly reference: Local;
  readonly face: Vec3;
  readonly delta?: Vec3;
  readonly call: "placeBlockWithOptions" | "genericPlace";
  /** A stone the click needs beside the slab. */
  readonly stone?: Local;
  /** How the call ended: resolved, or the error it threw. */
  readonly ended: "resolved" | RegExp;
  /** The slab cell's `type` after the click. */
  readonly type: "double" | "bottom" | "top";
  /** The packets, cells from the slab cell. */
  readonly packets: readonly string[];
}

const placed = (clicked: string, beyond: string) => [`block_change(${clicked})`, `block_change(${beyond})`, `block_change(${beyond})`, "set_slot", ACK];
const merged = (beyond: string) => ["block_change(0,0,0 spruce_slab)", `block_change(${beyond})`, "block_change(0,0,0 spruce_slab)", "set_slot", ACK];

const MERGE_CASES: readonly MergeCase[] = [
  {
    label: "(a) the floor's top face under a bottom slab", slab: [2, -60, -2], half: "bottom", reference: [2, -61, -2], face: UP, call: "placeBlockWithOptions",
    ended: /did not fire within timeout of 5000ms/u, type: "double", packets: placed("0,-1,0 stone", "0,0,0 spruce_slab"),
  },
  {
    label: "(b) a side neighbour's face into a bottom slab", slab: [2, -60, 2], half: "bottom", reference: [3, -60, 2], face: WEST, stone: [3, -60, 2], call: "genericPlace",
    ended: "resolved", type: "double", packets: placed("1,0,0 stone", "0,0,0 spruce_slab"),
  },
  {
    label: "(c) the block above's bottom face into a top slab", slab: [-2, -60, 2], half: "top", reference: [-2, -59, 2], face: DOWN, stone: [-2, -59, 2], call: "genericPlace",
    ended: "resolved", type: "double", packets: placed("0,1,0 stone", "0,0,0 spruce_slab"),
  },
  {
    label: "(d) a bottom slab's own top face", slab: [-2, -60, -2], half: "bottom", reference: [-2, -60, -2], face: UP, delta: new Vec3(0.5, 0.5, 0.5), call: "placeBlockWithOptions",
    ended: /Server processed placement, but block at .* is still air/u, type: "double", packets: merged("0,1,0 air"),
  },
  {
    label: "(e) a bottom slab's own side face, low", slab: [4, -60, 0], half: "bottom", reference: [4, -60, 0], face: WEST, delta: new Vec3(0, 0.25, 0.5), call: "genericPlace",
    ended: "resolved", type: "bottom", packets: placed("0,0,0 spruce_slab", "-1,0,0 spruce_slab"),
  },
  {
    label: "(f) a bottom slab's own side face, high", slab: [-4, -60, 0], half: "bottom", reference: [-4, -60, 0], face: EAST, delta: new Vec3(1, 0.75, 0.5), call: "genericPlace",
    ended: "resolved", type: "double", packets: merged("1,0,0 air"),
  },
  {
    label: "(g) a top slab's own bottom face", slab: [0, -60, -4], half: "top", reference: [0, -60, -4], face: DOWN, delta: new Vec3(0.5, 0.5, 0.5), call: "genericPlace",
    ended: "resolved", type: "double", packets: merged("0,-1,0 stone"),
  },
  {
    label: "(h) a top slab's own side face, low", slab: [0, -60, 4], half: "top", reference: [0, -60, 4], face: WEST, delta: new Vec3(0, 0.25, 0.5), call: "genericPlace",
    ended: "resolved", type: "double", packets: merged("-1,0,0 air"),
  },
  {
    label: "(i) a top slab's own side face, high", slab: [4, -60, -4], half: "top", reference: [4, -60, -4], face: WEST, delta: new Vec3(0, 0.75, 0.5), call: "genericPlace",
    ended: "resolved", type: "top", packets: placed("0,0,0 spruce_slab", "-1,0,0 spruce_slab"),
  },
];

const key = ([x, y, z]: Local) => `${x},${y},${z}`;

/** Send the click with the case's Mineflayer call; the call's end. */
async function click(subject: ContractSubject, merge: MergeCase, reference: Block): Promise<"resolved" | string> {
  const options: PlacementOptions = { forceLook: "ignore", swingArm: "right", ...(merge.delta && { delta: merge.delta }) };
  const placing = subject.bot as unknown as Placing;
  const call = merge.call === "placeBlockWithOptions" ? placing._placeBlockWithOptions(reference, merge.face, options) : placing._genericPlace(reference, merge.face, options);
  const settled = await settleWithin(subject, call, PLACEMENT_WALL_MS);
  return settled === null ? "never ended" : settled.error === undefined ? "resolved" : settled.error.message;
}

/** Click as the case says and assert the answer: the call's end, the packets, the slab cell's updates and type; resolves with the server ticks around it. */
async function assertMerge(subject: ContractSubject, merge: MergeCase): Promise<number> {
  const { bot } = subject;
  const slab = subject.world(merge.slab);
  const reference = bot.blockAt(subject.world(merge.reference))!;
  const updates: string[] = [];
  const eventName = `blockUpdate:${slab}` as "blockUpdate:(x, y, z)";
  const onSlab = (_before: unknown, after: Block | null) => void updates.push(String(after?.getProperties().type));
  bot.on(eventName, onSlab);
  const heard = logPackets(subject, ANSWER_PACKETS);
  const names = () => answerPacketNames(subject, heard, slab);
  try {
    const before = await subject.serverGameTime();
    const ended = await click(subject, merge, reference);
    if (merge.ended === "resolved") assert.equal(ended, "resolved", `${merge.label}: ${merge.call}`);
    else assert.match(ended, merge.ended, `${merge.label}: ${merge.call}`);
    await answerArrives(subject, () => names().includes(ACK), merge.label, () => names().join(" "));
    const after = await subject.serverGameTime();
    await afterServerTicks(subject, AFTER_ACK_TICKS, merge.label);
    assert.deepEqual(names(), merge.packets, `${merge.label}: the packets`);
    assert.deepEqual(updates, merge.type === "double" ? ["double", "double"] : [merge.type], `${merge.label}: the slab cell's updates`);
    assert.equal(String(bot.blockAt(slab)!.getProperties().type), merge.type, `${merge.label}: the slab cell`);
    return after - before;
  } finally {
    bot.off(eventName, onSlab);
    heard.stop();
  }
}

export const slabMerge: ContractCheck = {
  name: "slab-merge",
  fixture: {
    cells: Object.fromEntries(MERGE_CASES.flatMap((merge) => [
      [key(merge.slab), { name: "spruce_slab", properties: { type: merge.half } }],
      ...(merge.stone === undefined ? [] : [[key(merge.stone), "stone"]]),
    ])),
    carried: { spruce_slab: MERGE_CASES.length },
    position: [0.5, -60, 0.5],
  },
  // Bare bot: our runtime would act on the blocks she places.
  withoutRuntime: true,
  waitsForFake: "the fake keeps a cell holding a slab taken: it merges no slab into a double one (plan 2026-11-29-build-block-states T2)",
  async run(subject) {
    const { bot } = subject;
    bot.setQuickBarSlot(0);
    const ticks: number[] = [];
    for (const merge of MERGE_CASES) ticks.push(await assertMerge(subject, merge));
    assert.equal(stackOf(bot.inventory.slots[HOTBAR_START]), null, "each click took one slab");
    // (a)'s reading spans Mineflayer's 5 s timer.
    return `server ticks around each click (exact readings before the send and after the acknowledgement): ${ticks.join(" ")}`;
  },
};
