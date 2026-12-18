/**
 * In-process record of "this agent started this tool for this user".
 *
 * Why it exists: the refusal fallback must not re-send a turn whose agent ran a
 * tool that changes something. The tool's audit row is written by pinchy-audit's
 * `after_tool_call` POST, which OpenClaw does not await and which retries with
 * backoff, so at refusal time the row can still be missing (#1013). The
 * `before_tool_call` POST is awaited before the tool runs (and OpenClaw's hook
 * runner fails closed on it), so a marker written when that POST arrives is
 * there before the next model call can refuse. Markers are not audit rows: they
 * are a short-lived guard input, never a record.
 *
 * Shared through `globalThis` because the API route that writes them and the
 * WebSocket router that reads them may be separate module instances in the
 * one Node process (same reason as active-runs-singleton.ts).
 */
const GLOBAL_KEY = "__pinchyToolStartMarkers" as const;

/** A turn that outlives this has long since stopped being retryable. */
const MARKER_TTL_MS = 10 * 60_000;
export const MAX_TOOL_START_MARKERS = 500;

interface ToolStartMarker {
  agentId: string;
  /** Lowercased: OpenClaw lowercases session keys, so only that form is known here. */
  userId: string;
  toolName: string;
  at: number;
}

function registry(): ToolStartMarker[] {
  const g = globalThis as Record<string, unknown>;
  const existing = g[GLOBAL_KEY] as ToolStartMarker[] | undefined;
  if (existing) return existing;
  const fresh: ToolStartMarker[] = [];
  g[GLOBAL_KEY] = fresh;
  return fresh;
}

export function recordToolStart(input: {
  agentId: string;
  userId: string;
  toolName: string;
  at?: number;
}): void {
  const markers = registry();
  const at = input.at ?? Date.now();
  const cutoff = Date.now() - MARKER_TTL_MS;
  const kept = markers.filter((m) => m.at >= cutoff);
  kept.push({
    agentId: input.agentId,
    userId: input.userId.toLowerCase(),
    toolName: input.toolName,
    at,
  });
  const bounded = kept.slice(-MAX_TOOL_START_MARKERS);
  // Mutate in place: other module instances hold the same array.
  markers.splice(0, markers.length, ...bounded);
}

/** Tool names started by `agentId` for `userId` at or after `since`, each once. */
export function toolNamesStartedSince(agentId: string, userId: string, since: Date): string[] {
  const user = userId.toLowerCase();
  const names = new Set<string>();
  for (const m of registry()) {
    if (m.agentId === agentId && m.userId === user && m.at >= since.getTime()) {
      names.add(m.toolName);
    }
  }
  return [...names];
}

export function clearToolStartMarkers(): void {
  registry().length = 0;
}
