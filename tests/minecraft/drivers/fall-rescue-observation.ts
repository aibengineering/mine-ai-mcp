/** Shared native-fall receipts, source observations and the meaningful next move after hand-back. */
import { Vec3 } from "vec3";
import type { SurvivalReceipt } from "../../../src/survival/evidence/contract.ts";
import { damageSourceName } from "../../../src/world/damage-registry.ts";
import { observedEyeHeight } from "../../../src/world/block-visibility.ts";
import { footprintColumns } from "../../../src/world/player-physics.ts";
import type { Position3 } from "../../../src/utils/index.ts";
import type { ScenarioContext } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";

type FallRescueDestination = {
  x: number; y: number; z: number; range: 0; dig: false; scaffold: false;
};

/** Strict standing-footprint contact at the recovered source's support height. */
export function fallSourceOverlaps(position: Position3, source: Position3): boolean {
  return position.y === source.y && [...footprintColumns(position)].some(({ x, z }) => x === source.x && z === source.z);
}

function landedBucket(receipt: SurvivalReceipt) {
  const evidence = receipt.evidence as { response?: string; cancelled?: boolean; outcome?: {
    kind?: string; water?: { cell?: { x: number; y: number; z: number }; waterRecovered?: boolean; pours?: number };
  } } | null;
  const water = evidence?.outcome?.water;
  if (receipt.kind === "outcome" && receipt.source === "recover_footing" && evidence?.response === "recover_footing" &&
    evidence.cancelled === false && evidence.outcome?.kind === "landed" && water?.waterRecovered && water.pours === 1)
    return water.cell && new Vec3(water.cell.x, water.cell.y, water.cell.z);
}

/** Preserve the first grounded wet sample and the unique open source under its footprint. */
function sampleWetLanding(bot: ScenarioContext["bot"], witness: ReturnType<typeof observeFall>["witness"],
  stamp: () => { seq: number; ms: number; age: number }) {
  const wet = bot.entity.onGround && Boolean(Reflect.get(bot.entity, "isInWater"));
  witness.wet ||= wet;
  if (!wet || witness.landing) return;
  const position = bot.entity.position.clone();
  const matching = [...witness.sources.values()].filter(source => !source.closed && fallSourceOverlaps(position, source.cell));
  witness.landing = { ...stamp(), position, source: matching.length === 1 ? matching[0]!.cell.clone() : undefined };
}

/** Clone the pose at a native sample or bucket send before the live entity moves again. */
function fallPose(bot: ScenarioContext["bot"]) {
  return { position: bot.entity.position.clone(), velocity: bot.entity.velocity.clone(), slot: bot.quickBarSlot,
    held: bot.heldItem?.name, eye: observedEyeHeight(bot.entity) };
}

