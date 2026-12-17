// The dig offer meets the ground before each model request (plan 2026-11-28-risk-curve-a1 Task 1). The read is wall-time
// bounded and not paced by server ticks (the runtime answers from loaded chunks): the fake clock only, no tps rows.
import assert from "node:assert/strict";
import test from "node:test";
import { createFakeClock, flush, type FakeClock } from "../../../src/test-support/fake-bot/fake-clock.ts";
import { ModelUnavailable } from "../chat-model.ts";
import { digShelterFlow, searchShelter } from "../shelter/dig-in.ts";
import { describeNoSpot } from "../shelter/spot.ts";
import { Body, INSTANT_TYPING } from "../body.ts";
import type { KnownPlace, WorkInput } from "../mind.ts";
import { SKILL_NAMES } from "../actions.ts";
import { situationEventPart } from "../prompt-parts.ts";
import type { BlockArea, BotSnapshot } from "../runtime-client.ts";
import { scriptedMind, testPersona } from "../testing.ts";
import { FETCH, ordinary, reaches, setup } from "./situation-fixtures.test.ts";

const DIG = '{"skill":"dig_shelter"}';
const CARRY_FORM = '{"done":"carry on"}';
const SLEEP_FORM = '{"skill":"sleep"}';
const HOME_FORM = '{"skill":"go_to","x":400,"y":64,"z":0}';
const NO_GROUND = "no ground near here";
const NIGHT = { phase: "night", timeOfDay: 13_000, minutesUntilChange: 1 } as const;
const BED_RESPAWN = { kind: "bed" as const, position: { x: 3, y: 64, z: 0 }, distance: 3 };
const DIED = { dimension: "overworld", position: { x: 10, y: 64, z: 0 }, observedAt: "2026-11-29T10:00:00Z", minutesAgo: 1, cause: "death", worldTicksAgo: null, carried: null };
const homeAt = (x: number): KnownPlace => ({ name: "Home", detail: "", own: true, house: { size: "small", style: "medieval", door: { x, y: 64, z: 0 }, facing: "north", materials: {} } });

/** A water world: the fake's dirt read as water, with the measured water kind (`view-blocks/contract.ts` `fluid`; the fake's `kindOf` lacks it). */
const flooded = (area: BlockArea): BlockArea => ({ blocks: new Map([...area.blocks].map(([key, name]) => [key, name === "dirt" ? "water" : name])), kinds: { ...area.kinds, water: { tool: null, solid: false, fullCube: false, harvest: null, fluid: true } } });

interface Options { readonly boldness?: "cautious" | "steady" | "bold"; readonly home?: number | null; readonly unavailable?: number; readonly random?: number; readonly noReflex?: boolean }

/** The real agent over the shared fake, its model input recorded, the ground water or dirt on demand, each `blocksIn` counted. */
function rig(clock: FakeClock, options: Options = {}) {
  const tiers = scriptedMind();
  const inputs: WorkInput[] = [];
  const next = tiers.mind.next.bind(tiers.mind);
  const state = { water: true, failures: options.unavailable ?? 0, afterFailure: () => {}, reads: [] as { min: { x: number; y: number; z: number } }[], blocksIn: null as null | ((area: BlockArea) => Promise<BlockArea>) };
  tiers.mind.next = async (input, signal) => {
    inputs.push(input);
    if (input.situation?.deciding === true && state.failures > 0) { state.failures--; state.afterFailure(); throw new ModelUnavailable("[LLM_UNAVAILABLE] action: the model server did not answer"); }
    return next(input, signal);
  };
  // `noReflex`: a persona without combat_stance, so a respawn menu has no fight-reflex option (`fightReflexOption`).
  const skills = options.noReflex === true ? SKILL_NAMES.filter((name) => name !== "combat_stance") : undefined;
  const h = setup(clock, { persona: { ...testPersona(), boldness: options.boldness ?? "cautious", ...(skills === undefined ? {} : { skills }) }, random: () => options.random ?? 0, mind: tiers.mind });
  const places = options.home == null ? [] : [homeAt(options.home)];
  h.agent["memory"].knownPlaces = () => places;
  const blocksIn = h.runtime.blocksIn.bind(h.runtime);
  h.runtime.blocksIn = async (min, max) => {
    // The shelter box (`shelterBox`: 15 wide, 9 high) only: the cover check of the night watch reads blocks too, as a plain column.
    const shelterBox = max.x - min.x === 14 && max.y - min.y === 8;
    if (shelterBox) state.reads.push({ min });
    const area = await blocksIn(min, max);
    if (!shelterBox) return area;
    return state.blocksIn !== null ? state.blocksIn(area) : state.water ? flooded(area) : area;
  };
  const decisions = h.agent["situations"];
  const raise = async (kind: "night" | "respawn" | "bedtime" | "low_health", snapshot: Partial<BotSnapshot> = {}) => {
    h.runtime.snapshot = { ...h.runtime.snapshot, clock: NIGHT, ...snapshot };
    await decisions.watch.observe(h.runtime.snapshot);
    const info = kind === "low_health" ? { kind, health: 4, cause: "health", raisedAt: 0 } as const : { kind, cause: kind, raisedAt: 0 } as const;
    decisions.raise(info, h.runtime.snapshot);
  };
  const settle = () => clock.settle(decisions.settled(), 20_000);
  const rows = (event: string) => h.situations().filter((row) => row.event === event);
  const asked = () => inputs.filter((input) => input.situation?.deciding === true);
  return { ...h, tiers, inputs, state, decisions, raise, settle, rows, asked };
}
type Rig = ReturnType<typeof rig>;

