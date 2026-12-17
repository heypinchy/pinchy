import { NextRequest, NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { eq } from "drizzle-orm";

import { validateGatewayToken } from "@/lib/gateway-auth";
import { parseRequestBody } from "@/lib/api-validation";
import { knowledgeSearchSchema } from "@/lib/schemas/knowledge-base";
import { db } from "@/db";
import { activeAgents, type AgentPluginConfig } from "@/db/schema";
import { grantedDataPaths } from "@/lib/agent-granted-paths";
import { hasSearchableContent, retrieve, type RetrievedChunk } from "@/lib/knowledge/retrieve";
import { embedTexts } from "@/lib/knowledge/embeddings";
import { kbEmbedderAvailable, kbEmbeddingConfig } from "@/lib/knowledge/kb-embedder";
import { DEFAULT_ORG_ID } from "@/lib/knowledge/constants";
import { toCitationPath } from "@/lib/knowledge/citation-path";
import { deferAuditLog } from "@/lib/audit-deferred";
import { safeProviderError, type AuditLogEntry, type EntityRef } from "@/lib/audit";

function docRefsFromChunks(chunks: RetrievedChunk[]): EntityRef[] {
  const seen = new Map<string, string>();
  for (const chunk of chunks) {
    if (!seen.has(chunk.documentId)) {
      seen.set(chunk.documentId, basename(chunk.sourcePath));
    }
  }
  return Array.from(seen, ([id, name]) => ({ id, name }));
}

// Builds (but does not send) the retrieval.query audit entry — a pure
// function so every branch below shares the same detail shape. Callers pass
// this straight to deferAuditLog(); the eslint pinchy/require-audit-log rule
// checks the POST body's source text for a literal deferAuditLog(...) call,
// so the send itself stays inline at each call site rather than behind a
// second layer of indirection.
function retrievalAuditEntry(args: {
  agentId: string;
  agentName: string | null;
  queryHash: string;
  outcome: "success" | "failure";
  resultCount: number;
  returnedDocumentIds: EntityRef[];
  includeArchived?: boolean;
  reason?: string;
}): AuditLogEntry {
  return {
    actorType: "agent",
    actorId: args.agentId,
    eventType: "retrieval.query",
    resource: `agent:${args.agentId}`,
    outcome: args.outcome,
    detail: {
      agent: { id: args.agentId, name: args.agentName ?? args.agentId },
      queryHash: args.queryHash,
      resultCount: args.resultCount,
      returnedDocumentIds: args.returnedDocumentIds,
      // Flagged only when true: the trail must show when an answer drew on
      // archive material (#858); the common default case stays unmarked.
      ...(args.includeArchived ? { includeArchived: true as const } : {}),
      ...(args.reason !== undefined ? { reason: args.reason } : {}),
    },
  };
}

/**
 * Internal retrieval endpoint for the (thin) `pinchy-knowledge` plugin's
 * `knowledge_search` tool — gateway-token authed, mirroring the
 * credential-proxy pattern (see `/api/internal/integrations/:id/credentials`).
 * Resolves `agentId` -> `allowedPaths` from the SAME admin-configured
 * `pinchy-files` path allowlist that already scopes the agent's file access
 * (`agent.pluginConfig["pinchy-files"].allowed_paths`, see
 * `openclaw-config/build.ts`'s `adminPaths`) — an agent's KB visibility is
 * exactly the folders an admin has granted it, no separate allowlist to drift.
 * `retrieve()` denies by default on an empty allowedPaths list.
 *
 * Audited deliberately even though retrieval is read-only (design doc §8a):
 * the audit trail must show which documents an agent's answer drew on. The
 * raw query is never persisted — only a one-way `queryHash`, since a KB
 * question can itself carry PII.
 */
export async function POST(request: NextRequest) {
  if (!validateGatewayToken(request.headers)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const parsed = await parseRequestBody(knowledgeSearchSchema, request);
  if ("error" in parsed) return parsed.error;
  const { query, agentId, includeArchived } = parsed.data;

  const queryHash = createHash("sha256").update(query).digest("hex");

  const [agent] = await db.select().from(activeAgents).where(eq(activeAgents.id, agentId)).limit(1);
  if (!agent) {
    deferAuditLog(
      retrievalAuditEntry({
        agentId,
        agentName: null,
        queryHash,
        includeArchived,
        outcome: "failure",
        resultCount: 0,
        returnedDocumentIds: [],
        reason: "agent_not_found",
      })
    );
    return NextResponse.json({ error: "Agent not found" }, { status: 404 });
  }

  const allowedPaths = grantedDataPaths(agent.pluginConfig as AgentPluginConfig | null);

  // The embedding model is fixed (embeddinggemma-300m) and independent of any
  // agent's chat model — and runs IN-PROCESS via node-llama-cpp, so the KB no
  // longer needs a configured Ollama endpoint at all (#715). The only way this
  // gate trips is a broken image/mount where the bundled GGUF is missing.
  if (!kbEmbedderAvailable()) {
    deferAuditLog(
      retrievalAuditEntry({
        agentId: agent.id,
        agentName: agent.name,
        queryHash,
        includeArchived,
        outcome: "failure",
        resultCount: 0,
        returnedDocumentIds: [],
        reason: "embedding_model_missing",
      })
    );
    return NextResponse.json(
      { error: "Knowledge base embedding model not available" },
      { status: 503 }
    );
  }

  let chunks: RetrievedChunk[];
  let searchable = true;
  try {
    chunks = await retrieve(
      DEFAULT_ORG_ID,
      allowedPaths,
      query,
      {
        embed: (texts) => embedTexts(texts, kbEmbeddingConfig()),
      },
      { includeArchived }
    );
    // An empty result is either a miss or an empty corpus (no folder granted,
    // nothing indexed yet). The agent retries on a miss and must stop on an
    // empty corpus, so only the empty case pays for the second look.
    if (chunks.length === 0) searchable = await hasSearchableContent(DEFAULT_ORG_ID, allowedPaths);
  } catch (err) {
    // safeProviderError scrubs emails and caps length — the underlying error
    // could in principle echo request content (e.g. a misconfigured Ollama
    // endpoint reflecting the request body), and this reason string lands in
    // the same HMAC-signed, append-only audit row as everything else.
    deferAuditLog(
      retrievalAuditEntry({
        agentId: agent.id,
        agentName: agent.name,
        queryHash,
        includeArchived,
        outcome: "failure",
        resultCount: 0,
        returnedDocumentIds: [],
        reason: safeProviderError(err instanceof Error ? err.message : "retrieval_failed"),
      })
    );
    return NextResponse.json({ error: "Knowledge base retrieval failed" }, { status: 502 });
  }

  const returnedDocumentIds = docRefsFromChunks(chunks);

  deferAuditLog(
    retrievalAuditEntry({
      agentId: agent.id,
      agentName: agent.name,
      queryHash,
      includeArchived,
      outcome: "success",
      resultCount: chunks.length,
      returnedDocumentIds,
    })
  );

  return NextResponse.json({
    // Two paths, two jobs. `sourcePath` stays ABSOLUTE: it identifies the
    // document for the audit trail and for anything that has to open the file.
    // `citationPath` is what the model is shown and therefore what lands in a
    // citation, and it is relative to the data root — the `/data/<mount>/`
    // prefix is what the container sees, and nobody at the customer recognises
    // it (#933).
    results: chunks.map((chunk) => ({
      chunkId: chunk.chunkId,
      text: chunk.text,
      sourcePath: chunk.sourcePath,
      citationPath: toCitationPath(chunk.sourcePath),
      locator: chunk.locator,
      docName: basename(chunk.sourcePath),
      // The status, not a guess from the path: see RetrievedChunk.archived.
      archived: chunk.archived,
    })),
    // False only when nothing was found AND nothing under the granted paths is
    // indexed: the tool then tells the model to stop instead of retrying.
    searchable,
  });
}
