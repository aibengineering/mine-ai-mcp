import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkRun, gitProgram, importerReport, importerTestCommand, missingGitMessage, parseCheckArgs, runAllInSlot, siblingTests, suiteTestCommand, suiteTestPaths, suiteTestRoots, typecheckPlan } from "./check.js";
import { dataReadReport, malformedReport, planDataReads, unmatchedReport } from "./data-readers.js";
import { aliasesFromPackageJson, buildReverseGraph, IMPORTER_DEPTH, IMPORTER_TEST_CAP, testsReachedBy } from "./import-graph.js";
import { DEFAULT_TEST_TIMEOUT_MS } from "./test-limit.js";

function checkout(layout: "directory" | "file" | "none", content = ""): string {
  const root = mkdtempSync(join(tmpdir(), "check-git-"));
  if (layout === "directory") mkdirSync(join(root, ".git"));
  if (layout === "file") writeFileSync(join(root, ".git"), content);
  return root;
}

test("git program follows the checkout's gitdir layout", () => {
  const cases = [
    ["directory", "", "git"],
    ["file", "gitdir: D:/minecraft/mcp/mine-ai-mcp/.git/worktrees/x\n", "git.exe"],
    ["file", "gitdir: D:\\repo\\.git\\worktrees\\x\r\n", "git.exe"],
    ["file", "gitdir: /mnt/d/repo/.git/worktrees/x\n", "git"],
    ["none", "", "git"],
  ] as const;
  for (const [layout, content, expected] of cases) expect(gitProgram(checkout(layout, content))).toBe(expected);
});

test("missing git.exe gives a clear message, not an empty change list", () => {
  expect(missingGitMessage("git.exe")).toContain("git.exe");
  expect(missingGitMessage("git.exe")).toContain("Windows gitdir");
});

test("check arguments: a base, --depth, both, none", () => {
  expect(parseCheckArgs([])).toEqual({ base: undefined, depth: IMPORTER_DEPTH });
  expect(parseCheckArgs(["origin/main"])).toEqual({ base: "origin/main", depth: IMPORTER_DEPTH });
  expect(parseCheckArgs(["--depth", "0"])).toEqual({ base: undefined, depth: 0 });
  expect(parseCheckArgs(["HEAD~1", "--depth", "3"])).toEqual({ base: "HEAD~1", depth: 3 });
});

test("a --depth that is not a whole number is refused", () => {
  expect(() => parseCheckArgs(["--depth", "two"])).toThrow("--depth");
  expect(() => parseCheckArgs(["--depth"])).toThrow("--depth");
});

test("the importer summary counts direct, deeper and dropped tests and names each origin", () => {
  const lines = importerReport(
    {
      tests: [
        { file: "src/a.test.ts", depth: 1, from: "src/a.ts" },
        { file: "src/m.test.ts", depth: 2, from: "src/a.ts" },
      ],
      dropped: 3,
      depthOneOverCap: false,
      outsideSuite: ["scenarios/flat/x.test.ts"],
      stringOnly: 0,
    },
    ["src/broken.ts"],
  );
  expect(lines[0]).toBe(
    `check: importers: 2 test file(s) (1 changed or direct, 1 at depth 2 or more, 3 dropped over the cap of ${IMPORTER_TEST_CAP}: bun run test for all)`,
  );
  expect(lines).toContain("  src/m.test.ts <- src/a.ts (2)");
  expect(lines).toContain("check: scenarios/flat/x.test.ts is reached but outside bun run test: not run");
  expect(lines).toContain("check: cannot parse src/broken.ts: its imports are not followed");
});

test("direct tests alone over the cap are named in the summary", () => {
  const tests = Array.from({ length: 2 }, (_, i) => ({ file: `src/t${i}.test.ts`, depth: 1, from: "src/a.ts" }));
  const lines = importerReport({ tests, dropped: 4, depthOneOverCap: true, outsideSuite: [], stringOnly: 0 }, []);
  expect(lines).toContain(`check: depths 0 and 1 alone are 2 test files, over the cap of ${IMPORTER_TEST_CAP}`);
});

