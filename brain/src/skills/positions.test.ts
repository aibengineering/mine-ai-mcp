// Tests of unseenPlayer: why a player cannot be located from the snapshot, and who hears the give-up reason.
import assert from "node:assert/strict";
import test from "node:test";
import { FakeRuntime } from "../testing.ts";
import { unseenPlayer } from "./positions.ts";

function snapshotWith(players: Array<{ username: string; position: null | { x: number; y: number; z: number } }>) {
  const runtime = new FakeRuntime();
  runtime.snapshot = { ...runtime.snapshot, players };
  return runtime.snapshot;
}

test("unseenPlayer says a player who is not in the snapshot is not in the world, offline or watching in spectator mode", () => {
  assert.equal(unseenPlayer(snapshotWith([]), "Tom"), "Tom is not in the world now: offline, or only watching in spectator mode");
});

test("unseenPlayer outside an order says so when the player is online but too far away", () => {
  const snapshot = snapshotWith([{ username: "Tester", position: null }]);
  assert.equal(unseenPlayer(snapshot, "tester"), "Tester is online but too far away for you to know where they are: go_to a place you know, or say so");
  assert.equal(unseenPlayer(snapshot, "tester", null), "Tester is online but too far away for you to know where they are: go_to a place you know, or say so", "a null asker is no asker");
});

test("unseenPlayer inside an order names the asker as the one who hears the give-up reason (plan 2026-12-10-order-completion T5b)", () => {
  const snapshot = snapshotWith([{ username: "Tester", position: null }]);
  assert.equal(unseenPlayer(snapshot, "tester", "Steve"), "Tester is online but too far away for you to know where they are: go_to a place you know, or give the order up saying why: Steve hears your reason");
});
