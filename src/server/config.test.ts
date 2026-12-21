import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { DEFAULT_DATA_ROOT, parseHostOptions } from "./config.js";
import { RUNTIME_RESTART } from "./runtime-liveness.js";
import { DEFAULT_SIGN_SETTINGS } from "../runtime/sign-watch.js";

test("defaults to persistent personal bot data, and to no unrestricted JavaScript execution", () => {
  const options = parseHostOptions([]);

  assert.deepEqual(options.botData, {
    storage: {
      kind: "persistent",
      root: path.resolve(DEFAULT_DATA_ROOT),
    },
    scope: "bot",
  });
  assert.equal(options.debugExecuteJavaScript, false);
  assert.equal(options.neoforgeComponents, null);
  // Debug execution is reachable only through its own explicit flag.
  assert.equal(parseHostOptions(["--debug-execute-javascript"]).debugExecuteJavaScript, true);
});

test("temporary bot data has no meaningless persistent root", () => {
  const options = parseHostOptions([
    "--bot-data-persistence",
    "temporary",
    "--data-root",
    "ignored-for-temporary-data",
  ]);

  assert.deepEqual(options.botData, {
    storage: { kind: "temporary" },
    scope: "bot",
  });
});

test("rejects unknown bot-data choices at the host boundary", () => {
  assert.throws(
    () => parseHostOptions(["--bot-data-persistence", "sometimes"]),
    /--bot-data-persistence must be one of persistent, temporary/,
  );
  assert.throws(
    () => parseHostOptions(["--bot-data-scope", "team"]),
    /--bot-data-scope must be one of bot, shared/,
  );
});

test("the chat command prefix is off unless given, and a prefix that is not one chat line is refused", () => {
  assert.equal(parseHostOptions([]).chatCommandPrefix, null);
  assert.equal(parseHostOptions(["--chat-command-prefix", "!"]).chatCommandPrefix, "!");
  assert.equal(parseHostOptions(["--chat-command-prefix", "!b"]).chatCommandPrefix, "!b");
  for (const refused of ["", "/x", "a b", "!!!!", " "]) {
    assert.throws(
      () => parseHostOptions(["--chat-command-prefix", refused]),
      /--chat-command-prefix must be 1 to 3 characters, with no whitespace, not starting with "\/"/,
      JSON.stringify(refused),
    );
  }
});

test("the restart settings default to the runtime's", () => {
  assert.deepEqual(parseHostOptions([]).restart, RUNTIME_RESTART);
});

test("restart flags set the delays, attempts and reset time", () => {
  const { restart } = parseHostOptions([
    "--restart-delays-ms", "0-0,1000-2000",
    "--restart-attempts", "3",
    "--restart-reset-after-ms", "60000",
  ]);
  assert.deepEqual(restart, {
    delays: [{ minMs: 0, maxMs: 0 }, { minMs: 1000, maxMs: 2000 }],
    attempts: 3,
    healthyMs: 60000,
  });
});

test("bad restart flags are refused at start, naming the flag", () => {
  // 2147483648 does not fit a timer: the runtime would restart after 1 ms while the failure promised a date years away.
  for (const refused of ["5000-0", "abc", "", "0-5000,", "-1-5", "1.5-2", "0-2147483648"]) {
    assert.throws(
      () => parseHostOptions([`--restart-delays-ms=${refused}`]),
      (error: Error) =>
        /--restart-delays-ms must be a comma list of <min>-<max> whole milliseconds with min <= max/.test(error.message) &&
        error.message.includes(`received ${JSON.stringify(refused)}`),
      JSON.stringify(refused),
    );
  }
  assert.throws(() => parseHostOptions(["--restart-attempts", "0"]), /--restart-attempts must be a positive integer/);
  assert.throws(() => parseHostOptions(["--restart-reset-after-ms=-1"]), /--restart-reset-after-ms must be a positive integer/);
});

test("no sign flag leaves the sign settings to the runtime's defaults", () => {
  assert.equal(parseHostOptions([]).signs, undefined);
});

test("sign flags parse with their bounds and defaults", () => {
  const signs = parseHostOptions(["--sign-scan-cap", "8", "--claim-radius", "0"]).signs;
  assert.deepEqual(signs, {
    ...DEFAULT_SIGN_SETTINGS,
    scanCap: 8,
    claim: { ...DEFAULT_SIGN_SETTINGS.claim, radius: 0 },
  });
  const bounds: readonly [flag: string, min: number, max: number][] = [
    ["--sign-scan-distance", 1, 64],
    ["--sign-scan-cap", 1, 64],
    ["--sign-scan-move", 1, 32],
    ["--sign-refresh-minutes", 1, 1440],
    ["--claim-radius", 0, 16],
    ["--claim-scan-side", 4, 32],
    ["--claim-scan-cells", 64, 32768],
  ];
  for (const [flag, min, max] of bounds) {
    const message = new RegExp(`${flag} must be a whole number from ${min} to ${max}`);
    // `--flag=value`: parseArgs takes `-1` after a space for a flag of its own.
    assert.doesNotThrow(() => parseHostOptions([`${flag}=${min}`]), `${flag} ${min}`);
    assert.doesNotThrow(() => parseHostOptions([`${flag}=${max}`]), `${flag} ${max}`);
    assert.throws(() => parseHostOptions([`${flag}=${min - 1}`]), message);
    assert.throws(() => parseHostOptions([`${flag}=${max + 1}`]), message);
    assert.throws(() => parseHostOptions([`${flag}=2.5`]), message);
    assert.throws(() => parseHostOptions([`${flag}=`]), message);
  }
  const all = parseHostOptions([
    "--sign-scan-distance", "20", "--sign-scan-cap", "4", "--sign-scan-move", "2", "--sign-refresh-minutes", "30",
    "--claim-radius", "6", "--claim-scan-side", "8", "--claim-scan-cells", "512",
  ]).signs;
  assert.deepEqual(all, { scanDistance: 20, scanCap: 4, scanMove: 2, refreshMinutes: 30, claim: { radius: 6, scanSide: 8, scanCells: 512 } });
});
