import assert from "node:assert/strict";
import test from "node:test";
import { tableFromResults, tableFromVerdicts, validateFixtures, validateContact, validateControl, validateControlIdentities, validateCandidateNames, validateAcquiredFaces, validateFaceVerdict, validateBlockPart, validateCensusAgreement, censusSchema } from "./block-offset-table.ts";
import { candidates, verdict, type FaceReading } from "./checks/block-offset-plan.ts";
import minecraftData from "minecraft-data";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Synthetic legacy envelope: these assigned values were never a game measurement.
const syntheticLegacy = { kind: "block-offset", version: "1.21.4", blocks: { bamboo: { verdict: { xz: 0.25 }, readings: [] } } };
const envelope = (note: unknown) => ({ goal: { detail: `MEASURED ${JSON.stringify(note)}` } });

// Actual complete raw ray/control, not assigned collision answers.
// Source .tmp/b-record20/runs/2026-12-05T16-02-05-050Z-t00105-s65-block-offset/results.json
// SHA256 e7ba3bf271b7c227c626bee195ae93a190bafdb0f1807608982dbefee01967ed
const recordedContact = {
  "ray": {"cell":[-5,-59,513],"shape":[0.15625,0,0.15625,0.34375,1,0.34375],"axis":0,"edge":"min","start":[-5.84375,-58.5,513.3333333333334],"velocity":[3.6875,0,0],"face":-4.84375,"far":-4.15625,"range":[-4.84375,-4.34375]},
  "sent": ["summon minecraft:item -5.84375 -58.5 513.3333333333334 {Item:{id:\"minecraft:stone\",count:1},Tags:[\"offset_0_512_ActorL1000_45\"],NoGravity:1b,PickupDelay:32767s,Motion:[0d,0d,0d]}","data modify storage mine_ai:offset offset_0_512_ActorL1000_45.s0.pos set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1] Pos","data modify storage mine_ai:offset offset_0_512_ActorL1000_45.s0.motion set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1] Motion","execute store result storage mine_ai:offset offset_0_512_ActorL1000_45.s0.time int 1 run time query gametime","tellraw @s {\"text\":\"offset-contact offset_0_512_ActorL1000_45 0 \",\"extra\":[{\"nbt\":\"offset_0_512_ActorL1000_45.s0.pos\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_45.s0.motion\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_45.s0.time\",\"storage\":\"mine_ai:offset\"}]}","data merge entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1] {Motion:[3.6875d,0d,0d]}","data modify storage mine_ai:offset offset_0_512_ActorL1000_45.s1.pos set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1] Pos","data modify storage mine_ai:offset offset_0_512_ActorL1000_45.s1.motion set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1] Motion","execute store result storage mine_ai:offset offset_0_512_ActorL1000_45.s1.time int 1 run time query gametime","tellraw @s {\"text\":\"offset-contact offset_0_512_ActorL1000_45 1 \",\"extra\":[{\"nbt\":\"offset_0_512_ActorL1000_45.s1.pos\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_45.s1.motion\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_45.s1.time\",\"storage\":\"mine_ai:offset\"}]}","data modify storage mine_ai:offset offset_0_512_ActorL1000_45.s2.pos set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1] Pos","data modify storage mine_ai:offset offset_0_512_ActorL1000_45.s2.motion set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1] Motion","execute store result storage mine_ai:offset offset_0_512_ActorL1000_45.s2.time int 1 run time query gametime","tellraw @s {\"text\":\"offset-contact offset_0_512_ActorL1000_45 2 \",\"extra\":[{\"nbt\":\"offset_0_512_ActorL1000_45.s2.pos\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_45.s2.motion\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_45.s2.time\",\"storage\":\"mine_ai:offset\"}]}","kill @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1]","data remove storage mine_ai:offset offset_0_512_ActorL1000_45"],
  "queries": [{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1]"],"answer":[{"present":true,"raw":1}]},{"commands":["run data get storage mine_ai:offset offset_0_512_ActorL1000_45.s0.pos","run data get storage mine_ai:offset offset_0_512_ActorL1000_45.s0.motion"],"answer":[{"present":true,"raw":3},{"present":true,"raw":3}]},{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1]"],"answer":[{"present":true,"raw":1}]},{"commands":["run data get storage mine_ai:offset offset_0_512_ActorL1000_45.s1.pos","run data get storage mine_ai:offset offset_0_512_ActorL1000_45.s1.motion"],"answer":[{"present":true,"raw":3},{"present":true,"raw":3}]},{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1]"],"answer":[{"present":true,"raw":1}]},{"commands":["run data get storage mine_ai:offset offset_0_512_ActorL1000_45.s2.pos","run data get storage mine_ai:offset offset_0_512_ActorL1000_45.s2.motion"],"answer":[{"present":true,"raw":3},{"present":true,"raw":3}]},{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_45,limit=1]","run data get storage mine_ai:offset offset_0_512_ActorL1000_45"],"answer":[{"present":false,"raw":0},{"present":false,"raw":0}]}],
  "cleanup": {"confirmed":true,"answer":[{"present":false,"raw":0},{"present":false,"raw":0}]},
  "snapshots": [{"sample":0,"raw":"[-5.84375d,-58.5d,513.3333333333334d]|[0.0d,0.0d,0.0d]|3606"},{"sample":1,"raw":"[-4.46875d,-58.5d,513.3333333333334d]|[0.0d,0.0d,0.0d]|3641"},{"sample":2,"raw":"[-4.46875d,-58.5d,513.3333333333334d]|[0.0d,0.0d,0.0d]|3680"}],
  "tag": "offset_0_512_ActorL1000_45",
  "since": 3605,
  "start": {"position":[-5.84375,-58.5,513.3333333333334],"motion":[0,0,0],"time":3606,"raw":"[-5.84375d,-58.5d,513.3333333333334d]|[0.0d,0.0d,0.0d]|3606","exists":true,"presence":[{"present":true,"raw":1}],"status":[{"present":true,"raw":3},{"present":true,"raw":3}]},
  "motionBefore": 3607,
  "motionAfter": 3608,
  "first": {"position":[-4.46875,-58.5,513.3333333333334],"motion":[0,0,0],"time":3641,"raw":"[-4.46875d,-58.5d,513.3333333333334d]|[0.0d,0.0d,0.0d]|3641","exists":true,"presence":[{"present":true,"raw":1}],"status":[{"present":true,"raw":3},{"present":true,"raw":3}]},
  "second": {"position":[-4.46875,-58.5,513.3333333333334],"motion":[0,0,0],"time":3680,"raw":"[-4.46875d,-58.5d,513.3333333333334d]|[0.0d,0.0d,0.0d]|3680","exists":true,"presence":[{"present":true,"raw":1}],"status":[{"present":true,"raw":3},{"present":true,"raw":3}]},
};

