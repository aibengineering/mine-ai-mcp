import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { machinePathFaults, repositoryYamlFiles } from "./scenario-paths.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const worktreeCwd = "/home/someone/mcp/mine-ai-mcp/.claude/worktrees/ga-t3/tests/minecraft";

test("the old ga-t3 cwd line is refused: absolute, and it names a worktree", () => {
  const faults = machinePathFaults("probe.yaml", `client:\n  cwd: ${worktreeCwd}\n`, root);
  assert.deepEqual(faults, [
    `probe.yaml: client.cwd is absolute (${worktreeCwd}): write it relative to the YAML file`,
    `probe.yaml: client.cwd names a worktree (${worktreeCwd})`,
  ]);
});

test("relative paths and slash commands pass", () => {
  const text = [
    "client:",
    "  cwd: ../..",
    "template: ../../templates/collect/single-action.yaml",
    "spectator: { mods: [{ path: ./mods/x.jar }] }",
    'setup: ["/give @p stone 1", "/tp @p 0 64 0"]',
    "",
  ].join("\n");
  assert.deepEqual(machinePathFaults("probe.yaml", text, root), []);
});

test("an absolute template, mod path and drive cwd are refused, one fault per field", () => {
  const text = [
    "template: /tmp/t.yaml",
    "spectator: { mods: [{ path: 'C:\\m.jar' }] }",
    'client: { cwd: "D:/x" }',
    "",
  ].join("\n");
  const faults = machinePathFaults("probe.yaml", text, root);
  assert.equal(faults.length, 3, faults.join(" | "));
  assert.ok(faults[0].includes("client.cwd is absolute"), faults[0]);
  assert.ok(faults[1].includes("template is absolute"), faults[1]);
  assert.ok(faults[2].includes("spectator.mods[0].path is absolute"), faults[2]);

  const absoluteViewerMod = "spectator:\n  mods:\n    - { id: blockhighlighter, path: /opt/mods/blockhighlighter.jar }\n";
  const viewerFaults = machinePathFaults("templates/spectator.yaml", absoluteViewerMod, root);
  assert.equal(viewerFaults.length, 1, viewerFaults.join(" | "));
  assert.ok(viewerFaults[0].includes("spectator.mods[0].path is absolute"), viewerFaults[0]);

  const relativeViewerMod = "spectator:\n  mods:\n    - { id: blockhighlighter, path: ../../../.mine-labs/mods/blockhighlighter.jar }\n";
  assert.deepEqual(machinePathFaults("templates/spectator.yaml", relativeViewerMod, root), []);
});

test("a string naming this checkout is refused wherever it is", () => {
  const text = `setup:\n  - "${path.join(root, "tests", "x")}"\n`;
  const faults = machinePathFaults("probe.yaml", text, root);
  assert.equal(faults.length, 1, faults.join(" | "));
  assert.ok(faults[0].includes("setup[0] names this checkout"), faults[0]);
});

test("malformed YAML is one fault naming the file", () => {
  const faults = machinePathFaults("broken.yaml", "client: [unclosed\n", root);
  assert.equal(faults.length, 1, faults.join(" | "));
  assert.ok(faults[0].startsWith("broken.yaml:"), faults[0]);
});

test("no repository YAML holds a machine or worktree path", () => {
  const files = repositoryYamlFiles(root);
  const faults = files.flatMap((file) => machinePathFaults(file, readFileSync(path.join(root, file), "utf8"), root));
  assert.deepEqual(faults, []);
  assert.ok(files.length >= 308, `only ${files.length} YAML files walked`);
});

test("a root-level string naming a worktree is refused", () => {
  const faults = machinePathFaults("probe.yaml", "'/tmp/.claude/worktrees/other/x'\n", root);
  assert.equal(faults.length, 1, faults.join(" | "));
  assert.ok(faults[0].includes("names a worktree"), faults[0]);
});