/** One test body on a mocked clock, the agent always stopped at its end. */
function scene(name: string, body: (clock: FakeClock) => Promise<void>) {
  test(name, async () => { const clock = createFakeClock({ mode: "mocked" }); using _timers = clock.install(); await body(clock); });
}
const formsOf = (input: WorkInput) => input.situation!.view.options.map(({ form }) => form);
const withRig = async (clock: FakeClock, options: Options, body: (r: Rig) => Promise<void>) => { const r = rig(clock, options); try { await body(r); } finally { r.decisions.stopFor(null); await r.stop(); } };

scene("a far-home night on water is asked without the dig and the reason is on the options line at both shrink levels", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    assert.deepEqual(r.rows("raised")[0]!.offeredForms, [CARRY_FORM, HOME_FORM, DIG], "the raised row keeps the menu at raise");
    const requested = r.rows("requested")[0]!;
    assert.deepEqual(requested.offeredForms, [CARRY_FORM, HOME_FORM]);
    assert.ok(requested.noGround?.startsWith("no ground near here to dig a closed hole in (of 169 columns"), String(requested.noGround));
    assert.ok(requested.hidden?.some((line) => line.startsWith(`dig an emergency shelter here: ${NO_GROUND}`)), String(requested.hidden));
    const input = r.asked()[0]!;
    assert.equal(formsOf(input).includes(DIG), false);
    // The reason on the options line at both levels is `prompt-parts.test.ts`; here the model's own input carries the row's reason, and the facts line goes at level 1.
    const part = situationEventPart(input.situation!);
    assert.equal(input.situation!.view.noGround, requested.noGround);
    assert.ok(part.render(1).includes(`Not listed: dig an emergency shelter here: ${NO_GROUND}`) && part.render(0).includes("- Facts:") && !part.render(1).includes("- Facts:"), "the facts line goes at level 1, the reason stays");
  });
});

scene("a night whose menu is carry on only after the ground read is skipped with no model request and frees the slot", async (clock) => {
  await withRig(clock, {}, async (r) => {
    await r.raise("night"); await r.settle();
    assert.deepEqual(r.rows("raised")[0]!.offeredForms, [CARRY_FORM, DIG]);
    const skipped = r.rows("skipped");
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0]!.reason, "one option");
    assert.ok(skipped[0]!.noGround?.startsWith("no ground near here to dig a closed hole in"));
    assert.deepEqual(skipped[0]!.offeredForms, [CARRY_FORM]);
    assert.equal(r.inputs.length, 0, "no model call");
    assert.equal(r.rows("requested").length + r.rows("decided").length, 0);
    // The slot is free: a respawn raised afterwards gets its request.
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("respawn", { lastDeath: DIED }); await r.settle();
    assert.equal(r.rows("requested").filter((row) => row.situation === "respawn").length, 1);
  });
});

