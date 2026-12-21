// The bot, its marks, events and combat the fight_player test files share (fight-player.test.ts, call-off-fight.test.ts, fight-player-lifecycle.test.ts).
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { createFightEvents } from "../../bot-data/fight-events.js";
import { temporaryBotData } from "../../test-support/bot-data.js";
import { MemoryWorld } from "../../navigation/world/memory-world.js";
import type { NavigationRuntime } from "../../navigation/index.js";
import { createTestCombatController, engagingCombat } from "../../test-support/combat.js";
import { type FakeClock, createFakeBot, createFakeClock } from "../../test-support/fake-bot/index.js";
import type { CombatController, CombatOutcome } from "../../survival/index.js";
import { CombatPerception } from "../../survival/perception/combat/observations.js";
import { FoeMarks } from "../../survival/state/foe-marks.js";
import { createCallOffFightAction } from "./call-off-fight.js";
import { createFightPlayerAction } from "./fight-player.js";
import { FightRegistry } from "./fight-registry.js";

/** A combat result as the controller makes one. */
export function combatResult<Kind extends CombatOutcome["kind"]>(kind: Kind, attacks: number, extra: object = {}): CombatOutcome {
  return {
    kind, targetId: 0, attacks, stylesUsed: ["melee"], weaponsUsed: ["iron_sword"], shieldRaisedSwings: 0, projectileGuards: 0, explosions: 0,
    observation: "", ...extra,
  } as CombatOutcome;
}

/** What a scripted engagement is given at each of its turns (50 ms of the clock, a game tick at 20 tps). */
export interface FightTurn {
  readonly turn: number;
  /** Swings made so far; a turn adds one with `swing()`. */
  swing(): void;
}

/**
 * An `engage` that behaves as the controller does at its decision turns (`engagement.ts`): a call-off or a cancel ends it first,
 * a held `satisfied` is `goal_met`, else the test's own `onTurn` acts (and may end the fight with a result); each turn is 50 ms of
 * the fake clock, so the world age and the server's answers move as they do while a fight runs. The real controller's own tests
 * are `controller.test.ts` and `fight-player-controller.test.ts`.
 */
export function controllerLikeEngage(clock: FakeClock, onTurn: (turn: FightTurn) => CombatOutcome | void): CombatController["engage"] {
  return async (_targetId, signal, _movement, options) => {
    let attacks = 0;
    for (let turn = 0; ; turn += 1) {
      if (options?.callOff?.aborted === true) return combatResult("called_off", attacks);
      if (signal.aborted) return combatResult("cancelled", attacks);
      if (options?.satisfied?.() === true) return combatResult("goal_met", attacks);
      const ended = onTurn({ turn, swing: () => void (attacks += 1) });
      if (ended !== undefined) return { ...ended, attacks: attacks || ended.attacks };
      await clock.advance(50);
    }
  };
}

export interface FightFixtureOptions {
  readonly ticksPerSecond?: number;
  readonly health?: number;
  /** Where the other player stands (default two blocks east of the bot). */
  readonly rivalAt?: Vec3;
  /** The bot carries a sword and a shield and fights through the real combat controller (`engage` is then not called). */
  readonly realController?: boolean;
  /** What the combat controller's `finish` does (default: a safe handoff at once). */
  readonly finish?: CombatController["finish"];
}

/**
 * Flat ground and open air around the origin: the navigation a real controller fights over. A route ends at once with the bot
 * two blocks west of the target, as the controller's own fixtures do (`controller.test.ts`): a hit knocks a player 1.99 blocks away.
 */
function groundOnlyNavigation(bot: Bot, targetId: number): NavigationRuntime {
  const world = new MemoryWorld();
  for (let x = -6; x <= 6; x++)
    for (let z = -6; z <= 6; z++) {
      world.load({ x, y: 63, z }, { stateId: 1 });
      for (let y = 64; y <= 66; y++) world.load({ x, y, z }, { stateId: 0 });
    }
  return {
    world, active: false, cancel: () => undefined, onEvent: () => () => undefined,
    navigate: async () => {
      bot.entity.position = bot.entities[targetId]!.position.offset(-2, 0, 0);
      return { status: "completed", elapsedMs: 1 };
    },
  } as unknown as NavigationRuntime;
}

/** A bot at the origin with Rival and Bystander beside it, fake combat of the test's own `engage`, and the two actions built over them. */
export function fightFixture(engage: (clock: FakeClock) => CombatController["engage"], options: FightFixtureOptions = {}) {
  const clock = createFakeClock({ mode: "mocked" });
  const harness = createFakeBot({
    clock, position: new Vec3(0, 64, 0), health: options.health ?? 20, server: { ticksPerSecond: options.ticksPerSecond ?? 20 },
    ...(options.realController && { slots: { 9: { name: "iron_sword" }, 10: { name: "shield" } } }),
  });
  const rival = harness.otherPlayers.join("Rival", options.rivalAt ?? new Vec3(2, 64, 0));
  const bystander = harness.otherPlayers.join("Bystander", new Vec3(-2, 64, 0));
  const foes = new FoeMarks();
  const perception = new CombatPerception(harness.bot, foes);
  const data = temporaryBotData();
  const events = createFightEvents(data, harness.bot.username);
  const registry = new FightRegistry(harness.bot);
  const engaged: { targetId: number; movement: string }[] = [];
  const scripted = engage(clock);
  const combat = options.realController
    ? createTestCombatController(harness.bot, groundOnlyNavigation(harness.bot, rival.entity()!.id), perception)
    : engagingCombat(harness.bot, async (targetId, signal, movement, engageOptions) => {
      engaged.push({ targetId, movement });
      return scripted(targetId, signal, movement, engageOptions);
    }, options.finish ? { finish: options.finish } : {});
  const deps = { bot: harness.bot, combat, foes, perception, registry, events };
  const eventRows = () => data.read("SELECT event_type, payload_json FROM events ORDER BY event_id").map((row) => ({
    type: String(row.event_type), payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
  }));
  return {
    harness, clock, rival, bystander, foes, perception, registry, combat, engaged, events, eventRows,
    rivalId: rival.entity()!.id, bystanderId: bystander.entity()!.id,
    fightPlayer: createFightPlayerAction(deps), callOffFight: createCallOffFightAction({ foes, registry, events }),
    [Symbol.dispose]: () => { perception[Symbol.dispose](); data.close(); },
  };
}
