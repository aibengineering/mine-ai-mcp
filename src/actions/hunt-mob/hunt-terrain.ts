// Scope hunt movement permissions and join route cleanup before releasing their policy listener.
import type { Bot } from "mineflayer";
import { createMovements, type MovementPolicy, type Navigate, type NavigationRuntime } from "../../navigation/index.js";
import type { CombatController } from "../../survival/index.js";

type RouteSettlement = { readonly ok: true } | { readonly ok: false; readonly error: unknown };

/** Snapshot combat terrain for one hunt walk without cancelling the logical request or another body owner. */
export async function withHuntTerrain<T>(
  bot: Bot,
  navigation: NavigationRuntime,
  combat: CombatController,
  run: (scope: { movements: MovementPolicy; navigate: Navigate }) => Promise<T>,
): Promise<T> {
  const terrain = { ...combat.policy.combat.terrain };
  const movements = createMovements(bot, { allowDigging: terrain.dig, scaffolding: terrain.place });
  const stopped = new AbortController();
  const routes: Promise<RouteSettlement>[] = [];
  const remove = combat.policy.onChange(async ({ effective: { combat: effective } }) => {
    if (effective.terrain.dig === terrain.dig && effective.terrain.place === terrain.place) return;
    stopped.abort("Hunt terrain permissions changed.");
    await Promise.all(routes);
  });
  const navigate: Navigate = request => {
    const pending = navigation.navigate({ ...request,
      stopSignal: request.stopSignal ? AbortSignal.any([request.stopSignal, stopped.signal]) : stopped.signal });
    routes.push(pending.then(() => ({ ok: true as const }), error => ({ ok: false as const, error })));
    return pending;
  };
  let result: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    try { result = { ok: true, value: await run({ movements, navigate }) }; }
    catch (error) { result = { ok: false, error }; }
    stopped.abort("Hunt movement scope ended.");
    const settled = await Promise.all(routes);
    if (!result.ok) throw result.error;
    const failed = settled.find(route => !route.ok);
    if (failed && !failed.ok) throw failed.error;
    return result.value;
  } finally { remove(); }
}
