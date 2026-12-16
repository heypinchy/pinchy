/**
 * Boot-time cleanup: empty every AGENTS.md that still holds the HTML comment new
 * agents used to be seeded with. The editor already presents it as empty, but
 * the agent still reads it as part of its prompt. A file anyone typed into no
 * longer matches and is left alone.
 *
 * In TypeScript at boot because the files live on the workspace volume, not in
 * the database. Idempotent: an emptied file does not match again.
 */
import { createHash, randomUUID } from "node:crypto";

import { db } from "@/db";
import { activeAgents } from "@/db/schema";
import { appendAuditLog, type AuditLogEntry } from "@/lib/audit";
import { recordAuditFailure } from "@/lib/audit-deferred";
import { readWorkspaceFile, writeWorkspaceFile } from "@/lib/workspace";
import { withoutLegacySeed } from "@/lib/workspace-file-guidance";

const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

/** Returns the number of files emptied. */
export async function emptyLegacyInstructions(): Promise<number> {
  const agents = await db
    .select({ id: activeAgents.id, name: activeAgents.name })
    .from(activeAgents);

  const sweepId = randomUUID();
  let emptied = 0;
  for (const agent of agents) {
    // "" for a missing file, which then counts as nothing to do.
    const current = readWorkspaceFile(agent.id, "AGENTS.md");
    if (current === "" || withoutLegacySeed(current) !== "") continue;

    try {
      writeWorkspaceFile(agent.id, "AGENTS.md", "");
    } catch (err) {
      console.error(
        `[pinchy] Could not empty AGENTS.md for agent ${agent.id}:`,
        err instanceof Error ? err.message : err
      );
      continue;
    }
    emptied++;

    const entry: AuditLogEntry = {
      actorType: "system",
      actorId: "system",
      eventType: "agent.updated",
      resource: `agent:${agent.id}`,
      detail: {
        agent: { id: agent.id, name: agent.name },
        // Hashes only: instructions never enter the audit trail.
        changes: { "AGENTS.md": { from: sha256(current), to: sha256("") } },
        sweepId,
        reason: "Unused instructions placeholder removed",
      },
      outcome: "success",
    };
    try {
      await appendAuditLog(entry);
    } catch (err) {
      recordAuditFailure(err, entry);
    }
  }
  return emptied;
}
