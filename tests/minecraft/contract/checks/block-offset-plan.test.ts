/** Hypothetical coordinates are math inputs, never fake item collision answers. */
import assert from "node:assert/strict";
import test from "node:test";
import minecraftData from "minecraft-data";
import { horizontalOffset } from "../../../../src/world/block-offset.ts";
import { createFakeBot, createFakeClock, listenersAddedSince } from "../../../../src/test-support/fake-bot/index.ts";
import { ZERO_ARENA, arenaFrame } from "../../arena/frame.ts";
import { fakeContractSubject } from "../subject.ts";
import { candidateFixture, missingContactEvidence, measureCell, measureBlock, blockVerdict, collectCandidates, completedCensusNote } from "./block-offset.ts";
import { tableFromVerdicts } from "../block-offset-table.ts";
import { candidates, measurementCells, firstRows, faceRay, classifyContact, verdict, validMaximum, matchesMeasuredTable, type FaceReading, type ContactOutcome, type OffsetVerdict } from "./block-offset-plan.ts";

const registry = minecraftData("1.21.4"), bamboo = candidates(registry).find(b => b.name === "bamboo")!;
const origins = [[0, 0, 0], [0, 0, 512], [0, 0, 1536], [-24, 0, 20]] as const;
function hypotheticalFaces(max: number, origin: readonly [number, number, number] = origins[0]): FaceReading[] {
  return measurementCells(origin).flatMap(cell => ([0, 2] as const).flatMap(axis => (["min", "max"] as const).map(edge => {
    const raw = horizontalOffset(cell[0], cell[2], max), base = horizontalOffset(0, 0, max);
    return { cell, shape: bamboo.shape, axis, edge, face: cell[axis] + bamboo.shape[axis + (edge === "max" ? 3 : 0)]! + (axis === 0 ? raw.x - base.x : raw.z - base.z), unchanged: true };
  })));
}
const note = (faces: FaceReading[]) => ({ protocol: "server-item-contact-v1", version: "1.21.4", blocks: { bamboo: { verdict: verdict(faces) } } });

test("item absence cannot conceal a failed cleanup or transport", () => {
  const missing = Object.assign(new Error("contact item absent at snapshot 1"), { contactEvidence: { ray: "partial raw evidence" } });
  assert.equal(missingContactEvidence(missing), missing.contactEvidence);
  for (const error of [new Error("reply missing"), new Error("server stalled"), Object.assign(new Error(missing.message), { contactCleanupError: new Error("reply missing") })])
    assert.throws(() => missingContactEvidence(error), actual => actual === error);
});

test("acknowledged changed placement does not stop the census; state replies use server age", async () => {
  // Existing shared fake world/blockIs and self-entity barrier only; callback has no collision answer.
  for (const rate of [20, 10]) {
    const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate }, lagMs: 450 });
    using _timers = h.clock.install();
    const subject = fakeContractSubject(h, arenaFrame(ZERO_ARENA)), cell = [4, -59, -1] as const;
    const before = h.clock.now(), base = listenersAddedSince(h.bot), reached: string[] = [];
    const work = (async () => {
      const lost = await candidateFixture(subject, bamboo, cell, async () => { reached.push("lost"); return "acquired"; });
      assert.equal(lost.before, false); assert.deepEqual(lost.cell, cell);
      h.world.setCell(subject.world(cell), "stone");
      const stone = { name: "stone", stateId: registry.blocksByName.stone!.defaultState, shape: [0, 0, 0, 1, 1, 1] };
      const next = await candidateFixture(subject, stone, cell, async () => { reached.push("next"); return "acquired"; });
      assert.equal(next.before, true); assert.equal(next.value, "acquired");
      assert.deepEqual(reached, ["next"]);
      assert.ok(h.clock.now() > before);
    })();
    await work;
    assert.equal(base("messagestr"), 0);
    h.server.stop();
    const stoppedAt = h.server.gameTime, observedAge = h.bot.time.age;
    const failure = candidateFixture(subject, bamboo, cell, async () => "unused");
    await assert.rejects(failure, /stalled|missing/);
    await subject.wait(18000);
    assert.equal(h.server.gameTime, stoppedAt); assert.equal(h.bot.time.age, observedAge);
    assert.equal(base("messagestr"), 0);
    h.server.resume();
    await candidateFixture(subject, bamboo, cell, async () => "unused");
    assert.equal(base("messagestr"), 0);
  }
  const delayed = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: 10 } });
  using _timers = delayed.clock.install();
  const subject = fakeContractSubject(delayed, arenaFrame(ZERO_ARENA)), since = delayed.server.gameTime;
  const cell = [4, -59, -1] as const, answer = delayed.server.answer, blockIs = subject.blockIs;
  let delayedReply = false;
  // Latency injection only: the existing full-properties query still supplies its own world-state answer.
  subject.blockIs = (...args) => {
    if (!delayedReply) delayed.server.answer = run => {
      delayedReply = true; delayed.server.answer = answer;
      delayed.clock.after(3100, () => answer(run));
    };
    return blockIs(...args);
  };
  delayed.world.setCell(subject.world(cell), "stone");
  try {
    const stone = { name: "stone", stateId: registry.blocksByName.stone!.defaultState, shape: [0, 0, 0, 1, 1, 1] };
    const measured = await candidateFixture(subject, stone, cell, async () => "after delayed state");
    assert.equal(measured.before, true); assert.equal(measured.value, "after delayed state");
  } finally { delayed.server.answer = answer; subject.blockIs = blockIs; }
  assert.ok(delayed.server.gameTime - since >= 31);
});

