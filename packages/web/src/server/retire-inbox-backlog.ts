import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";

import { db } from "@/db";
import { processedEmails } from "@/db/schema";

import type { OpenClawClient } from "openclaw-node";

import { appendAuditLog, type AuditLogEntry } from "@/lib/audit";
import { recordAuditFailure } from "@/lib/audit-deferred";
import { listAgentSessions } from "@/lib/chats/list-agent-sessions";
import { retireInboxRun } from "@/server/inbox-sweep-deps";
import { listActiveAgents } from "@/server/restore-archived-chats";

/**
 * The ledger statuses a run ends in (`finalizeEmail`). A `processing` row is a
 * run going on now, or one the budget gate deferred; it keeps its session. A
 * deferred run is retried under a new ledger row, so in a new session, and the
 * run adapter already removed the old one; a session whose row is still
 * `processing` is left until the row is final or gone.
 */
const FINAL_LEDGER_STATUSES = new Set(["done", "no_action", "failed"]);

// Ledger ids are uuids (`processed_emails.id`); any other shape was not
// written by Pinchy's run adapter, and the ledger could not be asked about it.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Rows per ledger query: keeps the `IN (…)` list of a large backlog bounded.
const LEDGER_CHUNK = 500;

interface SessionsListClient {
  sessions: { list(options?: Record<string, unknown>): Promise<unknown> };
}

export interface RetireInboxBacklogDeps {
  /** Ledger status per id, for the ids that have a row. Throws when the ledger can't be read. */
  ledgerStatuses(ids: string[]): Promise<Map<string, string>>;
  /** Record the run's usage, then delete its session; throws to keep it. */
  retire(run: { agentId: string; sessionKey: string; sessionId?: string }): Promise<void>;
}

export interface RetireInboxBacklogResult {
  retired: number;
  /** Sessions whose removal failed. */
  kept: number;
  /** Agents whose sessions or ledger rows could not be read: nothing was tried. */
  skipped: number;
}

export interface RetireInboxBacklogOptions {
  /**
   * False while another attempt will follow: an agent where nothing was
   * removed then writes no audit row, so a start that races the gateway does
   * not leave one failure row per attempt. Defaults to true.
   */
  finalAttempt?: boolean;
}

/**
 * Remove the sessions of finished inbox runs that are still in OpenClaw.
 *
 * Every email a workflow processes runs in a session of its own
 * (`agent:<id>:inbox:<ledgerId>`). Until the run adapter started removing that
 * session when the run is over, OpenClaw's daily maintenance cleaned them up;
 * since Pinchy keeps sessions (`session.maintenance.preserveRecent`), nothing
 * else would, and every chat landing would page through them.
 *
 * A session goes when its ledger row is final, by the same rule as the run
 * adapter, or when it has no ledger row at all (the claim was released or
 * reset, or the workflow deleted): its run is over either way. Its usage is
 * recorded first; if that fails the session stays to be tried again. Live
 * and archived sessions alike. Anything else stays.
 *
 * Runs on every OpenClaw connect. Idempotent: a removed session is not listed
 * again. One audit row per agent that removed something, or, on the final
 * attempt, still has something left; all rows of one run share a `sweepId`.
 * An agent whose sessions or ledger rows could not be read (`skipped`) gets
 * no audit row, not even on the final attempt: only the log warning.
 */
