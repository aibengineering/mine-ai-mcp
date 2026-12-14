import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  hasTerminalAcknowledgement,
  hasTerminalParticipant,
  rejectTerminalEvidence,
  registerTerminalParticipant,
} from "./terminal-rejection.ts";

const scenario = "raised-step-fall";
const rejectedFile = "trial-terminal-rejected.json";
const participantFile = "trial-terminal-participant.json";
const requestFile = "trial-terminal-request.json";
const ackFile = "trial-terminal-ack.json";

/** Record IO is not a durability test: it runs on tmpfs (/dev/shm) where the host has it (test-writing T3). */
const scratch = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

function rig(): { root: string; runDir: string; artifacts: string; cleanup: () => void } {
  const root = mkdtempSync(path.join(scratch, "terminal-rejection-"));
  const runDir = path.join(root, "run");
  const artifacts = path.join(runDir, "artifacts");
  mkdirSync(artifacts, { recursive: true });
  return { root, runDir, artifacts, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function writeRequest(artifacts: string, runDir: string, token = "token-1"): string {
  const raw = JSON.stringify({ version: 1, runDir, scenario, token, measurementStarted: true, cancelled: false });
  writeFileSync(path.join(artifacts, requestFile), raw);
  return raw;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const record = (artifacts: string, file = rejectedFile) => JSON.parse(readFileSync(path.join(artifacts, file), "utf8"));
const tempsIn = (artifacts: string) => readdirSync(artifacts).filter(name => name.endsWith(".tmp"));

test("a rejection record names version 1, the resolved run folder and the scenario", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    rejectTerminalEvidence({ artifacts, scenario, error: new Error("missing input") });
    const saved = record(artifacts);
    assert.equal(saved.version, 1);
    assert.equal(saved.runDir, path.resolve(runDir));
    assert.equal(saved.scenario, scenario);
    assert.match(saved.error, /missing input/u);
  } finally {
    cleanup();
  }
});

test("a rejection keeps the nested cause, the aggregate members and the cleanup errors in its text", () => {
  const { artifacts, cleanup } = rig();
  try {
    const inner = new Error("inner cause");
    const outer = new Error("product failed", { cause: inner });
    const aggregate = new AggregateError([new Error("first member"), new Error("second member")], "two failures");
    const cleanupError = new Error("cleanup refused");
    rejectTerminalEvidence({ artifacts, scenario, error: new AggregateError([outer, aggregate, cleanupError], "terminal cleanup failed") });
    const text: string = record(artifacts).error;
    for (const part of ["product failed", "inner cause", "two failures", "first member", "second member", "cleanup refused"]) {
      assert.match(text, new RegExp(part, "u"), `the rejection text keeps ${part}`);
    }
  } finally {
    cleanup();
  }
});

test("a rejection written after the request carries its token and request digest; one written before it carries neither", () => {
  const before = rig();
  try {
    rejectTerminalEvidence({ artifacts: before.artifacts, scenario, error: new Error("early") });
    const saved = record(before.artifacts);
    assert.equal("token" in saved, false);
    assert.equal("requestDigest" in saved, false);
  } finally {
    before.cleanup();
  }

  const after = rig();
  try {
    const raw = writeRequest(after.artifacts, after.runDir, "token-7");
    rejectTerminalEvidence({ artifacts: after.artifacts, scenario, error: new Error("late") });
    const saved = record(after.artifacts);
    assert.equal(saved.token, "token-7");
    assert.equal(saved.requestDigest, digest(raw));
  } finally {
    after.cleanup();
  }
});

test("a duplicate rejection published before the request stays valid after the request, and the first bytes stay", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    rejectTerminalEvidence({ artifacts, scenario, error: new Error("first early") });
    const firstBytes = readFileSync(path.join(artifacts, rejectedFile), "utf8");
    writeRequest(artifacts, runDir);
    assert.doesNotThrow(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("second late") }));
    assert.equal(readFileSync(path.join(artifacts, rejectedFile), "utf8"), firstBytes);
    assert.match(record(artifacts).error, /first early/u);
  } finally {
    cleanup();
  }
});

