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
 * "A marker exists before the tool runs" holds because OpenClaw's hook runner
 * runs `before_tool_call` fail-closed (`initializeGlobalHookRunner`
 * `failurePolicyByHook`), not because of the plugin.
 *
 * Storage is per (agent, user) key and, within a key, per tool name (latest start
 * only), so a busy tenant can never evict another turn's marker: there is no
 * global count cap; a key is bounded by its distinct tool names. Entries
 * expire by TTL on write.
 *
 * Shared through `globalThis` because the API route that writes them and the
 * WebSocket router that reads them may be separate module instances in the
 * one Node process (same reason as active-runs-singleton.ts).
 */
import { boundIdForAudit } from "@/lib/audit-sanitize";

const GLOBAL_KEY = "__pinchyToolStartMarkers" as const;

/**
 * How long a marker must outlive its start: the longest a run can last.
 * Pinchy sets no `agents.defaults.timeoutSeconds`, so OpenClaw's default
 * `DEFAULT_AGENT_TIMEOUT_SECONDS = 2880 * 60` (48 h, in its dist) applies; one
 * hour of margin on top. Pruning earlier would let a late refusal replay a turn
 * whose `email_send` started long before. Memory stays bounded by the distinct
 * (agent, user, tool) triples seen within this window.
 */
const MARKER_TTL_MS = (48 + 1) * 3_600_000;

/** key (`agentId` + lowercased `userId`) -> tool name -> latest start time (ms). */
type Registry = Map<string, Map<string, number>>;

function registry(): Registry {
  const g = globalThis as Record<string, unknown>;
  const existing = g[GLOBAL_KEY] as Registry | undefined;
  if (existing) return existing;
  const fresh: Registry = new Map();
  g[GLOBAL_KEY] = fresh;
  return fresh;
}

// JSON-encoded pair: no separator character can make two different keys collide.
// userId is lowercased because OpenClaw lowercases session keys (the id is case-insensitive
// here); agentId is an exact id and is not.
// The writer stores `boundIdForAudit(agentId)`; both sides normalise the same way.
function keyOf(agentId: string, userId: string): string {
  return JSON.stringify([boundIdForAudit(agentId), userId.toLowerCase()]);
}

export function recordToolStart(input: {
  agentId: string;
  userId: string;
  toolName: string;
  at?: number;
}): void {
  const reg = registry();
  const at = input.at ?? Date.now();
  const cutoff = Date.now() - MARKER_TTL_MS;
  // Mutate in place: other module instances hold the same map.
  for (const [key, tools] of reg) {
    for (const [name, startedAt] of tools) if (startedAt < cutoff) tools.delete(name);
    if (tools.size === 0) reg.delete(key);
  }
  if (at < cutoff) return;
  const key = keyOf(input.agentId, input.userId);
  let tools = reg.get(key);
  if (!tools) {
    tools = new Map();
    reg.set(key, tools);
  }
  // A gateway-token caller picks the name, so bound it like any audit id.
  const toolName = boundIdForAudit(input.toolName);
  tools.set(toolName, Math.max(at, tools.get(toolName) ?? 0));
}

/** Tool names started by `agentId` for `userId` at or after `since`, each once. */
export function toolNamesStartedSince(agentId: string, userId: string, since: Date): string[] {
  const tools = registry().get(keyOf(agentId, userId));
  if (!tools) return [];
  const names: string[] = [];
  for (const [name, startedAt] of tools) if (startedAt >= since.getTime()) names.push(name);
  return names;
}

/** Number of stored (agent, user, tool) markers; for tests. */
export function toolStartMarkerCount(): number {
  let n = 0;
  for (const tools of registry().values()) n += tools.size;
  return n;
}

export function clearToolStartMarkers(): void {
  registry().clear();
}
