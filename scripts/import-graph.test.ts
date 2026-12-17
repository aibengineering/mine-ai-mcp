import { expect, test } from "bun:test";
import * as importGraph from "./import-graph.js";
import {
  aliasesFromPackageJson,
  buildReverseGraph,
  isReexportOnly,
  localSpecifierTarget,
  projectsImporting,
  testsReachedBy,
  type ImportAliases,
} from "./import-graph.js";

const ALIASES: ImportAliases = aliasesFromPackageJson({
  name: "@aibengineering/mine-ai-mcp",
  imports: { "#src/*": "./src/*", "#brain/*": "./brain/src/*" },
  exports: {
    ".": { types: "./src/index.ts", import: "./src/index.ts" },
    "./transport": { types: "./src/server/http.ts", import: "./src/server/http.ts" },
  },
});

const SUITE = ["src/", "brain/", "tests/", "scripts/"];

function graphOf(files: Record<string, string>, extraKnown: string[] = []) {
  const sources = new Map(Object.entries(files));
  return buildReverseGraph(sources, { known: new Set([...sources.keys(), ...extraKnown]), aliases: ALIASES });
}

function reached(files: Record<string, string>, starts: string[], depth = 2, cap = 150, extraKnown: string[] = []) {
  return testsReachedBy(starts, graphOf(files, extraKnown), { depth, cap, testRoots: SUITE });
}

function testNames(result: ReturnType<typeof testsReachedBy>): string[] {
  return result.tests.map((entry) => entry.file).sort();
}

test("type-only imports and type re-exports give no edge", () => {
  const result = reached(
    {
      "src/a.ts": "export type A = number;",
      "src/a.test.ts": 'import type { A } from "./a.js";\nconst x: A = 1;',
      "src/b.test.ts": 'import { type A } from "./a.js";\nconst x: A = 1;',
      "src/c.test.ts": 'export type { A } from "./a.js";',
    },
    ["src/a.ts"],
  );
  expect(testNames(result)).toEqual([]);
});

test("a value import used only as a type still gives an edge (Bun keeps it)", () => {
  const result = reached(
    { "src/a.ts": "export class B {}", "src/a2.test.ts": 'import { B } from "./a.js";\nlet x: B | undefined;' },
    ["src/a.ts"],
  );
  expect(testNames(result)).toEqual(["src/a2.test.ts"]);
});

test("a barrel costs no level: a test importing actions/x/index.ts is reached from actions/x/x.ts at depth 1", () => {
  const result = reached(
    {
      "src/actions/x/x.ts": "export const x = 1;",
      "src/actions/x/index.ts": 'export * from "./x.js";\nexport { x as y } from "./x.js";',
      "src/actions/use.test.ts": 'import { x } from "./x/index.js";\nconsole.log(x);',
    },
    ["src/actions/x/x.ts"],
    1,
  );
  expect(result.tests).toEqual([{ file: "src/actions/use.test.ts", depth: 1, from: "src/actions/x/x.ts" }]);
});

test("#src/ from brain/ resolves to src/, so a brain/ test is reached from a src/ change", () => {
  const files = {
    "src/world/a.ts": "export const a = 1;",
    "brain/src/b.ts": 'import { a } from "#src/world/a.js";\nexport const b = a;',
    "brain/src/b.test.ts": 'import { b } from "./b.js";\nconsole.log(b);',
  };
  expect(localSpecifierTarget("brain/src/b.ts", "#src/world/a.js", new Set(Object.keys(files)), ALIASES)).toBe("src/world/a.ts");
  expect(testNames(reached(files, ["src/world/a.ts"]))).toEqual(["brain/src/b.test.ts"]);
});

test("#brain/ resolves to brain/src/", () => {
  expect(localSpecifierTarget("tests/x.ts", "#brain/c.js", new Set(["brain/src/c.ts"]), ALIASES)).toBe("brain/src/c.ts");
});