test("interleaved publishers keep the first installed record and leave no temp file", () => {
  const { artifacts, cleanup } = rig();
  try {
    let raced = false;
    const racing = {
      ...fs,
      linkSync(from: fs.PathLike, to: fs.PathLike) {
        if (!raced) {
          raced = true;
          rejectTerminalEvidence({ artifacts, scenario, error: new Error("winner") });
        }
        return fs.linkSync(from, to);
      },
    };
    rejectTerminalEvidence({ artifacts, scenario, error: new Error("loser") }, racing as typeof fs);
    assert.match(record(artifacts).error, /winner/u);
    assert.doesNotMatch(record(artifacts).error, /loser/u);
    assert.deepEqual(tempsIn(artifacts), []);
  } finally {
    cleanup();
  }
});

test("a failed write removes its temp and rethrows the write error; a failed removal joins both errors", () => {
  const { artifacts, cleanup } = rig();
  try {
    const writeError = new Error("disk full");
    const broken = { ...fs, writeFileSync() { throw writeError; } };
    assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("x") }, broken as typeof fs), /disk full/u);
    assert.deepEqual(tempsIn(artifacts), []);
    assert.equal(fs.existsSync(path.join(artifacts, rejectedFile)), false);

    const unlinkError = new Error("unlink refused");
    const doubly = { ...fs, writeFileSync() { throw writeError; }, unlinkSync() { throw unlinkError; } };
    assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("x") }, doubly as typeof fs), (error: unknown) => {
      assert.ok(error instanceof AggregateError, "the primary and the removal error are kept together");
      assert.deepEqual(error.errors, [writeError, unlinkError]);
      return true;
    });
  } finally {
    cleanup();
  }
});

test("a malformed, wrong-run, wrong-scenario or partial-pair rejection already in place is refused, not overwritten", () => {
  const cases: Array<[string, string]> = [
    ["malformed", "{not json"],
    ["wrong run", JSON.stringify({ version: 1, runDir: "/elsewhere", scenario, error: "old" })],
    ["wrong scenario", JSON.stringify({ version: 1, runDir: "", scenario: "other", error: "old" })],
    ["partial pair", JSON.stringify({ version: 1, runDir: "", scenario, error: "old", token: "t" })],
  ];
  for (const [label, planted] of cases) {
    const { runDir, artifacts, cleanup } = rig();
    try {
      const body = planted.replace('"runDir":""', `"runDir":${JSON.stringify(runDir)}`);
      writeFileSync(path.join(artifacts, rejectedFile), body);
      assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("new") }), Error, label);
      assert.equal(readFileSync(path.join(artifacts, rejectedFile), "utf8"), body, `${label} is not overwritten`);
      assert.deepEqual(tempsIn(artifacts), [], `${label} leaves no temp`);
    } finally {
      cleanup();
    }
  }
});

test("a registered participant is found; before registration it is not", () => {
  const { artifacts, cleanup } = rig();
  try {
    assert.equal(hasTerminalParticipant({ artifacts, scenario }), false);
    registerTerminalParticipant({ artifacts, scenario });
    assert.equal(hasTerminalParticipant({ artifacts, scenario }), true);
    assert.equal(record(artifacts, participantFile).version, 1);
  } finally {
    cleanup();
  }
});

test("a malformed or foreign participant record throws", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    writeFileSync(path.join(artifacts, participantFile), "{bad");
    assert.throws(() => hasTerminalParticipant({ artifacts, scenario }));
    writeFileSync(path.join(artifacts, participantFile), JSON.stringify({ version: 1, runDir: runDir, scenario: "other" }));
    assert.throws(() => hasTerminalParticipant({ artifacts, scenario }));
    writeFileSync(path.join(artifacts, participantFile), JSON.stringify({ version: 1, runDir: "/elsewhere", scenario }));
    assert.throws(() => hasTerminalParticipant({ artifacts, scenario }));
  } finally {
    cleanup();
  }
});