const recordedControl = {
  "block": "stone",
  "pedestal": true,
  "physicsEnabled": true,
  "cell": [4,-59,516],
  "before": true,
  "after": true,
  "fixtureCommands": ["setblock 4 -60 516 dirt","setblock 4 -59 516 stone"],
  "ray": {"start":[3,-58.5,516.5],"velocity":[3,0,0],"axis":0,"face":4},
  "sent": ["summon minecraft:item 3.0 -58.5 516.5 {Item:{id:\"minecraft:stone\",count:1},Tags:[\"offset_0_512_ActorL1000_1\"],NoGravity:1b,PickupDelay:32767s,Motion:[0d,0d,0d]}","data modify storage mine_ai:offset offset_0_512_ActorL1000_1.s0.pos set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1] Pos","data modify storage mine_ai:offset offset_0_512_ActorL1000_1.s0.motion set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1] Motion","execute store result storage mine_ai:offset offset_0_512_ActorL1000_1.s0.time int 1 run time query gametime","tellraw @s {\"text\":\"offset-contact offset_0_512_ActorL1000_1 0 \",\"extra\":[{\"nbt\":\"offset_0_512_ActorL1000_1.s0.pos\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_1.s0.motion\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_1.s0.time\",\"storage\":\"mine_ai:offset\"}]}","data merge entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1] {Motion:[3d,0d,0d]}","data modify storage mine_ai:offset offset_0_512_ActorL1000_1.s1.pos set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1] Pos","data modify storage mine_ai:offset offset_0_512_ActorL1000_1.s1.motion set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1] Motion","execute store result storage mine_ai:offset offset_0_512_ActorL1000_1.s1.time int 1 run time query gametime","tellraw @s {\"text\":\"offset-contact offset_0_512_ActorL1000_1 1 \",\"extra\":[{\"nbt\":\"offset_0_512_ActorL1000_1.s1.pos\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_1.s1.motion\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_1.s1.time\",\"storage\":\"mine_ai:offset\"}]}","data modify storage mine_ai:offset offset_0_512_ActorL1000_1.s2.pos set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1] Pos","data modify storage mine_ai:offset offset_0_512_ActorL1000_1.s2.motion set from entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1] Motion","execute store result storage mine_ai:offset offset_0_512_ActorL1000_1.s2.time int 1 run time query gametime","tellraw @s {\"text\":\"offset-contact offset_0_512_ActorL1000_1 2 \",\"extra\":[{\"nbt\":\"offset_0_512_ActorL1000_1.s2.pos\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_1.s2.motion\",\"storage\":\"mine_ai:offset\"},{\"text\":\"|\"},{\"nbt\":\"offset_0_512_ActorL1000_1.s2.time\",\"storage\":\"mine_ai:offset\"}]}","kill @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1]","data remove storage mine_ai:offset offset_0_512_ActorL1000_1"],
  "queries": [{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1]"],"answer":[{"present":true,"raw":1}]},{"commands":["run data get storage mine_ai:offset offset_0_512_ActorL1000_1.s0.pos","run data get storage mine_ai:offset offset_0_512_ActorL1000_1.s0.motion"],"answer":[{"present":true,"raw":3},{"present":true,"raw":3}]},{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1]"],"answer":[{"present":true,"raw":1}]},{"commands":["run data get storage mine_ai:offset offset_0_512_ActorL1000_1.s1.pos","run data get storage mine_ai:offset offset_0_512_ActorL1000_1.s1.motion"],"answer":[{"present":true,"raw":3},{"present":true,"raw":3}]},{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1]"],"answer":[{"present":true,"raw":1}]},{"commands":["run data get storage mine_ai:offset offset_0_512_ActorL1000_1.s2.pos","run data get storage mine_ai:offset offset_0_512_ActorL1000_1.s2.motion"],"answer":[{"present":true,"raw":3},{"present":true,"raw":3}]},{"commands":["if entity @e[type=minecraft:item,tag=offset_0_512_ActorL1000_1,limit=1]","run data get storage mine_ai:offset offset_0_512_ActorL1000_1"],"answer":[{"present":false,"raw":0},{"present":false,"raw":0}]}],
  "cleanup": {"confirmed":true,"answer":[{"present":false,"raw":0},{"present":false,"raw":0}]},
  "snapshots": [{"sample":0,"raw":"[3.0d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|92"},{"sample":1,"raw":"[3.875d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|120"},{"sample":2,"raw":"[3.875d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|160"}],
  "tag": "offset_0_512_ActorL1000_1",
  "since": 91,
  "start": {"position":[3,-58.5,516.5],"motion":[0,0,0],"time":92,"raw":"[3.0d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|92","exists":true,"presence":[{"present":true,"raw":1}],"status":[{"present":true,"raw":3},{"present":true,"raw":3}]},
  "motionBefore": 93,
  "motionAfter": 94,
  "first": {"position":[3.875,-58.5,516.5],"motion":[0,0,0],"time":120,"raw":"[3.875d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|120","exists":true,"presence":[{"present":true,"raw":1}],"status":[{"present":true,"raw":3},{"present":true,"raw":3}]},
  "second": {"position":[3.875,-58.5,516.5],"motion":[0,0,0],"time":160,"raw":"[3.875d,-58.5d,516.5d]|[0.0d,0.0d,0.0d]|160","exists":true,"presence":[{"present":true,"raw":1}],"status":[{"present":true,"raw":3},{"present":true,"raw":3}]},
  "lifecycle": {"since":90,"until":164,"ticks":74},
};