test("a test reached only through a string path is named in the summary, with its count", () => {
  const tests = [{ file: "tests/minecraft/drivers/productive-progress.test.ts", depth: 2, from: "tests/minecraft/client-host.ts" }];
  const lines = importerReport({ tests, dropped: 0, depthOneOverCap: false, outsideSuite: [], stringOnly: 1 }, []);
  expect(lines).toContain("check: 1 test file(s) reached only through a string path (a name in its source, not an import): run by check");
  const none = importerReport({ tests, dropped: 0, depthOneOverCap: false, outsideSuite: [], stringOnly: 0 }, []);
  expect(none.some((line) => line.includes("reached only through a string path"))).toBe(false);
});

test("the suite call of check passes the 30 s limit before its paths; the arguments after --all stay last", () => {
  const limit = ["--timeout", String(DEFAULT_TEST_TIMEOUT_MS)];
  expect(suiteTestCommand(["./src", "./brain"], [])).toEqual(["bun", "test", ...limit, "./src", "./brain"]);
  expect(suiteTestCommand(["./src"], ["--coverage", "--coverage-dir=coverage"])).toEqual(["bun", "test", ...limit, "./src", "--coverage", "--coverage-dir=coverage"]);
});

test("the importer call of check passes the 30 s limit before its test files, each as ./<file>", () => {
  expect(importerTestCommand(["src/a.test.ts", "brain/b.test.ts"])).toEqual(["bun", "test", "--timeout", String(DEFAULT_TEST_TIMEOUT_MS), "./src/a.test.ts", "./brain/b.test.ts"]);
});

test("suite roots include both scenario test directories", () => {
  const command = suiteTestCommand(suiteTestPaths(), []);
  expect(command).toContain("./scenarios/src");
  expect(command).toContain("./scenarios/default");
});

test("typechecks the projects with changed files and those importing them, each once, in project order", () => {
  const plan = typecheckPlan(["src/a.ts", "src/b.ts"], new Map([["tests/", "tests/x.ts"], ["src/", "src/c.ts"], ["scenarios/", "scenarios/src/s.ts"]]));
  expect(plan).toEqual([
    { script: "typecheck", reason: "changed" },
    { script: "typecheck:scenarios", reason: "scenarios/src/s.ts imports a changed file" },
    { script: "typecheck:tests", reason: "tests/x.ts imports a changed file" },
  ]);
});

test("a scripts/ change typechecks scripts/ (Bun types)", () => {
  expect(typecheckPlan(["scripts/check.ts"], new Map())).toEqual([{ script: "typecheck:scripts", reason: "changed" }]);
});

test("the test beside a changed file runs only inside the suite's test paths", () => {
  const cases = [
    { files: ["src/a.ts", "src/b.test.ts", "scenarios/flat/combat/reflex.ts", "scenarios/flat/x.test.ts"], roots: ["src/", "scenarios/src/"], expected: ["src/a.test.ts", "src/b.test.ts"] },
    { files: ["scenarios/default/nether/fortress-withdrawal.ts", "scenarios/flat/x.test.ts"], roots: suiteTestRoots(), expected: ["scenarios/default/nether/fortress-withdrawal.test.ts"] },
  ];
  for (const { files, roots, expected } of cases) expect(siblingTests(files, roots)).toEqual(expected);
});

test("config changes and source changes together typecheck the union, each once, a source change keeping its own reason", () => {
  const configs = new Map([["scenarios/", "tests/tsconfig.json changed (scenarios/tsconfig.json extends it)"], ["tests/", "tests/tsconfig.json changed"]]);
  const plan = typecheckPlan(["src/a.ts", "tests/x.ts"], new Map([["brain/", "brain/b.ts"]]), configs);
  expect(plan).toEqual([
    { script: "typecheck", reason: "changed" },
    { script: "typecheck:scenarios", reason: "tests/tsconfig.json changed (scenarios/tsconfig.json extends it)" },
    { script: "typecheck:tests", reason: "changed" },
    { script: "typecheck:brain", reason: "brain/b.ts imports a changed file" },
  ]);
});

