import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import minecraftData from "minecraft-data";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mergeBlockClasses, sweptBlocks, writeBlockClasses } from "./block-classes-write.js";

const VERSION = "1.21.4";
const names = sweptBlocks(minecraftData(VERSION)).map(({ name }) => name);

/** Two complete slices; the labels below are sample observations, not a claim about game gravity. */
function parts() {
  const middle = Math.floor(names.length / 2);
  return [names.slice(0, middle), names.slice(middle)].map((covered, slice) => ({
    kind: "block-classes-falling", version: VERSION, registryBlocks: names.length, slice, slices: 2, covered,
    falling: covered.filter((name) => ["sand", "gravel"].includes(name)),
    landed: covered.filter((name) => name === "sand"), broke: covered.filter((name) => name === "gravel"), stayed: [],
  }));
}

/** Use the real formatter in its own TypeScript scope (src's typecheck cannot import tests/). */
function resultLog(part: unknown, causePart: unknown = part): string {
  const formatter = new URL("../../tests/minecraft/shared/submit-args.ts", import.meta.url).pathname;
  const message = { type: "result", name: "contract-block-classes-falling", outcome: "fail", elapsedMs: 1000,
    detail: `Actor failed: MEASURED ${JSON.stringify(part)}`, cause: `Actor failed: MEASURED ${JSON.stringify(causePart)}`, class: "product", runDir: "unused" };
  const script = `import { formatMessage } from ${JSON.stringify(formatter)}; console.log(JSON.stringify(formatMessage(JSON.parse(process.argv[1]))));`;
  const run = spawnSync(process.execPath, ["--eval", script, JSON.stringify(message)], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return (JSON.parse(run.stdout) as string[]).join("\n");
}

test("complete falling slices merge in sorted order, ignoring other measurement kinds", () => {
  assert.deepEqual(mergeBlockClasses(VERSION, [{ kind: "other" }, ...parts().reverse()]), {
    version: VERSION, registryBlocks: names.length, falling: ["gravel", "sand"], landed: ["sand"], broke: ["gravel"],
  });
});

test("timing envelopes validate without changing the shipped classification or accepting incomplete samples", () => {
  const measured = parts().map((part) => ({ ...part, timing: {
    fallTicks: part.falling.map((name) => ({ name, ticks: 6 })), longestStillTicks: 320,
  } }));
  assert.deepEqual(mergeBlockClasses(VERSION, measured), mergeBlockClasses(VERSION, parts()));
  const index = measured.findIndex((part) => part.falling.length > 0);
  const part = measured[index]!;
  const sample = part.timing.fallTicks[0]!;
  const invalid = [
    { ...part.timing, fallTicks: [...part.timing.fallTicks, sample] },
    { ...part.timing, fallTicks: [{ name: "foreign", ticks: 6 }, ...part.timing.fallTicks.slice(1)] },
    { ...part.timing, fallTicks: part.timing.fallTicks.slice(1) },
    ...[-1, Infinity, NaN, 0.5].flatMap((ticks) => [
      { ...part.timing, fallTicks: [{ ...sample, ticks }, ...part.timing.fallTicks.slice(1)] },
      { ...part.timing, longestStillTicks: ticks },
    ]),
  ];
  const dir = mkdtempSync(join("/dev/shm", "block-timing-"));
  try {
    for (const timing of invalid) {
      const bad = measured.map((value, i) => i === index ? { ...value, timing } : value);
      assert.throws(() => mergeBlockClasses(VERSION, bad));
      assert.throws(() => writeBlockClasses(VERSION, bad.map((value) => `MEASURED ${JSON.stringify(value)}`), join(dir, "new", "data.json")));
      assert.deepEqual(readdirSync(dir), [], "invalid timing is refused before any write");
    }
    const zero = measured.map((value) => ({ ...value, timing: {
      fallTicks: value.falling.map((name) => ({ name, ticks: 0 })), longestStillTicks: 0,
    } }));
    assert.deepEqual(mergeBlockClasses(VERSION, zero), mergeBlockClasses(VERSION, parts()));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a writer refuses missing, duplicate, inconsistent or foreign slices and incomplete coverage", () => {
  const [a, b] = parts();
  assert.ok(a && b);
  const cases = [
    { name: "missing tail", parts: [{ ...a, slices: 3 }, { ...b, slices: 3 }], error: /missing slice/u },
    { name: "duplicate slice", parts: [a, a, b], error: /duplicate slice/u },
    { name: "foreign version", parts: [a, { ...b, version: "1.20.4" }], error: /version/u },
    { name: "wrong argument", parts: parts(), version: "1.20.4", error: /version/u },
    { name: "different size", parts: [a, { ...b, registryBlocks: names.length + 1 }], error: /registryBlocks/u },
    { name: "different slice count", parts: [a, { ...b, slices: 3 }], error: /slices/u },
    { name: "covered hole", parts: [a, { ...b, covered: b.covered.slice(1) }], error: /covered/u },
    { name: "duplicate coverage", parts: [a, { ...b, covered: [...b.covered, a.covered[0]!] }], error: /covered/u },
    { name: "foreign coverage", parts: [a, { ...b, covered: [...b.covered.slice(1), "unknown_block"] }], error: /covered/u },
    { name: "foreign observation", parts: [{ ...a, falling: [b.covered[0]!] }, b], error: /covered/u },
    { name: "no measurements", parts: [], error: /no falling/u },
    { name: "first invalid index", parts: [a, b, { ...b, slice: b.slices, covered: [], falling: [], landed: [], broke: [] }], error: /outside slices/u },
    { name: "negative index", parts: [{ ...a, slice: -1 }, b], error: /Too small/u },
    { name: "zero slice count", parts: [{ ...a, slices: 0 }, b], error: /Too small/u },
    { name: "fractional index", parts: [{ ...a, slice: 0.5 }, b], error: /expected int/u },
    { name: "fractional count", parts: [{ ...a, slices: 1.5 }, b], error: /expected int/u },
    { name: "duplicate observation", parts: [{ ...a, falling: [a.covered[0]!, a.covered[0]!] }, b], error: /unique covered/u },
  ];
  for (const row of cases) assert.throws(() => mergeBlockClasses(row.version ?? VERSION, row.parts), row.error, row.name);
});

test("invalid measurements cannot create an output directory or file", () => {
  const dir = mkdtempSync(join("/dev/shm", "block-classes-"));
  try {
    assert.throws(() => writeBlockClasses(VERSION, ['MEASURED {"kind":"block-classes-falling"}'], join(dir, "new", "data.json")));
    assert.deepEqual(readdirSync(dir), []);
    assert.throws(() => writeBlockClasses("../outside", [], join(dir, "data.json")), /game version/u);
    const target = join(dir, "new", "data.json");
    const logs = parts().map((part) => `MEASURED ${JSON.stringify(part)}`);
    const file = writeBlockClasses(VERSION, logs, target);
    assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), file);
    writeFileSync(target, "keep the existing file");
    assert.throws(() => writeBlockClasses(VERSION, logs.slice(1), target), /missing slice/u);
    assert.equal(readFileSync(target, "utf8"), "keep the existing file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ordinary result envelopes count cause/goal copies once, but genuine or conflicting slices stay invalid", () => {
  const dir = mkdtempSync(join("/dev/shm", "block-results-"));
  const target = join(dir, "data.json");
  const measured = parts();
  const logs = measured.map((part) => resultLog(part));
  try {
    assert.deepEqual(writeBlockClasses(VERSION, logs, target), mergeBlockClasses(VERSION, measured));
    assert.throws(() => writeBlockClasses(VERSION, [logs[0]!, logs[0]!, logs[1]!], target), /duplicate slice/u, "independent log inputs");
    assert.throws(() => writeBlockClasses(VERSION, [`${logs[0]}\n${logs[0]}`, logs[1]!], target), /duplicate slice/u, "two result envelopes");
    const raw = `MEASURED ${JSON.stringify(measured[0])}`;
    assert.throws(() => writeBlockClasses(VERSION, [`${raw}\n${raw}`, logs[1]!], target), /duplicate slice/u, "two raw records");
    assert.throws(() => writeBlockClasses(VERSION, [resultLog(measured[0], { ...measured[0], version: "1.20.4" }), logs[1]!], target), /disagree/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
