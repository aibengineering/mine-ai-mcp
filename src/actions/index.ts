import type { CombatPerception } from "../survival/perception/combat/observations.js";
import type { Budgets } from "../survival/state/budgets.js";
import type { FoeMarks } from "../survival/state/foe-marks.js";
import { createSetSurvivalPolicyAction } from "./set-survival-policy/index.js";
/**
 * Every model-runnable action this host offers, built once with its dependencies.
 *
 * This is deliberately a list and not a framework. An action owns its own MCP
 * tool schema, argument parsing, dependencies, and execution. Factories close
 * over only what they need so the generic action context stays a cancellation
 * signal rather than becoming a service bag.
 */
import type { Bot } from "mineflayer";
import { snapshotBotStatus, updateBotStatus, type FightEvents, type SqlBotData } from "../bot-data/index.js";
import type { ProtectedRegionStore } from "../bot-data/protected-regions.js";
import type { NavigationRuntime } from "../navigation/index.js";
import { seenInWorld, type SessionFrontier } from "../runtime/frontier.js";
import type { ForegroundCancellation } from "../session/action-runner.js";
import type { CombatController } from "../survival/index.js";
import { createDiscardedItems, DISCARD_MEMORY_MS } from "../world/discarded-items.js";
import { sealedPitItemIds } from "../world/sealed-pits.js";
import type { Action } from "./action.js";
import { createActivatePortalAction } from "./activate-portal/index.js";
import { createAttackDragonPerchAction } from "./attack-dragon-perch/index.js";
import { createBarterAction } from "./barter/index.js";
import { createBuildStructureAction } from "./build-structure/index.js";
import { createTendCropsAction } from "./tend-crops/index.js";
import { createCancelForegroundAction } from "./cancel-foreground-action/index.js";
import { createCollectBlockAction } from "./collect-block/index.js";
import { createCraftItemAction } from "./craft-item/index.js";
import { createDebugExecuteJavaScriptAction } from "./debug-execute-javascript/index.js";
import { createDebugSetPathfinderTelemetryAction } from "./debug-set-pathfinder-telemetry/index.js";
import { createDestroyEndCrystalAction } from "./destroy-end-crystal/index.js";
import { createDropItemAction } from "./drop-item/index.js";
import { createEatFoodAction } from "./eat-food/index.js";
import { createEquipAction } from "./equip/index.js";
import { createExploreFrontierAction } from "./explore-frontier/index.js";
import { createFightActions } from "./fight-player/index.js";
import { createCollectMobDropAction } from "./hunt-mob/index.js";
import { createLocateStrongholdAction, type StrongholdEyeFlights } from "./locate-stronghold/index.js";
import { createNavigateAction } from "./navigate/index.js";
import { createNoteDeleteAction } from "./note-delete/index.js";
import { createNoteReadAction } from "./note-read/index.js";
import { createMemoryForgetAction } from "./memory-forget/index.js";
import { createMemorySaveAction } from "./memory-save/index.js";
import { createNoteSaveAction } from "./note-save/index.js";
import { createProtectRegionAction } from "./protect-region/index.js";
import { createUnprotectRegionAction } from "./unprotect-region/index.js";
import { createPlaceBlockAction } from "./place-block/index.js";
import { createPlaceSignAction } from "./place-sign/index.js";
import { createPrepareDragonPerchAction } from "./prepare-dragon-perch/index.js";
import { createPickUpItemsAction } from "./pick-up-items/index.js";
import { createEnterEndPortalAction, createEnterNetherPortalAction } from "./portal-entry/index.js";
import { createQueryBotDataAction } from "./query-bot-data/index.js";
import { createRawAction } from "./raw-action/index.js";
import { createReadRecentEventsAction } from "./read-recent-events/index.js";
import { createReadSignsAction } from "./read-signs/index.js";
import { createViewProtectedRegionsAction } from "./view-protected-regions/index.js";
import { createSendMessageAction } from "./send-message/index.js";
import { createSleepAction } from "./sleep/index.js";
import { createShootDragonAction } from "./shoot-dragon/index.js";
import { createSmeltItemAction } from "./smelt-item/index.js";
import { createUseBucketAction } from "./use-bucket/index.js";
import { createUseContainerAction } from "./use-container/index.js";
import { createViewBlocksAction } from "./view-blocks/index.js";
import { createViewCraftingRequirementsAction } from "./view-crafting-requirements/index.js";
import { createViewItemFamilyAction } from "./view-item-family/index.js";
import { createViewSmeltingRecipesAction } from "./view-smelting-recipes/index.js";
import { createViewBlockDropsAction } from "./view-block-drops/index.js";
import { createViewFrontierAction } from "./view-frontier/index.js";
import { createViewStatusAction, type ObserveStatusActivity } from "./view-status/index.js";