test("a config-only change typechecks the projects it selects with no source file", () => {
  const plan = typecheckPlan([], new Map(), new Map([["tests/", "bun.lock changed"]]));
  expect(plan).toEqual([{ script: "typecheck:tests", reason: "bun.lock changed" }]);
});

// The declaration marker is built here so no line of this file starts with it: the scan of the suite's sources would read it.
const MARK = "// check-reads:";
const SCENARIO_GLOB = "tests/minecraft/scenarios/**/*.yaml";

/** An in-memory tree: the plan of what a change selects, then the tests the import graph reaches from the plan's starts. */
function dataReadTree(sources: Record<string, string>, extraFiles: readonly string[], changed: readonly string[], options: { cap?: number } = {}) {
  const map = new Map(Object.entries(sources));
  const files = [...map.keys(), ...extraFiles];
  const plan = planDataReads(changed, map, files);
  const graph = buildReverseGraph(map, { known: new Set([...files, ...changed]), aliases: aliasesFromPackageJson({}) });
  const reached = testsReachedBy(plan.starts, graph, { depth: IMPORTER_DEPTH, cap: options.cap ?? IMPORTER_TEST_CAP, testRoots: ["tests/"] });
  return { plan, reached };
}

const READER_TREE = {
  "tests/minecraft/arena/all-scenarios.ts": `${MARK} ${SCENARIO_GLOB}\nexport const all = 1;\n`,
  "tests/minecraft/arena/shift.test.ts": `import { all } from "./all-scenarios.ts";\nconsole.log(all);\n`,
  "tests/minecraft/arena/census.test.ts": `import { all } from "./all-scenarios.ts";\nconsole.log(all);\n`,
  "tests/minecraft/other.test.ts": `export const other = 1;\n`,
};
const YAML = "tests/minecraft/scenarios/air/breathe.yaml";

test("a changed or deleted scenario YAML runs the tests importing the file that reads it, and names the data file and its reader", () => {
  for (const existing of [[YAML], []]) {
    const { plan, reached } = dataReadTree(READER_TREE, existing, [YAML]);
    expect(plan.reads).toEqual([{ data: YAML, reader: "tests/minecraft/arena/all-scenarios.ts" }]);
    expect(reached.tests.map((entry) => entry.file)).toEqual(["tests/minecraft/arena/census.test.ts", "tests/minecraft/arena/shift.test.ts"]);
    expect(dataReadReport(plan.reads)).toEqual([`  ${YAML} via tests/minecraft/arena/all-scenarios.ts`]);
  }
});

test("a changed file no declared glob matches selects nothing", () => {
  const { plan, reached } = dataReadTree(READER_TREE, ["docs/notes.md", "tests/minecraft/contract/scenarios/x.yaml"], ["docs/notes.md", "tests/minecraft/contract/scenarios/x.yaml"]);
  expect(plan.reads).toEqual([]);
  expect(plan.starts).toEqual([]);
  expect(reached.tests).toEqual([]);
});

test("two readers matching one file are both started and both named", () => {
  const sources = { ...READER_TREE, "tests/minecraft/lanes.ts": `${MARK} tests/minecraft/**/*.yaml\n`, "tests/minecraft/lanes.test.ts": `import "./lanes.ts";\n` };
  const { plan, reached } = dataReadTree(sources, [YAML], [YAML]);
  expect(plan.reads.map((read) => read.reader)).toEqual(["tests/minecraft/arena/all-scenarios.ts", "tests/minecraft/lanes.ts"]);
  expect(plan.starts).toEqual(["tests/minecraft/arena/all-scenarios.ts", "tests/minecraft/lanes.ts"]);
  expect(reached.tests.map((entry) => entry.file)).toContain("tests/minecraft/lanes.test.ts");
});

