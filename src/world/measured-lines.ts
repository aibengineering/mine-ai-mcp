/** Balanced JSON measurements extracted from scenario logs, shared by the game-data writers. */
import { isDeepStrictEqual } from "node:util";

const MEASURED_MARK = "MEASURED ";
/** The submitter's result envelope headers (`tests/minecraft/shared/submit-args.ts`, formatMessage). */
const RESULT_HEADER = /(?=^(?:PASS|FAIL|TIMEOUT|ERROR|INFRA|CANCELLED) {2})/mu;

/** The JSON object starting at `from`, balancing braces while skipping quoted text. */
function objectTextAt(text: string, from: number): string {
  let depth = 0;
  let inString = false;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (inString) {
      if (char === "\\") index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}" && --depth === 0) return text.slice(from, index + 1);
  }
  throw new Error(`${MEASURED_MARK}line cut off: ${text.slice(from, from + 80)}`);
}

/** Every measurement object in log order; a cut-off or invalid object throws. */
export function measuredObjects(log: string): unknown[] {
  const objects: unknown[] = [];
  let at = log.indexOf(MEASURED_MARK);
  while (at >= 0) {
    const start = at + MEASURED_MARK.length;
    const text = objectTextAt(log, start);
    objects.push(JSON.parse(text));
    at = log.indexOf(MEASURED_MARK, start + text.length);
  }
  return objects;
}

/** Read result envelopes once: formatMessage repeats a failed goal's detail in its cause field. Raw records and distinct runs remain distinct. */
export function measuredResultObjects(log: string): unknown[] {
  return log.split(RESULT_HEADER).flatMap(resultObjects);
}

/** Normalize only matching cause/goal copies inside an explicit submitter result envelope. */
function resultObjects(envelope: string): unknown[] {
  if (envelope.search(RESULT_HEADER) !== 0) return measuredObjects(envelope);
  const lines = envelope.split("\n");
  const cause = lines.findIndex((line) => line.startsWith("  cause: "));
  const goal = lines.findIndex((line) => line.startsWith("  goal: "));
  if (cause < 0 || goal < 0) return measuredObjects(envelope);
  const causes = measuredObjects(lines[cause]!);
  const goals = measuredObjects(lines[goal]!);
  if (causes.length === 0 || goals.length === 0) return measuredObjects(envelope);
  if (!isDeepStrictEqual(causes, goals)) throw new Error("result cause/goal measurements disagree");
  return measuredObjects(lines.filter((_, index) => index !== cause).join("\n"));
}
