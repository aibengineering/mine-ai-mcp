/**
 * `bun run check`: the quick loop. Typechecks the projects with changed files or with files importing them (type-only
 * imports included), and runs the tests next to the changed files (`x.ts` → `x.test.ts`) plus the tests that load
 * them through up to `IMPORTER_DEPTH` importers (`--depth <n>`; `--depth 0` = next-to only): uncommitted work by
 * default, `bun run check origin/main` for the whole branch. A changed data file (a scenario YAML...) counts as a change
 * of the module declaring that it reads it (`// check-reads: <glob>`, `scripts/data-readers.ts`): its importers' tests run.
 * A test that names a changed file in a string (an `--eval` probe, a spawned driver) counts as its importer too, never
 * as an import: it adds tests and never drops one the imports select.
 * `bun run test` (`--all`): every project present in this checkout (the monitor is not in every one); arguments after
 * `--all` go to its `bun test` call (`bun run test -- --coverage`). It queues for the unit slot as `test:fast` does
 * (the same lock; `--no-slot` skips the queue).
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import * as os from "node:os";
import { join, resolve } from "node:path";
import { enforceModules } from "./modules-guard.ts";
import {
  aliasesFromPackageJson,
  buildReverseGraph,
  IMPORTER_DEPTH,
  IMPORTER_TEST_CAP,
  projectsImporting,
  testsReachedBy,
  type ReverseGraph,
  type TestsReached,
} from "./import-graph.js";
import { dataReadReport, malformedReport, planDataReads, unmatchedReport, type DataReadPlan } from "./data-readers.js";
import { configFiles, configTypechecks, TSCONFIG_FILE, tsconfigExtends } from "./tsconfig-selection.js";
import { DEFAULT_TEST_TIMEOUT_MS } from "./test-limit.js";
import { needsSlot, releaseHolder, runInSlot, slotLockPath, writeHolder } from "./test-fast-slot.js";

export const PROJECTS: readonly { readonly dir: string; readonly typecheck: string; readonly tests: readonly string[] }[] = [
  { dir: "src/", typecheck: "typecheck", tests: ["./src"] },
  { dir: "scenarios/", typecheck: "typecheck:scenarios", tests: ["./scenarios/src", "./scenarios/default"] },
  { dir: "tests/", typecheck: "typecheck:tests", tests: ["./tests"] },
  { dir: "brain/", typecheck: "typecheck:brain", tests: ["./brain"] },
  { dir: "launcher/", typecheck: "typecheck:launcher", tests: ["./launcher"] },
  { dir: "monitor/", typecheck: "typecheck:monitor", tests: ["./monitor"] },
  { dir: "scripts/", typecheck: "typecheck:scripts", tests: ["./scripts"] },
];

/**
 * A worktree's `.git` is a file `gitdir: <path>`; created from Windows the path is `D:/...`, which git inside WSL cannot
 * resolve ("not a git repository"). Then the Windows git (`git.exe`, reachable from WSL by interop) is the one that works.
 */
export function gitProgram(root: string = process.cwd()): "git" | "git.exe" {
  const dotGit = join(root, ".git");
  try {
    if (!statSync(dotGit).isFile()) return "git";
    return /^gitdir:\s*[A-Za-z]:[\\/]/u.test(readFileSync(dotGit, "utf8")) ? "git.exe" : "git";
  } catch {
    return "git";
  }
}

export function missingGitMessage(program: string): string {
  return `check: cannot run ${program}. This worktree's .git file holds a Windows gitdir that WSL git cannot read, so the Windows git (git.exe) is needed on the WSL PATH; refusing to report "no changed file".`;
}

/** `check [<base>] [--depth <n>]`; throws on a `--depth` that is not a whole number. */
export function parseCheckArgs(args: readonly string[]): { base: string | undefined; depth: number } {
  let base: string | undefined;
  let depth = IMPORTER_DEPTH;
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== "--depth") {
      base = args[i];
      continue;
    }
    const value = args[++i];
    if (value === undefined || !/^\d+$/u.test(value)) throw new Error(`check: --depth needs a whole number, got ${value ?? "nothing"}`);
    depth = Number(value);
  }
  return { base, depth };
}

