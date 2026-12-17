// The one place that calls Mine Labs' runScenarioTrial: a trial on a Mine Labs server, with the lane's arena options.
import { runScenarioTrial, type ScenarioTrialOptions } from "mine-labs";
import { labsServerOf } from "./labs-server.ts";
import type { TrialRunner } from "./trial.ts";

/** Optional observer installed by the daemon's diagnostic preload. */
export const labsTrialHooks: {
  observe?: (options: ScenarioTrialOptions, run: () => ReturnType<TrialRunner>, server: Parameters<TrialRunner>[0]["server"]) => ReturnType<TrialRunner>;
} = {};

export const runLabsTrial: TrialRunner = input => {
  const options: ScenarioTrialOptions = {
    scenario: input.scenario, server: labsServerOf(input.server), runDir: input.runDir, log: input.log, signal: input.signal,
    goalStallMs: input.goalStallMs,
    reuseServer: input.reuseServer, deferReset: input.deferReset, onArranged: input.onArranged, onPrepared: input.onPrepared, arena: input.arena, clientProvider: input.clientProvider,
  };
  const run = () => runScenarioTrial(options);
  return labsTrialHooks.observe ? labsTrialHooks.observe(options, run, input.server) : run();
};
