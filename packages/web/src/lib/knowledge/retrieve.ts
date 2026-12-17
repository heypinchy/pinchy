/**
 * Hybrid knowledge-base retrieval: pgvector semantic search + Postgres
 * full-text search, fused with Reciprocal Rank Fusion (RRF).
 *
 * Both arms independently rank the same org/status/path-scoped candidate
 * set of kb_chunks and are fused by summing `1 / (rrfK + rank)` per chunk
 * across whichever arm(s) it appears in. A chunk that only shows up in one
 * arm still contributes a (smaller) score, so a strong lexical match with an
 * unrelated embedding (or vice versa) isn't dropped just because the other
 * signal missed it. Equal fused scores fall back to the vector ranking.
 *
 * - The vector arm ranks by cosine distance (`<=>`) against the query
 *   embedding.
 * - The lexical arm matches a chunk that contains ANY of the query's terms,
 *   in its text or in its file name and folders, and ranks it by the summed
 *   rarity (BM25 idf) of the terms it contains; lexical-terms.ts holds the
 *   weighting and the pruning rule. A product code that only names the file
 *   (`KS-4410-C/declaration-of-conformity.md`) is found that way, and so is
 *   the one rare term of a long question that no chunk contains word for
 *   word. English and German stopwords are dropped, and a number matches
 *   with and without the hyphen the tokenizer keeps as its sign
 *   (`KS-4410-C` holds `-4410`; a question about "4410" finds it).
 *
 * The embedder is dependency-injected (prod wires `embedTexts`, ./embeddings.ts)
 * so the integration suite stays hermetic — no Ollama required.
 */
import { sql, type SQL } from "drizzle-orm";

import { db } from "@/db";
import {
  LEXICAL_COMMON_TERM_DF,
  LEXICAL_RELATIVE_CUTOFF,
  codeCandidates,
  commonTermsFallback,
  planCodes,
  planLexicalTerms,
  selectQueryLexemes,
  type PlannedLexicalTerm,
} from "./lexical-terms";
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
   * A query term found in at least this many chunks is too common to weigh
   * (see LEXICAL_COMMON_TERM_DF, the default). Lowered in tests, so a handful
   * of chunks can stand in for a corpus where a word is in thousands.
   */
  commonTermDf?: number;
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

/**
 * Where a file path splits into words: at slashes, underscores and dots, so
 * `KS-4410-C/VC-118_SDS.md` tokenizes the way a question naming those codes
 * does; the whole path would otherwise be one unsearchable token. A dot
 * between two digits stays, because `1.4404` is a material number and `3.1`
 * a certificate type, not a file extension. Inlined, never bound as a
 * parameter: the index below matches only the literal expression.
 */
const PATH_WORD_SEPARATORS = sql.raw(String.raw`'[/_]+|(?<![0-9])\.|\.(?![0-9])'`);

/**
 * A chunk's file name and folders as a tsvector. Must stay identical to the
 * expression of the `idx_kb_chunks_path_tsv` index
 * (drizzle/0086_kb_chunk_path_search.sql), or the planner cannot use it.
 */
export const CHUNK_PATH_TSVECTOR = sql`to_tsvector('simple', regexp_replace(c.source_path, ${PATH_WORD_SEPARATORS}, ' ', 'g'))`;

/**
 * Dictionaries whose stopword lists are dropped from the query. Questions
 * arrive in German, English, Slovenian and Polish; Postgres ships stopword
 * lists for the first two only. Common words in the others still weigh
 * almost nothing, because they are in most chunks.
 *
 * The lists ignore case, so a few words a question can mean as names go too:
 * "IT" (the department) is the English "it", "CAN" (the bus) is "can", and
 * "Die" in "Die-cast" is the German article. Written as part of a code, the
 * rest still matches: "Die-cast" keeps "die-cast" and "cast", "CAN-2.0"
 * keeps "-2.0". "IT" standing alone is lost.
 */
const STOPWORD_DICTIONARIES = "{english_stem,german_stem}";