test("a directory resolves to its index.ts, .js to .ts or .tsx; node: and packages give no edge", () => {
  const known = new Set(["src/dir/index.ts", "src/a.ts", "src/view.tsx"]);
  expect(localSpecifierTarget("src/m.ts", "./dir", known, ALIASES)).toBe("src/dir/index.ts");
  expect(localSpecifierTarget("src/m.ts", "./a.js", known, ALIASES)).toBe("src/a.ts");
  expect(localSpecifierTarget("src/m.ts", "./view.js", known, ALIASES)).toBe("src/view.tsx");
  expect(localSpecifierTarget("src/m.ts", "./a", known, ALIASES)).toBe("src/a.ts");
  expect(localSpecifierTarget("src/m.ts", "node:fs", known, ALIASES)).toBeUndefined();
  expect(localSpecifierTarget("src/m.ts", "vec3", known, ALIASES)).toBeUndefined();
  expect(localSpecifierTarget("src/m.ts", "./missing.js", known, ALIASES)).toBeUndefined();
});

test("a changed .json reaches the tests of its importers", () => {
  const result = reached(
    {
      "src/world/data/tags.ts": 'import tags from "./tags.json" with { type: "json" };\nexport const t = tags;',
      "src/world/data/tags.test.ts": 'import { t } from "./tags.js";\nconsole.log(t);',
    },
    ["src/world/data/tags.json"],
    2,
    150,
    ["src/world/data/tags.json"],
  );
  expect(result.tests).toEqual([{ file: "src/world/data/tags.test.ts", depth: 2, from: "src/world/data/tags.json" }]);
});

const CHAIN = {
  "src/a.ts": "export const a = 1;",
  "src/b.ts": 'import { a } from "./a.js";\nexport const b = a;',
  "src/c.ts": 'import { b } from "./b.js";\nexport const c = b;',
  "src/t.test.ts": 'import { c } from "./c.js";\nconsole.log(c);',
};

test("depth bound: t.test -> c -> b -> a is out of reach at depth 2, in at depth 3, nothing at depth 0", () => {
  expect(testNames(reached(CHAIN, ["src/a.ts"], 2))).toEqual([]);
  expect(reached(CHAIN, ["src/a.ts"], 3).tests).toEqual([{ file: "src/t.test.ts", depth: 3, from: "src/a.ts" }]);
  expect(testNames(reached(CHAIN, ["src/a.ts"], 0))).toEqual([]);
});

test("the nearest start wins the test's depth and origin", () => {
  expect(reached(CHAIN, ["src/a.ts", "src/c.ts"], 3).tests).toEqual([{ file: "src/t.test.ts", depth: 1, from: "src/c.ts" }]);
});

function fanOut(atOne: number, atTwo: number): Record<string, string> {
  const files: Record<string, string> = { "src/a.ts": "export const a = 1;", "src/m.ts": 'import { a } from "./a.js";\nexport const m = a;' };
  for (let i = 0; i < atOne; i++) files[`src/one${i}.test.ts`] = 'import { a } from "./a.js";\nconsole.log(a);';
  for (let i = 0; i < atTwo; i++) files[`src/two${i}.test.ts`] = 'import { m } from "./m.js";\nconsole.log(m);';
  return files;
}

test("over the cap the direct tests stay and deeper ones are dropped and counted", () => {
  const result = reached(fanOut(3, 5), ["src/a.ts"], 2, 4);
  expect(result.tests.map((entry) => entry.depth)).toEqual([1, 1, 1]);
  expect(result.dropped).toBe(5);
  expect(result.depthOneOverCap).toBe(false);
});

test("direct tests alone over the cap all run, and the result says so", () => {
  const result = reached(fanOut(6, 0), ["src/a.ts"], 2, 4);
  expect(result.tests).toHaveLength(6);
  expect(result.dropped).toBe(0);
  expect(result.depthOneOverCap).toBe(true);
});

test("the package's own name resolves through its exports; an unknown subpath gives no edge", () => {
  const known = new Set(["src/index.ts", "src/server/http.ts"]);
  expect(localSpecifierTarget("tests/x.test.ts", "@aibengineering/mine-ai-mcp", known, ALIASES)).toBe("src/index.ts");
  expect(localSpecifierTarget("tests/x.test.ts", "@aibengineering/mine-ai-mcp/transport", known, ALIASES)).toBe("src/server/http.ts");
  expect(localSpecifierTarget("tests/x.test.ts", "@aibengineering/mine-ai-mcp/other", known, ALIASES)).toBeUndefined();
});

