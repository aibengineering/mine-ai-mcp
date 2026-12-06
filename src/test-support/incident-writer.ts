import type { IncidentWriter } from "../diagnostics/incident-observer.js";

/**
 * An in-memory incident writer for a test whose subject is not the artifact file: it records each save's directory and
 * trigger and touches no disk. The ids are numbered, as `incident_id` is a primary key (`recordIncident`).
 */
export function memoryIncidentWriter(): { readonly write: IncidentWriter; readonly calls: { directory: string; trigger: string }[] } {
  const calls: { directory: string; trigger: string }[] = [];
  let count = 0;
  const write: IncidentWriter = async (directory, trigger, requestId, _contents, precedingRequestId = null) => {
    count += 1;
    calls.push({ directory, trigger });
    return { incidentId: `memory-${count}`, trigger, requestId, precedingRequestId, artifact: { kind: "written", path: `memory:${count}` } };
  };
  return { write, calls };
}