/** `text` as one quoted tsquery operand, escaped so any lexeme stays a single operand. */
function tsqueryOperand(text: SQL): SQL {
  return sql`'''' || replace(replace(${text}, chr(92), chr(92) || chr(92)), '''', '''''') || ''''`;
}

/**
 * The tsquery for one query lexeme. Cast verbatim (`::tsquery`) rather than
 * through `to_tsquery`, which would tokenize the lexeme again. A number also
 * matches with the opposite sign: the tokenizer reads the hyphen in
 * `KS-4410-C` as the sign of `-4410`, and in `EN10204-3.1` as the sign of
 * `-3.1`; "4410" and "3.1" must still find them.
 */
function lexemeQuery(lex: SQL): SQL {
  const flipped = sql`CASE WHEN left(${lex}, 1) = '-' THEN substr(${lex}, 2) ELSE '-' || ${lex} END`;
  return sql`(${tsqueryOperand(lex)} || CASE WHEN ${lex} ~ '^-?[0-9]+(\\.[0-9]+)*$' THEN ' | ' || ${tsqueryOperand(flipped)} ELSE '' END)::tsquery`;
}

interface LexicalTermRow extends Record<string, unknown> {
  lexeme: string;
  df: number;
  n: number;
}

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

    const { terms, codes, commonTerms } = await planQueryTerms(
      tx,
      query,
      orgId,
      baseFilter,
      opts.commonTermDf ?? LEXICAL_COMMON_TERM_DF
    );
    const ftsArm =
      terms.length > 0
        ? lexicalArm(terms, codes, baseFilter, candidateK, queryVectorLiteral)
        : commonTerms.length > 0
          ? commonTermsArm(commonTerms, baseFilter, candidateK, queryVectorLiteral)
          : sql`SELECT NULL::text AS chunk_id, NULL::bigint AS rank WHERE false`;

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
      fts_arm AS (${ftsArm}),
      combined AS (
        SELECT chunk_id, rank, rank AS vector_rank FROM vector_arm
        UNION ALL
        SELECT chunk_id, rank, NULL FROM fts_arm
      ),
      fused AS (
        SELECT chunk_id, SUM(1.0 / (${rrfK} + rank)) AS score,
               MIN(vector_rank) AS vector_rank
        FROM combined
        GROUP BY chunk_id
      ),
      -- Crowding control (#858): rank each document's chunks within the fused
      -- set so the WHERE below can keep only its best maxChunksPerDoc.
      -- Partitioned by document_id, so per-path ACL duplicates (distinct
      -- documents by design) each keep their own budget.
      --
      -- Equal fused scores are common (rank 1 in one arm ties rank 1 in the
      -- other) and are broken by the vector ranking: the semantic match first,
      -- then a lexical-only hit. chunk_id comes last only to keep the order
      -- total; on its own it would order ties by a random UUID.
      ranked AS (
        SELECT f.chunk_id, f.score, f.vector_rank,
               ROW_NUMBER() OVER (
                 PARTITION BY c.document_id
                 ORDER BY f.score DESC, f.vector_rank NULLS LAST, f.chunk_id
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
      ORDER BY r.score DESC, r.vector_rank NULLS LAST, r.chunk_id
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

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Splits the query into lexemes twice, the way the `tsv` column was built
 * and the way a path is split, so a file name typed word for word
 * ("VC-118_SDS.pdf", one token to the tokenizer) still meets the path's
 * words. Then it drops stopwords, keeps at most LEXICAL_MAX_QUERY_TERMS of
 * them (selectQueryLexemes) and counts in how many chunks of the search's
 * scope each one occurs, in the text or the path. The count stops at
 * {@link LEXICAL_COMMON_TERM_DF}: a term that common is dropped anyway, and
 * counting it to the end would read every chunk that contains it.
 *
 * Counting within the scope, not the whole organisation, is what keeps the
 * pruning in planLexicalTerms exact: a term counted at all is in a chunk this
 * search can return, so the best lexical score is at least its weight.
 *
 * It also splits the query into words, at whitespace, slashes, commas and
 * semicolons, and each word into lexemes the same two ways, in the order the
 * word holds them and as often, so the codes of the question are planned per word
 * (codeCandidates): `VC-118-02` is three lexemes but one code.
 */
async function planQueryTerms(
  tx: Tx,
  query: string,
  orgId: string,
  baseFilter: SQL,
  commonTermDf: number
): Promise<{ terms: PlannedLexicalTerm[]; codes: string[][]; commonTerms: string[] }> {
  const none = { terms: [], codes: [], commonTerms: [] };
  const [split] = await tx.execute<{ lexemes: string[]; words: string[][] }>(sql`
    WITH words AS (
      SELECT w FROM regexp_split_to_table(${query}, '[[:space:]/,;]+') AS w WHERE w <> ''
    )
    SELECT
      ARRAY(
        SELECT DISTINCT lex
        FROM unnest(tsvector_to_array(
          to_tsvector('simple', ${query})
          || to_tsvector('simple', regexp_replace(${query}, ${PATH_WORD_SEPARATORS}, ' ', 'g'))
        )) AS lex
        WHERE NOT EXISTS (
          SELECT 1 FROM unnest(${STOPWORD_DICTIONARIES}::regdictionary[]) AS dict
          WHERE ts_lexize(dict, lex) = '{}'
        )
        ORDER BY lex
      ) AS lexemes,
      (SELECT coalesce(jsonb_agg(lexes), '[]'::jsonb) FROM (
        SELECT ARRAY(SELECT u.lexeme FROM unnest(v.tsv) AS u, unnest(u.positions) AS p
                     ORDER BY p) AS lexes
        FROM words
        CROSS JOIN LATERAL (VALUES
          (to_tsvector('simple', w)),
          (to_tsvector('simple', regexp_replace(w, ${PATH_WORD_SEPARATORS}, ' ', 'g')))
        ) AS v(tsv)
      ) w) AS words
  `);
  const lexemes = selectQueryLexemes(split.lexemes);
  if (lexemes.length === 0) return none;

  const rows = await tx.execute<LexicalTermRow>(sql`
    WITH lexemes AS (
      SELECT lex FROM jsonb_array_elements_text(${JSON.stringify(lexemes)}::jsonb) AS lex
    )
    SELECT l.lex AS lexeme,
           (SELECT count(*) FROM (
              SELECT 1
              FROM kb_chunks c
              JOIN kb_documents d ON d.id = c.document_id
              WHERE ${baseFilter} AND (c.tsv @@ q.tq OR ${CHUNK_PATH_TSVECTOR} @@ q.tq)
              LIMIT ${commonTermDf}
            ) matching)::int AS df,
           (SELECT count(*) FROM kb_chunks WHERE org_id = ${orgId})::int AS n
    FROM lexemes l
    CROSS JOIN LATERAL (SELECT ${lexemeQuery(sql`l.lex`)} AS tq) q
  `);
  if (rows.length === 0) return none;
  const n = Number(rows[0].n);
  const frequencies = rows.map((r) => ({ lexeme: r.lexeme, df: Number(r.df) }));
  const terms = planLexicalTerms(frequencies, n, commonTermDf);
  const df = new Map(frequencies.map((f) => [f.lexeme, f.df]));
  const candidates = codeCandidates(split.words, terms);
  const together = await countChunksHoldingAll(
    tx,
    candidates.filter((c) => c.length > 1),
    df,
    baseFilter,
    commonTermDf
  );
  return {
    terms,
    codes: planCodes(
      candidates.map((lexemes) => ({
        lexemes,
        df: lexemes.length === 1 ? df.get(lexemes[0])! : together.get(lexemes.join(" "))!,
      })),
      terms,
      n
    ),
    commonTerms: commonTermsFallback(frequencies, commonTermDf),
  };
}

/**
 * The tsquery naming a code: its lexemes, from a jsonb array, side by side in
 * that order (`'vc' <-> '-118' <-> '-02'`), each with its sign flipped too
 * (lexemeQuery). Holding them apart is not naming it: the data sheet for
 * VC-118-05 holds "02" in "Rev. 02", or in a date.
 */
function codePhrase(lexes: SQL): SQL {
  return sql`(SELECT string_agg('(' || ${lexemeQuery(sql`x.l`)}::text || ')', ' <-> ' ORDER BY x.ord)::tsquery
              FROM jsonb_array_elements_text(${lexes}) WITH ORDINALITY AS x(l, ord))`;
}

/**
 * How many chunks in the search's scope name each code of several lexemes,
 * in their text or path (codePhrase), keyed by its lexemes joined with a
 * space. Found through the code's rarest counted lexeme, whose indexes the
 * planner can use, and counted up to `commonTermDf` like a single term. A
 * code's lexemes are already counted one by one, so a code can only be rarer
 * than its rarest.
 */
async function countChunksHoldingAll(
  tx: Tx,
  groups: string[][],
  df: Map<string, number>,
  baseFilter: SQL,
  commonTermDf: number
): Promise<Map<string, number>> {
  if (groups.length === 0) return new Map();
  const groupsJson = JSON.stringify(
    groups.map((lexes) => ({
      key: lexes.join(" "),
      rarest: lexes.filter((l) => df.has(l)).reduce((a, b) => (df.get(b)! < df.get(a)! ? b : a)),
      lexes,
    }))
  );
  const rows = await tx.execute<{ key: string; df: number }>(sql`
    SELECT g.key,
           (SELECT count(*) FROM (
              SELECT 1
              FROM kb_chunks c
              JOIN kb_documents d ON d.id = c.document_id
              WHERE ${baseFilter}
                AND (c.tsv @@ q.rarest OR ${CHUNK_PATH_TSVECTOR} @@ q.rarest)
                AND (c.tsv @@ q.phrase OR ${CHUNK_PATH_TSVECTOR} @@ q.phrase)
              LIMIT ${commonTermDf}
            ) matching)::int AS df
    FROM jsonb_to_recordset(${groupsJson}::jsonb) AS g(key text, rarest text, lexes jsonb)
    CROSS JOIN LATERAL (
      SELECT ${lexemeQuery(sql`g.rarest`)} AS rarest, ${codePhrase(sql`g.lexes`)} AS phrase
    ) q
  `);
  return new Map(rows.map((r) => [r.key, Number(r.df)]));
}

/**
 * The lexical arm for a question whose words are all too common to weigh
 * (commonTermsFallback): the chunks holding every one of them in their text,
 * ranked by ts_rank, nearest the query vector first on a tie. Only the text
 * counts here; an AND across text and path has no index to use.
 *
 * Words this common can still be in tens of thousands of chunks together,
 * and every one of them is scored: about 350 ms for 50,000 matches in a
 * synthetic measurement. It only runs when no word of the question is rare
 * enough for the weighted arm, and a question that short is rare too.
 */
function commonTermsArm(
  lexemes: string[],
  baseFilter: SQL,
  candidateK: number,
  queryVectorLiteral: string
): SQL {
  return sql`
    WITH all_terms AS (
      SELECT string_agg('(' || ${lexemeQuery(sql`t.lex`)}::text || ')', ' & ')::tsquery AS tq
      FROM jsonb_array_elements_text(${JSON.stringify(lexemes)}::jsonb) AS t(lex)
    ),
    scored AS (
      SELECT c.id AS chunk_id, ts_rank(c.tsv, q.tq) AS score,
             c.embedding <=> ${queryVectorLiteral}::vector AS dist
      FROM kb_chunks c
      JOIN kb_documents d ON d.id = c.document_id
      CROSS JOIN all_terms q
      WHERE ${baseFilter} AND c.tsv @@ q.tq
    )
    SELECT chunk_id, RANK() OVER (ORDER BY score DESC) AS rank
    FROM scored
    ORDER BY score DESC, dist, chunk_id
    LIMIT ${candidateK}
  `;
}

/**
 * The lexical arm: candidates are the chunks containing a term that can carry
 * a chunk over the cutoff, found through the GIN indexes on `tsv` and on the
 * path; every planned term then adds its weight to the candidates that
 * contain it. Chunks below LEXICAL_RELATIVE_CUTOFF × the best score are left
 * out, unless they name exactly one of the question's codes and reach that
 * fraction of the best chunk naming that code alone. A chunk names a code
 * when it holds its lexemes side by side (codePhrase), a lexeme too common to
 * weigh too: a sheet for VC-118-05 holds `vc` and `-118`, and maybe a "02"
 * elsewhere, but does not name VC-118-02. Ties share a rank, so two equally
 * good matches fuse to the same score.
 *
 * When more chunks tie than candidateK admits, the ones nearest the query
 * vector get in. Ties are common: every chunk under a folder named after the
 * code matches it equally, and picking among them by chunk id would leave
 * the folder's best passage out while its siblings outrank it.
 */
function lexicalArm(
  terms: PlannedLexicalTerm[],
  codes: string[][],
  baseFilter: SQL,
  candidateK: number,
  queryVectorLiteral: string
): SQL {
  const termsJson = JSON.stringify(
    terms.map((t) => ({
      lex: t.lexeme,
      idf: t.idf,
      gen: t.generatesCandidates,
    }))
  );
  return sql`
    WITH lexical_terms AS (
      SELECT t.lex, t.idf, t.gen, ${lexemeQuery(sql`t.lex`)} AS tq
      FROM jsonb_to_recordset(${termsJson}::jsonb) AS t(lex text, idf float8, gen boolean)
    ),
    code_groups AS (
      SELECT g.ord AS code, ${codePhrase(sql`g.lexes`)} AS tq
      FROM jsonb_array_elements(${JSON.stringify(codes)}::jsonb) WITH ORDINALITY AS g(lexes, ord)
    ),
    candidate_query AS (
      SELECT string_agg('(' || tq::text || ')', ' | ')::tsquery AS tq
      FROM lexical_terms WHERE gen
    ),
    candidates AS MATERIALIZED (
      SELECT c.id AS chunk_id, c.tsv, ${CHUNK_PATH_TSVECTOR} AS path_tsv,
             c.embedding <=> ${queryVectorLiteral}::vector AS dist
      FROM kb_chunks c
      JOIN kb_documents d ON d.id = c.document_id
      CROSS JOIN candidate_query cq
      WHERE ${baseFilter} AND (c.tsv @@ cq.tq OR ${CHUNK_PATH_TSVECTOR} @@ cq.tq)
    ),
    scored AS (
      SELECT ca.chunk_id, ca.dist,
             SUM(CASE WHEN ca.tsv @@ lt.tq OR ca.path_tsv @@ lt.tq THEN lt.idf ELSE 0 END) AS score
      FROM candidates ca
      CROSS JOIN lexical_terms lt
      GROUP BY ca.chunk_id, ca.dist
    ),
    coded AS (
      SELECT sc.chunk_id, sc.dist, sc.score,
             ARRAY(SELECT cg.code FROM code_groups cg
                   WHERE ca.tsv @@ cg.tq OR ca.path_tsv @@ cg.tq ORDER BY cg.code) AS codes
      FROM scored sc
      JOIN candidates ca ON ca.chunk_id = sc.chunk_id
    )
    SELECT chunk_id, RANK() OVER (ORDER BY score DESC) AS rank
    FROM (
      SELECT chunk_id, dist, score, codes,
             max(score) OVER () AS best,
             max(score) OVER (PARTITION BY codes) AS best_same_codes
      FROM coded
    ) s
    WHERE score >= ${LEXICAL_RELATIVE_CUTOFF}::float8 * best
       OR (cardinality(codes) = 1 AND score >= ${LEXICAL_RELATIVE_CUTOFF}::float8 * best_same_codes)
    ORDER BY score DESC, dist, chunk_id
    LIMIT ${candidateK}
  `;
}
