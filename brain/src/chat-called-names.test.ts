import assert from "node:assert/strict";
import test from "node:test";
import { callsHer, mayBeHers } from "./chat-addressing.ts";
import type { ChatInput } from "./mind.ts";
import { FakeRuntime, scriptedMind, testPersona } from "./testing.ts";

const signal = new AbortController().signal;

/** A line of Tom's that Ayla hears, Steve standing by. */
function heard(message: string, channel: ChatInput["message"]["channel"] = "chat"): ChatInput {
  const players = [{ username: "Tom", position: { x: 103, y: 64, z: -40 } }, { username: "Steve", position: { x: 98, y: 64, z: -45 } }];
  return { persona: testPersona(), message: { username: "Tom", channel, message, addressed: true }, history: [], snapshot: { ...new FakeRuntime().snapshot, players }, activity: "idle", places: [], areas: [] };
}

const forSteve = { spoken_to: ["Steve"], say: "Sure!", route: "act", request: "give Steve 1 bread" };
const forHer = { ...forSteve, spoken_to: ["Ayla"] };

// Live 2026-12-19: "Ayla, give Steve 1 bread" was read as spoken to Steve, sent back, corrected, and dropped all the same.
for (const line of ["Ayla, give Steve 1 bread", "Thanks Steve. Ayla, give Steve 1 bread", "@Ayla give Steve 1 bread"]) {
  test(`a line that calls her is told so when she is left out, and her corrected reply is taken: ${line}`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply(forSteve, forHer);
    const decision = await mind.chat(heard(line), signal);
    assert.deepEqual([decision.route, decision.request, decision.to], ["act", "give Steve 1 bread", ["Ayla"]]);
    assert.equal(chat.requests.length, 2);
    const sentBack = chat.requests[1]?.at(-1)?.content ?? "";
    assert.match(sentBack, /"spoken_to" is \["Steve"\], but the message calls you by name: it speaks to you, about whoever else it names/u);
    assert.doesNotMatch(sentBack, /must be "ignore"/u);
  });
}

for (const [line, channel] of [["Ayla give Steve 1 bread", "chat"], ["Hey Ayla, give Steve 1 bread", "chat"], ["give Steve 1 bread", "whisper"]] as const) {
  test(`a line that may be hers keeps the old send-back, and her corrected reply is taken: ${line} (${channel})`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply(forSteve, forHer);
    const decision = await mind.chat(heard(line, channel), signal);
    assert.deepEqual([decision.route, decision.request], ["act", "give Steve 1 bread"]);
    assert.match(chat.requests[1]?.at(-1)?.content ?? "", /which is not you: "route" must be "ignore"/u);
  });
}

test("a corrected reply still goes through the later checks: an order with no request goes back", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(forSteve, { ...forHer, request: "" }, forHer);
  assert.equal((await mind.chat(heard("Ayla, give Steve 1 bread"), signal)).request, "give Steve 1 bread");
  assert.match(chat.requests[2]?.at(-1)?.content ?? "", /"request" is required/u);
});

test("a reply after the believed one that names everyone is dropped: only her name is believed", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply(forSteve, { ...forHer, request: "" }, { ...forHer, spoken_to: ["everyone"] });
  assert.equal((await mind.chat(heard("Ayla, give Steve 1 bread"), signal)).route, "ignore");
});

for (const type of ["complaint", "question"]) {
  test(`a ${type} corrected to speak to her is not taken as an order when it is retyped a request`, async () => {
    const { chat, mind } = scriptedMind();
    chat.reply({ ...forSteve, type }, { ...forHer, type: "request" });
    const decision = await mind.chat(heard("Ayla, you gave Steve my bread!"), signal);
    assert.deepEqual([decision.route, decision.request, decision.type], ["talk", "", type]);
  });
}

test("a line that calls someone else, or a reply that still leaves her out, is left alone with the first reading", async () => {
  const cases = [
    ["Steve, ask Ayla, she has bread", forHer],
    ["Tell Steve to ask Ayla, she has bread", forHer],
    ["Ayla, give Steve 1 bread", forSteve],
    ["Ayla, give Steve 1 bread", { ...forSteve, spoken_to: ["everyone"] }],
  ] as const;
  for (const [line, second] of cases) {
    const { chat, mind } = scriptedMind();
    chat.reply(forSteve, second);
    const decision = await mind.chat(heard(line), signal);
    assert.deepEqual([decision.route, decision.to, decision.request], ["ignore", ["Steve"], ""], `${line} / ${JSON.stringify(second.spoken_to)}`);
  }
});

