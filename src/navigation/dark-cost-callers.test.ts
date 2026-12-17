/**
 * Who walks at the old prices (plan 2026-12-11-l5-death-trips-a2 Task 2, Binding): the dark price is for ordinary walks (`src/actions/`, the hunt
 * approach); every walk of `src/survival/` (evade, a fight's own steps, the End, combat positioning, a flight) and the life-saving cleanup says
 * `darkCost: false` in its request, so a new survival caller that forgets it fails here instead of walking dear at night.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const ROOT = path.resolve(import.meta.dirname, "../..");
const WALKERS = ["src/survival", "src/world/life-saving-placements.ts"];
/** A call of the runtime's `navigate`: `navigation.navigate(`, `this.navigation.navigate(` or a bare `navigate(` that is no declaration. */
const CALL = /(?<![\w.])(?:(?:this\.|scene\.|this\.scene\.)?navigation\.)?navigate\(|\.navigate\(/g;

function sourcesUnder(entry: string): string[] {
  const full = path.join(ROOT, entry);
  if (statSync(full).isFile()) return [entry];
  return readdirSync(full, { withFileTypes: true }).flatMap((child) => {
    const relative = path.join(entry, child.name);
    if (child.isDirectory()) return sourcesUnder(relative);
    return relative.endsWith(".ts") && !relative.endsWith(".test.ts") ? [relative] : [];
  });
}

/** The text of the call whose `(` is at `open`, to its matching `)`. */
function callText(source: string, open: number): string {
  let depth = 0;
  for (let at = open; at < source.length; at += 1) {
    if (source[at] === "(") depth += 1;
    else if (source[at] === ")" && (depth -= 1) === 0) return source.slice(open, at + 1);
  }
  return source.slice(open);
}

test("every navigate call of a survival walk or the life-saving cleanup opts out of the dark price", () => {
  const unpriced: string[] = [];
  let calls = 0;
  for (const file of WALKERS.flatMap(sourcesUnder)) {
    const source = readFileSync(path.join(ROOT, file), "utf8");
    for (const match of source.matchAll(CALL)) {
      const before = source.slice(Math.max(0, match.index - 16), match.index);
      if (/(?:function|async|get|set)\s+$/.test(before) || /^\s*(?:readonly\s+)?\w+\??:\s*$/.test(before)) continue;
      const text = callText(source, match.index + match[0].lastIndexOf("("));
      calls += 1;
      if (!text.includes("darkCost: false")) unpriced.push(`${file}:${source.slice(0, match.index).split("\n").length}`);
    }
  }
  assert.ok(calls >= 8, `the scan found ${calls} navigate calls: it is looking in the wrong place`);
  assert.deepEqual(unpriced, [], "these walks are priced for the dark; add `darkCost: false`");
});