test("default-state census and complete first-row coverage survive four absolute origins", () => {
  assert.equal(candidates(registry).length, 33);
  for (const name of ["bamboo", "pointed_dripstone", "ladder"]) assert.ok(candidates(registry).some(b => b.name === name));
  assert.ok(!candidates(registry).some(b => b.name === "stone"));
  for (const origin of origins) for (const cell of measurementCells(origin)) {
    const rows = firstRows(bamboo, cell, 0.25), sorted = [...rows].sort((a, b) => a - b);
    const z = cell[2] + 0.25, shift = horizontalOffset(cell[0], cell[2], 0.25).z + 0.25;
    assert.equal(rows[0], z + shift / 2);
    assert.equal(sorted[0], z); assert.equal(sorted.at(-1), z + shift);
    assert.ok(sorted.slice(1).every((v, i) => v - sorted[i]! <= 0.25));
    const ray = faceRay(bamboo, cell, 0, "min", rows[0]!);
    assert.equal(ray.start[1], cell[1] + 0.5);
    assert.ok(ray.start[0] < cell[0] + 0.15625 - 0.125);
    assert.ok(ray.velocity[0] > ray.far - ray.start[0] + 0.125);
  }
});

test("missing and rejected placement transport preserve absolute evidence and permit the next query", async () => {
  for (const rate of [20, 10]) for (const failure of ["missing", "reject"] as const) {
    const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate } });
    using _timers = h.clock.install();
    const subject = fakeContractSubject(h, arenaFrame({ x: 1024, z: 1536 })), cell = [1028, -59, 1535] as const;
    const added = listenersAddedSince(h.bot), send = h.bot.chat, since = h.server.gameTime;
    h.bot.chat = () => { if (failure === "reject") throw new Error("transport rejected"); };
    try {
      await assert.rejects(candidateFixture(subject, bamboo, cell, async () => "unused"), error => {
        assert.ok(error instanceof Error);
        assert.match(error.message, failure === "reject" ? /transport rejected/ : /reply missing/);
        const evidence = (error as Error & { contactEvidence: { cell: unknown } }).contactEvidence;
        assert.deepEqual(evidence.cell, cell);
        assert.ok("contactCleanupError" in error);
        return true;
      });
    } finally { h.bot.chat = send; }
    if (failure === "missing") assert.ok(h.server.gameTime - since >= 40);
    await subject.wait(18000);
    assert.equal(added("messagestr"), 0);
    const next = await candidateFixture(subject, bamboo, cell, async () => "unused");
    assert.equal(next.before, false);
    assert.equal(added("messagestr"), 0);
  }
});

test("equivalent face maxima have one measured representative; unsampled values need no list", () => {
  for (const origin of origins) for (const max of [0.25, 0.24999999999999997, 0.12, 0.120001, 0.123456789]) {
    const result = verdict(hypotheticalFaces(max, origin));
    assert.ok(typeof result === "object", JSON.stringify(result));
    assert.ok(Math.abs(result.xz - max) <= 1e-7); assert.ok(result.uncertainty <= 1e-7);
    assert.ok(result.interval[0] <= result.xz && result.xz <= result.interval[1]);
  }
  assert.equal(verdict(hypotheticalFaces(0)), "none");
  const faces = hypotheticalFaces(0.12);
  assert.equal(verdict(faces.slice(0, 4)), "unmeasured");
  assert.equal(verdict(faces.map(f => ({ ...f, unchanged: false }))), "unmeasured");
  assert.equal(verdict([...faces, { ...faces[0]!, face: faces[0]!.face + 0.01 }]), "unfit");
  const union = faces.map(f => f.edge === "min" ? { ...f, face: f.cell[f.axis] + f.shape[f.axis]! } : f);
  assert.equal(verdict(union), "unfit", "a union of vanilla and shifted supports is not a translated box");
});

