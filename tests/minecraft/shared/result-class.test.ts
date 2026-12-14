import test from "node:test";
import assert from "node:assert/strict";
import { classifyEnd, type ClassInput } from "./result-class.ts";

const base: ClassInput = { outcome: "fail", placement: "lane", submissionCancelled: false, startFailed: null, diedBeforeSettle: null, transportFailure: null, clientTransportFailure: null, hitWallBound: false, late: false, harnessError: null, phases: null, detail: "scenario failed" };

test("classifies outcomes in bench-event precedence order", () => {
  const cases: [Partial<ClassInput>, string, boolean | undefined, string | undefined][] = [
    [{ outcome: "pass", transportFailure: "lost" }, "pass", undefined, undefined],
    [{ submissionCancelled: true, diedBeforeSettle: "dead" }, "cancelled", undefined, undefined],
    [{ startFailed: "boot" }, "infra", false, "boot"],
    [{ startFailed: "boot", placement: "own" }, "infra", true, "boot"],
    [{ diedBeforeSettle: "dead", hitWallBound: true }, "infra", true, "dead"],
    [{ transportFailure: "lost", hitWallBound: true }, "infra", true, "lost"],
    [{ hitWallBound: true, phases: "join=10" }, "product", undefined, "join=10"],
    [{ late: true }, "infra", true, "did not settle"],
    [{ harnessError: "threw" }, "infra", false, "threw"],
    [{ outcome: "cancelled" }, "cancelled", undefined, undefined],
    [{ outcome: "timeout" }, "product", undefined, "scenario failed"],
    [{ outcome: "error" }, "product", undefined, "scenario failed"],
  ];
  for (const [input, expected, selfMade, cause] of cases) {
    const actual = classifyEnd({ ...base, ...input });
    assert.equal(actual.class, expected);
    assert.equal(actual.selfMade, selfMade);
    if (cause) assert.ok(actual.cause?.includes(cause), actual.cause ?? "missing cause");
  }
});

test("a client transport loss is infra with its exact reason and not self-made, even when the world goal passed", () => {
  const event = "client 'Actor': Minecraft connection ended: I/O loss";
  assert.deepEqual(classifyEnd({ ...base, outcome: "pass", clientTransportFailure: event }), { class: "infra", cause: event, selfMade: false });
  assert.deepEqual(classifyEnd({ ...base, clientTransportFailure: event, hitWallBound: true, late: true, harnessError: "threw" }), { class: "infra", cause: event, selfMade: false });
  assert.deepEqual(classifyEnd({ ...base, clientTransportFailure: event, transportFailure: "lost" }), { class: "infra", cause: event, selfMade: false });
});

test("cancellation wins over a client transport loss, and missing metadata keeps the old precedence", () => {
  const event = "client 'Actor': lost";
  assert.equal(classifyEnd({ ...base, outcome: "pass", submissionCancelled: true, clientTransportFailure: event }).class, "cancelled");
  assert.equal(classifyEnd({ ...base, submissionCancelled: true, clientTransportFailure: event }).class, "cancelled");
  assert.deepEqual(classifyEnd({ ...base, outcome: "pass", clientTransportFailure: "" }), { class: "pass" });
  assert.deepEqual(classifyEnd({ ...base, transportFailure: "lost" }), { class: "infra", cause: "rcon: lost", selfMade: true });
});

test("a dead server or a failed start wins over a client loss that came with it", () => {
  const event = "client 'Actor': lost";
  assert.deepEqual(classifyEnd({ ...base, clientTransportFailure: event, diedBeforeSettle: "oom" }), { class: "infra", cause: "server died: oom", selfMade: true });
  assert.deepEqual(classifyEnd({ ...base, clientTransportFailure: event, startFailed: "boot", placement: "own" }), { class: "infra", cause: "server did not start: boot", selfMade: true });
});

test("product detail quoting a disconnect stays product when no client transport event arrived", () => {
  assert.deepEqual(classifyEnd({ ...base, detail: "Minecraft connection ended: I/O loss" }), { class: "product", cause: "Minecraft connection ended: I/O loss" });
});
