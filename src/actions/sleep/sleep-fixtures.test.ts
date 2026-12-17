/**
 * What the sleep test files share: a bed in the fake world, a bot at night on the mocked clock, a navigation that is never
 * asked, and the take-back's scene (a remembered red bed at `FOOT`/`HEAD`, its calls and what they must leave).
 */
import assert from "node:assert/strict";
import { Vec3 } from "vec3";
import { createNavigationRuntime, installNativeDigClock, type NavigationRuntime } from "../../navigation/index.js";
import { type FakeBotOptions, type FakeCell, type FakeHarness, createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import { listenersAddedSince } from "../../test-support/fake-bot/listener-counts.js";
import { useNativeDigging } from "../../test-support/fake-bot/native-digging.js";
import { recordPlacementSent, startOwnPlacement } from "../../world/index.js";
import { setProtectedRegionsProvider } from "../../world/protected-regions.js";
import { SERVER_CLOCK_STOPPED_MS } from "../../world/world-age.js";
import { personalRespawnObservation } from "../portal-entry/respawn-knowledge.js";
import { type BedTakeBackOperations, bedTakeBackOperations, type TakeBackState } from "./bed-take-back.js";
import { type SleepResult, sleepOutcomes } from "./contract.js";
import { ownBedAt, rememberOwnBed } from "./own-beds.js";
import { executeSleep, type SentBed } from "./sleep.js";

export const NIGHT = 14_000;
export const DAY = 6_000;
/** The bed's head lies one block from its foot toward the way it faces (`bed.js` `parseBedMetadata`). */
export const HEAD_OFFSETS = { east: new Vec3(1, 0, 0), west: new Vec3(-1, 0, 0), north: new Vec3(0, 0, -1), south: new Vec3(0, 0, 1) };
export type Facing = keyof typeof HEAD_OFFSETS;

/** Both halves of a bed as the game stores them: the foot at `foot`, the head one block toward `facing`. */
export function bedCells(name: string, foot: Vec3, { facing = "east", occupied = false }: { facing?: Facing; occupied?: boolean } = {}): Record<string, FakeCell> {
  const half = (part: string, at: Vec3): [string, FakeCell] => [at.toArray().join(","), { name, properties: { facing, occupied: String(occupied), part } }];
  return Object.fromEntries([half("foot", foot), half("head", foot.plus(HEAD_OFFSETS[facing]))]);
}

/** Put a bed in the world after the start (a bed placed, taken, or occupied by another player). */
export function setBed(harness: FakeHarness, name: string, foot: Vec3, options: { facing?: Facing; occupied?: boolean } = {}): void {
  for (const [key, cell] of Object.entries(bedCells(name, foot, options))) harness.world.setCell(new Vec3(...key.split(",").map(Number) as [number, number, number]), cell);
}

/**
 * The closed bed pocket of spec 2026-12-07-l4b-shelter-bed D4, in stone around the bot's cell: the shaft she stands in,
 * roofed, and beside it toward `dir` the two bed cells with a free cell over each. `floorY` is the floor layer, her feet
 * one above. She is centred in her cell, clear of the walls.
 */
export function bedPocketWorld(h: FakeHarness, { floorY, dir }: { floorY: number; dir: Facing }): { feet: Vec3; foot: Vec3; head: Vec3 } {
  const cell = h.bot.entity.position.floored();
  const feet = new Vec3(cell.x, floorY + 1, cell.z);
  const foot = feet.plus(HEAD_OFFSETS[dir]);
  const head = foot.plus(HEAD_OFFSETS[dir]);
  for (let x = Math.min(feet.x, head.x) - 1; x <= Math.max(feet.x, head.x) + 1; x += 1) {
    for (let z = Math.min(feet.z, head.z) - 1; z <= Math.max(feet.z, head.z) + 1; z += 1) {
      for (let y = floorY; y <= floorY + 3; y += 1) h.world.setCell(new Vec3(x, y, z), "stone");
    }
  }
  for (const column of [feet, foot, head]) for (const up of [0, 1]) h.world.setCell(column.offset(0, up, 0), "air");
  h.bot.entity.position = feet.offset(0.5, 0, 0.5);
  return { feet, foot, head };
}

/** Stone walls around a bot standing at the origin: every cell of x, z in -5..5 and y 64..66, but its own two cells. */
export function walledCells(): Record<string, string> {
  const cells: Record<string, string> = {};
  for (let x = -5; x <= 5; x += 1) for (let z = -5; z <= 5; z += 1) for (const y of [64, 65, 66]) cells[`${x},${y},${z}`] = "stone";
  delete cells["0,64,0"];
  delete cells["0,65,0"];
  return cells;
}

/** A bot at night on the fake's mocked clock, standing at the origin of the old tests. */
export function sleeper(options: FakeBotOptions = {}): FakeHarness {
  const clock = options.clock ?? createFakeClock({ mode: "mocked" });
  return createFakeBot({ position: { x: 0, y: 64, z: 0 }, ...options, clock, server: { timeOfDay: NIGHT, ...options.server } });
}

export const fakeNavigation = { cancel: () => undefined } as unknown as NavigationRuntime;

/** For a test whose subject is not the take-back: the bed it may take is left untouched. */
export const noTakeBack: BedTakeBackOperations = {
  takeBack: async ({ bed: { head } }) => ({ outcome: "failed", position: { x: head.x, y: head.y, z: head.z }, detail: "not exercised in this test" }),
};

export const RATES = [20, 10] as const;
export const BED = "red_bed";
export const FOOT = new Vec3(1, 64, 0);
export const HEAD = new Vec3(2, 64, 0);
export const AT_HEAD = { x: 2, y: 64, z: 0 };
export const SETTLE_MS = 240_000;

/** A navigation that finds no route and counts the routes asked for: a bed it is sent to is out of reach. */
export function noRouteNavigation() {
  const routes = { count: 0 };
  const navigation = {
    navigate: async () => {
      routes.count += 1;
      return { status: "stopped", reason: "no route", elapsedMs: 0 };
    },
  } as unknown as NavigationRuntime;
  return { navigation, routes };
}

/** A night at `tps` with a physical body, so the take-back's walk, dig and pickup run on the real navigation. */
export function night(tps: number, options: FakeBotOptions = {}): FakeHarness {
  const h = sleeper({ simulatePhysics: true, ...options, server: { ticksPerSecond: tps, ...options.server } });
  // The dig the runtime gives its bot (`bot-capabilities.ts`): Mineflayer's own, finished on the server's clock and answered by the server.
  useNativeDigging(h);
  installNativeDigClock(h.bot);
  return h;
}

/** A red bed this bot remembers placing (an earlier night's), standing at `FOOT`/`HEAD`, and a sleeper beside it. */
export function ownBedNight(tps: number, options: FakeBotOptions = {}, recordedFrom: Vec3 = HEAD): FakeHarness {
  const h = night(tps, { ...options, cells: { ...bedCells(BED, FOOT), ...options.cells } });
  rememberOwnBed(h.bot, h.bot.blockAt(recordedFrom)!);
  return h;
}

/** One `sleep` call on the fake clock, with the runtime's navigation and the real take-back. */
export function sleepOnce(h: FakeHarness, navigation: NavigationRuntime, own = startOwnPlacement()): Promise<SleepResult> {
  return h.clock.settle(executeSleep(h.bot, navigation, {}, undefined, own), SETTLE_MS);
}

/** Install the fake's clock and run one call on a fresh navigation runtime. */
export async function oneSleep(h: FakeHarness, own = startOwnPlacement()): Promise<SleepResult> {
  using _timers = h.clock.install();
  await using navigation = createNavigationRuntime(h.bot);
  return await sleepOnce(h, navigation, own);
}

export const names = (h: FakeHarness, ...cells: Vec3[]) => cells.map((cell) => h.bot.blockAt(cell)?.name);
export const digStarts = (h: FakeHarness) =>
  h.server.packets.filter((packet) => packet.name === "block_dig" && (packet.data as { status: number }).status === 0).length;
export const carried = (h: FakeHarness, name = BED) => h.bot.inventory.items().filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0);
export const itemsLying = (h: FakeHarness) => Object.values(h.bot.entities).filter((entity) => entity.name === "item");
export const region = (h: FakeHarness, min: { x: number; y: number; z: number }, max: { x: number; y: number; z: number }) =>
  setProtectedRegionsProvider(h.bot, () => [{ regionId: 7, dimension: "overworld", owner: h.bot.username, label: "camp", min, max, heldBy: "TestBot", peer: false }]);