scene("a respawn at night with carry on and the dig only is skipped once the dig is withheld, and the slot frees", async (clock) => {
  await withRig(clock, { noReflex: true }, async (r) => {
    await r.raise("respawn", { lastDeath: null }); await r.settle();
    assert.deepEqual(r.rows("raised").filter((row) => row.situation === "respawn")[0]!.offeredForms, [CARRY_FORM, DIG]);
    const skipped = r.rows("skipped").filter((row) => row.situation === "respawn");
    assert.equal(skipped.length, 1);
    assert.deepEqual([skipped[0]!.reason, skipped[0]!.offeredForms, skipped[0]!.noGround?.startsWith(NO_GROUND)], ["one option", [CARRY_FORM], true]);
    assert.equal(r.inputs.length, 0, "no model call");
    // The next action: a bedtime raised afterwards is asked (the slot was released).
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("bedtime", { clock: { phase: "day", timeOfDay: 12_600, minutesUntilChange: 10, sleeping: false }, respawn: BED_RESPAWN }); await r.settle();
    assert.equal(r.rows("requested").filter((row) => row.situation === "bedtime").length, 1);
  });
});

scene("the next action from a skipped night and from a menu asked without the dig", async (clock) => {
  for (const [name, home] of [["skipped", null], ["far home", 400]] as const) await withRig(clock, { home }, async (r) => {
    const work = ordinary(r); r.runtime.durations.collect_block = 100;
    r.tiers.action.reply(FETCH, home === null ? { done: "carry on" } : { step: { skill: "go_to", x: 400, y: 64, z: 0 } }, { done: "carry on" });
    await r.start(); await reaches(clock, () => work.running !== null);
    await r.night(); await r.settle();
    if (home === null) {
      assert.equal(r.rows("skipped").length, 1, name);
      await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
      return;
    }
    await reaches(clock, () => r.runtime.submitted.some((call) => call.tool === "navigate"));
    const event = r.stack.find((entry) => entry.situation?.info.kind === "night")!;
    const water = await r.decisions.laterInput(event, r.runtime.snapshot);
    assert.equal(water!.view.options.some(({ form }) => form === DIG), false);
    assert.ok(water!.view.noGround?.startsWith(NO_GROUND));
    r.state.water = false;
    const dry = await r.decisions.laterInput(event, r.runtime.snapshot);
    assert.ok(dry!.view.options.some(({ form }) => form === DIG) && dry!.view.noGround === undefined, "on ground the dig is offered again");
    const flow = await searchShelter(r.runtime, r.runtime.snapshot, []);
    assert.ok(flow.spots.length > 0, "the following dig_shelter finds its spot");
  });
});

scene("dry ground that lies in another bot's area is no ground: the search finds no spot and the menu is asked without the dig", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    r.state.water = false;
    assert.ok((await searchShelter(r.runtime, r.runtime.snapshot, [])).spots.length > 0, "dry ground, no peer: spots");
    // Bruno's house covers every column the search reads; his row has no id of hers.
    r.runtime.peers = [{ regionId: -1, label: "house", owner: "Bruno", holder: "Bruno", min: { x: -30, y: 40, z: -30 }, max: { x: 30, y: 90, z: 30 } }];
    assert.equal((await searchShelter(r.runtime, r.runtime.snapshot, [])).spots.length, 0, "the search offers nothing in a peer's area");
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.equal(requested.offeredForms!.includes(DIG), false, "the menu carries no dig");
    assert.ok(requested.noGround?.startsWith(NO_GROUND), String(requested.noGround));
  });
});

scene("a carry-on answer to the far-home menu ends the event once and the ordinary work finishes", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    const work = ordinary(r); r.runtime.durations.collect_block = 100;
    r.tiers.action.reply(FETCH, { done: "carry on" }, { done: "carry on" });
    await r.start(); await reaches(clock, () => work.running !== null);
    await r.night(); await r.settle();
    await reaches(clock, () => work.steps.some((step) => step.outcome === "done"));
    assert.equal(r.rows("decided").length, 1);
    assert.equal(r.rows("decided")[0]!.noGround?.startsWith(NO_GROUND), true);
  });
});