/** Observe the rescue's receipts, native packets and bucket sends until disposal. */
export function observeFall(context: ScenarioContext) {
  const { bot } = context;
  const client = bot._client;
  const death = new AbortController();
  const stamp = () => ({ seq: ++sequence, ms: performance.now(), age: bot.time.age });
  type Stamp = ReturnType<typeof stamp>;
  let sequence = 0;
  const sources = new Map<string, { cell: Vec3; opened: Stamp; closed?: Stamp }>();
  const water = new Set<string>();
  const witness = {
    blasts: 0, velocities: 0, fallHits: 0, wet: false, armed: false, death: death.signal, sources, water,
    drained: undefined as Stamp | undefined,
    approach: undefined as ReturnType<typeof fallPose> | undefined,
    pour: undefined as (Stamp & ReturnType<typeof fallPose> & { rotation: unknown }) | undefined,
    release: undefined as Stamp | undefined,
    recovered: undefined as Vec3 | undefined,
    scoop: undefined as Stamp | undefined,
    landing: undefined as (Stamp & { position: Vec3; source?: Vec3 }) | undefined,
  };
  const onDeath = () => death.abort(new Error("Actor died during the native fall rescue."));
  const physics = () => {
    if (!witness.blasts) return;
    if (!witness.pour && !bot.entity.onGround && bot.entity.velocity.y < 0) witness.approach = fallPose(bot);
    sampleWetLanding(bot, witness, stamp);
  };
  const blast = () => { witness.blasts++; stamp(); };
  const velocity = (packet: { entityId: number }) => { if (packet.entityId === bot.entity.id && witness.blasts) witness.velocities++; };
  const damage = (packet: { entityId: number; sourceTypeId: number }) => {
    if (packet.entityId === bot.entity.id && damageSourceName(bot, packet.sourceTypeId) === "minecraft:fall") witness.fallHits++;
  };
  const readSource = (point: Vec3) => {
    const block = bot.blockAt(point);
    const source = block?.name === "water" && Number(block.getProperties().level) === 0;
    const key = point.toString(), prior = sources.get(key);
    if (source && !prior) sources.set(key, { cell: point.clone(), opened: stamp() });
    if (!source && prior && !prior.closed) prior.closed = stamp();
    if (block?.name === "water") {
      water.add(key);
      witness.drained = undefined;
    } else if (water.delete(key) && !water.size) witness.drained = stamp();
  };
  const change = ({ location }: { location: { x: number; y: number; z: number } }) =>
    readSource(new Vec3(location.x, location.y, location.z));
  const multiChange = ({ chunkCoordinates: section, records }: {
    chunkCoordinates: { x: number; y: number; z: number }; records: number[];
  }) => {
    for (const state of records)
      readSource(new Vec3(section.x * 16 + ((state >> 8) & 15), section.y * 16 + (state & 15), section.z * 16 + ((state >> 4) & 15)));
  };

  const unsubscribe = context.onSurvivalReceipt!((receipt) => {
    const { current, reserved } = receipt.status.owner;
    const idle = current === null && reserved === null;
    witness.armed ||= current === "recover_footing";
    if (receipt.source === "body" && receipt.kind === "claim" && witness.armed && idle) witness.release ??= stamp();
    const recovered = landedBucket(receipt);
    if (recovered && idle) witness.recovered ??= recovered;
  });
  bot.on("death", onDeath).on("physicsTick", physics);
  client.on("explosion", blast).on("entity_velocity", velocity).on("damage_event", damage)
    .on("block_change", change).on("multi_block_change", multiChange);
  const write = client.write;
  client.write = function(name, data) {
    if (witness.blasts && name === "use_item") {
      if (bot.heldItem?.name === "water_bucket") witness.pour ??= { ...stamp(), ...fallPose(bot), rotation: data.rotation };
      if (bot.heldItem?.name === "bucket") witness.scoop ??= stamp();
    }
    return write.call(this, name, data);
  };
  return { witness, [Symbol.dispose]() {
    client.write = write;
    bot.off("death", onDeath).off("physicsTick", physics);
    client.off("explosion", blast).off("entity_velocity", velocity).off("damage_event", damage)
      .off("block_change", change).off("multi_block_change", multiChange);
    unsubscribe();
  } };
}

/** Require a distinct grounded move after the rescue releases the body. */
export async function navigateAfterHandBack(context: ScenarioContext, input: FallRescueDestination) {
  const destination = new Vec3(input.x, input.y, input.z);
  const before = await readResumeObservation(context, "entity @s[nbt={OnGround:1b}]", "handback");
  // At least two blocks out, so the next action has to move from wherever the rescue ended.
  if (!before.matched || before.position.distanceTo(destination.offset(0.5, 0, 0.5)) < 2)
    return { succeeded: false, before };
  context.signal?.throwIfAborted();
  const output = await context.call("navigate", input);
  if (output.result.status !== "succeeded") return { succeeded: false, before, status: output.result.status };
  const after = await readResumeObservation(context, "entity @s[nbt={OnGround:1b}]", "destination");
  return { succeeded: after.matched && after.position.floored().equals(destination), before, after };
}