test("an acknowledgement is found only when its token and request digest match the request bytes", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    const raw = writeRequest(artifacts, runDir, "token-3");
    assert.equal(hasTerminalAcknowledgement({ artifacts, scenario }), false, "a missing ack is false");
    const ack = { version: 1, token: "token-3", runDir, scenario, requestDigest: digest(raw) };
    writeFileSync(path.join(artifacts, ackFile), JSON.stringify(ack));
    assert.equal(hasTerminalAcknowledgement({ artifacts, scenario }), true);

    writeFileSync(path.join(artifacts, ackFile), JSON.stringify({ ...ack, token: "other" }));
    assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }), Error, "wrong token");
    writeFileSync(path.join(artifacts, ackFile), JSON.stringify({ ...ack, requestDigest: "0".repeat(64) }));
    assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }), Error, "wrong digest");
    writeFileSync(path.join(artifacts, ackFile), JSON.stringify({ ...ack, scenario: "other" }));
    assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }), Error, "wrong scenario");
    const { requestDigest: _omitted, ...partial } = ack;
    writeFileSync(path.join(artifacts, ackFile), JSON.stringify(partial));
    assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }), Error, "partial pair");
  } finally {
    cleanup();
  }
});

test("an acknowledgement with no request beside it throws", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    writeFileSync(path.join(artifacts, ackFile), JSON.stringify({ version: 1, token: "t", runDir, scenario, requestDigest: "0".repeat(64) }));
    assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }));
  } finally {
    cleanup();
  }
});

test("a duplicate registration validates the winner: a foreign, malformed or wrong-version participant record throws", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    registerTerminalParticipant({ artifacts, scenario });
    assert.doesNotThrow(() => registerTerminalParticipant({ artifacts, scenario }), "a valid duplicate is kept");
    for (const planted of [JSON.stringify({ version: 1, runDir, scenario: "other" }), "{bad", JSON.stringify({ version: 2, runDir, scenario })]) {
      writeFileSync(path.join(artifacts, participantFile), planted);
      assert.throws(() => registerTerminalParticipant({ artifacts, scenario }), Error, `a winner ${planted.slice(0, 24)} is refused`);
      assert.equal(readFileSync(path.join(artifacts, participantFile), "utf8"), planted, "the winner is not overwritten");
    }
  } finally {
    cleanup();
  }
});

test("a winner with a wrong token or digest against the published request is refused", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    const raw = writeRequest(artifacts, runDir, "token-9");
    for (const pair of [{ token: "other", requestDigest: digest(raw) }, { token: "token-9", requestDigest: "0".repeat(64) }]) {
      const planted = JSON.stringify({ version: 1, runDir, scenario, error: "old", ...pair });
      writeFileSync(path.join(artifacts, rejectedFile), planted);
      assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("new") }), Error, JSON.stringify(pair));
      assert.equal(readFileSync(path.join(artifacts, rejectedFile), "utf8"), planted);
    }
  } finally {
    cleanup();
  }
});

test("a paired winner installed by a racer after this publisher read no request is validated against the request as it now stands", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    let raced = false;
    const racing = {
      ...fs,
      linkSync(from: fs.PathLike, to: fs.PathLike) {
        if (!raced) {
          raced = true;
          writeRequest(artifacts, runDir, "token-race");
          rejectTerminalEvidence({ artifacts, scenario, error: new Error("racer") });
        }
        return fs.linkSync(from, to);
      },
    };
    assert.doesNotThrow(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("loser") }, racing as typeof fs));
    assert.match(record(artifacts).error, /racer/u);
    assert.deepEqual(tempsIn(artifacts), []);
  } finally {
    cleanup();
  }
});

test("a link failure other than an existing winner removes the temp and rethrows the link error", () => {
  const { artifacts, cleanup } = rig();
  try {
    const linkError = Object.assign(new Error("link refused"), { code: "EPERM" });
    const broken = { ...fs, linkSync() { throw linkError; } };
    assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("x") }, broken as typeof fs), linkError);
    assert.deepEqual(tempsIn(artifacts), []);
    assert.equal(fs.existsSync(path.join(artifacts, rejectedFile)), false);
  } finally {
    cleanup();
  }
});

