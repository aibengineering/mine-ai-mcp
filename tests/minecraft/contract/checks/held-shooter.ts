// Measure the held-shooter command and its stored readback on the server.
import assert from "node:assert/strict";
import type { ContractCheck } from "../checks.ts";
import { SERVER_CLOCK_STOPPED_MS, STALE_AGE_TICKS } from "../../../../src/world/world-age.ts";
import { createMeasureReader, waitForCommandReply } from "./combat-data-measure.ts";
import { markNow, tickOf, type Mark } from "./server-tick-marks.ts";
import type { ContractSubject } from "../subject.ts";

/** Paired conditions use this contract's coordinates, never the directed scene's world coordinates. */
export function heldWitnessCases(subject: ContractSubject) {
  const { bot } = subject;
  const floor = subject.world([0, -61, 0]);
  const unbreakable = subject.world([1, -61, 0]);
  const feet = subject.world([0, -60, 0]);
  const head = subject.world([0, -59, 0]);
  const start = subject.world([0.5, -60, 0.5]);
  const support = `if block ${floor.x} ${floor.y} ${floor.z} nether_bricks`;
  const air = `if block ${feet.x} ${feet.y} ${feet.z} air if block ${head.x} ${head.y} ${head.z} air`;
  const tag = `held_${bot.username}`;
  const native = `@e[type=minecraft:wither_skeleton,tag=${tag},limit=1]`;
  const at = `x=${start.x},y=${start.y},z=${start.z},distance=..0.5`;
  return [
    { label: "support", yes: `${support} ${air}`, no: `if block ${floor.x} ${floor.y} ${floor.z} air ${air}` },
    { label: "unbreakable_support", yes: `if block ${unbreakable.x} ${unbreakable.y} ${unbreakable.z} bedrock`, no: `if block ${unbreakable.x} ${unbreakable.y} ${unbreakable.z} air` },
    { label: "feet_air", yes: `${support} ${air}`, no: `${support} if block ${feet.x} ${feet.y} ${feet.z} stone` },
    { label: "head_air", yes: `${support} ${air}`, no: `${support} if block ${head.x} ${head.y} ${head.z} stone` },
    { label: "native_contact", yes: `if entity ${native}`, no: `if entity ${native.replace(`tag=${tag}`, `tag=${tag}_absent`)}` },
    { label: "native_no_ai", yes: `if entity ${native} unless data entity ${native} NoAI`, no: `if entity ${native.replace("]", ",nbt={NoAI:0b}]")}` },
    { label: "native_disabled", yes: `if entity ${native} unless data entity ${native} NoAI`, no: `if entity ${native.replace("]", ",nbt={NoAI:1b}]")}` },
    { label: "actor_ready", yes: `if entity @s[${at},nbt={Health:${bot.health}.0f}]`, no: `if entity @s[${at},nbt={Health:0.0f}]` },
    { label: "trigger", yes: "if entity @s", no: "if entity @s[nbt={Health:0.0f}]" },
    { label: "arrival", yes: `if entity @s[${at}]`, no: `if entity @s[x=${start.x + 3},y=${start.y},z=${start.z},distance=..0.5]` },
  ];
}

/** Measure exact private replies or their absence through forty observed server ticks. */
async function measureWitness(subject: ContractSubject, condition: string, token: string, present: boolean) {
  const command = `/execute ${condition} run tellraw @s ${JSON.stringify({ text: token })}`;
  const replies: { text: string; mark: Mark }[] = [];
  const message = (text: string, kind: string) => {
    if (text.startsWith(token)) { assert.equal(kind, "system"); replies.push({ text, mark: markNow(subject) }); }
  };
  subject.bot.on("messagestr", message);
  const start = markNow(subject);
  const startAge = subject.bot.time.age;
  try {
    subject.bot.chat(command);
    await waitForCommandReply(subject.bot, () => present && replies.length > 0, {
      observedTicks: present ? 2 + STALE_AGE_TICKS : 40,
      stallMs: SERVER_CLOCK_STOPPED_MS, now: subject.now, sleep: subject.wait,
    }).catch(error => {
      if (present || !(error instanceof Error) || error.message !== "reply missing")
        throw new Error(`${command}: ${String(error)}`);
    });
    assert.deepEqual(replies.map(reply => reply.text), present ? [token] : []);
    const ticks = await Promise.all(replies.map(async reply => (await tickOf(subject, reply.mark)) - (await tickOf(subject, start))));
    assert.ok(ticks.every(tick => tick >= 0 && tick <= 2), JSON.stringify({ command, ticks }));
    return { command, present, replies: replies.map(reply => reply.text), ticks,
      observedTicks: subject.bot.time.age - startAge };
  } finally { subject.bot.off("messagestr", message); }
}