test("recorded raw contacts and control geometry reject inconsistent evidence", () => {
  validateContact(recordedContact); validateControl(recordedControl, 0.25);
  for (const corrupt of [
    (c: any) => { c.second.position[0] += 0.001; },
    (c: any) => { c.first.raw = "[invalid]"; },
    (c: any) => { c.second.time = c.first.time; c.second.raw = c.second.raw.slice(0, c.second.raw.lastIndexOf("|") + 1) + c.first.time; },
    (c: any) => { c.cleanup.confirmed = false; },
    (c: any) => { c.cleanup.answer[0].present = true; },
    (c: any) => { c.start.presence[0].present = false; },
  ]) {
    const changed = structuredClone(recordedContact); corrupt(changed);
    assert.throws(() => validateContact(changed));
  }
  for (const corrupt of [
    (c: any) => { c.cell = [0, 0, 0]; },
    (c: any) => { c.fixtureCommands = ["x", "y"]; },
    (c: any) => { c.ray.face += 0.001; },
    (c: any) => { c.ray.velocity[1] = 1; },
    (c: any) => { c.after = false; },
  ]) {
    const changed = structuredClone(recordedControl); corrupt(changed);
    assert.throws(() => validateControl(changed, 0.25));
  }
  // Identity-only math inputs: these flags do not pretend to contain contact measurements.
  const matrix = ["stone", "air"].flatMap(block => [true, false].flatMap(pedestal => [true, false].flatMap(physicsEnabled =>
    [0, 2].flatMap(axis => [-1, 1].map(sign => ({ block, pedestal, physicsEnabled, ray: { axis, velocity: axis === 0 ? [sign, 0, 0] : [0, 0, sign] } }))))));
  validateControlIdentities(matrix);
  assert.throws(() => validateControlIdentities(matrix.slice(1)));
  assert.throws(() => validateControlIdentities([...matrix.slice(1), matrix[1]!]));
  assert.throws(() => validateControlIdentities([...matrix, matrix[0]!]));
  const expected = candidates(minecraftData("1.21.4"));
  const names = Object.fromEntries(expected.map(b => [b.name, {}]));
  validateCandidateNames(names, expected);
  for (const changed of [{ ...names, invented: {} }, Object.fromEntries(Object.entries(names).slice(1))])
    assert.throws(() => validateCandidateNames(changed, expected));
});

