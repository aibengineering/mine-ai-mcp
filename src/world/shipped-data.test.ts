import assert from "node:assert/strict";
import test from "node:test";
import { nearestShipped } from "./shipped-data.js";

/** An entry whose `version` is a getter, so a test can count how often the choice reads it. */
function countedEntry(name: string, version: string): { entry: { readonly name: string; readonly version: string }; reads: { count: number } } {
  const reads = { count: 0 };
  const entry = {
    name,
    get version(): string {
      reads.count += 1;
      return version;
    },
  };
  return { entry, reads };
}

test("a version's file is chosen once per list", () => {
  const older = countedEntry("1.20.1", "1.20.1");
  const newer = countedEntry("1.21.4", "1.21.4");
  const list = [older.entry, newer.entry] as const;

  const first = nearestShipped("1.21.1", list);
  assert.equal(first, older.entry, "1.21.1 has no file of its own: the nearest older one is 1.20.1");
  const readsAfterFirst = older.reads.count + newer.reads.count;

  const second = nearestShipped("1.21.1", list);
  assert.equal(second, first, "the second call gives the same object");
  assert.equal(older.reads.count + newer.reads.count, readsAfterFirst, "the second call reads no version");
});

test("another version and another list are answered for themselves", () => {
  const older = countedEntry("1.20.1", "1.20.1");
  const newer = countedEntry("1.21.4", "1.21.4");
  const both = [older.entry, newer.entry] as const;

  assert.equal(nearestShipped("1.21.4", both), newer.entry, "1.21.4 has its own file");

  const onlyNewer = [newer.entry] as const;
  assert.equal(nearestShipped("1.21.1", onlyNewer), newer.entry, "on a list with only 1.21.4, 1.21.1 gets the newer patch of its minor version");
  assert.equal(nearestShipped("1.21.1", both), older.entry, "the same version on the first list still gets 1.20.1");
});

test("no file for a version stays null", () => {
  const older = countedEntry("1.20.1", "1.20.1");
  const newer = countedEntry("1.21.4", "1.21.4");
  const list = [older.entry, newer.entry] as const;

  assert.equal(nearestShipped("1.19.4", list), null, "no older file and no file of 1.19: null");
  const readsAfterFirst = older.reads.count + newer.reads.count;

  assert.equal(nearestShipped("1.19.4", list), null, "null again");
  assert.equal(older.reads.count + newer.reads.count, readsAfterFirst, "the remembered null is not computed again");
});
