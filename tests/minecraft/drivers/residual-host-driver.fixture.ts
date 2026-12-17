/** Driver for the host-disposal software control; raw capture remains owned by the native terminal participant. */
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { ScenarioRun } from "../scenario.ts";
import { observeResidual } from "./residual-observation.ts";
export const run: ScenarioRun = async context => {
  const artifacts = process.env.MINE_LABS_ARTIFACTS_DIR!;
  const observer = observeResidual(context, { artifacts, scenario: context.scenario.name!, rate: Number(process.env.RESIDUAL_HOST_RATE),
    manifestDigest: process.env.RESIDUAL_HOST_MANIFEST!, signal: context.signal!, fail: error => writeFileSync(path.join(artifacts, "capture-failed"), String(error)) });
  try { await observer.context.call("read_recent_events", {}); await observer.context.call("read_recent_events", {}); return { status: "succeeded" }; }
  finally { observer.runtimeEnded(); }
};