test("a declaration in a test file selects that test itself", () => {
  const sources = { "tests/minecraft/contract/setup.test.ts": `import "x";\n${MARK} tests/minecraft/contract/scenarios/*.yaml\n` };
  const changed = ["tests/minecraft/contract/scenarios/a.yaml"];
  const { reached } = dataReadTree(sources, changed, changed);
  expect(reached.tests).toEqual([{ file: "tests/minecraft/contract/setup.test.ts", depth: 0, from: "tests/minecraft/contract/setup.test.ts" }]);
});

test("a glob lists several globs, matches any depth with ** and one segment with *", () => {
  const sources = { "tests/r.ts": `${MARK} data/*.json, deep/**/*.yaml\n` };
  const reads = (changed: string[]) => planDataReads(changed, new Map(Object.entries(sources)), changed).reads.length;
  expect(reads(["data/a.json"])).toBe(1);
  expect(reads(["data/sub/a.json"])).toBe(0);
  expect(reads(["deep/a.yaml"])).toBe(1);
  expect(reads(["deep/x/y/a.yaml"])).toBe(1);
  expect(reads(["deep/a.yaml.bak"])).toBe(0);
});

test("a malformed declaration is reported with its file and line, and its globs are not used", () => {
  const sources = new Map([
    ["tests/a.ts", `export {};\n${MARK}\n`],
    ["tests/b.ts", `${MARK} data/*.yaml data/b.yaml\n`],
    ["tests/c.ts", `${MARK} /etc/passwd\n`],
    ["tests/d.ts", `${MARK} ../x/*.yaml\n`],
    ["tests/e.ts", `${MARK} data/a.yaml,, data/b.yaml\n`],
  ]);
  const plan = planDataReads(["data/a.yaml", "data/b.yaml"], sources, ["data/a.yaml", "data/b.yaml"]);
  expect(plan.malformed.map((entry) => `${entry.file}:${entry.line}`)).toEqual(["tests/a.ts:2", "tests/b.ts:1", "tests/c.ts:1", "tests/d.ts:1", "tests/e.ts:1"]);
  expect(plan.reads).toEqual([]);
  expect(malformedReport(plan.malformed)[0]).toContain("tests/a.ts:2");
});

test("the marker inside code or after other text is not a declaration", () => {
  const sources = new Map([["tests/a.ts", `const text = "${MARK} data/*.yaml";\nfoo(); ${MARK} data/*.yaml\n`]]);
  const plan = planDataReads(["data/a.yaml"], sources, ["data/a.yaml"]);
  expect(plan).toMatchObject({ reads: [], malformed: [] });
});

test("a well-formed glob matching no file is listed as stale, a glob matching a deleted path is not", () => {
  const sources = new Map([["tests/a.ts", `${MARK} gone/*.yaml, there/*.yaml\n`]]);
  const plan = planDataReads(["there/x.yaml"], sources, ["tests/a.ts"]);
  expect(plan.unmatched).toEqual([{ reader: "tests/a.ts", glob: "gone/*.yaml" }]);
  expect(unmatchedReport(plan.unmatched)[0]).toContain("gone/*.yaml");
  expect(planDataReads([], sources, ["gone/a.yaml", "there/b.yaml"]).unmatched).toEqual([]);
});

test("the tests a data file reaches count against the cap like any importer's", () => {
  const sources: Record<string, string> = { "tests/lib.ts": `${MARK} data/*.yaml\n`, "tests/mid.ts": `import "./lib.ts";\n` };
  for (const name of ["a", "b", "c"]) sources[`tests/${name}.test.ts`] = `import "./mid.ts";\n`;
  sources["tests/direct.test.ts"] = `import "./lib.ts";\n`;
  const { reached } = dataReadTree(sources, ["data/x.yaml"], ["data/x.yaml"], { cap: 2 });
  expect(reached.tests.map((entry) => entry.file)).toEqual(["tests/direct.test.ts"]);
  expect(reached.dropped).toBe(3);
});

