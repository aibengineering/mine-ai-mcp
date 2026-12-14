// Shared fixture of the hunger drain tests (`fixture-food.test.ts`: drainFood; `hurt-no-food.test.ts`: a trial's drain).
// A helper file, not a test file: it registers no test.
import { createFakeBot, createFakeClock } from "../../../src/test-support/fake-bot/index.ts";

// Stopgap until the fake runs status effects: the chat stand-in plays `effect give ... hunger infinite 255` as the real
// server did in the traced trials (about one food point per 3 server ticks until the effect is cleared).
const TICKS_PER_FOOD = 3;
/** A scene's declared stacks (`players[].inventory`) as the fake's slots: the main inventory from slot 9, in declared order. */
export function declaredSlots(stacks: readonly { item: string; count?: number }[]): Record<number, { name: string; count: number }> {
  return Object.fromEntries(stacks.map(({ item, count }, i) => [9 + i, { name: item, count: count ?? 1 }]));
}
/** `ignores` never starts the effect, `keeps` never clears it. `stacks` are the scene's declared inventory (`declaredSlots`). */
export function hungerServer(rate: number, food: number, mode: "answers" | "ignores" | "keeps" = "answers",
  stacks: readonly { item: string; count?: number }[] = []) {
  const clock = createFakeClock({ mode: "mocked" });
  const h = createFakeBot({ clock, health: 6, food, slots: declaredSlots(stacks), server: { ticksPerSecond: rate } });
  const commands: string[] = [];
  let draining = false, ticks = 0;
  h.bot.chat = command => {
    commands.push(command);
    if (command.startsWith("/effect give @s minecraft:hunger") && mode !== "ignores") h.server.answer(() => { draining = true; });
    if (command.startsWith("/effect clear @s minecraft:hunger") && mode !== "keeps") h.server.answer(() => { draining = false; });
    if (command.startsWith("/tellraw @s ")) {
      const message = JSON.parse(command.slice("/tellraw @s ".length));
      const ChatMessage = (require("prismarine-chat") as typeof import("prismarine-chat").default)(h.bot.version);
      // The only query asked here is "the effect is gone".
      h.server.answer(() => h.bot.emit("messagestr", `${message[0].text}${draining ? 0 : 1}`, "system", new ChatMessage("reply")));
    }
  };
  h.server.onTick(() => { if (draining && h.bot.food > 0 && ++ticks % TICKS_PER_FOOD === 0) h.combat.setHealth(6, h.bot.food - 1); });
  const clears = () => commands.filter(command => command.startsWith("/effect clear")).length;
  return { ...h, clock, commands, clears, draining: () => draining };
}
