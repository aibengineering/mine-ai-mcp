// The runner's two body loops take event-loop turns when claims keep settling without any I/O.
import assert from "node:assert/strict";
import test from "node:test";
import type { TurnYieldOptions } from "../utils/turn-yield.js";
import { ActionRunner } from "./action-runner.js";
import { stubAction } from "./action-runner-fixtures.test.js";

/** Enough claims in a row for several turns at one fake millisecond each; also what ends a loop that takes none. */
const CLAIMS = 64;

/** A turn seam on a fake clock: every reading is one millisecond later, every turn is counted and returns at once. */
function countedTurns() {
  let now = 0;
  let taken = 0;
  const turnYield: TurnYieldOptions = { now: () => ++now, turn: async () => { taken += 1; } };
  return { turnYield, taken: () => taken };
}

/** A reflex that claims the body and hands it straight back: its work settles on promises alone. */
function claimAtOnce(runner: ActionRunner) {
  const claim = runner.claim("fire", "burning", async () => ({ value: null, continuation: { kind: "resume" } }));
  assert.equal(claim.kind, "claimed");
}

test("a request preempted again at each resume takes turns, so timers run however often it is interrupted", async () => {
  const turns = countedTurns();
  const runner = new ActionRunner({ turnYield: turns.turnYield });
  let claims = 0;
  runner.onOwnershipChange(() => {
    if (runner.status().owner !== "foreground" || claims >= CLAIMS) return;
    claims += 1;
    claimAtOnce(runner);
  });
  const action = stubAction(async (_request, context) => {
    context.signal!.throwIfAborted();
    return { status: "succeeded" };
  }, { kind: "resumable_task" });

  const output = await runner.run(action, { block_name: "stone" });

  assert.equal(output.result.status, "succeeded");
  assert.equal(claims, CLAIMS);
  assert.ok(turns.taken() >= CLAIMS / 8, `${turns.taken()} turns for ${CLAIMS} resumes`);
});

/**
 * A resumable request preempted once, whose every turn is real work for `during`: what a packet or a tick read in that
 * turn could do to the runner while the body is free.
 */
async function resumeThroughTurn(during: (runner: ActionRunner) => void, onResumed: () => void = () => {}) {
  let now = 0;
  const runner: ActionRunner = new ActionRunner({ turnYield: { now: () => (now += 100), turn: async () => during(runner) } });
  let attempts = 0;
  const action = stubAction(async (_request, context) => {
    if (++attempts === 1) claimAtOnce(runner);
    else onResumed();
    context.signal!.throwIfAborted();
    return { status: "succeeded" };
  }, { kind: "resumable_task" });
  const output = await runner.run(action, { block_name: "stone" });
  return { output, attempts };
}

test("a cancel read during a resume's turn is a cancellation of that request, which does not run again", async () => {
  let answer: ReturnType<ActionRunner["cancelActive"]> | undefined;

  const { output, attempts } = await resumeThroughTurn((runner) => { answer = runner.cancelActive("stop"); });

  assert.equal(answer?.kind, "cancellation_requested");
  assert.equal(output.result.status, "cancelled");
  assert.equal(attempts, 1);
});

test("a resume releases an idle baseline taken during its turn", async () => {
  let released = 0;
  let releasedAtResume = -1;

  const { output } = await resumeThroughTurn(
    (runner) => { runner.holdBaseline("idle_water", () => { released += 1; }); },
    () => { releasedAtResume = released; },
  );

  assert.equal(releasedAtResume, 1);
  assert.equal(output.result.status, "succeeded");
});

test("a resume waiting while claim follows claim takes turns, and starts only once the body is free", async () => {
  const turns = countedTurns();
  const runner = new ActionRunner({ turnYield: turns.turnYield });
  let claims = 0;
  runner.onOwnershipChange(() => {
    // The first claim preempts the action; each further one takes the body the moment the last released it.
    const owner = runner.status().owner;
    if (claims >= CLAIMS || owner !== (claims === 0 ? "foreground" : "idle")) return;
    claims += 1;
    claimAtOnce(runner);
  });
  const claimsAtAttempt: number[] = [];
  const action = stubAction(async (_request, context) => {
    claimsAtAttempt.push(claims);
    context.signal!.throwIfAborted();
    return { status: "succeeded" };
  }, { kind: "resumable_task" });

  const output = await runner.run(action, { block_name: "stone" });

  assert.equal(output.result.status, "succeeded");
  assert.equal(claimsAtAttempt.at(-1), CLAIMS);
  // The first claim preempts the action; every later one is a pass of the wait for the body.
  const passes = CLAIMS - 1;
  assert.ok(turns.taken() >= Math.floor(passes / 8), `${turns.taken()} turns for ${passes} passes`);
});