test("every acquired face has its recorded witness and contradictions cannot be hidden", () => {
  const block = candidates(minecraftData("1.21.4")).find(b => b.name === "bamboo")!;
  const ray = recordedContact.ray, face = { cell: ray.cell as [number, number, number], shape: ray.shape, axis: 0 as const, edge: "min" as const, face: -4.34375, unchanged: true };
  const part = { readings: [{ ray, before: true, after: true, contact: recordedContact }], faces: [face] };
  validateAcquiredFaces(block, part, 0.25);
  for (const corrupt of [
    (p: any) => { p.faces = []; }, (p: any) => { p.faces[0].face += 0.001; },
    (p: any) => { p.readings = []; }, (p: any) => { p.readings[0].after = false; },
    (p: any) => { p.readings[0].ray.face += 0.001; p.readings[0].contact.ray.face += 0.001; },
  ]) {
    const changed = structuredClone(part); corrupt(changed);
    assert.throws(() => validateAcquiredFaces(block, changed, 0.25));
  }
  const changed = structuredClone(part);
  for (const snapshot of [changed.readings[0]!.contact.first, changed.readings[0]!.contact.second]) {
    const before = snapshot.position[0]!; snapshot.position[0] = before - 0.6;
    snapshot.raw = snapshot.raw.replace(String(before), String(snapshot.position[0]));
  }
  assert.throws(() => validateAcquiredFaces(block, changed, 0.25, false), /unfit/);
  const faces = [face];
  assert.throws(() => validateFaceVerdict(faces, "none"), /assigned/);
});

test("conflicting notes are refused before schema validation", () => {
  assert.throws(() => tableFromResults([envelope(syntheticLegacy), envelope({ ...syntheticLegacy, version: "other" })]), /conflicting/);
});
test("legacy and synthetic notes cannot write the production table", () => {
  for (const result of [{}, envelope(syntheticLegacy), envelope({ ...syntheticLegacy, protocol: "server-item-contact-v1" })])
    assert.throws(() => tableFromResults(result), /no block-offset|protocol|Invalid|Unrecognized/);
});

