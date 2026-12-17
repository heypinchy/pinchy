/**
 * 0086_kb_chunk_path_search changed its index expression before it shipped:
 * the first version split paths at every dot, the current one keeps a dot
 * between two digits (`1.4404/`, `EN10204-3.1/`). A dev or staging volume
 * that ran the first version already has an index of that name, so
 * `CREATE INDEX IF NOT EXISTS` alone would keep the old expression, and the
 * planner, matching CHUNK_PATH_TSVECTOR, would quietly stop using it.
 *
 * Runs under `pnpm -C packages/web test:db`, against the shared integration
 * database migrated to HEAD; afterAll puts the current index back.
 */
import { describe, it, expect, afterAll } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";

import { db } from "@/db";

const MIGRATION = join(process.cwd(), "drizzle", "0086_kb_chunk_path_search.sql");

async function runMigration(): Promise<void> {
  const text = await readFile(MIGRATION, "utf-8");
  for (const statement of text.split("--> statement-breakpoint")) {
    if (statement.replace(/--.*$/gm, "").trim()) await db.execute(sql.raw(statement));
  }
}

async function indexDefinition(): Promise<string> {
  const rows = await db.execute<{ indexdef: string }>(sql`
    SELECT indexdef FROM pg_indexes WHERE indexname = 'idx_kb_chunks_path_tsv'
  `);
  return rows[0]?.indexdef ?? "";
}

describe("0086 kb chunk path index", () => {
  afterAll(async () => {
    await db.execute(sql`DROP INDEX IF EXISTS "idx_kb_chunks_path_tsv"`);
    await runMigration();
  });

  it("replaces the index a volume built from the migration's first version", async () => {
    await db.execute(sql`DROP INDEX IF EXISTS "idx_kb_chunks_path_tsv"`);
    await db.execute(sql`
      CREATE INDEX "idx_kb_chunks_path_tsv" ON "kb_chunks"
      USING gin (to_tsvector('simple', regexp_replace("source_path", '[/_.]+', ' ', 'g')))
    `);

    await runMigration();

    const definition = await indexDefinition();
    expect(definition).toContain("(?<![0-9])");
    expect(definition).not.toContain("[/_.]+");
  });
});