export const REGION_TEXT = "protected region #7 'camp' (owner TestBot)";

/**
 * Both halves are broken by someone else as she wakes. The server stops with it: the fake clears `occupied` a tick after
 * the wake (`bed-wake-occupied`) and throws on a cell that is no longer a bed.
 */
export function breakBedAtWake(h: FakeHarness): void {
  h.bot.once("entityWake", () => {
    h.server.stop();
    for (const cell of [FOOT, HEAD]) h.world.setCell(cell, "air");
  });
}

/** The bed stood through the call: both halves, no dig, the record and the respawn kept. */
export function assertStayed(h: FakeHarness, why: string): void {
  assert.deepEqual(names(h, FOOT, HEAD), [BED, BED], why);
  assert.equal(digStarts(h), 0, `${why}: no dig packet`);
  assert.notEqual(personalRespawnObservation(h.bot), null, `${why}: the respawn record is kept`);
}

/** The bed ended carried: gone from the world, no longer ours or the respawn, and the answer says so. */
export function assertTaken(h: FakeHarness, result: SleepResult, why: string): void {
  assert.equal(result.status, "succeeded", `${why}: ${JSON.stringify(result)}`);
  assert.equal(result.sleep?.bedTakeBack?.outcome, "taken", `${why}: ${JSON.stringify(result.sleep)}`);
  assert.deepEqual(names(h, FOOT, HEAD), ["air", "air"], why);
  assert.equal(carried(h), 1, why);
  assert.equal(ownBedAt(h.bot, HEAD, BED), null, `${why}: the record is dropped`);
  assert.equal(personalRespawnObservation(h.bot), null, `${why}: the respawn record is cleared`);
  assert.equal(result.sleep?.respawnSet, false, why);
}

