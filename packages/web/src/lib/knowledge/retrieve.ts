/**
 * Hybrid knowledge-base retrieval: pgvector semantic search + Postgres
 * full-text search, fused with Reciprocal Rank Fusion (RRF).
 *
 * Both arms independently rank the same org/status/path-scoped candidate
 * set of kb_chunks — the vector arm by cosine distance (`<=>`) against the
 * query embedding, the FTS arm by `ts_rank` against a `plainto_tsquery`
 * match on the generated `tsv` column — and are fused by summing
 * `1 / (rrfK + rank)` per chunk across whichever arm(s) it appears in. A
 * chunk that only shows up in one arm still contributes a (smaller) score,
 * so a strong lexical match with an unrelated embedding (or vice versa)
 * isn't dropped just because the other signal missed it.
 *
 * The embedder is dependency-injected (prod wires `embedTexts`, ./embeddings.ts)
 * so the integration suite stays hermetic — no Ollama required.
 */
import { sql } from "drizzle-orm";

import { db } from "@/db";
import { readFromSupersededArtifact } from "./office-format-upgrade";
import { buildPathFilter } from "./path-filter";

import type { ChunkLocator } from "./locator";

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  text: string;
  sourcePath: string;
  /** Where in the document this chunk sits (page / slide / heading path / sheet+rows). Null when the format offers no stable anchor. */
  locator: ChunkLocator | null;
  /**
   * Whether the chunk's document is archived (`kb_documents.status`). Only
   * ever true when `includeArchived` was set. It travels with the chunk because
   * the path cannot say: a current file can sit under a folder that looks like
   * an archive above the grant (#1420), and an archived one need not.
   */
  archived: boolean;
  /** Fused RRF score (higher is more relevant). Not a probability or a distance. */
  score: number;
}

export interface RetrieveDeps {
  /** Embeds the query into a single dense vector (embeddinggemma-300m, 768-dim). Prod: `(t) => embedTexts(t, embedCfg)`. */
  embed: (texts: string[]) => Promise<number[][]>;
}

export interface RetrieveOptions {
  /** Final number of fused results to return. */
  k?: number;
  /** Per-arm candidate depth before fusion. */
  candidateK?: number;
  /** RRF smoothing constant. */
  rrfK?: number;
  /**
   * Also search `archived` documents (OLD/-style folders, archive-paths.ts).
   * Default retrieval excludes them: an archived quality binder answering an
   * AFNOR-certification question with 2013-expired certificates is the
   * failure this gate exists for (#858). Opt-in, so "search the archive too"
   * stays possible.
   */
  includeArchived?: boolean;
  /**
   * Crowding cap: at most this many chunks per DOCUMENT survive the fused
   * ranking before the top-k slice. Fixes the measured customer failure where
   * one 549-chunk compilation binder occupied the whole result list and
   * crowded the clean 8-page datasheet out of the top-k (#858). With k=8 and
   * the default cap of 3 the result list always spans ≥3 distinct documents.
   *
   * The default is 3, not a tighter 2, deliberately: anti-crowding only needs
   * "no single document dominates", and a 549-chunk binder is capped just as
   * hard at 3 as at 2 — both keep it to a handful of the k slots. But a
   * legitimate answer often lives in several passages of ONE document (a
   * policy whose answer spans three sections is common), and a cap of 2 would
   * silently truncate that to 2/3 of the relevant text. 3 preserves that
   * single-document depth while still guaranteeing ≥3 documents' worth of
   * diversity at k=8 — see the single-document-depth test in
   * retrieve.integration.test.ts, which pins this floor. Per-path ACL
   * duplicates are distinct documents (uq_kb_doc_org_path) and keep their own
   * budget — the cap diversifies the result set, it never merges or
   * suppresses documents.
   */
  maxChunksPerDoc?: number;
}

const DEFAULT_K = 8;
const DEFAULT_CANDIDATE_K = 50;
const DEFAULT_RRF_K = 60;
const DEFAULT_MAX_CHUNKS_PER_DOC = 3;

interface RetrieveRow extends Record<string, unknown> {
  chunk_id: string;
  document_id: string;
  chunk_text: string;
  source_path: string;
  locator: ChunkLocator | null;
  doc_status: string;
  score: string | number;
}

/**
 * An Office document whose chunks came from an artifact of an earlier format
 * answers nothing until it is converted again: the rules changed because of
 * what such an artifact may hold (office-format-upgrade.ts). Used by every
 * query that decides what a search can reach, so the two cannot disagree.
 */
function excludeSupersededArtifacts() {
  return sql`AND NOT ${readFromSupersededArtifact(
    sql`d.source_path`,
    sql`d.artifact_format_version`
  )}`;
}

/**
 * Whether a search for this agent can reach anything at all: at least one
 * indexed chunk, of any status, under the granted paths. False means the
 * agent has no folders granted or its folders are not indexed yet, which is a
 * different fact from "no passage answers this query" — the first cannot be
 * fixed by rephrasing or by the archive, so the tool tells the model to stop
 * instead of spending four or five searches on it. Archived documents count:
 * the archive retry can still find them.
 */
export async function hasSearchableContent(
  orgId: string,
  allowedPaths: string[]
): Promise<boolean> {
  if (allowedPaths.length === 0) return false;
  const pathFilter = buildPathFilter(allowedPaths, sql`c.source_path`);
  const rows = await db.execute(sql`
    SELECT 1 AS found
    FROM kb_chunks c
    JOIN kb_documents d ON d.id = c.document_id
    WHERE c.org_id = ${orgId} ${excludeSupersededArtifacts()} AND (${pathFilter})
    LIMIT 1
  `);
  return rows.length > 0;
}