test("actual unfit result envelope is refused", () => {
  // Exact selected fields/readings of the archived player/union rejection, no assigned maximum.
  // .tmp/block-offset-unfit/runs/2026-12-05T12-44-44-528Z-t00322-s32-block-offset/results.json
  // SHA256 2c2f4f1fc4ec3c4c09c59e06beb5eb3990c9ef3a16b09957dba03be0097a3390
  const actualExcerpt = { kind: "block-offset", version: "1.21.4", blocks: { bamboo: { verdict: "unfit", readings: [
    { cell: [-5, -59, 513], shape: [0.15625, 0, 0.15625, 0.34375, 1, 0.34375], position: [-5.1125, -58, 513.3333333333334], axis: "x", edge: "min", displacement: 0.03125, held: true, unchanged: true },
    { cell: [-5, -59, 508], shape: [0.15625, 0, 0.15625, 0.34375, 1, 0.34375], position: [-4.65, -58, 508.8625], axis: "z", edge: "max", displacement: 0.21875, held: true, unchanged: true },
  ] } } };
  assert.throws(() => tableFromResults({ goal: { detail: `all failed: ActorL1003 failed: block-offset: bamboo: collision readings fit neither hypothesis. MEASURED ${JSON.stringify(actualExcerpt)}` },
    goalText: "ALL of:\n  ActorL1003 reports successful completion" }), /protocol|unfit|Invalid|Unrecognized/);
});

test("recorded positive faces reproduce the generated maxima without assigned hypotheses", () => {
  // Full protocol/schema CLI validated the complete results file before generation; compact math regression only.
  // .tmp/b-record20/runs/2026-12-05T16-02-05-050Z-t00105-s65-block-offset/results.json
  // SHA256 e7ba3bf271b7c227c626bee195ae93a190bafdb0f1807608982dbefee01967ed
  const recorded = [
    { name: "bamboo", shape: [0.15625, 0, 0.15625, 0.34375, 1, 0.34375], faces: [
      [-4.34375, -4.15625, 513.3229166716337, 513.5104166716337],
      [-4.577083319425583, -4.389583319425583, 507.38958333432674, 507.57708333432674],
      [-4.643749997019768, -4.456249997019768, 508.38958333432674, 508.57708333432674],
    ] },
    { name: "pointed_dripstone", shape: [0.1875, 0, 0.1875, 0.5625, 0.6875, 0.5625], faces: [
      [-4.5625, -4.1875, 513.2291666716337, 513.6041666716337],
      [-4.670833319425583, -4.295833319425583, 507.29583333432674, 507.67083333432674],
      [-4.737499997019768, -4.362499997019768, 508.29583333432674, 508.67083333432674],
    ] },
  ];
  const blocks = Object.fromEntries(recorded.map(b => {
    const readings = b.faces.flatMap((values, i) => values.map((face, j): FaceReading => ({
      cell: [-5, -59, [513, 507, 508][i]!], shape: b.shape, axis: j < 2 ? 0 : 2, edge: j % 2 ? "max" : "min", face, unchanged: true,
    })));
    const value = verdict(readings);
    validateFaceVerdict(readings, value);
    if (typeof value === "object") assert.throws(() => validateFaceVerdict(readings, { ...value, xz: value.xz - 1e-8 }), /assigned/);
    return [b.name, { verdict: value }];
  }));
  assert.deepEqual(tableFromVerdicts({ protocol: "server-item-contact-v1", version: "1.21.4", blocks }),
    { "1.21.4": { bamboo: 0.25, pointed_dripstone: 0.125 } });
  const registry = minecraftData("1.21.4"), cells: [number, number, number][] = [[-5, -59, 513], [-5, -59, 507], [-5, -59, 508]];
  const fixtures = cells.map(cell => ({ cell, properties: { stage: "0", leaves: "none", age: "0" }, before: true, after: true,
    commands: [`setblock ${cell[0]} -60 ${cell[2]} dirt`, `setblock ${cell[0]} -59 ${cell[2]} bamboo[stage=0,leaves=none,age=0]`],
    barrier: [{ present: true, raw: 1 }], cleanup: [{ present: true, raw: 1 }] }));
  const block = { name: "bamboo", stateId: registry.blocksByName.bamboo!.defaultState, shape: recorded[0]!.shape };
  validateFixtures(block, { verdict: blocks.bamboo!.verdict, fixtures }, cells, "1.21.4");
  const corruptions = [
    (f: typeof fixtures) => { f[0]!.before = false; }, (f: typeof fixtures) => { f[0]!.commands[0] = f[0]!.commands[0]!.replace("dirt", "stone"); },
    (f: typeof fixtures) => { f[0]!.properties.age = "1"; }, (f: typeof fixtures) => { f[0]!.cell[0] += 1; },
    (f: typeof fixtures) => { f[0]!.cleanup[0]!.present = false; },
  ];
  for (const corrupt of corruptions) {
    const changed = structuredClone(fixtures); corrupt(changed);
    assert.throws(() => validateFixtures(block, { verdict: blocks.bamboo!.verdict, fixtures: changed }, cells, "1.21.4"));
  }
});