/** The lines `check` prints about the importer tests before running them. */
export function importerReport(reached: TestsReached, unparsed: readonly string[]): string[] {
  const direct = reached.tests.filter((entry) => entry.depth <= 1).length;
  const dropped = reached.dropped > 0 ? `, ${reached.dropped} dropped over the cap of ${IMPORTER_TEST_CAP}: bun run test for all` : "";
  const lines = [`check: importers: ${reached.tests.length} test file(s) (${direct} changed or direct, ${reached.tests.length - direct} at depth 2 or more${dropped})`];
  if (reached.depthOneOverCap) lines.push(`check: depths 0 and 1 alone are ${direct} test files, over the cap of ${IMPORTER_TEST_CAP}`);
  if (reached.stringOnly > 0) {
    lines.push(`check: ${reached.stringOnly} test file(s) reached only through a string path (a name in its source, not an import): run by check`);
  }
  for (const entry of reached.tests) lines.push(`  ${entry.file} <- ${entry.from} (${entry.depth})`);
  for (const file of reached.outsideSuite) lines.push(`check: ${file} is reached but outside bun run test: not run`);
  for (const file of unparsed) lines.push(`check: cannot parse ${file}: its imports are not followed`);
  return lines;
}

function git(...args: string[]): string[] {
  const program = gitProgram();
  let result: Bun.SyncSubprocess<"pipe", "pipe">;
  try {
    result = Bun.spawnSync([program, ...args], { stdout: "pipe", stderr: "pipe" });
  } catch {
    console.error(missingGitMessage(program));
    process.exit(1);
  }
  if (!result.success) {
    console.error(`check: ${program} ${args.join(" ")} failed: ${result.stderr.toString().trim()}`);
    process.exit(1);
  }
  return result.stdout.toString().split("\n").map((line) => line.replace(/\r$/u, "")).filter((line) => line.length > 0);
}

function run(command: string[]): boolean {
  console.log(`$ ${command.join(" ")}`);
  return Bun.spawnSync(command, { stdout: "inherit", stderr: "inherit" }).success;
}

function inProject(file: string): boolean {
  return PROJECTS.some((project) => file.startsWith(project.dir));
}

/** Every path changed since `base` plus untracked ones, deleted paths included (a rename gives its old path too). */
function changedPaths(base: string): string[] {
  return [...new Set([...git("diff", "--name-only", "--no-renames", base), ...git("ls-files", "--others", "--exclude-standard")])];
}

/** The changed `.ts`/`.tsx`/`.json` paths inside the projects. */
function projectPaths(paths: readonly string[]): string[] {
  return paths.filter((file) => /\.(ts|tsx|json)$/u.test(file) && inProject(file));
}

/** The typechecks the changed configs select; the tsconfig files are read only when a changed one can pull in others. */
function configSelection(changedRaw: readonly string[], projectDirs: readonly string[]): ReturnType<typeof configTypechecks> {
  if (!changedRaw.some((file) => TSCONFIG_FILE.test(file))) return configTypechecks(changedRaw, new Map(), projectDirs);
  const files = git("ls-files", "--cached", "--others", "--exclude-standard").filter((file) => TSCONFIG_FILE.test(file) && existsSync(file));
  const { extendsOf, unparsed } = tsconfigExtends(new Map(files.map((file) => [file, readFileSync(file, "utf8")] as const)));
  for (const file of unparsed) console.log(`check: cannot parse ${file}: the configs extending it are not followed`);
  return configTypechecks(changedRaw, extendsOf, projectDirs);
}

/** Every tracked or untracked file (a tracked file deleted in the tree included). */
function repositoryFiles(): string[] {
  return git("ls-files", "--cached", "--others", "--exclude-standard");
}

/** The reverse import graph of the projects' sources, each read once; `deleted` stay resolvable. */
function repositoryGraph(files: readonly string[], deleted: readonly string[]): ReverseGraph {
  const present = files.filter((file) => inProject(file) && existsSync(file));
  const sources = new Map(present.filter((file) => /\.tsx?$/u.test(file)).map((file) => [file, readFileSync(file, "utf8")] as const));
  const known = new Set([...present, ...deleted]);
  return buildReverseGraph(sources, { known, aliases: aliasesFromPackageJson(JSON.parse(readFileSync("package.json", "utf8"))) });
}

/** The project sources naming the marker (one `git grep`, so a change with no source file reads none of the others). */
function declaringSources(): Map<string, string> {
  const files = git("grep", "-l", "--untracked", "-e", "check-reads", "--", "*.ts", "*.tsx").filter((file) => inProject(file) && existsSync(file));
  return new Map(files.map((file) => [file, readFileSync(file, "utf8")] as const));
}

/**
 * What the changed paths select among the declared data readers; a malformed declaration ends the run. A changed
 * `.ts` file is not printed: it is an importer origin already (a source scan declares `src/**` and would list every change).
 */
function dataReadsOrExit(changedRaw: readonly string[], files: readonly string[]): DataReadPlan {
  const plan = planDataReads(changedRaw, declaringSources(), files);
  for (const line of malformedReport(plan.malformed)) console.error(line);
  if (plan.malformed.length > 0) process.exit(1);
  for (const line of unmatchedReport(plan.unmatched)) console.log(line);
  const shown = plan.reads.filter((read) => !/\.tsx?$/u.test(read.data));
  if (shown.length > 0) console.log(`check: ${new Set(shown.map((read) => read.data)).size} changed data file(s) read by a declared reader`);
  for (const line of dataReadReport(shown)) console.log(line);
  return plan;
}