test("a near-miss of the marker is reported, not ignored", () => {
  for (const line of ["//check-reads: data/*.yaml", "// check-reads : data/*.yaml", "//  check-reads: data/*.yaml", "/* check-reads: data/*.yaml */"]) {
    const plan = planDataReads(["data/a.yaml"], new Map([["tests/r.ts", `${line}\n`]]), ["data/a.yaml"]);
    expect({ line, reads: plan.reads.length, malformed: plan.malformed.length }).toEqual({ line, reads: 0, malformed: 1 });
  }
});

test("a change to a module the daemon test reads alone selects the daemon test, read from its real declaration", () => {
  const DAEMON_TEST = "tests/minecraft/shared/daemon.test.ts";
  const daemonSource = readFileSync(new URL(`../${DAEMON_TEST}`, import.meta.url), "utf8");
  const daemonModules = [
    "tests/minecraft/shared/protocol.ts",
    "tests/minecraft/shared/submission-handler.ts",
    "tests/minecraft/shared/scheduler-types.ts",
    "tests/minecraft/shared/scheduler-trial.ts",
    "tests/minecraft/shared/scheduler.ts",
    "tests/minecraft/shared/result-class.ts",
    "tests/minecraft/shared/trial.ts",
  ];
  for (const changed of daemonModules) {
    const { plan, reached } = dataReadTree({ [DAEMON_TEST]: daemonSource }, [], [changed]);
    expect({ changed, reads: plan.reads }).toEqual({ changed, reads: [{ data: changed, reader: DAEMON_TEST }] });
    expect({ changed, tests: reached.tests.map((entry) => entry.file) }).toEqual({ changed, tests: [DAEMON_TEST] });
  }
});

test("the next step is named in what check prints about a stale or malformed declaration", () => {
  expect(unmatchedReport([{ reader: "tests/a.ts", glob: "gone/*.yaml" }])[0]).toContain("fix or remove");
  expect(malformedReport([{ file: "tests/a.ts", line: 2, reason: "empty glob", text: "x" }])[0]).toContain("fix or remove");
});

const slotRoots: string[] = [];
const slotHolders: { proc: Bun.Subprocess; pid?: number }[] = [];
afterAll(() => {
  for (const holder of slotHolders) {
    if (holder.pid !== undefined) stopPid(holder.pid);
    holder.proc.kill();
  }
  for (const root of slotRoots) rmSync(root, { recursive: true, force: true });
});

function stopPid(pid: number): void {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // already exited
  }
}

function slotLockFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "check-slot-"));
  slotRoots.push(dir);
  return join(dir, "unit.lock");
}

/**
 * Another process holding `lock` as a real flock. It is registered before its first output is read, so a failed set-up
 * still gets cleaned up; `exec` makes `sleep` the process that holds the slot, and its pid is the one printed.
 */
async function holdSlot(lock: string): Promise<{ pid: number; stop(): void }> {
  const proc = Bun.spawn(["flock", lock, "sh", "-c", "echo $$; exec sleep 30"], { stdout: "pipe", stderr: "ignore" });
  const holder: { proc: Bun.Subprocess; pid?: number } = { proc };
  slotHolders.push(holder);
  const reader = proc.stdout.getReader();
  const first = await reader.read();
  reader.releaseLock();
  const pid = Number(new TextDecoder().decode(first.value).trim());
  holder.pid = pid;
  return { pid, stop: () => stopPid(pid) };
}

/** The holder file `runInSlot` reads for the named holder. */
function writeNamedHolder(lock: string, pid: number): void {
  writeFileSync(`${lock}.holder`, JSON.stringify({ pid, root: "/work/holder", since: "2026-11-18T09:00:00.000Z" }));
}

const NAMED_HOLDER_LINE = (pid: number): string =>
  `test:fast: waiting for the unit slot, held by pid ${pid}, /work/holder, since 2026-11-18T09:00:00.000Z`;