test("a test outside the suite's test paths is reported, not run", () => {
  const result = reached(
    {
      "src/a.ts": "export const a = 1;",
      "scenarios/flat/combat/reflex.test.ts": 'import { a } from "#src/a.js";\nconsole.log(a);',
    },
    ["src/a.ts"],
  );
  expect(result.tests).toEqual([]);
  expect(result.outsideSuite).toEqual(["scenarios/flat/combat/reflex.test.ts"]);
});

test("a changed test file is in the set at depth 0, and tests importing it at depth 1", () => {
  const result = reached(
    {
      "src/helpers.test.ts": "export const shared = 1;",
      "src/user.test.ts": 'import { shared } from "./helpers.test.js";\nconsole.log(shared);',
    },
    ["src/helpers.test.ts"],
  );
  expect(result.tests).toEqual([
    { file: "src/helpers.test.ts", depth: 0, from: "src/helpers.test.ts" },
    { file: "src/user.test.ts", depth: 1, from: "src/helpers.test.ts" },
  ]);
});

test("a deleted start still reaches its importers' tests", () => {
  const result = reached({ "src/gone.test.ts": 'import { g } from "./gone.js";\nconsole.log(g);' }, ["src/gone.ts"], 2, 150, [
    "src/gone.ts",
  ]);
  expect(testNames(result)).toEqual(["src/gone.test.ts"]);
});

test("an import cycle terminates", () => {
  const result = reached(
    {
      "src/a.ts": 'import { b } from "./b.js";\nexport const a = () => b;',
      "src/b.ts": 'import { a } from "./a.js";\nexport const b = () => a;',
      "src/b.test.ts": 'import { b } from "./b.js";\nconsole.log(b);',
    },
    ["src/a.ts"],
    5,
  );
  expect(testNames(result)).toEqual(["src/b.test.ts"]);
});

test("a #! first line parses; a file with a syntax error is listed as unparsed and the rest is built", () => {
  const graph = graphOf({
    "src/a.ts": "export const a = 1;",
    "src/cli.ts": '#!/usr/bin/env bun\nimport { a } from "./a.js";\nconsole.log(a);',
    "src/broken.ts": 'import { a } from "./a.js";\nconst = = ;',
  });
  expect([...(graph.importers.get("src/a.ts") ?? [])]).toEqual(["src/cli.ts"]);
  expect(graph.unparsed).toEqual(["src/broken.ts"]);
});

test("a dynamic import with a literal path gives an edge; a computed one gives none", () => {
  const graph = graphOf({
    "src/g.ts": "export const g = 1;",
    "src/h.ts": "export const h = 1;",
    "src/load.ts": 'const name = "./h.js";\nexport const load = () => [import("./g.js"), import(name)];',
  });
  expect([...(graph.importers.get("src/g.ts") ?? [])]).toEqual(["src/load.ts"]);
  expect(graph.importers.get("src/h.ts")).toBeUndefined();
});

test("re-export-only files: barrels yes, a file with any other statement no", () => {
  expect(isReexportOnly('// barrel\nexport * from "./a.js";\nexport { b, c as d } from "./b.js";\nexport type { T } from "./t.js";\n')).toBe(true);
  expect(isReexportOnly('/* doc */\nexport * as ns from "./a.js"')).toBe(true);
  expect(isReexportOnly('export * from "./a.js";\nexport const x = 1;')).toBe(false);
  expect(isReexportOnly('import { a } from "./a.js";\nexport { a };')).toBe(false);
  expect(isReexportOnly("")).toBe(false);
});

const PROJECT_DIRS = ["src/", "scenarios/", "tests/", "brain/"];

test("a project importing a changed file only for its types is a project to typecheck", () => {
  const graph = graphOf({
    "src/a.ts": "export type A = number;",
    "tests/x.ts": 'import type { A } from "#src/a.js";\nexport const x: A = 1;',
  });
  expect(projectsImporting(["src/a.ts"], graph, PROJECT_DIRS)).toEqual(new Map([["tests/", "tests/x.ts"]]));
});