test("independent equivalent censuses match the generated scalar without rounding", () => {
  const notes = origins.map(origin => note(hypotheticalFaces(0.12, origin))), first = notes[0]!.blocks.bamboo.verdict;
  assert.ok(typeof first === "object");
  const table = tableFromVerdicts(notes[0]!);
  assert.equal(table["1.21.4"]!.bamboo, first.xz);
  for (const census of notes) assert.ok(matchesMeasuredTable(census, table));
  // Equivalent representatives can differ by one subtraction's rounding; no decimal snapping is allowed.
  for (const xz of [0.12, 0.1200000000000001, 0.11999999999999922]) {
    const census = { ...notes[0]!, blocks: { bamboo: { verdict: { ...first, xz, uncertainty: 1e-7 } } } };
    assert.ok(matchesMeasuredTable(census, table));
  }
  for (const change of [{ ...notes[0]!, version: "" }, { ...notes[0]!, protocol: "legacy" }, { ...notes[0]!, version: "other" },
    ...(["none", "unmeasured", "unfit"] as const).map(v => ({ ...notes[0]!, blocks: { bamboo: { verdict: v } } }))])
    assert.ok(!matchesMeasuredTable(change, table));
  assert.ok(!matchesMeasuredTable(notes[0]!, { "1.21.4": {} }));
  assert.ok(!matchesMeasuredTable(notes[0]!, { "1.21.4": { ...table["1.21.4"], extra: 0.12 } }));
});

test("closed feasible intersection and representative boundaries are independent", () => {
  const shipped = 0.125, t = 1e-7, table = { "1.21.4": { bamboo: shipped } };
  const make = (xz: number, interval: readonly [number, number], uncertainty = t) => ({ protocol: "server-item-contact-v1", version: "1.21.4", blocks: { bamboo: { verdict: { xz, interval, uncertainty } } } });
  assert.ok(matchesMeasuredTable(make(shipped + 2 * t, [shipped + t, shipped + 2 * t]), table));
  assert.ok(!matchesMeasuredTable(make(shipped + 2 * t + 1e-12, [shipped + t, shipped + 2 * t + 1e-12]), table));
  assert.ok(!matchesMeasuredTable(make(shipped, [shipped + t + 1e-12, shipped + t + 2e-12]), table));
  assert.ok(!matchesMeasuredTable(make(shipped + 1.5 * t, [shipped + 1.1 * t, shipped + 1.5 * t]), table));
  assert.ok(!matchesMeasuredTable(make(shipped - 1.5 * t, [shipped - 1.5 * t, shipped - 1.1 * t]), table));
  for (const bad of [0, -0.1, 0.25000000001]) assert.ok(!matchesMeasuredTable(make(bad, [bad, bad]), { "1.21.4": { bamboo: bad } }));
  assert.ok(!matchesMeasuredTable(make(shipped, [shipped, shipped], t + 1e-12), table));
});

test("classifier separates precise contact, passage, unresolved, absent and changed state", () => {
  for (const axis of [0, 2] as const) for (const edge of ["min", "max"] as const) {
    const ray = faceRay(bamboo, [4, -59, -1], axis, edge, 4.75), sign = edge === "min" ? 1 : -1;
    const literalFace = axis === 0 ? (edge === "min" ? 4.15625 : 4.34375) : (edge === "min" ? -0.84375 : -0.65625);
    assert.equal(ray.face, literalFace);
    assert.deepEqual(ray.range, [literalFace, literalFace + 0.5]);
    assert.equal(ray.start[axis], axis === 0 ? (edge === "min" ? 3.15625 : 5.84375) : (edge === "min" ? -1.84375 : 0.84375));
    const position = [...ray.start] as [number, number, number]; position[axis] = ray.face - sign * 0.125;
    const contact = { start: { position: [...ray.start], exists: true }, first: { position, exists: true }, second: { position: [...position], exists: true } };
    const hit = classifyContact(ray, contact, 0.25, true);
    assert.equal(hit.kind, "hit"); if (hit.kind === "hit") assert.equal(hit.face, ray.face);
    for (const extra of [1e-7, 1e-7 + 1e-12]) {
      const range = (edge === "min" ? [ray.face + extra, ray.face + 0.5] : [ray.face - 0.5, ray.face - extra]) as [number, number];
      assert.equal(classifyContact({ ...ray, range }, contact, 0.25, true).kind, extra === 1e-7 ? "hit" : "unfit");
    }
    assert.equal(classifyContact(ray, contact, 0.25, false).kind, "unmeasured");
    assert.equal(classifyContact(ray, { ...contact, first: { ...contact.first, exists: false } }, 0.25, true).kind, "unmeasured");
    for (const offset of [0, 0.5e-7, 2e-7]) {
      const changed = structuredClone(contact); changed.second.position[1]! += offset;
      assert.equal(classifyContact(ray, changed, 0.25, true).kind, offset <= 1e-7 ? "hit" : "unmeasured");
    }
    const passed = structuredClone(contact);
    passed.first.position[axis] = passed.second.position[axis] = ray.far + sign * (0.125 + 2e-7);
    assert.equal(classifyContact(ray, passed, 0.25, true).kind, "miss");
    passed.first.position[axis] = passed.second.position[axis] = ray.far + sign * 0.125;
    assert.equal(classifyContact(ray, passed, 0.25, true).kind, "unmeasured");
    const moving = structuredClone(contact); moving.second.position[axis] += 0.01;
    assert.equal(classifyContact(ray, moving, 0.25, true).kind, "unmeasured");
  }
});

