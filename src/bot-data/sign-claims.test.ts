import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { persistentBotData, temporaryBotData } from "../test-support/bot-data.js";
import { captureStderr } from "../test-support/stderr.js";
import type { SignClaim } from "../world/sign-claim.js";
import { listClaims, recordSignAndClaim, SignMemory } from "./sign-claims.js";
import { forgetSign, observeSign, recordOwnSign, signKey, type SignObservation } from "./sign-observations.js";

const FIRST_SEEN = new Date("2026-11-25T10:00:00.000Z");
const LATER = new Date("2026-11-25T10:11:00.000Z");

const tomSign: SignObservation = {
  dimension: "overworld", position: { x: 1, y: 1, z: -1 }, block: "oak_sign",
  front: ["Tom", "keep out", "", ""], back: ["", "", "", ""],
};
const tomHouse: SignClaim = {
  owner: "Tom", kind: "structure", pending: false,
  min: { x: -2, y: 0, z: 0 }, max: { x: 2, y: 4, z: 4 }, door: { x: 0, y: 1, z: 0 },
};
const aylaSign: SignObservation = { ...tomSign, position: { x: 21, y: 1, z: -1 }, front: ["Ayla", "", "", ""] };
const aylaHouse: SignClaim = {
  owner: "Ayla", kind: "area", pending: true, min: { x: 17, y: -3, z: -5 }, max: { x: 25, y: 5, z: 3 }, door: null,
};
const claimRows = (data: ReturnType<typeof temporaryBotData>) => data.read("SELECT * FROM observed_claims ORDER BY sign_key");
const signRows = (data: ReturnType<typeof temporaryBotData>) => data.read("SELECT * FROM observed_signs ORDER BY sign_key");

test("a sign and its claim round-trip in one write", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  recordSignAndClaim(data, tomSign, tomHouse, FIRST_SEEN);
  assert.deepEqual(listClaims(data), [{
    ...tomHouse,
    dimension: "overworld", sign: tomSign.position, placedBy: null,
    claimedAt: FIRST_SEEN.toISOString(), checkedAt: FIRST_SEEN.toISOString(),
  }]);
  assert.equal(signRows(data)[0]?.front_json, JSON.stringify(tomSign.front));
  assert.equal(signRows(data)[0]?.observed_at, FIRST_SEEN.toISOString());
  recordSignAndClaim(data, aylaSign, aylaHouse, FIRST_SEEN);
  const area = listClaims(data).find((claim) => claim.owner === "Ayla");
  assert.deepEqual([area?.kind, area?.pending, area?.door], ["area", true, null]);
});

test("a null claim deletes the claim row and keeps the sign", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  recordSignAndClaim(data, tomSign, tomHouse, FIRST_SEEN);
  recordSignAndClaim(data, { ...tomSign, front: ["", "keep out", "", ""] }, null, LATER);
  assert.deepEqual(claimRows(data), []);
  assert.equal(signRows(data).length, 1);
  assert.equal(signRows(data)[0]?.observed_at, LATER.toISOString());
});

test("a refused sign write writes no claim and is logged, not thrown", (t) => {
  const lines = captureStderr(t);
  const data = temporaryBotData({ closeAfter: t });
  recordSignAndClaim(data, tomSign, tomHouse, FIRST_SEEN);
  assert.doesNotThrow(() => recordSignAndClaim(data, { ...tomSign, front: ["Sam"] }, { ...tomHouse, owner: "Sam" }, LATER));
  assert.deepEqual(listClaims(data).map((claim) => [claim.owner, claim.checkedAt]), [["Tom", FIRST_SEEN.toISOString()]]);
  assert.match(lines[0]!, /^\[observed-signs\]/u);
});

test("forgetting a sign forgets its claim", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  recordSignAndClaim(data, tomSign, tomHouse, FIRST_SEEN);
  recordSignAndClaim(data, aylaSign, aylaHouse, FIRST_SEEN);
  forgetSign(data, tomSign.dimension, tomSign.position);
  assert.deepEqual(claimRows(data).map((row) => row.sign_key), [signKey(aylaSign.dimension, aylaSign.position)]);
  assert.equal(signRows(data).length, 1);
});