test("projects are found through any number of importers, type re-exports included", () => {
  const graph = graphOf({
    "src/a.ts": "export type A = number;",
    "src/b.ts": 'export type { A } from "./a.js";',
    "src/c.ts": 'import { type A } from "./b.js";\nexport const c: A = 1;',
    "scenarios/src/s.ts": 'import { c } from "@aibengineering/mine-ai-mcp";\nconsole.log(c);',
    "src/index.ts": 'export * from "./c.js";',
  });
  expect([...projectsImporting(["src/a.ts"], graph, PROJECT_DIRS).keys()].sort()).toEqual(["scenarios/", "src/"]);
});

test("a changed file nobody imports gives no project, not even its own", () => {
  expect(projectsImporting(["src/a.ts"], graphOf({ "src/a.ts": "export const a = 1;" }), PROJECT_DIRS).size).toBe(0);
});

test("a file the transpiler cannot parse still counts as an importer for the typecheck", () => {
  const graph = graphOf({ "src/a.ts": "export const a = 1;", "brain/src/b.ts": 'import { a } from "#src/a.js";\nconst = = ;' });
  expect(projectsImporting(["src/a.ts"], graph, PROJECT_DIRS)).toEqual(new Map([["brain/", "brain/src/b.ts"]]));
});

test("import text inside a string (a test fixture) does not make its file an importer for the typecheck", () => {
  const graph = graphOf({
    "src/index.ts": "export const c = 1;",
    "scripts/fixture.test.ts": 'const files = {\n  "s.ts": \'import { c } from "@aibengineering/mine-ai-mcp";\',\n};\nconsole.log(files);',
  });
  expect(projectsImporting(["src/index.ts"], graph, [...PROJECT_DIRS, "scripts/"]).size).toBe(0);
});

test("import = require, a multi-line type import and a dynamic import are importers for the typecheck", () => {
  const graph = graphOf({
    "src/a.ts": "export type A = number;\nexport const a = 1;",
    "tests/req.ts": 'import a = require("../src/a.js");\nexport const y = a;',
    "brain/src/multi.ts": 'import type {\n  A,\n} from "#src/a.js";\nexport const z: A = 1;',
    "scenarios/src/lazy.ts": 'export const load = () => import("#src/a.js");',
  });
  expect([...projectsImporting(["src/a.ts"], graph, PROJECT_DIRS).keys()].sort()).toEqual(["brain/", "scenarios/", "tests/"]);
});

test("a test loading a module from a string path in an --eval probe reaches it (merge 8ac7e590)", () => {
  const files = {
    "tests/minecraft/client-host.ts": 'import "./scenario-transport.ts";',
    "tests/minecraft/scenario-transport.ts": "export const t = 1;",
    "tests/minecraft/drivers/productive-progress.test.ts":
      'const hosts = [{ host: "./tests/minecraft/client-host.ts" }];\nconst probe = (host) => `await import(${JSON.stringify(host)})`;',
  };
  const probeTest = { file: "tests/minecraft/drivers/productive-progress.test.ts", depth: 2, from: "tests/minecraft/scenario-transport.ts" };
  expect(reached(files, ["tests/minecraft/scenario-transport.ts"]).tests).toEqual([probeTest]);
  expect(reached(files, ["tests/minecraft/client-host.ts"]).tests).toEqual([{ ...probeTest, depth: 1, from: "tests/minecraft/client-host.ts" }]);
});

test("a test naming a sibling file relative to itself reaches it", () => {
  const result = reached(
    { "src/x/a.test.ts": 'const url = new URL("./fixture.ts", import.meta.url);', "src/x/fixture.ts": "export const f = 1;" },
    ["src/x/fixture.ts"],
  );
  expect(testNames(result)).toEqual(["src/x/a.test.ts"]);
});

test("a string path gives no edge outside a test, to a missing file, to a test, or to the test itself", () => {
  const graph = graphOf({
    "src/load.ts": 'export const p = "./src/g.ts";',
    "src/t.test.ts": 'const a = "./src/none.ts";\nconst b = "./src/u.test.ts";\nconst c = "./src/t.test.ts";',
    "src/u.test.ts": "export const u = 1;",
    "src/g.ts": "export const g = 1;",
  });
  expect(graph.stringImporters.get("src/g.ts")).toBeUndefined();
  expect(graph.stringImporters.get("src/none.ts")).toBeUndefined();
  expect(graph.stringImporters.get("src/u.test.ts")).toBeUndefined();
  expect(graph.stringImporters.get("src/t.test.ts")).toBeUndefined();
});

