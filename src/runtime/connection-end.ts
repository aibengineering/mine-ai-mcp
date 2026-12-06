// The runtime's one reaction to a lost Minecraft connection.
import type { Bot } from "mineflayer";
import type { ActionRunner } from "../session/action-runner.js";
import type { CombatController } from "../survival/index.js";
import type { MinecraftRuntimeOptions } from "./minecraft-runtime.js";

/** What a lost connection tells each part of the runtime. */
export interface ConnectionEndParts {
  readonly runner: ActionRunner;
  readonly combat: CombatController;
  readonly incidents: { connectionLost(reason: string): void };
  readonly options: Pick<MinecraftRuntimeOptions, "onDisconnect">;
}

/**
 * The reaction to a lost connection, once: the incident, the runner's disconnect, the policy back to its defaults and the host's
 * callback. The bot's `end` triggers it; the returned function triggers it for another cause.
 */
export function watchConnectionEnd(bot: Bot, { runner, combat, incidents, options }: ConnectionEndParts, resources: AsyncDisposableStack): (reason: string) => void {
  let disconnected = false;
  const connectionLost = (reason: string) => {
    if (disconnected) return;
    disconnected = true;
    incidents.connectionLost(reason);
    runner.disconnect(reason);
    void combat.policy
      .reset("Connection ended; defaults restored.")
      .catch((cause) => combat.policy.constrain(String(cause)));
    options.onDisconnect?.(reason);
  };
  const ended = (reason: string) => connectionLost(`Minecraft connection ended: ${reason}`);
  bot.once("end", ended);
  resources.defer(() => {
    bot.off("end", ended);
  });
  return connectionLost;
}