/** Take the dropped bed away as it appears: `put` makes it appear later (a late drop), never calling it means no drop. */
export function holdDrop(h: FakeHarness): { held: () => boolean; put: (at?: Vec3) => void } {
  let position: Vec3 | null = null;
  const onDrop = (entity: { id: number; name?: string; position: Vec3 }) => {
    h.bot.off("itemDrop", onDrop);
    position = entity.position.clone();
    h.entities.remove(entity.id);
  };
  h.bot.on("itemDrop", onDrop);
  return {
    held: () => position !== null,
    put: (at) => void h.entities.spawn({ name: "item", position: at ?? position!, item: { name: BED, count: 1 } }),
  };
}

/** The real take-back, with the state it was given kept for the test to read. */
export function watchedTakeBack(h: FakeHarness, navigation: NavigationRuntime) {
  const real = bedTakeBackOperations(h.bot, navigation);
  const seen: { state: TakeBackState | null } = { state: null };
  return {
    seen,
    operations: { takeBack: (state: TakeBackState, context: { signal?: AbortSignal }) => { seen.state = state; return real.takeBack(state, context); } },
  };
}

/**
 * Call before the navigation runtime exists, on an installed clock; the returned check closes that runtime and sees no
 * timer and no listener of the take-back, its dig, walk or pickup left behind.
 */
export function leftoverCheck(h: FakeHarness): (navigation: NavigationRuntime) => Promise<void> {
  const idle = h.clock.pendingGlobalTimers();
  const added = listenersAddedSince(h.bot);
  const inventoryAdded = listenersAddedSince(h.bot.inventory);
  return async (navigation) => {
    await h.clock.settle(navigation.close(), 5_000);
    await h.clock.advance(SERVER_CLOCK_STOPPED_MS + 1_000);
    assert.equal(h.clock.pendingGlobalTimers(), idle, "no timer left");
    for (const event of ["time", "physicsTick", "entitySpawn", "entityGone", "playerCollect", "message", "death"]) assert.equal(added(event), 0, event);
    // One stays for the bot's life: the dig planner's cache (`movement-policy.ts` breakPlanner). The pickup's own is gone.
    assert.equal(inventoryAdded("updateSlot"), 1, "updateSlot");
  };
}

/** The bed was broken but is not carried: that text, nothing kept of the bed or the respawn, and no "stays" warning. */
export function assertBrokenNotTaken(h: FakeHarness, result: SleepResult, cause: RegExp, why: string): void {
  assert.equal(result.status, "succeeded", `${why}: the night was slept: ${JSON.stringify(result)}`);
  assert.equal(result.sleep?.bedTakeBack?.outcome, "failed", `${why}: ${JSON.stringify(result.sleep)}`);
  const detail = result.sleep!.bedTakeBack!.detail!;
  assert.match(detail, cause, why);
  assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.failedBroken(BED, AT_HEAD, detail)}`, why);
  assert.equal(result.sleep?.respawnSet, false, why);
  assert.equal(result.sleep?.warning, undefined, why);
  assert.equal(ownBedAt(h.bot, HEAD, BED), null, why);
  assert.equal(personalRespawnObservation(h.bot), null, why);
}

/** The bed was never seen broken: "it stays", and the record and respawn are kept. */
export function assertNotBroken(h: FakeHarness, result: SleepResult, cause: RegExp, why: string): void {
  assert.equal(result.status, "succeeded", `${why}: ${JSON.stringify(result)}`);
  assert.equal(result.sleep?.bedTakeBack?.outcome, "failed", `${why}: ${JSON.stringify(result.sleep)}`);
  const detail = result.sleep!.bedTakeBack!.detail!;
  assert.match(detail, cause, why);
  assert.equal(result.sleep?.observation, `${sleepOutcomes.sleptMorning} ${sleepOutcomes.takeBack.failed(BED, AT_HEAD, detail)}`, why);
  assert.equal(result.sleep?.respawnSet, true, why);
  assert.notEqual(ownBedAt(h.bot, HEAD, BED), null, why);
  assert.notEqual(personalRespawnObservation(h.bot), null, why);
}

/** A tick listener that shows the bed free again `ticks` server ticks later, while it still stands. */
export function freeAfter(h: FakeHarness, ticks: number): () => void {
  let left = ticks;
  return () => {
    left -= 1;
    if (left === 0 && h.bot.blockAt(HEAD)?.name === BED) setBed(h, BED, FOOT);
  };
}

/** A request whose placement packet went to `FOOT`/`HEAD` with one `red_bed` carried at the send. */
export function sentToCells(h: FakeHarness): SentBed {
  const own: SentBed = Object.assign(startOwnPlacement(), { item: BED, carriedAtSend: 1 });
  recordPlacementSent(own, [FOOT, HEAD], h.bot.time.age);
  return own;
}