test("a re-recorded claim keeps claimed_at and moves checked_at", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  recordSignAndClaim(data, tomSign, tomHouse, FIRST_SEEN);
  recordSignAndClaim(data, tomSign, { ...tomHouse, kind: "area", door: null }, LATER);
  const [claim] = listClaims(data);
  assert.deepEqual([claim?.claimedAt, claim?.checkedAt, claim?.kind], [FIRST_SEEN.toISOString(), LATER.toISOString(), "area"]);
});

test("a new owner line restarts claimed_at", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  recordSignAndClaim(data, tomSign, tomHouse, FIRST_SEEN);
  recordSignAndClaim(data, { ...tomSign, front: ["Sam", "", "", ""] }, { ...tomHouse, owner: "Sam" }, LATER);
  const [claim] = listClaims(data);
  assert.deepEqual([claim?.owner, claim?.claimedAt], ["Sam", LATER.toISOString()]);
});

test("observeSign writes the given at", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  observeSign(data, tomSign, FIRST_SEEN);
  assert.equal(signRows(data)[0]?.observed_at, FIRST_SEEN.toISOString());
});

test("others() leaves out own claims (by owner name, case-insensitive, and by placer) and other dimensions", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Tom");
  memory.record({ ...tomSign, front: ["TOM", "", "", ""] }, { ...tomHouse, owner: "TOM" }, FIRST_SEEN);
  memory.record(aylaSign, aylaHouse, FIRST_SEEN);
  const placedSign = { ...tomSign, position: { x: 40, y: 1, z: -1 }, front: ["Sam", "", "", ""] };
  memory.record(placedSign, { ...tomHouse, owner: "Sam" }, FIRST_SEEN);
  data.transaction((database) => {
    database.prepare("UPDATE observed_signs SET placed_by_bot_id = 'Tom' WHERE sign_key = ?")
      .run(signKey(placedSign.dimension, placedSign.position));
  });
  memory.record({ ...aylaSign, dimension: "the_nether" }, aylaHouse, FIRST_SEEN);
  assert.deepEqual(memory.claims().length, 4, "own claims are kept");
  assert.deepEqual(memory.others("overworld").map((claim) => claim.owner), ["Ayla"]);
  assert.deepEqual(memory.others("the_nether").map((claim) => claim.dimension), ["the_nether"]);
});

test("at() finds a cell inside an others' box and not one outside", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Ayla");
  memory.record(tomSign, tomHouse, FIRST_SEEN);
  memory.record(aylaSign, aylaHouse, FIRST_SEEN);
  assert.equal(memory.at("overworld", 0, 2, 2)?.owner, "Tom");
  assert.equal(memory.at("overworld", -2, 0, 0)?.owner, "Tom", "the min corner is inside");
  assert.equal(memory.at("overworld", 2, 4, 4)?.owner, "Tom", "the max corner is inside");
  assert.equal(memory.at("overworld", 3, 2, 2), null);
  assert.equal(memory.at("overworld", 0, 5, 2), null);
  assert.equal(memory.at("overworld", 0, 2, -1), null);
  assert.equal(memory.at("overworld", 21, 0, 0), null, "own claims are not returned");
  assert.equal(memory.at("the_nether", 0, 2, 2), null);
});

test("signsNear returns the nearest within the radius, at most limit, claims or not", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Ayla");
  for (const x of [5, 1, 3, 9]) memory.record({ ...tomSign, position: { x, y: 1, z: 0 } }, null, FIRST_SEEN);
  memory.record(tomSign, tomHouse, FIRST_SEEN);
  memory.record({ ...tomSign, dimension: "the_nether", position: { x: 0, y: 1, z: 0 } }, null, FIRST_SEEN);
  const origin = { x: 0, y: 1, z: 0 };
  assert.deepEqual(memory.signsNear("overworld", origin, 5, 10).map((sign) => sign.position.x), [1, 1, 3, 5]);
  assert.deepEqual(memory.signsNear("overworld", origin, 5, 2).map((sign) => sign.position.x), [1, 1]);
  assert.deepEqual(memory.signsNear("overworld", origin, 4, 10).map((sign) => sign.position.x), [1, 1, 3]);
  const near = memory.signsNear("overworld", origin, 2, 10);
  assert.deepEqual(near.map((sign) => sign.key), [signKey("overworld", { x: 1, y: 1, z: 0 }), signKey("overworld", tomSign.position)]);
  assert.deepEqual(memory.sign(near[1]!.key), {
    key: near[1]!.key, dimension: "overworld", position: tomSign.position, block: "oak_sign",
    front: tomSign.front, back: tomSign.back, placedBy: null, observedAt: FIRST_SEEN.toISOString(),
  });
  assert.equal(memory.sign("overworld|99|99|99"), null);
});

