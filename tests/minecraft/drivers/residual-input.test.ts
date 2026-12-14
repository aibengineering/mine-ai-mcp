/** Frozen input delivery rejects altered closures before creating trial evidence. */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempDisposable } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { scenarioDefinitionSchema } from "mine-labs";
import { installResidualInput } from "./residual-input.ts";

const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

/** Use real files and restore the caller's environment even on validation failure. */
async function inputFixture() {
  const root = await mkdtempDisposable("/dev/shm/residual-input-");
  const source = path.join(root.path, "residual-source"), artifacts = path.join(root.path, "artifacts");
  mkdirSync(source); mkdirSync(artifacts);
  const code = "export const judge = () => ({condition:true,exercised:true,success:false});\n";
  writeFileSync(path.join(source, "judge.ts"), code);
  const manifest = { version: 1, sourceHead: "a".repeat(40), scenario: "input-control", rate: 20,
    conditionEntry: "judge.ts", files: { "judge.ts": digest(code) } as Record<string, string> };
  const file = path.join(root.path, "manifest.json");
  const previous = { MINE_AI_RESIDUAL_INPUT: process.env.MINE_AI_RESIDUAL_INPUT,
    MINE_AI_RESIDUAL_MANIFEST_DIGEST: process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST };
  const save = () => { const raw = JSON.stringify(manifest); writeFileSync(file, raw);
    process.env.MINE_AI_RESIDUAL_INPUT = file; process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST = digest(raw); return raw; };
  save();
  const context = { scenario: scenarioDefinitionSchema.parse({ name: "input-control", params: { rate: 20 }, goal: { kind: "completion" } }) };
  return { root: root.path, source, artifacts, code, manifest, file, save, context,
    async [Symbol.asyncDispose]() {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await root[Symbol.asyncDispose]();
    } };
}

test("delivery preserves exact manifest and source bytes, and never overwrites an original", async () => {
  await using f = await inputFixture();
  mkdirSync(path.join(f.source, "nested"));
  const dependency = "export const value = false;\n";
  writeFileSync(path.join(f.source, "nested/value.ts"), dependency);
  writeFileSync(path.join(f.source, "unlisted.ts"), "not frozen\n");
  const code = "import {value} from './nested/value.ts'; export const judge = () => ({success:value});\n";
  writeFileSync(path.join(f.source, "judge.ts"), code);
  f.manifest.files = { ...f.manifest.files, "judge.ts": digest(code), "nested/value.ts": digest(dependency) };
  const raw = f.save();
  await installResidualInput(f.context, f.artifacts);
  assert.equal(readFileSync(path.join(f.artifacts, "residual-manifest.json"), "utf8"), raw);
  assert.equal(readFileSync(path.join(f.artifacts, "residual-source/judge.ts"), "utf8"), code);
  assert.equal(readFileSync(path.join(f.artifacts, "residual-source/nested/value.ts"), "utf8"), dependency);
  assert.deepEqual(readdirSync(path.join(f.artifacts, "residual-source")).sort(), ["judge.ts", "nested"]);
  await assert.rejects(async () => installResidualInput(f.context, f.artifacts), /exist/u);
});

test("an existing manifest alone is never overwritten by delivery", async () => {
  await using f = await inputFixture();
  const file = path.join(f.artifacts, "residual-manifest.json");
  writeFileSync(file, "original sentinel\n");
  await assert.rejects(async () => installResidualInput(f.context, f.artifacts), /exist/u);
  assert.equal(readFileSync(file, "utf8"), "original sentinel\n");
});

for (const fault of ["missing env", "relative env", "missing digest", "wrong digest", "invalid JSON", "source hash", "missing file",
  "scenario", "rate", "version", "head", "extra key", "missing entry", "escape", "alias", "source symlink",
  "directory symlink", "manifest symlink", "unlisted import", "external import", "dynamic import", "require",
  "commented import", "commented require", "commented eval"] as const) {
  test(`delivery refuses ${fault} before writing artifacts`, async () => {
    await using f = await inputFixture();
    const changed: Record<string, unknown> = f.manifest;
    if (fault === "scenario") changed.scenario = "other";
    if (fault === "rate") changed.rate = 10;
    if (fault === "version") changed.version = 2;
    if (fault === "head") changed.sourceHead = "abc";
    if (fault === "extra key") changed.extra = true;
    if (fault === "missing entry") changed.conditionEntry = "other.ts";
    if (fault === "escape" || fault === "alias") changed.files = { [fault === "escape" ? "../judge.ts" : "./judge.ts"]: digest(f.code) };
    if (fault === "missing file") changed.files = { ...f.manifest.files, "missing.ts": digest(f.code) };
    if (fault === "source hash") writeFileSync(path.join(f.source, "judge.ts"), "altered\n");
    if (fault === "source symlink" || fault === "directory symlink") {
      const link = path.join(f.source, fault === "source symlink" ? "link.ts" : "nested");
      symlinkSync(fault === "source symlink" ? path.join(f.source, "judge.ts") : f.source, link);
      changed.files = { [fault === "source symlink" ? "link.ts" : "nested/judge.ts"]: digest(f.code) };
      changed.conditionEntry = Object.keys(changed.files as object)[0];
    }
    const dependency = { "unlisted import": "import './other.ts';", "external import": "import 'node:fs';",
      "dynamic import": "import('./other.ts');", require: "require('./other.ts');",
      "commented import": "const name='node:fs'; export async function judge(){await import /*!comment*/ (name);}",
      "commented require": "const name='node:fs'; (require) /*comment*/ (name);",
      "commented eval": "const code='0'; (eval) /*comment*/ (code);" }[fault];
    if (dependency) {
      writeFileSync(path.join(f.source, "judge.ts"), dependency);
      f.manifest.files["judge.ts"] = digest(dependency);
    }
    f.save();
    if (fault === "invalid JSON") {
      writeFileSync(f.file, "{"); process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST = digest("{");
    }
    if (fault === "missing env") delete process.env.MINE_AI_RESIDUAL_INPUT;
    if (fault === "relative env") process.env.MINE_AI_RESIDUAL_INPUT = "manifest.json";
    if (fault === "missing digest") delete process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST;
    if (fault === "wrong digest") process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST = "0".repeat(64);
    if (fault === "manifest symlink") {
      const link = path.join(f.root, "linked.json"); symlinkSync(f.file, link); process.env.MINE_AI_RESIDUAL_INPUT = link;
    }
    await assert.rejects(async () => installResidualInput(f.context, f.artifacts));
    assert.deepEqual(readdirSync(f.artifacts), []);
  });
}