test("stable contradiction is unfit while a motionless start is unresolved", () => {
  for (const axis of [0, 2] as const) for (const edge of ["min", "max"] as const) {
    const ray = faceRay(bamboo, [4, -59, -1], axis, edge, 4.75), sign = edge === "min" ? 1 : -1;
    const at = [...ray.start] as [number, number, number]; at[axis] = ray.range[0] - 0.05 - sign * 0.125;
    const contact = { start: { position: [...ray.start], exists: true }, first: { position: at, exists: true }, second: { position: [...at], exists: true } };
    assert.equal(classifyContact(ray, contact, 0.25, true).kind, "unfit");
    contact.first.position = [...ray.start]; contact.second.position = [...ray.start];
    assert.equal(classifyContact(ray, contact, 0.25, true).kind, "unmeasured");
  }
});

test("comparison, contact and coverage limits are independently guarded", () => {
  const t = 1e-7, m = 0.125, table = { "1.21.4": { bamboo: m } };
  const make = (xz: number, interval: readonly [number, number], uncertainty = t) => ({ protocol: "server-item-contact-v1", version: "1.21.4", blocks: { bamboo: { verdict: { xz, interval, uncertainty } } } });
  assert.ok(matchesMeasuredTable(make(m - 2 * t, [m - 2 * t, m - t]), table));
  assert.ok(!matchesMeasuredTable(make(m + 2 * t + 1e-16, [m + t, m + 2 * t + 1e-16]), table));
  for (const xz of [m + t / 2, m - t / 2]) assert.ok(!validMaximum({ xz: m, interval: [xz, xz], uncertainty: t }));
  const ray = faceRay(bamboo, [4, -59, -1], 0, "min", 4.75), stop = [...ray.start] as [number, number, number]; stop[0] = ray.face - 0.125;
  const ok = () => ({ start: { position: [...ray.start], exists: true }, first: { position: [...stop], exists: true }, second: { position: [...stop], exists: true } });
  const start = ok(); start.start.position[0]! += 2 * t;
  assert.equal(classifyContact(ray, start, 0.25, true).kind, "unmeasured");
  const moving = ok(); moving.second.position[0]! += 2 * t;
  assert.equal(classifyContact(ray, moving, 0.25, true).kind, "unmeasured");
  const oneSample = ok(); oneSample.first.position[0] = ray.far + 1;
  assert.notEqual(classifyContact(ray, oneSample, 0.25, true).kind, "miss");
  const stoppedRay = { ...ray, start: [0, ray.start[1], ray.start[2]] as const };
  for (const distance of [t, t + 1e-12]) {
    const stopped = { start: { position: [...stoppedRay.start], exists: true }, first: { position: [distance, ray.start[1], ray.start[2]], exists: true }, second: { position: [distance, ray.start[1], ray.start[2]], exists: true } };
    assert.equal(classifyContact(stoppedRay, stopped, 0.25, true).kind, distance === t ? "unmeasured" : "unfit");
  }
  assert.equal(verdict(hypotheticalFaces(0.12).slice(1)), "unmeasured");
  const faces = hypotheticalFaces(0.12), cells = measurementCells(origins[0]);
  const key = JSON.stringify(horizontalOffset(cells[1]![0], cells[1]![2], 0.25));
  const duplicate = Array.from({ length: 1024 }, (_, i) => i + 20).find(x => JSON.stringify(horizontalOffset(x, cells[1]![2], 0.25)) === key)!;
  assert.ok(duplicate !== undefined);
  const twoSeeds = [...faces];
  const second = faces.filter(f => f.cell[0] === cells[1]![0] && f.cell[2] === cells[1]![2]);
  twoSeeds.splice(8, 4, ...second.map(f => ({ ...f, cell: [duplicate, f.cell[1], f.cell[2]] as const, face: f.face + (f.axis === 0 ? duplicate - f.cell[0] : 0) })));
  assert.equal(verdict(twoSeeds), "unmeasured");
  const flat = hypotheticalFaces(0); flat[0] = { ...flat[0]!, face: flat[0]!.face + 2 * t };
  assert.notEqual(verdict(flat), "none");
  for (const width of [0, -0.25, Infinity, NaN]) assert.throws(() => firstRows(bamboo, cells[0]!, width), /width/);
});