export interface ActionDependencies {
  readonly budgets: Budgets;
  readonly bot: Bot;
  readonly botData: SqlBotData;
  readonly frontier: SessionFrontier;
  readonly navigation: NavigationRuntime;
  readonly strongholdEyeFlights: StrongholdEyeFlights;
  /** The one combat controller; the hunt fights through it and the hostile reflex reads its state. */
  readonly combat: CombatController;
  readonly combatContext?: import("../survival/control/combat/context.js").HostileContext;
  /** The players this bot's brain chose to fight: `fight_player` marks them, `call_off_fight` drops the mark. */
  readonly foes: FoeMarks;
  /** What `fight_player` tells combat's perception when a fight ends: this target's hits no longer arm a defence. */
  readonly perception: Pick<CombatPerception, "forgetAttacker">;
  /** The one writer of fight rows: both fight actions write through it, and so does the runtime's death clear. */
  readonly fightEvents: FightEvents;
  readonly cancelForegroundAction: (reason: string) => ForegroundCancellation;
  readonly observeStatusActivity: ObserveStatusActivity;
  /** The bot's protected regions (ADR-012); routes read them through the provider, these tools write them. */
  readonly protectedRegions: ProtectedRegionStore;
}

export interface ActionCatalogOptions {
  readonly debugExecuteJavaScript?: boolean;
  readonly collectionRandom?: () => number;
}