/** Test paths of projects present in this checkout. */
export function suiteTestPaths(): string[] {
  return PROJECTS.filter((project) => existsSync(project.dir)).flatMap((project) => project.tests);
}

/** Path prefixes of suite test paths, including `scenarios/src/` and `scenarios/default/`. */
export function suiteTestRoots(): string[] {
  return suiteTestPaths().map((path) => `${path.slice(2)}/`);
}

/** `x.test.ts` beside each changed `x.ts` (a changed test is itself), inside the suite's test paths only: `check` runs no test CI does not. */
export function siblingTests(changedSources: readonly string[], testRoots: readonly string[]): string[] {
  return changedSources
    .map((file) => (file.includes(".test.") ? file : file.replace(/\.(tsx?)$/u, ".test.$1")))
    .filter((file) => testRoots.some((root) => file.startsWith(root)));
}

/** `repositoryGraph` for the changed files, with the time it took. */
function timedRepositoryGraph(files: readonly string[], changedAll: readonly string[]): ReverseGraph {
  const startedAt = performance.now();
  const graph = repositoryGraph(files, changedAll.filter((file) => !existsSync(file)));
  console.log(`check: import graph built in ${((performance.now() - startedAt) / 1000).toFixed(1)} s`);
  return graph;
}

/** The tests loading the changed files through importers, printed with their origin; empty at depth 0. */
function importerTests(changed: readonly string[], graph: ReverseGraph, depth: number, testRoots: readonly string[]): string[] {
  if (depth === 0) return [];
  const reached = testsReachedBy(changed, graph, { depth, cap: IMPORTER_TEST_CAP, testRoots });
  for (const line of importerReport(reached, graph.unparsed)) console.log(line);
  return reached.tests.map((entry) => entry.file);
}

/**
 * The typecheck scripts to run, in project order: the projects holding a changed `.ts` file, then those a changed config
 * selects (`configs`: project dir -> reason, from `configTypechecks`), then those importing a changed file
 * (`importing`: project dir -> one importer; owner 2026-10-21 Q1: a `src/` change can break `tests/` types).
 */
export function typecheckPlan(
  changedSources: readonly string[],
  importing: ReadonlyMap<string, string>,
  configs: ReadonlyMap<string, string> = new Map(),
): { script: string; reason: string }[] {
  return PROJECTS.flatMap((project) => {
    if (changedSources.some((file) => file.startsWith(project.dir))) return [{ script: project.typecheck, reason: "changed" }];
    const configReason = configs.get(project.dir);
    if (configReason !== undefined) return [{ script: project.typecheck, reason: configReason }];
    const importer = importing.get(project.dir);
    return importer === undefined ? [] : [{ script: project.typecheck, reason: `${importer} imports a changed file` }];
  });
}

/**
 * Every `bun test` call of check: the suite's 30 s limit first (Bun 1.4.2 applies the preload default to the first file
 * only), then the test paths, then the arguments given after `--all` (`--coverage ...` in CI).
 */
function bunTestCommand(testPaths: readonly string[], extraArgs: readonly string[]): string[] {
  return ["bun", "test", "--timeout", String(DEFAULT_TEST_TIMEOUT_MS), ...testPaths, ...extraArgs];
}

/** The `--all` suite's `bun test` call (`bun run test [-- <bun test args>]`): every test root, then the extra arguments. */
export function suiteTestCommand(testRoots: readonly string[], extraArgs: readonly string[]): string[] {
  return bunTestCommand(testRoots, extraArgs);
}

/** The quick loop's `bun test` call: the changed files' test files, each as `./<file>`. */
export function importerTestCommand(testFiles: readonly string[]): string[] {
  return bunTestCommand(testFiles.map((file) => `./${file}`), []);
}

/** What `check` runs: the quick loop, or `--all` (`bun run test`) with its own `--no-slot`; the other arguments go to `bun test`. */
export type CheckRun = { readonly mode: "quick" } | { readonly mode: "all"; readonly slot: boolean; readonly testArgs: readonly string[] };

export function checkRun(argv: readonly string[]): CheckRun {
  if (argv[0] !== "--all") return { mode: "quick" };
  const rest = argv.slice(1);
  return { mode: "all", slot: !rest.includes("--no-slot"), testArgs: rest.filter((arg) => arg !== "--no-slot") };
}

