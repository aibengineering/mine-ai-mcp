// try-skill.ts and say.ts connect a bot by name: a build, level or farm step reads the bot's own areas by that name, so
// a run without --bot must stop before any connection.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const TRY_SKILL = fileURLToPath(new URL("./try-skill.ts", import.meta.url));
const SAY = fileURLToPath(new URL("./say.ts", import.meta.url));
const UNREACHABLE = "http://127.0.0.1:1/mcp";

// limit: a hang bound of 30 s; measured on WSL (3 runs), the refusal exits before any connection: try-skill in about 1.4 s, say in about 0.7 s.
test("try-skill without --bot exits 2 with the usage line before any connection", () => {
  const run = spawnSync(process.execPath, [TRY_SKILL, UNREACHABLE, '{"skill":"go_to_player","player":"Steve"}'], { encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /--bot <username>/u);
});

test("say without --bot exits 2 with the usage line before any connection", () => {
  const run = spawnSync(process.execPath, [SAY, UNREACHABLE, "hello there"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stdout, /--bot <username>/u);
});