test("--all waits while a named run holds the slot, runs its queued command once the holder goes, and returns that exit", async () => {
  const lock = slotLockFile();
  const holder = await holdSlot(lock);
  writeNamedHolder(lock, holder.pid);
  const lines: string[] = [];
  const { promise: waiting, resolve: sawWaiting } = Promise.withResolvers<void>();
  const marker = join(dirname(lock), "queued-ran");
  let suiteRuns = 0;
  const run = runAllInSlot({
    slot: true,
    env: { PATH: process.env.PATH },
    lock,
    say: (line) => {
      lines.push(line);
      sawWaiting();
    },
    queued: ["sh", "-c", `echo ran > ${marker}; exit 4`],
    here: () => {
      suiteRuns++;
      return 0;
    },
  });
  await waiting;
  expect(existsSync(marker)).toBe(false);
  holder.stop();
  expect(await run).toBe(4);
  expect(readFileSync(marker, "utf8")).toBe("ran\n");
  expect(suiteRuns).toBe(0);
  expect(lines).toEqual([NAMED_HOLDER_LINE(holder.pid)]);
});

test("bun run test prints the named holder and waits: no typecheck or suite line before the slot is free", async () => {
  const lock = slotLockFile();
  const holder = await holdSlot(lock);
  writeNamedHolder(lock, holder.pid);
  const env: Record<string, string | undefined> = { ...process.env, MINE_AI_TEST_SLOT_LOCK: lock };
  delete env.MINE_AI_TEST_SLOT_HELD;
  const check = Bun.spawn([process.execPath, join(import.meta.dir, "check.ts"), "--all"], {
    cwd: join(import.meta.dir, ".."),
    env,
    stdout: "pipe",
    stderr: "ignore",
  });
  const decoder = new TextDecoder();
  let text = "";
  // the output's own state ends the read: the waiting line, or a typecheck line that would mean it ran at once
  for await (const chunk of check.stdout) {
    text += decoder.decode(chunk);
    if (text.includes("waiting for the unit slot") || text.includes("$ bun run")) break;
  }
  check.kill();
  await check.exited;
  holder.stop();
  expect(text).toContain(NAMED_HOLDER_LINE(holder.pid));
  expect(text).not.toContain("$ bun run");
});

const SLOT_BYPASSES: { name: string; options: { slot: boolean; env: NodeJS.ProcessEnv } }[] = [
  { name: "--no-slot", options: { slot: false, env: { PATH: process.env.PATH } } },
  { name: "MINE_AI_TEST_SLOT_HELD=1 (no nested lock)", options: { slot: true, env: { PATH: process.env.PATH, MINE_AI_TEST_SLOT_HELD: "1" } } },
];
for (const { name, options } of SLOT_BYPASSES) {
  test(`${name} runs the suite at once while a named run holds the slot, the slot still held after`, async () => {
    const lock = slotLockFile();
    const holder = await holdSlot(lock);
    writeNamedHolder(lock, holder.pid);
    const lines: string[] = [];
    const code = await runAllInSlot({ ...options, lock, say: (line) => lines.push(line), queued: ["sh", "-c", "exit 4"], here: () => 7 });
    expect(code).toBe(7);
    expect(lines).toEqual([]);
    expect(Bun.spawnSync(["flock", "--nonblock", "--conflict-exit-code", "75", lock, "true"]).exitCode).toBe(75);
    holder.stop();
  });
}

test("the default check takes no slot; --all takes it, and --no-slot is check's own flag, not bun test's", () => {
  expect(checkRun([])).toEqual({ mode: "quick" });
  expect(checkRun(["origin/main", "--depth", "0"])).toEqual({ mode: "quick" });
  expect(checkRun(["--all"])).toEqual({ mode: "all", slot: true, testArgs: [] });
  expect(checkRun(["--all", "--no-slot", "--coverage"])).toEqual({ mode: "all", slot: false, testArgs: ["--coverage"] });
});