/** Keep the original skeleton's ten latency rows, and repeat the identical sequence for the native contact. */
async function measureHeldMob(subject: ContractSubject, mob: string) {
  const { bot } = subject;
  const samples: { text: string; ticks: number; commands: string[] }[] = [];
  for (let i = 0; i < 10; i++) {
    const prefix = `held-measure-${mob}-${i} `;
    let answer: { text: string; mark: Mark } | undefined;
    const listener = (text: string) => {
      if (text.startsWith(prefix)) answer = { text: text.slice(prefix.length), mark: markNow(subject) };
    };
    const selector = `@e[type=minecraft:${mob},limit=1,sort=nearest]`;
    const commands = [
      `/attribute ${selector} minecraft:movement_speed base set 0`,
      `/execute store success storage mine_ai:evade hold_${bot.username}_ok int 1 store result storage mine_ai:evade hold_${bot.username}_value int 1 run attribute ${selector} minecraft:movement_speed get 100000`,
      `/tellraw @s ${JSON.stringify({ text: prefix, extra: [{ nbt: `hold_${bot.username}_ok`, storage: "mine_ai:evade" }, { text: " " }, { nbt: `hold_${bot.username}_value`, storage: "mine_ai:evade" }] })}`,
    ];
    bot.on("messagestr", listener);
    const start = markNow(subject);
    try {
      commands.forEach(command => bot.chat(command));
      await waitForCommandReply(bot, () => answer !== undefined, { observedTicks: 2 + STALE_AGE_TICKS,
        stallMs: SERVER_CLOCK_STOPPED_MS, now: subject.now, sleep: subject.wait });
      assert.ok(answer);
      samples.push({ text: answer.text, ticks: (await tickOf(subject, answer.mark)) - (await tickOf(subject, start)), commands });
    } finally { bot.off("messagestr", listener); }
  }
  assert.deepEqual(samples.map(({ text }) => text), Array(10).fill("1 0"));
  assert.ok(samples.every(({ ticks }) => ticks >= 0 && ticks <= 2), JSON.stringify(samples));
  return { mob, samples };
}

export const heldShooter: ContractCheck = {
  name: "held-shooter",
  withoutRuntime: true,
  fixture: { cells: { "0,-61,0": "nether_bricks", "1,-61,0": "bedrock", "3,-60,3": "barrier", "5,-60,3": "barrier", "4,-60,2": "barrier", "4,-60,4": "barrier" },
    carried: {}, position: [0.5, -60, 0.5], timeOfDay: 18000,
    entities: [{ name: "skeleton", position: [0.5, -60, 3.5], nbt: "{NoAI:1b,PersistenceRequired:1b}" },
      { name: "wither_skeleton", position: [4.5, -60, 3.5], nbt: '{NoAI:0b,PersistenceRequired:1b,Tags:["held_native"]}' }] },
  async run(subject) {
    const { bot } = subject;
    const mobs = [await measureHeldMob(subject, "skeleton"), await measureHeldMob(subject, "wither_skeleton")];
    const tag = `held_${bot.username}`;
    const setup = [`/tag @e[type=minecraft:wither_skeleton,limit=1,sort=nearest] add ${tag}`,
      "/data merge entity @e[type=minecraft:wither_skeleton,limit=1,sort=nearest] {NoAI:0b}"];
    setup.forEach(command => bot.chat(command));
    const native = `@e[type=minecraft:wither_skeleton,tag=${tag},limit=1]`;
    const nativeCommands = [`if entity ${native}`, `if entity ${native.replace("]", ",nbt={NoAI:0b}]")}`,
      `if entity ${native.replace("]", ",nbt={NoAI:1b}]")}`, `run data get entity ${native} NoAI`];
    const nativeReadings = await createMeasureReader(subject).read(nativeCommands);
    assert.deepEqual(nativeReadings, [{ present: true, raw: 1 }, { present: false, raw: 0 },
      { present: false, raw: 0 }, { present: false, raw: 0 }]);
    const witnesses: Awaited<ReturnType<typeof measureWitness>>[] = [];
    for (const label of heldWitnessCases(subject).map(item => item.label)) {
      if (label === "actor_ready") {
        await subject.hurtBot(bot.health - 11, null);
        await waitForCommandReply(bot, () => bot.health === 11, { observedTicks: 2 + STALE_AGE_TICKS,
          stallMs: SERVER_CLOCK_STOPPED_MS, now: subject.now, sleep: subject.wait });
      }
      const { yes, no } = heldWitnessCases(subject).find(item => item.label === label)!;
      witnesses.push(await measureWitness(subject, yes, `held_${bot.username}_${label}_true`, true));
      witnesses.push(await measureWitness(subject, no, `held_${bot.username}_${label}_false`, false));
    }
    const removed = `unless entity @e[tag=${tag}]`;
    witnesses.push(await measureWitness(subject, removed, `held_${bot.username}_removed_false`, false));
    const kill = `/kill @e[tag=${tag}]`;
    bot.chat(kill);
    witnesses.push(await measureWitness(subject, removed, `held_${bot.username}_removed_true`, true));
    return `MEASURED ${JSON.stringify({ mobs, setup, nativeCommands, nativeReadings, witnesses, kill })}`;
  },
};