scene("dry ground keeps the dig with one ground read per request; draw off, close home, low health and a running dig read nothing", async (clock) => {
  for (const [name, options, kind, extra] of [
    ["dry", { home: 400 }, "night", {}], ["draw off", { home: 400, random: 0.999 }, "night", {}], ["close home", { home: 3 }, "night", {}],
    ["low health", { home: 400 }, "low_health", { health: 4, clock: { phase: "day", timeOfDay: 6_000, minutesUntilChange: 10, sleeping: false } }], ["bedtime while digging", { home: 400 }, "bedtime", { clock: { phase: "day", timeOfDay: 12_600, minutesUntilChange: 10, sleeping: false }, respawn: BED_RESPAWN }],
  ] as const) await withRig(clock, options, async (r) => {
    r.state.water = name !== "dry";
    r.tiers.action.reply({ done: "carry on" });
    if (name === "bedtime while digging") { const work = ordinary(r); work.running = { step: { skill: "dig_shelter" }, controller: new AbortController() }; }
    await r.raise(kind, extra as Partial<BotSnapshot>); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.equal(requested.noGround, undefined, name);
    assert.equal(r.state.reads.length, name === "dry" ? 1 : 0, `${name}: ground reads`);
    if (name === "dry" || name === "bedtime while digging") assert.ok(requested.offeredForms!.includes(DIG), name);
    if (name === "dry") assert.equal(clock.pendingGlobalTimers(), 0, "a read that won the race leaves no 5000 ms timer behind (T6): checked before the clock moves");
  });
});

scene("a respawn at night on water is asked without the dig (the fight reflex option keeps the menu a decision); bedtime keeps sleep", async (clock) => {
  await withRig(clock, {}, async (r) => {
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("respawn", { lastDeath: DIED }); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.ok(requested.options?.includes("go back for your things"), String(requested.options));
    assert.equal(requested.offeredForms!.includes(DIG), false);
    assert.ok(requested.noGround?.startsWith(NO_GROUND));
    assert.ok(situationEventPart(r.asked()[0]!.situation!).render(0).includes("Not listed: dig an emergency shelter here"));
  });
  await withRig(clock, {}, async (r) => {
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("bedtime", { clock: { phase: "day", timeOfDay: 12_600, minutesUntilChange: 10, sleeping: false }, respawn: BED_RESPAWN }); await r.settle();
    const requested = r.rows("requested")[0]!;
    assert.deepEqual(requested.offeredForms, [CARRY_FORM, SLEEP_FORM]);
    assert.ok(requested.noGround?.startsWith(NO_GROUND));
  });
});

for (const kind of ["night", "respawn"] as const) scene(`a retried ${kind} request reads the ground again and a rebuilt menu is checked, never bypassed`, async (clock) => {
  await withRig(clock, kind === "night" ? { home: 400, unavailable: 1 } : { unavailable: 1 }, async (r) => {
    r.state.afterFailure = () => { r.state.water = false; r.runtime.snapshot = { ...r.runtime.snapshot, position: { x: 3, y: 64, z: 0 } }; };
    r.tiers.action.reply({ done: "carry on" });
    await r.raise(kind, kind === "respawn" ? { lastDeath: DIED } : {}); await r.settle();
    const requests = r.rows("requested");
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.offeredForms!.includes(DIG), false);
    assert.equal(requests[1]!.offeredForms!.includes(DIG), true, "ground came back: the dig is offered again");
    assert.equal(requests[1]!.noGround, undefined);
    assert.deepEqual(requests[1]!.caution, requests[0]!.caution, "same draw");
    assert.equal(r.state.reads.some((read) => read.min.x === 0 - 7), true, "the first read is centred on the bot");
    assert.equal(r.state.reads.some((read) => read.min.x === 3 - 7), true, "the second read is centred on the bot's fresh position");
  });
});

scene("a waiting choice (a7) on water: the menu has no dig and still carries chosen and its carry-on label", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    const work = ordinary(r);
    work.situation = { info: { kind: "bedtime", cause: "bedtime", raisedAt: 0 }, order: null, told: false };
    work.planned = { kind: "step", step: { skill: "sleep" }, thought: "" };
    r.tiers.action.reply({ done: "carry on" });
    await r.raise("night"); await r.settle();
    const input = r.asked()[0]!.situation!;
    assert.equal(input.chosen, "sleep");
    assert.equal(formsOf(r.asked()[0]!).includes(DIG), false);
    assert.ok(input.view.options[0]!.label.startsWith("carry on with the step chosen just before: sleep"));
  });
});