/** `--all` in this process: every typecheck, then every test path; 1 at the first failure. */
function runAllHere(testArgs: readonly string[]): number {
  const present = PROJECTS.filter((project) => existsSync(project.dir));
  for (const project of present) {
    if (!run(["bun", "run", "--silent", project.typecheck])) return 1;
  }
  return run(suiteTestCommand(suiteTestPaths(), testArgs)) ? 0 : 1;
}

export interface AllRunSlot {
  readonly slot: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly lock: string;
  readonly say: (line: string) => void;
  /** The command that runs the suite in the slot: this script again, which runs it with the slot held. */
  readonly queued: readonly string[];
  /** The suite run in this process. */
  readonly here: () => number;
}

/**
 * `bun run test` queues for the unit slot as `test:fast` does (`runInSlot`, the same lock); its exit is the run's exit.
 * `--no-slot`, and a run already holding the slot (`MINE_AI_TEST_SLOT_HELD=1`), run `here` at once.
 */
export function runAllInSlot(options: AllRunSlot): Promise<number> {
  if (!needsSlot(options.slot, options.env)) return Promise.resolve(options.here());
  return runInSlot(options.queued, options.lock, options.env, options.say);
}

function parsedArgsOrExit(): ReturnType<typeof parseCheckArgs> {
  try {
    return parseCheckArgs(process.argv.slice(2));
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }
}

async function main(): Promise<never> {
  if (!enforceModules(resolve(import.meta.dir, ".."))) process.exit(1);
  const allRun = checkRun(process.argv.slice(2));
  if (allRun.mode === "all") {
    const root = join(import.meta.dir, "..");
    const lock = slotLockPath(process.env, os.homedir());
    const here = (): number => {
      // a queued run names itself in the holder file, so a waiter says whom it waits for (as test:fast does)
      if (allRun.slot && process.env.MINE_AI_TEST_SLOT_HELD === "1") {
        writeHolder(lock, root);
        process.once("exit", () => releaseHolder(lock));
      }
      return runAllHere(allRun.testArgs);
    };
    process.exit(
      await runAllInSlot({ slot: allRun.slot, env: process.env, lock, say: console.log, queued: [process.execPath, import.meta.path, "--all", ...allRun.testArgs], here }),
    );
  }
  const args = parsedArgsOrExit();
  const base = args.base === undefined ? "HEAD" : git("merge-base", "HEAD", args.base)[0] ?? "HEAD";
  const changedRaw = changedPaths(base);
  if (changedRaw.length === 0) {
    console.log("check: no changed TypeScript file");
    process.exit(0);
  }
  const files = repositoryFiles();
  const dataReads = dataReadsOrExit(changedRaw, files);
  const changedAll = projectPaths(changedRaw);
  const changed = changedAll.filter((file) => /\.(ts|tsx)$/u.test(file) && existsSync(file));
  const present = PROJECTS.filter((project) => existsSync(project.dir)).map((project) => project.dir);
  const config = configSelection(changedRaw, present);
  if (changedAll.length === 0 && config.reasons.size === 0 && dataReads.reads.length === 0) {
    console.log("check: no changed TypeScript file");
    process.exit(0);
  }
  if (config.pointer !== undefined) console.log(config.pointer);
  const graph = changedAll.length === 0 && dataReads.reads.length === 0 ? undefined : timedRepositoryGraph(files, changedAll);
  const testRoots = suiteTestRoots();
  // A data file's reader starts the importer walk only: it is never in `changed`, so a data change runs no typecheck.
  const importerTestFiles = graph === undefined ? [] : importerTests([...changedAll, ...dataReads.starts], graph, args.depth, testRoots);
  const tests = [...new Set([...siblingTests([...changed, ...dataReads.starts], testRoots), ...importerTestFiles])].filter(existsSync);
  const importing = graph === undefined ? new Map<string, string>() : projectsImporting(changedAll, graph, PROJECTS.map((project) => project.dir));
  const typechecks = typecheckPlan(changed, importing, config.reasons);
  let ok = true;
  for (const typecheck of typechecks) {
    if (typecheck.reason !== "changed") console.log(`check: ${typecheck.script}: ${typecheck.reason}`);
    ok = run(["bun", "run", "--silent", typecheck.script]) && ok;
  }
  if (tests.length > 0) ok = run(importerTestCommand(tests)) && ok;
  else if (config.pointer === undefined) console.log("check: no test file next to or importing the changed files (bun run test for everything)");
  console.log(`check: ${new Set([...changedAll, ...configFiles(changedRaw), ...dataReads.reads.map((read) => read.data)]).size} changed file(s), ${tests.length} test file(s): ${ok ? "OK" : "FAILED"}`);
  process.exit(ok ? 0 : 1);
}

if (import.meta.main) void main();
