import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TEST_TIMEOUT_MS, loaderFor, TEST_FILE_FILTER, withFileLimit } from "./test-limit.ts";

/**
 * The per-file limit of `test-limit.ts`: Bun 1.4.2 applies a preload's `setDefaultTimeout` to the first file of a run
 * only, so the plugin puts the same call on line 1 of every test file. Only a child `bun test` of three files shows it
 * (a second and a third file each wait 600 ms under `--timeout 300`).
 */
// limit: 7 s = 5 x the measured 1.23 s whole child run (3 runs, 2026-12-06), rounded up to a second.
const CHILD_WATCHDOG_MS = 7_000;
const dir = mkdtempSync(join(tmpdir(), "test-limit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("withFileLimit prepends the limit call on the first line and keeps the line count", () => {
  const source = "a\nb\n";
  const prefix = `import { setDefaultTimeout as __testFileLimit } from "bun:test"; __testFileLimit(${DEFAULT_TEST_TIMEOUT_MS});`;
  expect(withFileLimit(source)).toBe(prefix + source);
  expect(withFileLimit(source).split("\n").length).toBe(source.split("\n").length);
});

test.each(["a.test.ts", "a.test.mjs", "a.test.tsx", "a.test.js", "a.test.cjs", "a_test.ts", "a.spec.ts", "a_spec.mts", "/x/y/b.test.ts"])(
  "TEST_FILE_FILTER matches the discovered test file %s",
  (path) => {
    expect(TEST_FILE_FILTER.test(path)).toBe(true);
  },
);

test.each(["a.ts", "a.test.json", "a.test.ts.map", "latest.ts", "a.testing.ts", "contest.ts"])(
  "TEST_FILE_FILTER skips the non-test file %s",
  (path) => {
    expect(TEST_FILE_FILTER.test(path)).toBe(false);
  },
);

test("loaderFor answers the Bun loader of each extension", () => {
  expect(loaderFor("a.ts")).toBe("ts");
  expect(loaderFor("a.mts")).toBe("ts");
  expect(loaderFor("a.cts")).toBe("ts");
  expect(loaderFor("a.tsx")).toBe("tsx");
  expect(loaderFor("a.js")).toBe("js");
  expect(loaderFor("a.mjs")).toBe("js");
  expect(loaderFor("a.cjs")).toBe("js");
  expect(loaderFor("a.jsx")).toBe("jsx");
});

test("a second and a third test file, not the first, get the repository's limit under a CLI --timeout of 300", () => {
  const fixtures: [string, string][] = [
    ["first.test.ts", `import test from "node:test";\ntest("first", () => {});\n`],
    ["second.test.ts", `import test from "node:test";\ntest("waits 600 ms in ts", async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });\n`],
    ["third.test.mjs", `import test from "node:test";\ntest("waits 600 ms in mjs", async () => { await new Promise((resolve) => setTimeout(resolve, 600)); });\n`],
  ];
  const files = fixtures.map(([name, source]) => {
    const file = join(dir, name);
    writeFileSync(file, source);
    return file;
  });
  const report = join(dir, "child.xml");
  const repositoryRoot = join(import.meta.dir, "..");
  const child = spawnSync(
    process.execPath,
    ["test", "--timeout", "300", ...files, "--reporter=junit", `--reporter-outfile=${report}`],
    { cwd: repositoryRoot, encoding: "utf8", timeout: CHILD_WATCHDOG_MS, killSignal: "SIGKILL" },
  );
  if ((child.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || child.signal !== null) {
    throw new Error(`the child bun test passed its ${CHILD_WATCHDOG_MS} ms watchdog:\n${child.stdout}\n${child.stderr}`);
  }
  if (!existsSync(report)) throw new Error(`the child bun test wrote no junit report (exit ${child.status}):\n${child.stdout}\n${child.stderr}`);
  const xml = readFileSync(report, "utf8");
  for (const name of ["first", "waits 600 ms in ts", "waits 600 ms in mjs"]) {
    expect(xml).toContain(`name="${name}"`);
  }
  const failed = [...xml.matchAll(/<testcase name="([^"]*)"[^>]*?(?:\/>|>([\s\S]*?)<\/testcase>)/gu)]
    .filter((match) => /<failure\b/u.test(match[2] ?? ""))
    .map((match) => match[1]);
  expect(failed, "the failing cases of the child run").toEqual([]);
});