scene("a read that fails keeps the dig; one that never settles keeps it at 5000 ms; a late rejection is unhandled nowhere", async (clock) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await withRig(clock, { home: 400 }, async (r) => {
      r.state.blocksIn = async () => { throw new Error("read failed"); };
      r.tiers.action.reply({ done: "carry on" });
      await r.raise("night"); await r.settle();
      assert.equal(r.rows("requested")[0]!.offeredForms!.includes(DIG), true, "unknown is not no ground");
    });
    await withRig(clock, { home: 400 }, async (r) => {
      let reject!: (error: Error) => void;
      r.state.blocksIn = () => new Promise<BlockArea>((_resolve, fail) => { reject = fail; });
      r.tiers.action.reply({ done: "carry on" });
      await r.raise("night");
      await clock.advance(4_999); await flush();
      assert.equal(r.rows("requested").length, 0, "still reading at 4999 ms");
      await clock.advance(1); await flush();
      assert.equal(r.rows("requested")[0]?.offeredForms?.includes(DIG), true, "unknown at 5000 ms: asked, the dig stays");
      await r.settle();
      reject(new Error("late")); await flush(); await flush();
    });
  } finally { process.off("unhandledRejection", onUnhandled); }
  assert.deepEqual(unhandled, []);
});

for (const ending of ["stop", "death", "dawn"] as const) scene(`${ending} while the read hangs: no request, ended once, nothing left on the clock`, async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    r.state.blocksIn = () => new Promise<BlockArea>(() => {});
    await r.raise("night");
    assert.equal(r.rows("requested").length, 0);
    if (ending === "stop") r.decisions.stopFor(null);
    else {
      r.runtime.snapshot = ending === "death" ? { ...r.runtime.snapshot, health: 0 } : { ...r.runtime.snapshot, clock: { timeOfDay: 23_459, phase: "day", minutesUntilChange: 10, sleeping: false } };
      r.decisions.observe(r.runtime.snapshot);
    }
    await flush();
    await clock.advance(6_000); await flush();
    assert.equal(r.rows("requested").length, 0);
    assert.equal(r.inputs.length, 0);
    assert.equal(r.rows("ended").length, 1);
    assert.equal(clock.pendingGlobalTimers(), 0, "the 5000 ms bound's timer is released with the abort");
  });
});

scene("laterInput with the run signal aborted settles at once", async (clock) => {
  await withRig(clock, { home: 400 }, async (r) => {
    const work = ordinary(r);
    work.situation = { info: { kind: "night", cause: "night", raisedAt: 0 }, order: null, told: false };
    r.state.blocksIn = () => new Promise<BlockArea>(() => {});
    r.runtime.snapshot = { ...r.runtime.snapshot, clock: NIGHT };
    await r.decisions.watch.observe(r.runtime.snapshot);
    const controller = new AbortController();
    (r.agent as unknown as { runSignal: AbortSignal }).runSignal = controller.signal;
    const later = r.decisions.laterInput(work, r.runtime.snapshot);
    controller.abort();
    const input = await clock.settle(later, 100);
    assert.equal(input!.view.options.some(({ form }) => form === DIG), true, "an aborted read is unknown, not no ground: the dig stays");
    await clock.advance(6_000);
    assert.equal(clock.pendingGlobalTimers(), 0, "no 5000 ms timer is left after the abort (T6)");
  });
});

scene("searchShelter equals the flow: a water world fails dig_shelter with the same text the menu carries", async (clock) => {
  await withRig(clock, {}, async (r) => {
    const search = await searchShelter(r.runtime, r.runtime.snapshot, []);
    assert.equal(search.spots.length, 0);
    const flow = (signal: AbortSignal) => digShelterFlow({ runtime: r.runtime, body: new Body(r.runtime, () => undefined, INSTANT_TYPING), signal, areas: [], dayCame: async () => true, timings: { landingMs: 60, landingPollMs: 5, waitSliceMs: 5 } }, { minutes: 1 });
    const result = await flow(new AbortController().signal);
    const detail = result.status === "failed" ? result.detail : result.status;
    assert.ok(detail.startsWith(describeNoSpot(search)), `${result.status}: ${detail}`);
    // The next action: on ground the same flow gets past its search and acts (a walk or a dig), never "no ground".
    r.state.water = false;
    assert.ok((await searchShelter(r.runtime, r.runtime.snapshot, [])).spots.length > 0);
    const submitted = r.runtime.submitted.length, controller = new AbortController();
    const dry = flow(controller.signal);
    await reaches(clock, () => r.runtime.submitted.length > submitted);
    controller.abort();
    const ended = await clock.settle(dry, 20_000);
    assert.equal(ended.status === "failed" && ended.detail.startsWith(NO_GROUND), false, "dig_shelter on ground does not fail with no ground");
  });
});