/**
 * Retrieves the top-`k` kb_chunks for `query`, scoped to `orgId` and
 * `allowedPaths`. An empty `allowedPaths` list denies by default and
 * returns `[]` without calling `deps.embed` — an agent granted no paths
 * sees nothing, not "everything."
 */
export async function retrieve(
  orgId: string,
  allowedPaths: string[],
  query: string,
  deps: RetrieveDeps,
  opts: RetrieveOptions = {}
): Promise<RetrievedChunk[]> {
  if (allowedPaths.length === 0) return [];

  const k = opts.k ?? DEFAULT_K;
  const candidateK = opts.candidateK ?? DEFAULT_CANDIDATE_K;
  const rrfK = opts.rrfK ?? DEFAULT_RRF_K;
  const maxChunksPerDoc = opts.maxChunksPerDoc ?? DEFAULT_MAX_CHUNKS_PER_DOC;

  const [queryVector] = await deps.embed([query]);
  // pgvector's textual literal is the same `[1,2,3]` form JSON.stringify
  // produces for a number array (see db/vector.ts's customType).
  const queryVectorLiteral = JSON.stringify(queryVector);
  const pathFilter = buildPathFilter(allowedPaths, sql`c.source_path`);
  const statusFilter = opts.includeArchived ? sql`` : sql`AND d.status = 'active'`;
  const supersededFilter = excludeSupersededArtifacts();
  const baseFilter = sql`c.org_id = ${orgId} ${statusFilter} ${supersededFilter} AND (${pathFilter})`;

  return db.transaction(async (tx) => {
    // Filtered HNSW recall for the vector arm's index scan: without this,
    // pgvector's HNSW index can return fewer than candidateK rows once the
    // WHERE filter (org/status/path) eliminates most of a graph neighborhood,
    // instead of continuing the graph walk until candidateK filtered matches
    // are found. SET LOCAL scopes the setting to this transaction only.
    await tx.execute(sql`SET LOCAL hnsw.iterative_scan = 'relaxed_order'`);

    const rows = await tx.execute<RetrieveRow>(sql`
      WITH vector_arm AS (
        -- The index-eligible \`ORDER BY embedding <=> qvec ... LIMIT\` runs in the
        -- inner subquery: that shape lets pgvector's HNSW index walk the graph
        -- (continuing under the org/status/path WHERE thanks to the transaction's
        -- iterative_scan setting) until candidateK filtered matches are found,
        -- instead of an exact brute-force sort over the whole filtered set. Ranks
        -- are then assigned over that already-truncated top-K.
        SELECT chunk_id, ROW_NUMBER() OVER (ORDER BY dist) AS rank
        FROM (
          SELECT c.id AS chunk_id,
                 (c.embedding <=> ${queryVectorLiteral}::vector) AS dist
          FROM kb_chunks c
          JOIN kb_documents d ON d.id = c.document_id
          WHERE ${baseFilter}
          ORDER BY c.embedding <=> ${queryVectorLiteral}::vector
          LIMIT ${candidateK}
        ) t
      ),
      fts_arm AS (
        SELECT c.id AS chunk_id,
               ROW_NUMBER() OVER (
                 ORDER BY ts_rank(c.tsv, plainto_tsquery('simple', ${query})) DESC
               ) AS rank
        FROM kb_chunks c
        JOIN kb_documents d ON d.id = c.document_id
        WHERE ${baseFilter} AND c.tsv @@ plainto_tsquery('simple', ${query})
        ORDER BY rank
        LIMIT ${candidateK}
      ),
      combined AS (
        SELECT chunk_id, rank FROM vector_arm
        UNION ALL
        SELECT chunk_id, rank FROM fts_arm
      ),
      fused AS (
        SELECT chunk_id, SUM(1.0 / (${rrfK} + rank)) AS score
        FROM combined
        GROUP BY chunk_id
      ),
      -- Crowding control (#858): rank each document's chunks within the fused
      -- set so the WHERE below can keep only its best maxChunksPerDoc. The
      -- chunk_id tiebreak makes equal-score ordering deterministic. Partitioned
      -- by document_id, so per-path ACL duplicates (distinct documents by
      -- design) each keep their own budget.
      ranked AS (
        SELECT f.chunk_id, f.score,
               ROW_NUMBER() OVER (
                 PARTITION BY c.document_id
                 ORDER BY f.score DESC, f.chunk_id
               ) AS doc_rank
        FROM fused f
        JOIN kb_chunks c ON c.id = f.chunk_id
      )
      SELECT c.id AS chunk_id,
             c.document_id AS document_id,
             c.chunk_text AS chunk_text,
             c.source_path AS source_path,
             c.locator AS locator,
             d.status AS doc_status,
             r.score AS score
      FROM ranked r
      JOIN kb_chunks c ON c.id = r.chunk_id
      JOIN kb_documents d ON d.id = c.document_id
      WHERE r.doc_rank <= ${maxChunksPerDoc}
      ORDER BY r.score DESC, r.chunk_id
      LIMIT ${k}
    `);

    return rows.map((row) => ({
      chunkId: row.chunk_id,
      documentId: row.document_id,
      text: row.chunk_text,
      sourcePath: row.source_path,
      locator: row.locator,
      archived: row.doc_status === "archived",
      score: Number(row.score),
    }));
  });
}