export async function retireInboxBacklog(
  client: SessionsListClient,
  listAgents: () => Promise<{ id: string; name: string }[]>,
  deps: RetireInboxBacklogDeps,
  { finalAttempt = true }: RetireInboxBacklogOptions = {}
): Promise<RetireInboxBacklogResult> {
  const sweepId = randomUUID();
  const total: RetireInboxBacklogResult = { retired: 0, kept: 0, skipped: 0 };

  for (const agent of await listAgents()) {
    const runs = new Map<string, { sessionKey: string; sessionId?: string }>();
    try {
      for (const archived of [false, true]) {
        for (const row of await listAgentSessions(client, agent.id, { archived })) {
          const ledgerId = inboxLedgerId(row.key, agent.id);
          if (!ledgerId || runs.has(ledgerId)) continue;
          const sessionId = (row as { sessionId?: unknown }).sessionId;
          runs.set(ledgerId, {
            sessionKey: row.key,
            ...(typeof sessionId === "string" ? { sessionId } : {}),
          });
        }
      }
    } catch (err) {
      warn(`could not list the inbox runs of agent ${agent.id}:`, err);
      total.skipped++;
      continue;
    }
    if (runs.size === 0) continue;

    let statuses: Map<string, string>;
    try {
      statuses = await deps.ledgerStatuses([...runs.keys()]);
    } catch (err) {
      // An unreadable ledger must not read as "no ledger row".
      warn(`could not read the ledger for agent ${agent.id}:`, err);
      total.skipped++;
      continue;
    }

    let retired = 0;
    let kept = 0;
    for (const [ledgerId, run] of runs) {
      const status = statuses.get(ledgerId);
      if (status !== undefined && !FINAL_LEDGER_STATUSES.has(status)) continue;
      try {
        await deps.retire({ agentId: agent.id, ...run });
        retired++;
      } catch (err) {
        kept++;
        warn(`could not remove ${run.sessionKey}:`, err);
      }
    }
    total.retired += retired;
    total.kept += kept;
    if (retired === 0 && (kept === 0 || !finalAttempt)) continue;

    const entry: AuditLogEntry = {
      actorType: "system",
      actorId: "retire-inbox-backlog",
      eventType: "inbox.sessions_retired",
      resource: `agent:${agent.id}`,
      outcome: kept > 0 ? "failure" : "success",
      detail: { agent: { id: agent.id, name: agent.name }, retired, kept, sweepId },
    };
    try {
      await appendAuditLog(entry);
    } catch (err) {
      recordAuditFailure(err, entry);
    }
  }
  return total;
}

/** The ledger id of `agent:<agentId>:inbox:<uuid>`, else null. */
function inboxLedgerId(key: string, agentId: string): string | null {
  const parts = key.split(":");
  if (parts.length !== 4 || parts[0] !== "agent" || parts[1] !== agentId) return null;
  if (parts[2] !== "inbox" || !UUID.test(parts[3])) return null;
  return parts[3];
}

function warn(message: string, err: unknown): void {
  console.warn("[retire-inbox-backlog]", message, err instanceof Error ? err.message : String(err));
}

async function ledgerStatuses(ids: string[]): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  for (let i = 0; i < ids.length; i += LEDGER_CHUNK) {
    const rows = await db
      .select({ id: processedEmails.id, status: processedEmails.status })
      .from(processedEmails)
      .where(inArray(processedEmails.id, ids.slice(i, i + LEDGER_CHUNK)));
    for (const row of rows) statuses.set(row.id, row.status);
  }
  return statuses;
}

/**
 * When sessions were kept, try again after these delays. Right after a
 * connect the gateway can answer before `pinchy-transcript` has registered
 * the method that reads a run's usage, and Pinchy's own start is such a
 * connect: without a retry the backlog would wait for a connect that wins
 * that race. A new connect replaces a pending retry.
 */
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000];

let running = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Run `retireInboxBacklog` from server.ts's `connected` handler. A reconnect
 * while a run is still going starts no second one; a failed or incomplete run
 * (sessions kept, or an agent that could not be read) is tried again after
 * {@link RETRY_DELAYS_MS}, and the next connect starts over.
 */
export async function retireInboxBacklogOnConnect(
  client: OpenClawClient,
  listAgents: () => Promise<{ id: string; name: string }[]> = listActiveAgents,
  deps: RetireInboxBacklogDeps = {
    ledgerStatuses,
    retire: (run) => retireInboxRun(client, run),
  }
): Promise<void> {
  if (running) return;
  stopInboxBacklogRetry();
  await runAttempt(client, listAgents, deps, 0);
}

/** Cancel a pending retry. Called on shutdown, and by the next connect. */
export function stopInboxBacklogRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

async function runAttempt(
  client: OpenClawClient,
  listAgents: () => Promise<{ id: string; name: string }[]>,
  deps: RetireInboxBacklogDeps,
  attempt: number
): Promise<void> {
  if (running) return;
  running = true;
  let incomplete = true;
  const delay = RETRY_DELAYS_MS.at(attempt);
  try {
    const { retired, kept, skipped } = await retireInboxBacklog(client, listAgents, deps, {
      finalAttempt: delay === undefined,
    });
    incomplete = kept > 0 || skipped > 0;
    if (retired > 0 || kept > 0 || skipped > 0) {
      console.log(
        `[retire-inbox-backlog] removed ${retired} finished inbox run session(s), kept ${kept}, skipped ${skipped} agent(s)`
      );
    }
  } catch (err) {
    warn("run failed:", err);
  } finally {
    running = false;
  }
  if (incomplete && delay !== undefined) {
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void runAttempt(client, listAgents, deps, attempt + 1);
    }, delay);
    retryTimer.unref?.();
  }
}
