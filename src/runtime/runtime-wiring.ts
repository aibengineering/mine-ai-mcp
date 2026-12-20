// Attaches one concern of a bot's runtime each: createMinecraftRuntime calls these in the order its resources need.
import type { Bot } from "mineflayer";
import { actionSqlQueries, createActions } from "../actions/index.js";
import { installActionQueryCatalog } from "../bot-data/index.js";
import { observeIncidents } from "../diagnostics/incident-observer.js";
import { INCIDENT_HISTORY_MS } from "../diagnostics/incident-recorder.js";
import { observeExecution } from "../execution/execution-scope.js";
import type { NavigationRuntime } from "../navigation/index.js";
import type { ActionRunner } from "../session/action-runner.js";
import { attachIdleWaterControl } from "../survival/baseline/idle-water.js";
import type { ReflexDriver } from "../survival/control/driver.js";
import type { CombatController } from "../survival/index.js";
import type { CombatPerception } from "../survival/perception/combat/observations.js";
import { attachEndermanGazeControl } from "../survival/guards/enderman-gaze.js";
import { attachBreathReflex } from "../survival/reflexes/breath.js";
import { attachDragonReflex } from "../survival/reflexes/dragon.js";
import { attachFireReflex } from "../survival/reflexes/fire.js";
import { attachFootingReflex } from "../survival/reflexes/footing.js";
import { guardFooting } from "../survival/weapons/footing-guard.js";
import type { FootingRecovery } from "../survival/responses/footing.js";
import { monotonicNow } from "../utils/index.js";

type IncidentObserver = ReturnType<typeof observeIncidents>;

/** The incident observer's owner snapshot: the request in flight, or the one that just finished (kept for `INCIDENT_HISTORY_MS`). */
export function incidentOwnerSnapshot(runner: ActionRunner, footing: FootingRecovery, combat: CombatController) {
  return () => {
    const { requestId, preceding } = runner.requestContext();
    return {
      requestId,
      session: runner.status(),
      footing: footing.snapshot(),
      combat: {
        targetId: combat.activeEngagement()?.targetId ?? null,
        position: combat.activePosition(),
        execution: combat.execution(),
      },
      precedingRequestId:
        requestId === null && preceding && monotonicNow() - preceding.completedAtMs <= INCIDENT_HISTORY_MS
          ? preceding.requestId
          : null,
    };
  };
}

/** Records each execution event of this bot's requests; the first yield that exhausts a slice is captured. */
export function recordExecutionEvents(bot: Bot, runner: ActionRunner, incidents: IncidentObserver, resources: AsyncDisposableStack): void {
  resources.defer(
    observeExecution((event) => {
      if (event.owner.bot !== bot.username) return;
      const { requestId } = runner.requestContext();
      incidents.recorder.record("execution", { requestId, event });
      if (event.kind === "yielded" && event.firstYield)
        void incidents.recorder.capture("execution_slice_exhausted", requestId);
    }),
  );
}

/** Records each combat decision; an engagement keeps the request that started it while defence continues. */
export function recordCombatDecisions(combat: CombatController, runner: ActionRunner, incidents: IncidentObserver, resources: AsyncDisposableStack): void {
  // One originating request remains attached even after that caller returns
  // while defence continues. The map is scoped to active engagements only.
  const engagementRequests = new Map<string, number | null>();
  resources.defer(
    combat.onDecision((event) => {
      incidents.recorder.record("combat_decision", {
        requestId: runner.requestContext().requestId,
        session: runner.status(),
        event,
      });
      if (event.kind !== "engagement") return;
      const id = event.execution.progress.engagementId;
      if (event.state === "started") engagementRequests.set(id, runner.requestContext().requestId);
      const requestId = engagementRequests.get(id) ?? null;
      if (event.state === "waiting" || event.state === "stall")
        void incidents.recorder.capture("combat_waiting", requestId);
      if (event.state === "ended") engagementRequests.delete(id);
    }),
  );
}

/** A dimension change retires the body's world once, at the moment the game reports it. */
export function watchDimensionChanges(bot: Bot, runner: ActionRunner, resources: AsyncDisposableStack): void {
  let bodyDimension = bot.game.dimension;
  const retireWorld = () => {
    if (bodyDimension === bot.game.dimension) return;
    const from = bodyDimension;
    bodyDimension = bot.game.dimension;
    runner.dimensionChanged(from, bodyDimension);
  };
  bot.on("game", retireWorld);
  resources.defer(() => {
    bot.off("game", retireWorld);
  });
}

/** The reflexes that act on the body's own state: breath, idle water, fire, footing, dragon and enderman gaze. */
export function attachBodyReflexes(
  { bot, reflexes, navigation, runner, combat, footing, footingClaimed }: {
    readonly bot: Bot;
    readonly reflexes: ReflexDriver;
    readonly navigation: NavigationRuntime;
    readonly runner: ActionRunner;
    readonly combat: CombatController;
    readonly footing: FootingRecovery;
    readonly footingClaimed: () => boolean;
  },
  resources: AsyncDisposableStack,
): void {
  resources.use(attachBreathReflex(bot, reflexes, () => navigation.diveBackstop?.() ?? null));
  resources.use(attachIdleWaterControl(bot, navigation, runner));
  resources.use(attachFireReflex(bot, reflexes, navigation.world, footing));
  resources.use(attachFootingReflex(reflexes, combat, footing, navigation.releaseForTakeover,
    { maintain: () => guardFooting(bot, combat.policy.combat), release: () => bot.deactivateItem() }, footingClaimed));
  resources.use(attachDragonReflex(bot, reflexes, combat));
  resources.use(attachEndermanGazeControl(bot, () => combat.activeEngagement()));
}

type ActionSources = Pick<Parameters<typeof createActions>[0],
  "bot" | "botData" | "protectedRegions" | "frontier" | "navigation" | "strongholdEyeFlights" | "foes" | "fightEvents" | "combat">
  & { readonly perception: CombatPerception; readonly reflexes: ReflexDriver; readonly runner: ActionRunner };

/** The bot's action set, built from the runtime's facilities; its SQL query catalog is installed with it. */
export function createRuntimeActions(sources: ActionSources, extras: Parameters<typeof createActions>[1]): ReturnType<typeof createActions> {
  const { reflexes, runner, perception, ...shared } = sources;
  const actions = createActions(
    {
      ...shared,
      perception,
      budgets: reflexes.budgets,
      combatContext: { perception, resolvedIds: perception.resolvedIds, attackerIds: perception.attackerIds, foes: perception.foes },
      cancelForegroundAction: runner.cancelActive,
      observeStatusActivity: () => {
        const { owner, activeAction } = runner.status();
        return { owner, activeAction };
      },
    },
    extras,
  );
  installActionQueryCatalog(shared.botData, actionSqlQueries(actions));
  return actions;
}
