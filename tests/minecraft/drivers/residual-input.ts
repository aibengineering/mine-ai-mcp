/** Deliver a hash-checked frozen condition closure before native residual observation. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ScenarioContext } from "../scenario.ts";

const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const manifestSchema = z.strictObject({ version: z.literal(1), sourceHead: z.string().regex(/^[a-f0-9]{40}$/u),
  scenario: z.string().min(1), rate: z.union([z.literal(20), z.literal(10)]), conditionEntry: z.string().min(1),
  files: z.record(z.string().min(1), hash) });
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Resolve only canonical files, rejecting symlinks in every ancestor as well as the leaf. */
function readRegularFile(file: string): Buffer {
  assert.equal(realpathSync(file), file, "residual input symlink/escape");
  assert.ok(statSync(file).isFile(), "residual input is not a file");
  return readFileSync(file);
}

/** Both delivery and offline verification enforce the same frozen dependency policy. */
export function assertResidualDependencies(root: string, file: string, source: string, files: Record<string, string>): void {
  const transpiler = new Bun.Transpiler({ loader: "ts", minifyWhitespace: true });
  const text = transpiler.transformSync(source);
  for (const dependency of transpiler.scanImports(text)) {
    assert.ok(dependency.path.startsWith("."), `external dependency: ${dependency.path}`);
    const relative = path.relative(root, path.resolve(path.dirname(file), dependency.path));
    assert.ok(Object.hasOwn(files, relative), `unfrozen dependency: ${relative}`);
  }
  assert.ok(!/\b(?:require|eval)\s*\(|\bimport\s*\(/u.test(text), "dynamic source dependency");
}

/** Validate every dependency against the same closed file list used by the existing verifier. */
function readClosure(root: string, files: Record<string, string>): Map<string, Buffer> {
  const bytes = new Map<string, Buffer>();
  for (const [name, expected] of Object.entries(files)) {
    assert.ok(!path.isAbsolute(name) && !name.includes("\\") &&
      name.split("/").every(part => part !== "" && part !== "." && part !== ".."), "residual source path escape/alias");
    const file = path.join(root, name), content = readRegularFile(file);
    assert.equal(digest(content), expected, `residual source digest: ${name}`);
    assert.ok(/\.[cm]?[jt]s$/u.test(name), "residual source must be a module");
    assertResidualDependencies(root, file, content.toString("utf8"), files);
    bytes.set(name, content);
  }
  return bytes;
}

/** Validate all bytes before exclusive writes; observation never sees a partial manifest. */
export function installResidualInput(context: Pick<ScenarioContext, "scenario">, artifacts: string): void {
  const file = process.env.MINE_AI_RESIDUAL_INPUT;
  assert.ok(file && path.isAbsolute(file), "MINE_AI_RESIDUAL_INPUT must be an absolute frozen manifest path");
  const expected = hash.parse(process.env.MINE_AI_RESIDUAL_MANIFEST_DIGEST), raw = readRegularFile(file);
  assert.equal(digest(raw), expected, "residual manifest digest");
  const manifest = manifestSchema.parse(JSON.parse(raw.toString("utf8")));
  assert.equal(manifest.scenario, context.scenario.name, "residual input scenario");
  assert.equal(manifest.rate, context.scenario.params.rate, "residual input rate");
  assert.ok(Object.hasOwn(manifest.files, manifest.conditionEntry), "condition entry is not frozen");
  const bytes = readClosure(path.join(path.dirname(file), "residual-source"), manifest.files);
  assert.equal(realpathSync(artifacts), artifacts, "residual artifacts symlink/escape");
  const destination = path.join(artifacts, "residual-source");
  mkdirSync(destination);
  for (const [name, content] of bytes) {
    const target = path.join(destination, name);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, { flag: "wx" });
  }
  writeFileSync(path.join(artifacts, "residual-manifest.json"), raw, { flag: "wx" });
}