test("forget() drops the sign and its claim from memory", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Ayla");
  memory.record(tomSign, tomHouse, FIRST_SEEN);
  memory.forget(tomSign.dimension, tomSign.position);
  assert.deepEqual([memory.claims(), memory.signsNear("overworld", tomSign.position, 4, 4)], [[], []]);
});

/** How many times the memory loaded its sign rows. */
function countSignLoads(t: TestContext, data: ReturnType<typeof temporaryBotData>): () => number {
  let loads = 0;
  const read = data.read.bind(data);
  t.mock.method(data, "read", (sql: string, ...parameters: never[]) => {
    if (/FROM observed_signs ORDER BY/u.test(sql)) loads += 1;
    return read(sql, ...parameters);
  });
  return () => loads;
}

test("writes in a batch reload the memory once, after the last", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Bot");
  const loads = countSignLoads(t, data);
  memory.batch(() => undefined);
  assert.equal(loads(), 0, "a batch with no write reloads nothing");
  memory.batch(() => {
    memory.record(tomSign, tomHouse, FIRST_SEEN);
    memory.record(aylaSign, aylaHouse, FIRST_SEEN);
    memory.forget(tomSign.dimension, tomSign.position);
  });
  assert.equal(loads(), 1);
  assert.deepEqual(memory.claims().map((claim) => claim.owner), ["Ayla"]);
  memory.record(tomSign, tomHouse, FIRST_SEEN);
  assert.equal(loads(), 2, "outside a batch each write reloads");
});

test("a batch that throws still reloads what it wrote", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Bot");
  assert.throws(() => memory.batch(() => {
    memory.record(tomSign, tomHouse, FIRST_SEEN);
    throw new Error("scan broke");
  }), /scan broke/u);
  assert.deepEqual(memory.claims().map((claim) => claim.owner), ["Tom"]);
});

test("a forgetSign on the bot's own store (read_signs) reaches its SignMemory at refresh", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Ayla");
  memory.record(tomSign, tomHouse, FIRST_SEEN);
  forgetSign(data, tomSign.dimension, tomSign.position); // read-signs.ts, same SqlBotData
  assert.equal(memory.refresh(), true);
  assert.equal(memory.at("overworld", 0, 2, 2), null);
  assert.equal(memory.refresh(), false);
});

test("a recordOwnSign on the bot's own store (place_sign) reaches its SignMemory at refresh", (t) => {
  const data = temporaryBotData({ closeAfter: t });
  const memory = new SignMemory(data, "Builder");
  memory.record(tomSign, tomHouse, FIRST_SEEN); // the watch saw the requester's sign first
  recordOwnSign(data, "Builder", tomSign); // place-sign.ts, same SqlBotData
  memory.refresh();
  assert.deepEqual(memory.others("overworld"), []);
});

test("two bots on one file: each sees its own house as own and the other's as another's", (t) => {
  const storage = persistentBotData(t);
  const tom = new SignMemory(storage.open("shared-world"), "Tom");
  const ayla = new SignMemory(storage.open("shared-world"), "Ayla");
  tom.refresh(); // opening Ayla's connection wrote the file's metadata: start from a settled version
  tom.record(tomSign, tomHouse, FIRST_SEEN);
  ayla.record(tomSign, tomHouse, LATER);
  ayla.record(aylaSign, aylaHouse, LATER);
  tom.record(aylaSign, aylaHouse, LATER);
  ayla.refresh();
  assert.deepEqual(tom.others("overworld").map((claim) => claim.owner), ["Ayla"]);
  assert.deepEqual(ayla.others("overworld").map((claim) => claim.owner), ["Tom"]);

  const tomShed = { ...tomSign, position: { x: 1, y: 1, z: 40 } };
  const before = tom.claims();
  ayla.record(tomShed, { ...tomHouse, min: { x: 0, y: 0, z: 41 }, max: { x: 2, y: 3, z: 43 } }, LATER);
  assert.equal(tom.claims(), before, "nothing is seen before the refresh");
  assert.equal(tom.refresh(), true);
  assert.equal(tom.claims().length, 3);
  assert.equal(tom.others("overworld").length, 1);
  assert.equal(ayla.others("overworld").length, 2);
});
