// Witness a planned native bucket drop, authoritative water recovery and a supported next move.
import { Vec3 } from "vec3";
import { z } from "zod";
import { damageSourceName } from "../../../src/world/damage-registry.ts";
import { arenaPoint } from "../arena/params.ts";
import { arenaActionInput } from "../arena/frame.ts";
import type { ScenarioContext } from "../scenario.ts";
import { readResumeObservation } from "./evade-flight-observation.ts";
import { waitServerTicks } from "./server-ticks.ts";

/** Read action and observation coordinates in the same lane frame. */
export function plannedDropGazeCoordinates({ arena, scenario }: Pick<ScenarioContext, "arena" | "scenario">) {
  const input = z.strictObject({ x: z.number(), y: z.number(), z: z.number(), range: z.literal(0), dig: z.literal(false), scaffold: z.literal(false) });
  const params = z.strictObject({ destination: input, nextDestination: input, source: arenaPoint(arena), floor: arenaPoint(arena),
    observeTicks: z.number().int().positive() }).parse(scenario.params);
  return { ...params, destination: arenaActionInput(params.destination, arena), nextDestination: arenaActionInput(params.nextDestination, arena) };
}

/** Observe packets without replacing look, item use or any runtime method. */
function observeDrop(context: ScenarioContext, source: Vec3) {
  const { bot } = context, client = bot._client, serializer = client.serializer;
  const stamp = () => ({ sequence: ++sequence, age: bot.time.age });
  let sequence = 0, falling = false;
  const witness = { bucketDrop: false, deaths: 0, fallHits: 0, sourceOpened: 0, sourceClosed: 0, recovered: 0,
    dryContact: 0, pour: undefined as ({ sequence: number; age: number; pitch: number; airborne: boolean } | undefined) };
  const death = () => { witness.deaths++; };
  const damage = (packet: { entityId: number; sourceTypeId: number }) => {
    if (packet.entityId === bot.entity.id && damageSourceName(bot, packet.sourceTypeId) === "minecraft:fall") witness.fallHits++;
  };
  const contact = () => {
    falling ||= witness.bucketDrop && !bot.entity.onGround && bot.entity.velocity.y < 0;
    if (falling && !witness.dryContact && bot.entity.onGround && !Reflect.get(bot.entity, "isInWater"))
      witness.dryContact = stamp().sequence;
  };
  const blocks = () => {
    const block = bot.blockAt(source);
    if (block?.name === "water" && Number(block.getProperties().level) === 0) witness.sourceOpened ||= stamp().sequence;
    else if (witness.sourceOpened) witness.sourceClosed ||= stamp().sequence;
  };
  const inventory = () => {
    if (witness.sourceOpened && bot.heldItem?.name === "water_bucket") witness.recovered ||= stamp().sequence;
  };
  const sent = (buffer: Buffer) => {
    const { data }: { data: { name: string; params: { rotation?: { y: number } } } } = serializer.proto.parsePacketBuffer("packet", buffer);
    if (data.name === "use_item" && bot.heldItem?.name === "water_bucket" && !witness.pour)
      witness.pour = { ...stamp(), pitch: data.params.rotation?.y ?? NaN, airborne: !bot.entity.onGround };
  };
  if (!context.onNavigationEvent) throw new Error("Missing navigation event observer");
  const unsubscribe = context.onNavigationEvent(event => {
    if (event.kind === "step_started" && event.movement === "bucket_drop") witness.bucketDrop = true;
  });
  bot.on("death", death).on("physicsTick", contact);
  client.on("damage_event", damage).on("block_change", blocks).on("multi_block_change", blocks)
    .on("set_slot", inventory).on("window_items", inventory);
  serializer.on("data", sent);
  return { witness, [Symbol.dispose]() {
    unsubscribe();
    bot.off("death", death).off("physicsTick", contact);
    client.off("damage_event", damage).off("block_change", blocks).off("multi_block_change", blocks)
      .off("set_slot", inventory).off("window_items", inventory);
    serializer.off("data", sent);
  } };
}

/** Keep the calibrated action, drain and two grounded queries inside one server-tick budget. */
export async function run(context: ScenarioContext) {
  const { bot } = context;
  const { destination, nextDestination, source, floor, observeTicks } = plannedDropGazeCoordinates(context);
  using observation = observeDrop(context, new Vec3(...source));
  const { witness } = observation;
  const started = performance.now(), age = bot.time.age;
  const remaining = () => observeTicks - (bot.time.age - age);
  const supported = (cell: { x: number; y: number; z: number }) =>
    `entity @s[nbt={OnGround:1b}] if block ${cell.x} ${cell.y - 1} ${cell.z} minecraft:stone`;
  let first, next, before, after;
  try {
    first = await context.call("navigate", destination);
    if (first.result.status !== "succeeded") return { status: "failed" as const, detail: first.summary };
    const drained = await waitServerTicks(bot, remaining(), { signal: context.signal, until: () =>
      !!witness.recovered && !!witness.sourceClosed && bot.findBlocks({ point: new Vec3(...source),
        matching: bot.registry.blocksByName.water!.id, maxDistance: 12, count: 1000 }).length === 0 });
    if (drained !== "until" || remaining() <= 0) throw new Error("Water recovery/drain exceeded the observation budget");
    before = await readResumeObservation(context, supported({ x: floor[0], y: floor[1] + 1, z: floor[2] }), "drop_ground", remaining());
    if (!before.matched || remaining() <= 0) throw new Error("Grounded recovery was not confirmed within the observation budget");
    next = await context.call("navigate", nextDestination);
    after = await readResumeObservation(context, supported(nextDestination), "drop_next", remaining());
    const arrived = after.matched && after.position.floored().equals(new Vec3(nextDestination.x, nextDestination.y, nextDestination.z));
    const pour = witness.pour;
    const saved = witness.bucketDrop && pour && pour.pitch > 0 && pour.airborne &&
      witness.sourceOpened > pour.sequence && witness.sourceClosed > witness.sourceOpened && witness.recovered > witness.sourceOpened &&
      (!witness.dryContact || pour.sequence < witness.dryContact) && !witness.deaths && !witness.fallHits && bot.heldItem?.name === "water_bucket";
    return { status: saved && arrived && next.result.status === "succeeded" && remaining() >= 0 ? "succeeded" as const : "failed" as const,
      detail: JSON.stringify({ witness, before, after, next: next.summary }) };
  } finally {
    context.log?.(`PLANNED_DROP ${JSON.stringify({ witness, first: first?.result.status, next: next?.result.status, before, after,
      serverTicks: bot.time.age - age, ms: performance.now() - started })}`);
  }
}
