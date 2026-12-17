-- Hand-authored: drizzle-kit's schema diff cannot express an expression GIN
-- index. Makes a chunk's file name and folders searchable by the lexical arm
-- of knowledge-base retrieval, so a product code that only names the file
-- (`KS-4410-C/declaration-of-conformity.md`, `VC-118_SDS.pdf`) finds it.
-- Slashes, underscores and dots become spaces first, so the path tokenizes
-- the way a question naming the code does; the whole path would otherwise be
-- one token. A dot between two digits stays: `1.4404/` is a material number
-- and `EN10204-3.1/` a certificate type, not a file extension. The
-- expression must stay identical to CHUNK_PATH_TSVECTOR in
-- src/lib/knowledge/retrieve.ts, or the planner cannot use the index;
-- retrieve.integration.test.ts checks that it does.
--
-- An index only: no column, no table rewrite, nothing to re-index. Building
-- it reads every existing chunk once, a few seconds for 300,000 chunks.
--
-- The first version of this migration split at every dot. A volume that ran
-- it has an index of this name with that expression, which IF NOT EXISTS
-- would keep; the planner would then never use it. So drop it first.
DROP INDEX IF EXISTS "idx_kb_chunks_path_tsv";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_kb_chunks_path_tsv" ON "kb_chunks" USING gin (to_tsvector('simple', regexp_replace("source_path", '[/_]+|(?<![0-9])\.|\.(?![0-9])', ' ', 'g')));