test("a first reply that ignores the line stands, not sent back", async () => {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...forSteve, say: "", route: "ignore", request: "" });
  assert.equal((await mind.chat(heard("Ayla, give Steve 1 bread"), signal)).route, "ignore");
  assert.equal(chat.requests.length, 1);
});

/** The request the work tier gets from a reply of these words, read as happening where Tom speaks (or at `place`). */
async function requestOf(input: ChatInput, request: string, place = "speaker"): Promise<string> {
  const { chat, mind } = scriptedMind();
  chat.reply({ ...forHer, request, place });
  return (await mind.chat(input, signal)).request;
}

const saidHere = (others: string): string => `(Tom said this at 103 64 -40: "here" is there, not where ${others} is)`;
const STANDS_HERE = "(at 103 64 -40, where Tom stands)";

// Live 2026-12-19: "give Steve 2 oak_log (at 43 71 5, where Tom stands)" went to Tom, 2 of 6 gifts; a note that does not
// say whose place "here" is not sent "build Steve a wall here" to Steve.
test("an order that names another player says where \"here\" is, not where the asker stands", async () => {
  for (const request of ["give Steve 1 bread", "give steve 1 bread", "bring Steve to Tom"]) {
    assert.equal(await requestOf(heard("Ayla, do it"), request), `${request} ${saidHere("Steve")}`);
  }
  const remembered = { ...heard("Ayla, do it"), history: [{ speaker: "Bob", text: "bye" }] };
  assert.equal(await requestOf(remembered, "give Bob 1 bread"), `give Bob 1 bread ${saidHere("Bob")}`, "a player known from the chat only");
  assert.match(await requestOf(remembered, "give Steve and Bob 1 bread"), /: "here" is there, not where (?:Steve or Bob|Bob or Steve) is\)$/u, "two other players");
});

test("an order that names no other player keeps the place note, whatever the message named", async () => {
  for (const request of ["build a small house", "find Stevenson", "give Tom 1 bread", "Ayla give 1 bread"]) {
    assert.equal(await requestOf(heard("Thanks Steve. Ayla, do it"), request), `${request} ${STANDS_HERE}`);
  }
});

test("an order that names another player keeps the other notes: the asker out of sight, her own place, none", async () => {
  const input = heard("Ayla, give Steve 1 bread");
  const unseen = { ...input, snapshot: { ...input.snapshot, players: input.snapshot.players.map((player) => player.username === "Tom" ? { ...player, position: null } : player) } };
  assert.equal(await requestOf(unseen, "give Steve 1 bread"), "give Steve 1 bread (where Tom is; you cannot see them from here)");
  assert.equal(await requestOf(input, "build Steve a house", "you"), "build Steve a house (at 0 64 0, where you stand)");
  assert.equal(await requestOf(input, "give Steve 1 bread", "none"), "give Steve 1 bread");
});

test("callsHer: her name opening the message or a sentence before a comma or colon, or @name; mayBeHers adds the looser forms", () => {
  const cases: readonly (readonly [string, boolean, boolean])[] = [
    ["Ayla, get wood", true, true],
    ["  ayla : hi", true, true],
    ["Ok. Ayla: hi", true, true],
    ["well done!\nAyla, come", true, true],
    ["come here @Ayla", true, true],
    ["Ayla", false, true],
    ["ayla give Steve 1 bread", false, true],
    ["hey Ayla, give Steve 1 bread", false, true],
    ["🙂 hey Ayla, give Steve 1 bread", false, true],
    ["Ayla's house burns Steve go help", false, false],
    ["Ayla’s house burns Steve go help", false, false],
    ["Aylas bread", false, false],
    ["nice work, thanks Ayla", false, false],
    ["Steve, ask Ayla, she has bread", false, false],
    ["Tell Steve to ask Ayla, she has bread", false, false],
    ["Steve please ask Ayla: she has bread", false, false],
    ["", false, false],
  ];
  for (const [line, calls, may] of cases) {
    assert.deepEqual([callsHer(heard(line)), mayBeHers(heard(line))], [calls, may], JSON.stringify(line));
  }
  const zoe = (line: string): ChatInput => ({ ...heard(line), persona: testPersona({ username: "Zoë" }) });
  assert.deepEqual(["Zoë, viens", "zoë viens", "Zoë’s house burns"].map((line) => [callsHer(zoe(line)), mayBeHers(zoe(line))]), [[true, true], [false, true], [false, false]], "a name with an accent");
  assert.deepEqual([callsHer(heard("give Steve 1 bread", "whisper")), mayBeHers(heard("give Steve 1 bread", "whisper"))], [false, true], "a whisper reaches only her");
});
