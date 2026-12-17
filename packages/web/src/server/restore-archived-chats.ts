import { randomUUID } from "node:crypto";
import { isNull } from "drizzle-orm";

import { db } from "@/db";
import { agents } from "@/db/schema";

import { appendAuditLog, type AuditLogEntry } from "@/lib/audit";
import { recordAuditFailure } from "@/lib/audit-deferred";
import { listAgentSessions } from "@/lib/chats/list-agent-sessions";
import { directSessionUserId } from "@/lib/session-key";

/**
 * The reasons OpenClaw's own session maintenance gives when it archives a
 * session: too old (`session.maintenance.pruneAfter`), over the session cap
 * (`maxEntries`), or an idle dashboard session (`archiveDashboardAfter`).
 *
 * Any other reason — `manual` from someone archiving it through OpenClaw, or
 * one we do not know — means it was not maintenance, so the chat stays
 * archived.
 */
const MAINTENANCE_ARCHIVE_REASONS = new Set([
  "age-retention",
  "active-session-cap",
  "stale-dashboard",
]);

interface RestoreClient {
  sessions: { list(options?: Record<string, unknown>): Promise<unknown> };
  request(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

// `sessions.list` rows with archiving fields; untyped wire output.
type ArchivedRow = {
  key: string;
  sessionId?: string;
  archivedAt?: unknown;
  archiveReason?: unknown;
  lifecycleRevision?: unknown;
};

export interface RestoreArchivedChatsResult {
  restored: number;
  failed: number;
}

/**
 * Bring back the user chats (`agent:<id>:direct:<user>…`) OpenClaw's session
 * maintenance archived.
 *
 * Until Pinchy pinned the retention, OpenClaw archived a session 30 days after
 * its last message, or once an install held more sessions than the cap, and a
 * user's chat vanished from Pinchy. Archiving keeps the transcript, so an
 * un-archive brings the chat back whole. Each restore passes the row's
 * session id and lifecycle revision as guards: a chat that changed since the
 * listing is left for the next run.
 *
 * OpenClaw sets a session's `updatedAt` to now when it un-archives it. The
 * chat list orders by `lastInteractionAt` and falls back to `updatedAt` only
 * for a session that has none, so just such a chat moves up the list.
 *
 * Runs on every OpenClaw connect. Idempotent: a restored chat is no longer
 * listed as archived. One audit row per agent that had something to restore,
 * all sharing one `sweepId`.
 */
export async function restoreArchivedChats(
  client: RestoreClient,
  listAgents: () => Promise<{ id: string; name: string }[]>
): Promise<RestoreArchivedChatsResult> {
  const sweepId = randomUUID();
  const total: RestoreArchivedChatsResult = { restored: 0, failed: 0 };

  for (const agent of await listAgents()) {
    let rows: ArchivedRow[];
    try {
      rows = (await listAgentSessions(client, agent.id, { archived: true })) as ArchivedRow[];
    } catch (err) {
      console.warn(
        "[restore-archived-chats]",
        `could not list archived chats of agent ${agent.id}:`,
        err instanceof Error ? err.message : String(err)
      );
      continue;
    }

    let restored = 0;
    let failed = 0;
    const reasons: Record<string, number> = {};
    for (const row of rows) {
      const reason = row.archiveReason;
      if (row.archivedAt == null || typeof reason !== "string") continue;
      if (!MAINTENANCE_ARCHIVE_REASONS.has(reason)) continue;
      // User chats only. An inbox run (one per processed email) or an idle
      // Control-UI session archived by maintenance is not a chat anyone lost.
      if (!directSessionUserId(row.key)) continue;
      try {
        await client.request("sessions.patch", {
          key: row.key,
          agentId: agent.id,
          archived: false,
          expectedArchived: true,
          ...(typeof row.sessionId === "string" ? { expectedSessionId: row.sessionId } : {}),
          ...(typeof row.lifecycleRevision === "string"
            ? { expectedLifecycleRevision: row.lifecycleRevision }
            : {}),
        });
        restored++;
        reasons[reason] = (reasons[reason] ?? 0) + 1;
      } catch (err) {
        failed++;
        console.warn(
          "[restore-archived-chats]",
          `could not restore ${row.key}:`,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
    if (restored === 0 && failed === 0) continue;

    total.restored += restored;
    total.failed += failed;
    const entry: AuditLogEntry = {
      actorType: "system",
      actorId: "restore-archived-chats",
      eventType: "chat.sessions_restored",
      resource: `agent:${agent.id}`,
      outcome: failed > 0 ? "failure" : "success",
      detail: { agent: { id: agent.id, name: agent.name }, restored, failed, reasons, sweepId },
    };
    try {
      await appendAuditLog(entry);
    } catch (err) {
      recordAuditFailure(err, entry);
    }
  }
  return total;
}

export async function listActiveAgents(): Promise<{ id: string; name: string }[]> {
  return db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(isNull(agents.deletedAt));
}

let running = false;

/**
 * Run `restoreArchivedChats` from server.ts's `connected` handler. A reconnect
 * while a run is still going starts no second one; a failure is logged and
 * the next connect tries again.
 */
export async function restoreArchivedChatsOnConnect(
  client: RestoreClient,
  listAgents: () => Promise<{ id: string; name: string }[]> = listActiveAgents
): Promise<void> {
  if (running) return;
  running = true;
  try {
    const { restored, failed } = await restoreArchivedChats(client, listAgents);
    if (restored > 0 || failed > 0) {
      console.log(
        `[restore-archived-chats] restored ${restored} archived chat(s), ${failed} could not be restored`
      );
    }
  } catch (err) {
    console.warn(
      "[restore-archived-chats]",
      "failed to restore archived chats:",
      err instanceof Error ? err.message : String(err)
    );
  } finally {
    running = false;
  }
}