test("numeric projection validates exact version, positive clamp and uncertainty boundaries", () => {
  for (const version of ["", "1.21.4"]) for (const xz of [-0.1, 0, 0.12, 0.25, 0.25000000001]) {
    const note = { protocol: "server-item-contact-v1", version, blocks: { bamboo: { verdict: { xz, interval: [xz, xz] as const, uncertainty: 0 } }, ladder: { verdict: "none" as const }, cocoa: { verdict: "unmeasured" as const } } };
    if (version && xz > 0 && xz <= 0.25) assert.deepEqual(tableFromVerdicts(note), { [version]: { bamboo: xz } });
    else assert.throws(() => tableFromVerdicts(note));
  }
  assert.throws(() => tableFromVerdicts({ protocol: "server-item-contact-v1", version: "1.21.4", blocks: { bamboo: { verdict: "unfit" } } }), /unfit/);
  assert.throws(() => tableFromVerdicts({ protocol: "other", version: "1.21.4", blocks: {} }), /invalid version or protocol/);
  const project = (value: { xz: number; interval: [number, number]; uncertainty: number }) =>
    tableFromVerdicts({ protocol: "server-item-contact-v1", version: "1.21.4", blocks: { bamboo: { verdict: value } } });
  project({ xz: 0.12, interval: [0.12, 0.12], uncertainty: 1e-7 });
  for (const value of [
    { xz: 0.12, interval: [0.12, 0.12], uncertainty: 1.1e-7 }, { xz: 0.12, interval: [0.12, 0.12], uncertainty: -1e-9 },
    { xz: 1e-8, interval: [-1e-8, 3e-8], uncertainty: 2e-8 }, { xz: 0.25, interval: [0.25, 0.25000001], uncertainty: 2e-8 },
  ] satisfies Parameters<typeof project>[0][]) assert.throws(() => project(value), JSON.stringify(value));
});

/** Apply each corruption to its own copy and require the validator to refuse it for the named cause. */
function assertEachRefused<T>(valid: T, validate: (value: T) => unknown, rows: readonly (readonly [string, (copy: any) => void, RegExp?])[]) {
  validate(structuredClone(valid));
  for (const [label, corrupt, cause] of rows) {
    const copy = structuredClone(valid); corrupt(copy);
    assert.throws(() => validate(copy), (error: Error) => !cause || cause.test(error.message), label);
  }
}

test("census header schema and totals hold each side of their bounds", () => {
  // Synthetic schema input: no measurement is claimed.
  const header = { kind: "block-offset", protocol: "server-item-contact-v1", fixture: "stone-y-61/dirt-y-60/default-y-59", version: "1.21.4",
    dimensions: { width: 0.25, height: 0.25 }, uncertainty: 1e-7, started: 0, ended: 1, stationaryTicks: 1,
    cells: [[0, 0, 0], [1, 0, 0], [2, 0, 0]], controls: null, blocks: {} };
  censusSchema.parse({ ...header, dimensions: { width: 0.25, height: 0.4999999 } });
  assertEachRefused<any>(header, h => censusSchema.parse(h), [
    ["width 0", h => { h.dimensions.width = 0; }], ["height 0", h => { h.dimensions.height = 0; }], ["height .5", h => { h.dimensions.height = 0.5; }],
    ["started -1", h => { h.started = -1; }], ["started fraction", h => { h.started = 0.5; }], ["ended 0", h => { h.ended = 0; }],
    ["stationary 0", h => { h.stationaryTicks = 0; }], ["two cells", h => { h.cells.pop(); }], ["four cells", h => { h.cells.push([3, 0, 0]); }],
    ["wider uncertainty", h => { h.uncertainty = 2e-7; }], ["narrower uncertainty", h => { h.uncertainty = 5e-8; }],
    ["empty version", h => { h.version = ""; }], ["protocol", h => { h.protocol = "other"; }], ["fixture", h => { h.fixture = "other"; }],
  ]);
  const totals = { note: { started: 10, ended: 30, stationaryTicks: 20, dimensions: { width: 0.25, height: 0.25 } }, qualified: { dimensions: { width: 0.25, height: 0.25 } } };
  assertEachRefused<typeof totals>(totals, t => validateCensusAgreement(t.note, t.qualified), [
    ["one tick short", t => { t.note.stationaryTicks = 19; }, /span/], ["one tick long", t => { t.note.stationaryTicks = 21; }, /span/],
    ["other width", t => { t.qualified.dimensions.width = 0.26; }, /qualified item/], ["other height", t => { t.qualified.dimensions.height = 0.26; }, /qualified item/],
  ]);
});