test("a write failure and a close failure are both kept, and the temp is removed", () => {
  const { artifacts, cleanup } = rig();
  try {
    const writeError = new Error("write refused");
    const closeError = new Error("close refused");
    const broken = { ...fs, writeFileSync() { throw writeError; }, closeSync() { throw closeError; } };
    assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("x") }, broken as typeof fs), (error: unknown) => {
      assert.ok(error instanceof AggregateError, "write and close errors are kept together");
      assert.deepEqual(error.errors, [writeError, closeError]);
      return true;
    });
    assert.deepEqual(tempsIn(artifacts), []);
  } finally {
    cleanup();
  }
});

test("an existing winner that fails validation keeps that error when removing the temp also fails", () => {
  const { artifacts, cleanup } = rig();
  try {
    const planted = JSON.stringify({ version: 1, runDir: "/elsewhere", scenario, error: "old" });
    writeFileSync(path.join(artifacts, rejectedFile), planted);
    const unlinkError = new Error("unlink refused");
    const broken = { ...fs, unlinkSync() { throw unlinkError; } };
    assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("new") }, broken as typeof fs), (error: unknown) => {
      assert.ok(error instanceof AggregateError, "validation and removal errors are kept together");
      assert.equal(error.errors.length, 2);
      assert.ok(error.errors[0] instanceof Error && /wrong run|\/elsewhere|terminal record run/u.test(error.errors[0].message));
      assert.equal(error.errors[1], unlinkError);
      return true;
    });
    assert.equal(readFileSync(path.join(artifacts, rejectedFile), "utf8"), planted);
  } finally {
    cleanup();
  }
});

test("an unreadable existing winner rethrows its read error", () => {
  const { artifacts, cleanup } = rig();
  try {
    writeFileSync(path.join(artifacts, rejectedFile), "{}");
    const readError = new Error("read refused");
    const broken = { ...fs, readFileSync(file: fs.PathOrFileDescriptor, options?: unknown) {
      if (String(file).endsWith(rejectedFile)) throw readError;
      return fs.readFileSync(file, options as never);
    } };
    assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("x") }, broken as typeof fs), readError);
  } finally {
    cleanup();
  }
});

test("a request with bytes that are not UTF-8 is refused, and no digest is taken from its replaced text", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    const head = Buffer.from(JSON.stringify({ version: 1, runDir, scenario, token: "t" }).slice(0, -1) + ',"note":"', "utf8");
    writeFileSync(path.join(artifacts, requestFile), Buffer.concat([head, Buffer.from([0xff, 0xfe]), Buffer.from('"}')]));
    assert.throws(() => rejectTerminalEvidence({ artifacts, scenario, error: new Error("x") }));
    writeFileSync(path.join(artifacts, ackFile), JSON.stringify({ version: 1, token: "t", runDir, scenario, requestDigest: "0".repeat(64) }));
    assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }));
  } finally {
    cleanup();
  }
});

test("an acknowledgement with a wrong version, a wrong run or malformed bytes throws", () => {
  const { runDir, artifacts, cleanup } = rig();
  try {
    const raw = writeRequest(artifacts, runDir, "token-4");
    const ack = { version: 1, token: "token-4", runDir, scenario, requestDigest: digest(raw) };
    for (const planted of [{ ...ack, version: 2 }, { ...ack, runDir: "/elsewhere" }]) {
      writeFileSync(path.join(artifacts, ackFile), JSON.stringify(planted));
      assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }), Error, JSON.stringify(planted.version === 2 ? "version" : "run"));
    }
    writeFileSync(path.join(artifacts, ackFile), "{bad");
    assert.throws(() => hasTerminalAcknowledgement({ artifacts, scenario }), Error, "malformed");
  } finally {
    cleanup();
  }
});