export function createActions(
  {
    bot,
    budgets,
    botData,
    frontier,
    navigation,
    strongholdEyeFlights,
    combat,
    combatContext,
    foes, perception, fightEvents,
    cancelForegroundAction,
    observeStatusActivity,
    protectedRegions,
  }: ActionDependencies,
  options: ActionCatalogOptions = {},
) {
  // One registry, shared: the dropper records what it threw away and the hunt's
  // sweep reads the same set, so a deliberate discard is not picked back up.
  const discarded = createDiscardedItems(DISCARD_MEMORY_MS, () => sealedPitItemIds(bot));
  // One measure for the crafting planner's questions: it keeps its answers while the bot stays put, since each scan
  // of the loaded blocks blocks the event loop.
  const seen = seenInWorld(bot, frontier);
  const actions: Action[] = [
    createSetSurvivalPolicyAction(combat.policy),
    ...createFightActions({ bot, combat, foes, perception, events: fightEvents }),
    createDestroyEndCrystalAction(bot, combat),
    createAttackDragonPerchAction(bot, combat),
    createShootDragonAction(bot, combat),
    createBuildStructureAction(bot, navigation, botData),
    createTendCropsAction(bot, navigation),
    createCancelForegroundAction(cancelForegroundAction),
    createCollectBlockAction(bot, navigation, discarded, options.collectionRandom),
    createCraftItemAction(bot, navigation, seen),
    createDropItemAction(bot, navigation, discarded),
    createBarterAction(bot, navigation),
    createEatFoodAction(bot),
    createEquipAction(bot),
    createExploreFrontierAction(bot, navigation, frontier, botData),
    createCollectMobDropAction(bot, navigation, combat, discarded, undefined, budgets, combatContext),
    createActivatePortalAction(bot, navigation),
    createLocateStrongholdAction(bot, navigation, botData, strongholdEyeFlights),
    createEnterNetherPortalAction(bot, navigation),
    createEnterEndPortalAction(bot, navigation),
    createNavigateAction(bot, navigation),
    createNoteSaveAction(bot, botData),
    createNoteReadAction(botData, bot.username),
    createNoteDeleteAction(botData, bot.username),
    createMemorySaveAction(bot, botData),
    createMemoryForgetAction(botData, bot.username),
    createProtectRegionAction(bot, protectedRegions),
    createUnprotectRegionAction(protectedRegions),
    createPlaceBlockAction(bot, navigation, botData),
    createPlaceSignAction({ bot, navigation, botData }),
    createPrepareDragonPerchAction(bot, combat),
    createPickUpItemsAction(bot, navigation, botData, discarded),
    createRawAction(bot, botData),
    createQueryBotDataAction(botData, () => updateBotStatus(botData, snapshotBotStatus(bot))),
    createReadRecentEventsAction(botData, bot.username),
    createReadSignsAction(bot, botData),
    createViewProtectedRegionsAction(bot),
    createSendMessageAction(bot),
    createSleepAction(bot, navigation),
    createSmeltItemAction(bot, navigation),
    createUseBucketAction(bot, navigation),
    createUseContainerAction(bot, navigation, botData),
    createViewBlocksAction(bot),
    createViewCraftingRequirementsAction(bot, seen),
    createViewItemFamilyAction(bot),
    createViewSmeltingRecipesAction(bot),
    createViewBlockDropsAction(bot, botData, () => combat.policy.effective.combat.fight_margin),
    createViewFrontierAction(botData, () => snapshotBotStatus(bot)),
    createViewStatusAction(bot, botData, observeStatusActivity, () => navigation.coverExit(), () => combat.policy.effective.combat.fight_margin, combatContext, seen),
  ];
  if (options.debugExecuteJavaScript) {
    actions.push(createDebugSetPathfinderTelemetryAction(navigation), createDebugExecuteJavaScriptAction(bot));
  }
  return Object.freeze(actions);
}

export * from "./action.js";
export * from "./activate-portal/index.js";
export * from "./attack-dragon-perch/index.js";
export * from "./shoot-dragon/index.js";
export * from "./barter/index.js";
export * from "./build-structure/index.js";
export * from "./cancel-foreground-action/index.js";
export * from "./collect-block/index.js";
export * from "./craft-item/index.js";
export * from "./debug-execute-javascript/index.js";
export * from "./debug-set-pathfinder-telemetry/index.js";
export * from "./describe.js";
export * from "./destroy-end-crystal/index.js";
export * from "./drop-item/index.js";
export * from "./eat-food/index.js";
export * from "./explore-frontier/index.js";
export * from "./fight-player/index.js";
export * from "./hunt-mob/index.js";
export * from "./locate-stronghold/index.js";
export * from "./markdown.js";
export * from "./navigate/index.js";
export * from "./note-read/index.js";
export * from "./note-save/index.js";
export * from "./note-delete/index.js";
export * from "./memory-save/index.js";
export * from "./memory-forget/index.js";
export * from "./protect-region/index.js";
export * from "./unprotect-region/index.js";
export * from "./place-block/index.js";
export * from "./place-sign/index.js";
export * from "./prepare-dragon-perch/index.js";
export * from "./pick-up-items/index.js";
export * from "./portal-entry/index.js";
export * from "./query-bot-data/index.js";
export * from "./raw-action/index.js";
export * from "./read-recent-events/index.js";
export * from "./read-signs/index.js";
export * from "./send-message/index.js";
export * from "./sleep/index.js";
export * from "./smelt-item/index.js";
export * from "./sql-action.js";
export * from "./use-bucket/index.js";
export * from "./use-container/index.js";
export * from "./view-blocks/index.js";
export * from "./view-crafting-requirements/index.js";
export * from "./view-item-family/index.js";
export * from "./view-smelting-recipes/index.js";
export * from "./view-block-drops/index.js";
export * from "./tend-crops/index.js";
export * from "./view-frontier/index.js";
export * from "./view-status/index.js";