test("a recorded block part is accepted whole and refused on each altered claim", () => {
  // Verbatim bamboo part, census cells and item width; the fixture names its source results file and SHA256.
  const recorded = JSON.parse(gunzipSync(readFileSync(new URL("./block-offset-bamboo.recorded.json.gz", import.meta.url))).toString());
  const block = candidates(minecraftData("1.21.4")).find(b => b.name === "bamboo")!;
  const input = { part: recorded.part, cells: recorded.cells };
  const validate = (v: typeof input) => validateBlockPart(block, v.part, v.cells, recorded.version, recorded.width);
  const otherMaximum = { xz: 0.125, interval: [0.125, 0.125], uncertainty: 0 };
  assertEachRefused<any>(input, validate, [
    ["state", v => { v.part.stateId += 1; }, /state differs/], ["fractional state", v => { v.part.stateId += 0.5; }],
    ["shape", v => { v.part.shape[0] += 0.001; }], ["short shape", v => { v.part.shape.pop(); }], ["long shape", v => { v.part.shape.push(0); }],
    ["unfit", v => { v.part.verdict = "unfit"; }, /unfit; refusing/], ["reason beside a maximum", v => { v.part.reasons = ["x"]; }, /carries a reason/],
    ["thirteen faces", v => { v.part.faces.push(v.part.faces[0]); }, /face count/],
    ["assigned maximum", v => { v.part.verdict = otherMaximum; }, /assigned maximum/],
    ["face outside cells", v => {
      const [x, y, z] = [v.cells[2][0] + 1, v.cells[2][1], v.cells[2][2]];
      v.cells[2] = [x, y, z]; const f = v.part.fixtures[2]; f.cell = [x, y, z];
      f.commands = f.commands.map((c: string) => c.replace(/^setblock \S+ /, `setblock ${x} `));
    }, /outside the census cells/],
    ["two fixtures", v => { v.part.fixtures.pop(); }], ["four fixtures", v => { v.part.fixtures.push(v.part.fixtures[0]); }],
    ["one command", v => { v.part.fixtures[0].commands.pop(); }], ["three commands", v => { v.part.fixtures[0].commands.push("x"); }],
    ["no barrier", v => { v.part.fixtures[0].barrier = []; }], ["two barriers", v => { v.part.fixtures[0].barrier.push({ present: true, raw: 1 }); }],
    ["no cleanup", v => { v.part.fixtures[0].cleanup = []; }], ["two cleanups", v => { v.part.fixtures[0].cleanup.push({ present: true, raw: 1 }); }],
    ["short face shape", v => { v.part.faces[0].shape.pop(); }],
    ["unconfirmed barrier", v => { v.part.fixtures[0].barrier[0].present = false; }, /barrier or cleanup/],
    ["changed after", v => { v.part.fixtures[0].after = false; }, /unstable fixture/], ["changed value", v => { v.part.fixtures[0].value = "x"; }, /unstable fixture/],
  ]);
  const unmeasured = { cells: recorded.cells, part: { ...recorded.part, verdict: "unmeasured", reasons: ["x"], readings: [], faces: [],
    fixtures: recorded.part.fixtures.map((f: object) => ({ ...f, before: false, value: "x" })) } };
  assertEachRefused<any>(unmeasured, validate, [
    ["no reason", v => { v.part.reasons = []; }, /reason missing/],
    ["unconfirmed barrier even when unmeasured", v => { v.part.fixtures[0].barrier[0].present = false; }, /barrier or cleanup/],
  ]);
});

