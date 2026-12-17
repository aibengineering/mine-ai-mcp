// check-reads: **/*.yaml, **/*.yml
import { readdirSync, type Dirent } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

/** Text that marks a path inside a git worktree, in either separator style. */
const WORKTREE_MARKERS = ["/.claude/worktrees/", "\\.claude\\worktrees\\"];

function isAbsolutePath(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:/u.test(value);
}

function childPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`;
  return parent === "" ? key : `${parent}.${key}`;
}

/** Every string value of the document with its key path (`client.cwd`, `setup[3]`). */
function stringValues(node: unknown, keyPath: string): Array<[string, string]> {
  if (typeof node === "string") return [[keyPath, node]];
  if (Array.isArray(node)) return node.flatMap((item, index) => stringValues(item, childPath(keyPath, index)));
  if (node !== null && typeof node === "object") {
    return Object.entries(node).flatMap(([key, value]) => stringValues(value, childPath(keyPath, key)));
  }
  return [];
}

/** The loader-resolved values (`node_modules/mine-labs/src/scenario/loader.ts:52, 71-81, 91-93`): `client.cwd`, `template`, each `spectator.mods[i].path`. */
function loaderPathValues(document: Record<string, unknown>): Array<[string, string]> {
  const values: Array<[string, string]> = [];
  const client = document.client as { cwd?: unknown } | undefined;
  if (typeof client?.cwd === "string") values.push(["client.cwd", client.cwd]);
  if (typeof document.template === "string") values.push(["template", document.template]);
  const spectator = document.spectator as { mods?: unknown } | undefined;
  if (Array.isArray(spectator?.mods)) {
    spectator.mods.forEach((mod: { path?: unknown }, index: number) => {
      if (typeof mod?.path === "string") values.push([`spectator.mods[${index}].path`, mod.path]);
    });
  }
  return values;
}

/**
 * The machine-specific paths a scenario or template YAML holds: an absolute loader path, or a string naming a
 * worktree or this checkout. One fault per string: a string under this checkout is reported as the checkout.
 */
export function machinePathFaults(file: string, text: string, repositoryRoot: string): string[] {
  let document: unknown;
  try {
    document = parse(text);
  } catch (cause) {
    return [`${file}: cannot parse YAML (${(cause as Error).message.split("\n")[0]})`];
  }
  const isMapping = document !== null && typeof document === "object" && !Array.isArray(document);
  const faults = (isMapping ? loaderPathValues(document as Record<string, unknown>) : []).flatMap(([keyPath, value]) =>
    isAbsolutePath(value) ? [`${file}: ${keyPath} is absolute (${value}): write it relative to the YAML file`] : [],
  );
  for (const [keyPath, value] of stringValues(document, "")) {
    if (value.startsWith(repositoryRoot)) faults.push(`${file}: ${keyPath} names this checkout (${value})`);
    else if (WORKTREE_MARKERS.some((marker) => value.includes(marker))) faults.push(`${file}: ${keyPath} names a worktree (${value})`);
  }
  return faults;
}

/** Every `*.yaml` and `*.yml` under the repository root, relative to it and sorted; `node_modules` and dot entries are skipped. */
export function repositoryYamlFiles(root: string): string[] {
  const walk = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry: Dirent) => {
      if (entry.name === "node_modules" || entry.name.startsWith(".")) return [];
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith(".yaml") || entry.name.endsWith(".yml") ? [path.relative(root, full).replaceAll("\\", "/")] : [];
    });
  return walk(root).sort();
}
