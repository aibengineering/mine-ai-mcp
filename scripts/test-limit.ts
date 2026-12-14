/**
 * The default time limit of every test: 30 s. A hang detector, not a speed check: a test that needs a time check
 * asserts it on a fake clock (`src/test-support/fake-bot/`).
 *
 * Loaded by `bunfig.toml` (`[test] preload`) before any test file, so it covers every `bun test` run from the
 * repository root. Bun 1.4.2 applies a preload's `setDefaultTimeout` to the first file only (probe 2026-11-17, re-probed
 * 2026-12-06: `[test] timeout` is ignored and a preload `beforeAll` does not reach later files either), so this file also
 * registers a plugin that puts the same call on line 1 of every test file it loads, so an explicit `--timeout` of a run
 * from the repository root no longer changes any file's limit (the 30 s wins); `check.ts` and `test-fast` still pass the
 * flag with the same value, read only by a run outside the repository root. A test's own `{ timeout }`, and a file's own
 * `setDefaultTimeout` (`launcher/src/build/bundle.test.ts`), keep theirs.
 *
 * Numbers (audit `test-audit.md:408,420`): under load 50 the slowest default-limited test took 9.8 s; at 5 s two tests
 * failed and caused 5 knock-on reds; at 30 s one fail remains (an assertion). 30 s is 3x the worst measured.
 *
 * It lives in `scripts/` because this project's typecheck has the Bun types (`scripts/tsconfig.json`); `src/`,
 * `scenarios/`, `tests/` and `brain/` use Node types only.
 */
import { plugin } from "bun";
import { setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";

export const DEFAULT_TEST_TIMEOUT_MS = 30_000;
setDefaultTimeout(DEFAULT_TEST_TIMEOUT_MS);

/** The files `bun test` discovers: `*.test.*`, `*_test.*`, `*.spec.*`, `*_spec.*` in js, jsx, ts, tsx, cjs, mjs, cts, mts. */
export const TEST_FILE_FILTER = /[._](?:test|spec)\.[cm]?[jt]sx?$/u;

/** The Bun loader of a test file, by its extension. */
export function loaderFor(path: string): "ts" | "tsx" | "js" | "jsx" {
  if (/\.[cm]?ts$/u.test(path)) return "ts";
  if (path.endsWith(".tsx")) return "tsx";
  return path.endsWith(".jsx") ? "jsx" : "js";
}

/** `source` with the limit call prepended on its first line (no line added: line numbers and coverage rows stay). */
export function withFileLimit(source: string): string {
  return `import { setDefaultTimeout as __testFileLimit } from "bun:test"; __testFileLimit(${DEFAULT_TEST_TIMEOUT_MS});${source}`;
}

plugin({
  name: "test-file-limit",
  setup(build) {
    build.onLoad({ filter: TEST_FILE_FILTER }, ({ path }) => ({
      contents: withFileLimit(readFileSync(path, "utf8")),
      loader: loaderFor(path),
    }));
  },
});