test("contact samples hold each adjacent time order, presence flag and transcript length", () => {
  const { start, first } = recordedContact;
  for (const accepted of [{ motionBefore: start.time }, { motionAfter: recordedContact.motionBefore }, { motionAfter: first.time - 1 }])
    validateContact({ ...recordedContact, ...accepted });
  assertEachRefused<any>(recordedContact, validateContact, [
    ["motion before start", c => { c.motionBefore = c.start.time - 1; }, /acquisition times/],
    ["motion reversed", c => { c.motionAfter = c.motionBefore - 1; }, /acquisition times/],
    ["motion at first sample", c => { c.motionAfter = c.first.time; }, /acquisition times/],
    ["status absent", c => { c.second.status[1].present = false; }, /presence missing/], ["not existing", c => { c.start.exists = false; }],
    ["no presence", c => { c.start.presence = []; }], ["two presences", c => { c.start.presence.push(c.start.presence[0]); }],
    ["one status", c => { c.start.status.pop(); }], ["three statuses", c => { c.start.status.push(c.start.status[0]); }],
    ["one cleanup answer", c => { c.cleanup.answer.pop(); }], ["three cleanup answers", c => { c.cleanup.answer.push(c.cleanup.answer[0]); }],
    ["two snapshots", c => { c.snapshots.pop(); }], ["four snapshots", c => { c.snapshots.push(c.snapshots[0]); }],
    ["nothing sent", c => { c.sent = []; }],
  ]);
  assertEachRefused<any>(recordedControl, c => validateControl(c, 0.25), [
    // A motionless ray that is otherwise self-consistent has no direction to qualify.
    ["no direction", c => { c.ray = { start: [6, -58.5, 516.5], velocity: [0, 0, 0], axis: 0, face: 5 }; }],
    ["other block", c => { c.block = "dirt"; }], ["changed before", c => { c.before = false; }],
  ]);
});

test("acquired faces refuse unexplained, unresolved and partial readings", () => {
  const block = candidates(minecraftData("1.21.4")).find(b => b.name === "bamboo")!, ray = recordedContact.ray;
  const face = { cell: ray.cell, shape: ray.shape, axis: 0, edge: "min", face: -4.34375, unchanged: true };
  const part = { readings: [{ ray, before: true, after: true, contact: recordedContact }], faces: [face] };
  const complete = (p: any) => validateAcquiredFaces(block, p, 0.25), partial = (p: any) => validateAcquiredFaces(block, p, 0.25, false);
  assertEachRefused<any>(part, complete, [
    ["contact of another ray", p => { p.readings[0].contact = structuredClone(recordedContact); p.readings[0].contact.ray.face += 0.001; }],
    ["unwitnessed extra face", p => { p.faces.push({ ...face, face: face.face + 0.001 }); }, /witness mismatch/],
    ["changed before", p => { p.readings[0].before = false; }, /incomplete acquired face/],
  ]);
  for (const [label, alter, cause] of [
    ["absent note", (p: any) => { p.readings[0].absent = {}; }, /incomplete acquired face/],
    ["no contact", (p: any) => { delete p.readings[0].contact; p.faces = []; }, /incomplete acquired face/],
    ["still moving", (p: any) => {
      const second = p.readings[0].contact = structuredClone(recordedContact), at = second.second.position[0]!;
      second.second.position[0] = at + 0.01; second.second.raw = second.second.raw.replace(String(at), String(at + 0.01)); p.faces = [];
    }, /unresolved acquired face/],
  ] as const) {
    const changed = structuredClone(part); alter(changed);
    assert.throws(() => complete(changed), cause, label);
    partial(changed);
  }
});

test("the table CLI takes exactly one results file", () => {
  const cli = fileURLToPath(new URL("./block-offset-table.ts", import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  // Missing inputs only: no run here can reach the table write.
  for (const args of [[], ["/nonexistent/a.json", "/nonexistent/b.json"]]) {
    const result = run(...args);
    assert.notEqual(result.status, 0); assert.match(result.stderr, /^error: Usage: bun /m, `${args.length} arguments`);
  }
  const one = run("/nonexistent/a.json");
  assert.notEqual(one.status, 0); assert.match(one.stderr, /ENOENT/); assert.doesNotMatch(one.stderr, /^error: Usage/m);
});