test("a string path is no import and no typecheck importer", () => {
  const graph = graphOf({ "src/g.ts": "export const g = 1;", "src/t.test.ts": 'const p = "./src/g.ts";' });
  expect(graph.importers.get("src/g.ts")).toBeUndefined();
  expect(graph.typeImporters.get("src/g.ts")).toBeUndefined();
  expect([...graph.stringImporters.get("src/g.ts")!]).toEqual(["src/t.test.ts"]);
});

test("both candidates count: the root form and the test-relative form of one string", () => {
  const files = {
    "src/x/y.ts": "export const y = 1;",
    "src/x/src/x/y.ts": "export const z = 1;",
    "src/x/b.test.ts": 'const p = "./src/x/y.ts";',
  };
  const graph = graphOf(files);
  expect(importGraph.stringPathTargets("src/x/b.test.ts", files["src/x/b.test.ts"], new Set(Object.keys(files)))).toEqual([
    "src/x/src/x/y.ts",
    "src/x/y.ts",
  ]);
  expect([...graph.stringImporters.get("src/x/y.ts")!]).toEqual(["src/x/b.test.ts"]);
  expect([...graph.stringImporters.get("src/x/src/x/y.ts")!]).toEqual(["src/x/b.test.ts"]);
});

test("an unparsed test keeps its string edges", () => {
  const graph = graphOf({ "src/g.ts": "export const g = 1;", "src/z.test.ts": 'const p = "./src/g.ts";\nconst = ;' });
  expect(graph.unparsed).toEqual(["src/z.test.ts"]);
  expect([...graph.stringImporters.get("src/g.ts")!]).toEqual(["src/z.test.ts"]);
});

test("string edges never evict a test the imports select", () => {
  const files = {
    "src/p.ts": "export const p = 1;",
    "src/q.ts": 'import { p } from "./p.js";\nexport const q = p;',
    "src/p.test.ts": 'import { p } from "./p.js";\nconsole.log(p);',
    "src/q1.test.ts": 'import { q } from "./q.js";\nconsole.log(q);',
    "src/q2.test.ts": 'import { q } from "./q.js";\nconsole.log(q);',
    "src/s.test.ts": 'const name = "./src/q.ts";',
  };
  const result = reached(files, ["src/p.ts"], 2, 3);
  expect(testNames(result)).toEqual(["src/p.test.ts", "src/q1.test.ts", "src/q2.test.ts"]);
  expect(result.dropped).toBe(1);
  expect(result.stringOnly).toBe(0);
  const withT = { ...files, "src/t.test.ts": 'const name = "./src/p.ts";' };
  const result2 = reached(withT, ["src/p.ts"], 2, 3);
  expect(testNames(result2)).toEqual(["src/p.test.ts", "src/q1.test.ts", "src/q2.test.ts", "src/t.test.ts"]);
  expect(result2.dropped).toBe(1);
  expect(result2.stringOnly).toBe(1);
});

test("stringPathTargets returns sorted targets whatever their order in the source", () => {
  const source = 'const b = "./src/z.ts";\nconst a = "./src/a.ts";\n';
  const known = new Set(["src/x/t.test.ts", "src/z.ts", "src/a.ts"]);
  expect(importGraph.stringPathTargets("src/x/t.test.ts", source, known)).toEqual(["src/a.ts", "src/z.ts"]);
});

test("stringPathTargets: root, test-relative and backtick forms; a .js string or a path with a space gives no target", () => {
  const known = new Set(["src/a.ts", "src/d/e.ts", "src/x/c.tsx", "src/x/g.ts", "src/x/h h.ts"]);
  const source = 'const r = ["./src/a.ts", "../d/e.ts", `./src/x/c.tsx`, "./src/x/g.js", "./src/x/h h.ts"];';
  expect(importGraph.stringPathTargets("src/x/t.test.ts", source, known)).toEqual(["src/a.ts", "src/d/e.ts", "src/x/c.tsx"]);
});