test("placement loss emits unmeasured outcomes and the census visits its successor", async () => {
  for (const rate of [20, 10]) {
    const h = createFakeBot({ clock: createFakeClock({ mode: "mocked" }), server: { ticksPerSecond: rate } });
    using _timers = h.clock.install();
    const subject = fakeContractSubject(h, arenaFrame(ZERO_ARENA)), seen: string[] = [], blocks: Record<string, Awaited<ReturnType<typeof measureBlock>>> = {};
    await collectCandidates(blocks, candidates(registry).slice(0, 2), async block => {
      seen.push(block.name); return measureBlock(subject, block, measurementCells(origins[0]), 0.25);
    });
    assert.equal(seen.length, 2);
    for (const part of Object.values(blocks)) {
      assert.equal(part.verdict, "unmeasured"); assert.equal(part.fixtures.length, 3);
      assert.equal(part.reasons.length, 3); assert.equal(part.readings.length, 0);
    }
  }
});

test("cell search and completed census preserve contradictions until every candidate is visited", async () => {
  // Pure algorithm inputs, not item collision answers supplied by a fake bot.
  const hit = { kind: "hit", face: 4.25 } as const, miss = { kind: "miss" } as const;
  const unknown = { kind: "unmeasured", reason: "state lost" } as const, bad = { kind: "unfit", reason: "impossible face" } as const;
  for (const [outcomes, expected] of [
    [[miss], "unfit: complete stable first-contact coverage missed"], [[hit, miss], "unfit: opposite face missed"],
    [[hit, hit, miss], "unfit: transverse face missed"], [[hit, hit, hit, miss], "unfit: transverse face missed"],
    [[unknown], "state lost"], [[hit, unknown], "state lost"], [[hit, hit, unknown], "state lost"],
    [[bad], "unfit: impossible face"], [[hit, bad], "unfit: impossible face"], [[hit, hit, bad], "unfit: impossible face"],
  ] as const) {
    let index = 0;
    const reason = await measureCell(bamboo, [4, -59, -1], 0.25, [], async () => outcomes[Math.min(index++, outcomes.length - 1)]!);
    assert.equal(reason, expected);
    if (outcomes[0] === miss) assert.equal(index, firstRows(bamboo, [4, -59, -1], 0.25).length);
  }
  const faces: FaceReading[] = [];
  assert.equal(await measureCell(bamboo, [4, -59, -1], 0.25, faces, async ray => {
    if (ray.axis === 2) assert.equal(ray.start[0], 4.25);
    return { kind: "hit", face: ray.face } as ContactOutcome;
  }), undefined);
  assert.equal(faces.length, 4);
  assert.equal(blockVerdict(["placement changed", "unfit: contradiction"], []), "unfit");
  assert.equal(blockVerdict(["placement changed"], []), "unmeasured");
  assert.equal(blockVerdict([], hypotheticalFaces(0)), "none");
  const blocks: Record<string, { verdict: OffsetVerdict }> = {}, seen: string[] = [];
  await collectCandidates(blocks, candidates(registry).slice(0, 3), async block => {
    seen.push(block.name); return { verdict: seen.length === 1 ? "unfit" as const : "none" as const };
  });
  assert.equal(seen.length, 3);
  const census = { protocol: "server-item-contact-v1", version: "1.21.4", blocks };
  assert.throws(() => completedCensusNote(census, { "1.21.4": {} }), /^AssertionError.*unfit collision evidence/);
  for (const part of Object.values(blocks)) part.verdict = "none";
  assert.match(completedCensusNote(census, { "1.21.4": {} }), /^MEASURED /);
  assert.throws(() => completedCensusNote(census, { "1.21.4": { extra: 0.12 } }), /differing/);
});
