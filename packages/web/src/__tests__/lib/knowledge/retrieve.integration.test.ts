/**
 * Real-DB integration tests for retrieve() (hybrid pgvector + FTS retrieval,
 * fused via Reciprocal Rank Fusion). Uses a real PostgreSQL test database
 * (provisioned by global-setup.ts, emptied between tests by the integration reset).
 * kb_documents/kb_chunks rows are inserted DIRECTLY with hand-chosen
 * embeddinggemma-width embeddings and texts, so ranking is fully deterministic
 * without Ollama — the generated `tsv` column auto-populates from `chunk_text`
 * on insert. The embedder is dependency-injected: the fake below returns a
 * fixed vector for the query text so the test controls exactly how close/far it
 * is from each stored chunk's embedding.
 *
 * Vector setup: all vectors are EMBEDDING_DIMENSIONS-wide "one-hot" (or a 90/10 blend of two
 * one-hot) vectors. Two one-hot vectors along DIFFERENT axes are orthogonal,
 * so pgvector's cosine distance (`<=>`) between them is exactly 1 (maximally
 * far); identical one-hot vectors have cosine distance 0 (closest possible).
 * A 90/10 blend of axis 0 and axis 7 is very slightly off axis 0 (cosine
 * distance ~0.006), which deterministically ranks second-closest to a query
 * vector on axis 0 — closer than orthogonal, farther than identical.
 */
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";

import { db } from "@/db";
import { kbChunks, kbDocuments } from "@/db/schema";
import { EMBEDDING_DIMENSIONS } from "@/lib/knowledge/constants";
import {
  CHUNK_PATH_TSVECTOR,
  hasSearchableContent,
  retrieve,
  type RetrieveDeps,
} from "@/lib/knowledge/retrieve";
import type { ChunkLocator } from "@/lib/knowledge/locator";
import { OFFICE_ARTIFACT_FORMAT_VERSION } from "@/lib/knowledge/office-artifacts";

const ORG_ID = "org-kb-retrieve-test";
// Match the live column width so inserts don't fail the vector(N) check; a
// dimension change flows through here instead of a hardcoded literal.
const DIM = EMBEDDING_DIMENSIONS;

function oneHot(axis: number): number[] {
  const v = new Array(DIM).fill(0);
  v[axis] = 1;
  return v;
}

function blend(axisA: number, weightA: number, axisB: number, weightB: number): number[] {
  const v = new Array(DIM).fill(0);
  v[axisA] = weightA;
  v[axisB] = weightB;
  return v;
}

/** Query embeds to axis 0 — matches the "best" chunk's embedding exactly. */
function fakeDeps(queryVector: number[] = oneHot(0)): {
  deps: RetrieveDeps;
  embed: ReturnType<typeof vi.fn>;
} {
  const embed = vi.fn(async (texts: string[]) => texts.map(() => queryVector));
  return { deps: { embed }, embed };
}

interface SeedChunk {
  sourcePath: string;
  text: string;
  embedding: number[];
  page?: number;
  status?: "active" | "archived";
  /** Set to null to seed a chunk with no anchor at all, the way a format without a stable one would. */
  locator?: ChunkLocator | null;
  /** `kb_documents.artifact_format_version`: null, as every row written before it was recorded has it, unless set. */
  artifactFormatVersion?: number | null;
  /** Fixed chunk id, for a test about ordering that must not depend on a random UUID. */
  chunkId?: string;
}

async function seedChunk(seed: SeedChunk): Promise<{ documentId: string; chunkId: string }> {
  const [doc] = await db
    .insert(kbDocuments)
    .values({
      orgId: ORG_ID,
      contentHash: `hash-${seed.sourcePath}`,
      sourcePath: seed.sourcePath,
      status: seed.status ?? "active",
      artifactFormatVersion: seed.artifactFormatVersion ?? null,
    })
    .returning();

  const [chunk] = await db
    .insert(kbChunks)
    .values({
      ...(seed.chunkId ? { id: seed.chunkId } : {}),
      documentId: doc.id,
      orgId: ORG_ID,
      sourcePath: seed.sourcePath,
      chunkText: seed.text,
      locator: seed.locator === undefined ? { kind: "page", page: seed.page ?? 1 } : seed.locator,
      embedding: seed.embedding,
    })
    .returning();

  return { documentId: doc.id, chunkId: chunk.id };
}

it("ranks the chunk matching both the embedding and the query terms on top", async () => {
  const best = await seedChunk({
    sourcePath: "/data/handbook.pdf",
    text: "The vacation policy allows unlimited PTO for senior staff.",
    embedding: oneHot(0),
  });
  const other = await seedChunk({
    sourcePath: "/data/cafeteria.pdf",
    text: "The cafeteria serves lunch from noon to two.",
    embedding: oneHot(50),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data"], "vacation policy", deps);

  expect(results.length).toBeGreaterThan(0);
  expect(results[0]).toMatchObject({
    chunkId: best.chunkId,
    documentId: best.documentId,
    sourcePath: "/data/handbook.pdf",
    locator: { kind: "page", page: 1 },
  });
  expect(typeof results[0].score).toBe("number");
  expect(results[0].score).toBeGreaterThan(0);
  // The irrelevant chunk may or may not surface (small corpus, no threshold
  // cutoff), but it must never outrank the doubly-relevant one.
  const otherResult = results.find((r) => r.chunkId === other.chunkId);
  if (otherResult) {
    expect(otherResult.score).toBeLessThan(results[0].score);
  }
});

it("respects the allowedPaths directory boundary without prefix bleed (/data/foo must not match /data/foobar)", async () => {
  const inside = await seedChunk({
    sourcePath: "/data/foo/manual.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });
  const outside = await seedChunk({
    sourcePath: "/data/foobar/other.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data/foo"], "vacation policy", deps);

  const ids = results.map((r) => r.chunkId);
  expect(ids).toContain(inside.chunkId);
  expect(ids).not.toContain(outside.chunkId);
});

it("escapes a literal underscore in allowedPaths so it isn't read as a LIKE single-character wildcard (/data/my_folder must not match /data/myXfolder)", async () => {
  // path-filter.ts's escapeLikePattern() exists exactly for this: `_` is a
  // real LIKE metacharacter AND a common real folder-name character (e.g.
  // "my_folder"). Without escaping, the prefix pattern "/data/my_folder/%"
  // would also match "/data/myXfolder/..." for any X — silently widening an
  // agent's allow-listed path into a sibling directory it was never granted.
  const inside = await seedChunk({
    sourcePath: "/data/my_folder/manual.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });
  const sibling = await seedChunk({
    sourcePath: "/data/myXfolder/other.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data/my_folder"], "vacation policy", deps);

  const ids = results.map((r) => r.chunkId);
  expect(ids).toContain(inside.chunkId);
  expect(ids).not.toContain(sibling.chunkId);
});

it("escapes a literal percent sign in allowedPaths so it isn't read as a LIKE multi-character wildcard (/data/50%off must not match /data/50XXXoff)", async () => {
  // Same boundary as the underscore case above, for the OTHER LIKE
  // metacharacter escapeLikePattern() handles. Without escaping,
  // "/data/50%off/%" would also match "/data/50XXXoff/..." for any run of
  // characters in place of the literal `%`.
  const inside = await seedChunk({
    sourcePath: "/data/50%off/manual.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });
  const sibling = await seedChunk({
    sourcePath: "/data/50XXXoff/other.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data/50%off"], "vacation policy", deps);

  const ids = results.map((r) => r.chunkId);
  expect(ids).toContain(inside.chunkId);
  expect(ids).not.toContain(sibling.chunkId);
});

it("matches an allowedPaths entry that is an exact file, without matching a sibling whose name is a superstring", async () => {
  const exact = await seedChunk({
    sourcePath: "/data/exact-file.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });
  const sibling = await seedChunk({
    sourcePath: "/data/exact-file.pdf-extra",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data/exact-file.pdf"], "vacation policy", deps);

  const ids = results.map((r) => r.chunkId);
  expect(ids).toContain(exact.chunkId);
  expect(ids).not.toContain(sibling.chunkId);
});

it("denies by default: an empty allowedPaths list returns no results and skips embedding", async () => {
  await seedChunk({
    sourcePath: "/data/handbook.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });

  const { deps, embed } = fakeDeps();
  const results = await retrieve(ORG_ID, [], "vacation policy", deps);

  expect(results).toEqual([]);
  expect(embed).not.toHaveBeenCalled();
});

it("excludes chunks belonging to archived documents", async () => {
  const archived = await seedChunk({
    sourcePath: "/data/archived.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
    status: "archived",
  });
  const active = await seedChunk({
    sourcePath: "/data/active.pdf",
    text: "Some unrelated onboarding notes.",
    embedding: oneHot(60),
    status: "active",
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data"], "vacation policy", deps);

  const ids = results.map((r) => r.chunkId);
  expect(ids).not.toContain(archived.chunkId);
  expect(ids).toContain(active.chunkId);
});

it("fuses both retrieval arms via RRF: a chunk relevant in both arms outranks chunks relevant in only one, and both single-arm chunks still surface", async () => {
  // Matches the query both semantically (embedding == query embedding) and
  // lexically (contains "vacation" and "policy").
  const both = await seedChunk({
    sourcePath: "/data/both.pdf",
    text: "Full vacation policy text for all employees.",
    embedding: oneHot(0),
  });
  // Pure-vector match: embedding is the second-closest possible to the query
  // (90/10 blend, cosine distance ~0.006) but the text shares no query terms.
  const vectorOnly = await seedChunk({
    sourcePath: "/data/vector-only.pdf",
    text: "The printer on the third floor is out of toner.",
    embedding: blend(0, 0.9, 7, 0.1),
  });
  // Pure-FTS match: text matches strongly but the embedding is orthogonal
  // (cosine distance 1, maximally far) to the query embedding.
  const ftsOnly = await seedChunk({
    sourcePath: "/data/fts-only.pdf",
    text: "vacation policy vacation policy vacation policy",
    embedding: oneHot(99),
  });
  // Irrelevant in both arms: orthogonal embedding, no term overlap.
  const irrelevant = await seedChunk({
    sourcePath: "/data/irrelevant.pdf",
    text: "Parking permits renew annually in March.",
    embedding: oneHot(100),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data"], "vacation policy", deps);

  const byId = new Map(results.map((r) => [r.chunkId, r]));
  expect(byId.has(both.chunkId)).toBe(true);
  expect(byId.has(vectorOnly.chunkId)).toBe(true);
  expect(byId.has(ftsOnly.chunkId)).toBe(true);

  const bothScore = byId.get(both.chunkId)!.score;
  const vectorOnlyScore = byId.get(vectorOnly.chunkId)!.score;
  const ftsOnlyScore = byId.get(ftsOnly.chunkId)!.score;

  // Relevant in both arms beats relevant in only one arm.
  expect(bothScore).toBeGreaterThan(vectorOnlyScore);
  expect(bothScore).toBeGreaterThan(ftsOnlyScore);

  // The chunk with zero relevance in either arm never outranks a chunk with
  // relevance in at least one arm.
  const irrelevantResult = byId.get(irrelevant.chunkId);
  if (irrelevantResult) {
    expect(irrelevantResult.score).toBeLessThan(vectorOnlyScore);
    expect(irrelevantResult.score).toBeLessThan(ftsOnlyScore);
  }
});

it("only retrieves chunks for the given org (ignores another org's data even under the same path)", async () => {
  const mine = await seedChunk({
    sourcePath: "/data/shared-name.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });

  // Seed a same-path document for a different org directly (bypassing the
  // ORG_ID-scoped seedChunk helper).
  const [otherDoc] = await db
    .insert(kbDocuments)
    .values({
      orgId: "org-kb-retrieve-other",
      contentHash: "hash-other",
      sourcePath: "/data/shared-name.pdf",
      status: "active",
    })
    .returning();
  const [otherChunk] = await db
    .insert(kbChunks)
    .values({
      documentId: otherDoc.id,
      orgId: "org-kb-retrieve-other",
      sourcePath: "/data/shared-name.pdf",
      chunkText: "The vacation policy allows unlimited PTO.",
      locator: { kind: "page", page: 1 },
      embedding: oneHot(0),
    })
    .returning();

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data"], "vacation policy", deps);

  const ids = results.map((r) => r.chunkId);
  expect(ids).toContain(mine.chunkId);
  // otherChunk is a raw kbChunks row, so its primary key is `id` — `seedChunk`
  // (used for `mine` above) is what returns a `chunkId`. Reading `.chunkId`
  // here yielded undefined, and `not.toContain(undefined)` passes against a
  // list of strings no matter what retrieve() does: this org-isolation
  // assertion was vacuous until the test typecheck gate caught it.
  expect(ids).not.toContain(otherChunk.id);

  // Sanity: the row really exists for the other org (guards against a typo
  // making this test vacuously pass).
  const otherRows = await db
    .select()
    .from(kbChunks)
    .where(eq(kbChunks.orgId, "org-kb-retrieve-other"));
  expect(otherRows).toHaveLength(1);
});

it("includes archived chunks when includeArchived is set (the 'search the archive too' opt-in)", async () => {
  const archived = await seedChunk({
    sourcePath: "/data/OLD/expired-cert.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
    status: "archived",
  });

  const { deps } = fakeDeps();
  const withoutOptIn = await retrieve(ORG_ID, ["/data"], "vacation policy", deps);
  const withOptIn = await retrieve(ORG_ID, ["/data"], "vacation policy", deps, {
    includeArchived: true,
  });

  expect(withoutOptIn.map((r) => r.chunkId)).not.toContain(archived.chunkId);
  expect(withOptIn.map((r) => r.chunkId)).toContain(archived.chunkId);
});

it("marks each chunk with whether its document is archived, from the document's status and not its path", async () => {
  // A current document can sit under a folder that looks like an archive
  // (/Archiv/Projekte/ above the grant, #1420), and the model only sees the
  // path — so the status has to travel with the chunk.
  const current = await seedChunk({
    sourcePath: "/data/Archiv/Projekte/current-plan.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
  });
  const archived = await seedChunk({
    sourcePath: "/data/OLD/expired-cert.pdf",
    text: "The vacation policy allows unlimited PTO.",
    embedding: oneHot(0),
    status: "archived",
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data"], "vacation policy", deps, {
    includeArchived: true,
  });

  expect(results.find((r) => r.chunkId === current.chunkId)?.archived).toBe(false);
  expect(results.find((r) => r.chunkId === archived.chunkId)?.archived).toBe(true);
});

// --- crowding control (#858): one dominant document must not occupy the ---
// --- whole result list                                                  ---

/** Seeds ONE document with several chunks — the compilation-binder shape. */
async function seedDoc(
  sourcePath: string,
  chunks: Array<{ text: string; embedding: number[]; id?: string }>
): Promise<{ documentId: string; chunkIds: string[] }> {
  const [doc] = await db
    .insert(kbDocuments)
    .values({
      orgId: ORG_ID,
      contentHash: `hash-${sourcePath}`,
      sourcePath,
      status: "active",
    })
    .returning();

  const chunkIds: string[] = [];
  for (const [i, chunk] of chunks.entries()) {
    const [row] = await db
      .insert(kbChunks)
      .values({
        ...(chunk.id ? { id: chunk.id } : {}),
        documentId: doc.id,
        orgId: ORG_ID,
        sourcePath,
        chunkText: chunk.text,
        locator: { kind: "page", page: i + 1 },
        embedding: chunk.embedding,
      })
      .returning();
    chunkIds.push(row.id);
  }
  return { documentId: doc.id, chunkIds };
}

it("caps a single document's chunks in the fused top-k so a binder cannot crowd out the clean datasheet", async () => {
  // Binder: three chunks, all slightly closer to the query than the datasheet
  // chunk (90/10 blends vs. an 80/20 blend). Without a per-document cap the
  // binder fills the entire k=3 result list; with an explicit cap of 2, the
  // datasheet must surface. maxChunksPerDoc is pinned explicitly (not left to
  // the default) so this proves the CAP MECHANISM regardless of what the
  // default happens to be — the default's own value is pinned separately by
  // the single-document-depth test below. No chunk shares terms with the
  // query, so ranking is pure vector distance — fully deterministic.
  const binder = await seedDoc("/data/quality-binder.pdf", [
    { text: "Binder page about warming periods.", embedding: blend(0, 0.9, 7, 0.1) },
    { text: "Binder page about storage conditions.", embedding: blend(0, 0.9, 8, 0.1) },
    { text: "Binder page about shelf life.", embedding: blend(0, 0.9, 9, 0.1) },
  ]);
  const datasheet = await seedChunk({
    sourcePath: "/data/petrifilm-datasheet.pdf",
    text: "Datasheet section on warming.",
    embedding: blend(0, 0.8, 10, 0.2),
  });

  const { deps } = fakeDeps();
  // No seeded text contains "incubation", so the FTS arm is empty and the
  // ranking is pure vector distance — the binder's three chunks are strictly
  // closer than the datasheet chunk, which is what makes this red without
  // the per-document cap.
  const results = await retrieve(ORG_ID, ["/data"], "incubation", deps, {
    k: 3,
    maxChunksPerDoc: 2,
  });

  const binderCount = results.filter((r) => r.documentId === binder.documentId).length;
  expect(binderCount).toBeLessThanOrEqual(2);
  expect(results.map((r) => r.chunkId)).toContain(datasheet.chunkId);
});

it("lets one document contribute up to the default cap of chunks — a multi-passage answer isn't truncated", async () => {
  // The other side of the crowding trade-off: capping too tightly silently
  // drops legitimate depth. An answer often lives in several passages of ONE
  // document (a policy whose answer spans multiple sections), and the default
  // cap must be generous enough not to truncate that. This document has FOUR
  // near-identical-distance chunks; the default cap of 3 must surface exactly
  // three — proving the default neither collapses single-document depth to 2
  // (the tighter value this test exists to rule out) nor lets one document run
  // away with all four slots. If the default drops to 2, this goes red.
  const policy = await seedDoc("/data/leave-policy.pdf", [
    { text: "Leave policy section one.", embedding: blend(0, 0.9, 6, 0.1) },
    { text: "Leave policy section two.", embedding: blend(0, 0.9, 7, 0.1) },
    { text: "Leave policy section three.", embedding: blend(0, 0.9, 8, 0.1) },
    { text: "Leave policy section four.", embedding: blend(0, 0.9, 9, 0.1) },
  ]);

  const { deps } = fakeDeps();
  // Default maxChunksPerDoc (no override), k large enough that the cap — not k
  // — is what bounds this single document's contribution.
  const results = await retrieve(ORG_ID, ["/data"], "leave policy", deps, { k: 8 });

  const policyCount = results.filter((r) => r.documentId === policy.documentId).length;
  expect(
    policyCount,
    "the default cap must let a single document contribute three passages, not truncate to two"
  ).toBe(3);
});

it("honors a maxChunksPerDoc override of 1 (one chunk per document in the result list)", async () => {
  await seedDoc("/data/quality-binder.pdf", [
    { text: "Binder page one.", embedding: blend(0, 0.9, 7, 0.1) },
    { text: "Binder page two.", embedding: blend(0, 0.9, 8, 0.1) },
  ]);
  const datasheetA = await seedChunk({
    sourcePath: "/data/datasheet-a.pdf",
    text: "Datasheet A.",
    embedding: blend(0, 0.8, 10, 0.2),
  });
  const datasheetB = await seedChunk({
    sourcePath: "/data/datasheet-b.pdf",
    text: "Datasheet B.",
    embedding: blend(0, 0.7, 11, 0.3),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data"], "incubation", deps, {
    k: 3,
    maxChunksPerDoc: 1,
  });

  const docCounts = new Map<string, number>();
  for (const r of results) {
    docCounts.set(r.documentId, (docCounts.get(r.documentId) ?? 0) + 1);
  }
  for (const [documentId, n] of docCounts) {
    expect(n, `document ${documentId} exceeded maxChunksPerDoc=1`).toBe(1);
  }
  expect(results.map((r) => r.chunkId)).toEqual(
    expect.arrayContaining([datasheetA.chunkId, datasheetB.chunkId])
  );
});

it("keeps byte-identical documents at different paths independently cap-counted (per-path ACL duplicates are separate documents)", async () => {
  // The crowding cap partitions by document_id, and per-path duplicates are
  // distinct documents BY DESIGN (uq_kb_doc_org_path) — so a duplicate at a
  // second path must not be folded into the first document's budget.
  const copyA = await seedChunk({
    sourcePath: "/data/team-a/datasheet.pdf",
    text: "Shared datasheet text.",
    embedding: blend(0, 0.9, 7, 0.1),
  });
  const copyB = await seedChunk({
    sourcePath: "/data/team-b/datasheet.pdf",
    text: "Shared datasheet text.",
    embedding: blend(0, 0.9, 7, 0.1),
  });

  const { deps } = fakeDeps();
  const results = await retrieve(ORG_ID, ["/data"], "incubation", deps, {
    k: 3,
    maxChunksPerDoc: 1,
  });

  const ids = results.map((r) => r.chunkId);
  expect(ids).toContain(copyA.chunkId);
  expect(ids).toContain(copyB.chunkId);
});

describe("an Office document whose chunks came from an earlier artifact format", () => {
  // agent-rules/testing.md § "Test Migrations Against Pre-Existing Data". After a bump of
  // OFFICE_ARTIFACT_FORMAT_VERSION the rows the upgrade finds were read from
  // PDFs the earlier, weaker conversion made — which may hold text a planted
  // document drew in from the server's disk. Until the document is converted
  // again under the current rules, its old chunks must not answer a search.
  const LEAKED = "root:x:0:0:root:/root:/bin/bash vacation policy";

  it("leaves its chunks out of every search until it is converted again", async () => {
    const unrecorded = await seedChunk({
      sourcePath: "/data/Angebot.docx",
      text: LEAKED,
      embedding: oneHot(0),
    });
    const older = await seedChunk({
      sourcePath: "/data/Folien.PPT",
      text: LEAKED,
      embedding: oneHot(0),
      artifactFormatVersion: OFFICE_ARTIFACT_FORMAT_VERSION - 1,
    });

    const { deps } = fakeDeps();
    const ids = (await retrieve(ORG_ID, ["/data"], "vacation policy", deps)).map((r) => r.chunkId);
    const archiveToo = (
      await retrieve(ORG_ID, ["/data"], "vacation policy", deps, { includeArchived: true })
    ).map((r) => r.chunkId);

    for (const hidden of [unrecorded.chunkId, older.chunkId]) {
      expect(ids).not.toContain(hidden);
      expect(archiveToo).not.toContain(hidden);
    }
  });

  it("finds it again once its chunks come from the current format", async () => {
    const current = await seedChunk({
      sourcePath: "/data/Angebot.docx",
      text: "The vacation policy allows unlimited PTO.",
      embedding: oneHot(0),
      artifactFormatVersion: OFFICE_ARTIFACT_FORMAT_VERSION,
    });

    const { deps } = fakeDeps();
    const ids = (await retrieve(ORG_ID, ["/data"], "vacation policy", deps)).map((r) => r.chunkId);

    expect(ids).toContain(current.chunkId);
  });

  it("leaves every other format alone, which records no artifact format at all", async () => {
    // A PDF, a workbook, and names that only look like an Office document:
    // a dotfile called `.doc` and an Office name with a further extension.
    const others = await Promise.all(
      ["/data/handbook.pdf", "/data/budget.xlsx", "/data/.doc", "/data/Angebot.docx.pdf"].map(
        (sourcePath) =>
          seedChunk({
            sourcePath,
            text: "The vacation policy allows unlimited PTO.",
            embedding: oneHot(0),
          })
      )
    );

    const { deps } = fakeDeps();
    const ids = (await retrieve(ORG_ID, ["/data"], "vacation policy", deps)).map((r) => r.chunkId);

    for (const other of others) expect(ids).toContain(other.chunkId);
  });
});

describe("the lexical arm", () => {
  // Each test keeps the vector arm shallow (small candidateK) and gives the
  // chunk under test an orthogonal embedding, the way a customer corpus of
  // thousands of chunks buries it below the vector arm's cut-off. Then only
  // the lexical arm can bring it into the results, and the test measures that
  // arm alone.
  async function seedVectorNeighbours(count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/neighbour-${i}.md`,
        text: `Cafeteria menu for week ${i}.`,
        embedding: blend(0, 0.9, 10 + i, 0.1),
      });
      ids.push(chunkId);
    }
    return ids;
  }

  it("finds a long question by the one rare term it hinges on, though no chunk holds every word", async () => {
    await seedVectorNeighbours(2);
    const statement = await seedChunk({
      sourcePath: "/data/suppliers/surface-treatment-statement.md",
      text: "All stainless parts are passivated in nitric acid. Passivation follows ASTM A967.",
      embedding: oneHot(200),
    });

    const { deps } = fakeDeps();
    const results = await retrieve(
      ORG_ID,
      ["/data"],
      "Could you check for me whether the supplier confirmed the passivation of the parts they delivered last month?",
      deps,
      { candidateK: 2 }
    );

    expect(results.map((r) => r.chunkId)).toContain(statement.chunkId);
  });

  it("does not let chunks that share only everyday words of the question into the lexical ranking", async () => {
    const neighbours = await seedVectorNeighbours(2);
    const statement = await seedChunk({
      sourcePath: "/data/suppliers/surface-treatment-statement.md",
      text: "Passivation of stainless parts follows ASTM A967.",
      embedding: oneHot(200),
    });
    // Ordinary chunks that repeat the question's common words. In a real
    // corpus these words are in thousands of chunks; here 12 of 15 hold them.
    const ordinary: string[] = [];
    for (let i = 0; i < 12; i++) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/deliveries/note-${i}.md`,
        text: `The supplier delivered the parts last month, delivery note ${i}.`,
        embedding: oneHot(300 + i),
      });
      ordinary.push(chunkId);
    }

    const { deps } = fakeDeps();
    const results = await retrieve(
      ORG_ID,
      ["/data"],
      "Did the supplier confirm the passivation of the parts they delivered last month?",
      deps,
      { candidateK: 2, k: 8 }
    );

    const ids = results.map((r) => r.chunkId);
    expect(ids).toContain(statement.chunkId);
    for (const n of neighbours) expect(ids).toContain(n);
    for (const o of ordinary) expect(ids).not.toContain(o);
  });

  it("leaves the question's filler words out of the match", async () => {
    await seedVectorNeighbours(2);
    const statement = await seedChunk({
      sourcePath: "/data/suppliers/surface-treatment-statement.md",
      text: "Passivierung nach ASTM A967.",
      embedding: oneHot(200),
    });
    // Chunks full of the question's filler words. Counted as terms, five of
    // them outweigh the one word the question is about.
    const chatter: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/minutes/meeting-${i}.md`,
        text: `Was ist mit der Liste, die das Team ${i} schickt?`,
        embedding: oneHot(300 + i),
      });
      chatter.push(chunkId);
    }

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(ORG_ID, ["/data"], "Was ist mit der Passivierung, die das Werk macht?", deps, {
        candidateK: 2,
        k: 8,
      })
    ).map((r) => r.chunkId);

    expect(ids).toContain(statement.chunkId);
    for (const c of chatter) expect(ids).not.toContain(c);
  });

  it("leaves a chunk out of the lexical ranking that holds only a lesser word of the question", async () => {
    // Ten chunks in all: few enough and "nitric", in two of them, would
    // weigh too little to search for chunks, which is a different rule.
    await seedVectorNeighbours(8);
    const statement = await seedChunk({
      sourcePath: "/data/suppliers/surface-treatment-statement.md",
      text: "Passivation in nitric acid, per ASTM A967.",
      embedding: oneHot(200),
    });
    // "nitric" is rare enough to search for chunks on its own, but this
    // chunk's score, its weight alone, is under 0.7 of the statement's.
    const pickling = await seedChunk({
      sourcePath: "/data/suppliers/pickling-note.md",
      text: "Pickling bath: nitric acid.",
      embedding: oneHot(201),
    });

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(ORG_ID, ["/data"], "passivation nitric", deps, { candidateK: 2, k: 8 })
    ).map((r) => r.chunkId);

    expect(ids).toContain(statement.chunkId);
    expect(ids).not.toContain(pickling.chunkId);
  });

  it("finds a document by a product code that appears only in its file name or folder", async () => {
    await seedVectorNeighbours(2);
    const declaration = await seedChunk({
      sourcePath: "/data/suppliers/kestrel-seals/KS-4410-C/declaration-of-conformity.md",
      text: "We declare that the product contains no substance of very high concern above 0.1 %.",
      embedding: oneHot(200),
    });
    const sds = await seedChunk({
      sourcePath: "/data/suppliers/vela-chem/VC-118_SDS.md",
      text: "Flash point 62 °C, closed cup.",
      embedding: oneHot(201),
    });

    const { deps } = fakeDeps();
    const byFolder = await retrieve(ORG_ID, ["/data"], "KS-4410-C REACH", deps, { candidateK: 2 });
    // Every word of this question is in the path only: the text says "flash
    // point" but never "VC-118" or "SDS".
    const byFileName = await retrieve(ORG_ID, ["/data"], "VC-118 SDS", deps, { candidateK: 2 });

    expect(byFolder.map((r) => r.chunkId)).toContain(declaration.chunkId);
    expect(byFileName.map((r) => r.chunkId)).toContain(sds.chunkId);
  });

  it("keeps both data sheets when a question compares two codes and an overview names them both", async () => {
    await seedVectorNeighbours(3);
    await seedChunk({
      sourcePath: "/data/catalogue/seal-range.md",
      text: "Our seal range: KS-4410-C for hot water, KS-4420-B for oils.",
      embedding: oneHot(200),
    });
    const first = await seedChunk({
      sourcePath: "/data/datasheets/ks-4410-c.md",
      text: "KS-4410-C: EPDM compound, -40 to 150 °C.",
      embedding: oneHot(201),
    });
    const second = await seedChunk({
      sourcePath: "/data/datasheets/ks-4420-b.md",
      text: "KS-4420-B: NBR compound, -30 to 110 °C.",
      embedding: oneHot(202),
    });

    const { deps } = fakeDeps();
    // The overview matches both codes, each sheet only one: against the
    // overview's score a sheet looks like a partial match, though it holds
    // everything the question asks about its own code.
    const ids = (
      await retrieve(ORG_ID, ["/data"], "difference between KS-4410-C and KS-4420-B", deps, {
        candidateK: 3,
      })
    ).map((r) => r.chunkId);

    expect(ids).toContain(first.chunkId);
    expect(ids).toContain(second.chunkId);
  });

  it("doesn't let a year in the question pull in every chunk that mentions it", async () => {
    // Ten chunks nearer the question than any below fill the vector arm, so
    // a chunk past them got in through the lexical arm.
    await seedVectorNeighbours(10);
    await seedChunk({
      sourcePath: "/data/catalogue/seal-range.md",
      text: "Our seal range: KS-4410-C for hot water, KS-4420-B for oils.",
      embedding: oneHot(200),
    });
    const first = await seedChunk({
      sourcePath: "/data/datasheets/ks-4410-c.md",
      text: "KS-4410-C: EPDM compound, -40 to 150 °C.",
      embedding: oneHot(201),
    });
    const second = await seedChunk({
      sourcePath: "/data/datasheets/ks-4420-b.md",
      text: "KS-4420-B: NBR compound, -30 to 110 °C.",
      embedding: oneHot(202),
    });
    // A year has digits like a code, but it is in far more chunks than the
    // codes are: it weighs too little to rank a chunk on its own.
    const audits: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/audits/report-${i}.md`,
        text: `Seal audit ${i}: findings of 2024.`,
        embedding: oneHot(300 + i),
      });
      audits.push(chunkId);
    }

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(
        ORG_ID,
        ["/data"],
        "Which seal, KS-4410-C or KS-4420-B, did the 2024 audit approve for hot water?",
        deps,
        { candidateK: 10, k: 20 }
      )
    ).map((r) => r.chunkId);

    expect(ids).toContain(first.chunkId);
    expect(ids).toContain(second.chunkId);
    for (const audit of audits) expect(ids).not.toContain(audit);
  });

  /**
   * A catalogue naming VC-118-02 and VC-240-07, a data sheet for each, a data
   * sheet for VC-118-05 (a sibling of the first, holding "VC" and "118" but
   * not the part the question asks about) and three shift logs with "02" in
   * them, which is a common number and not the part number it ends.
   */
  async function seedPartNumbers(siblingText = "VC-118-05: degreaser concentrate.") {
    await seedVectorNeighbours(10);
    await seedChunk({
      sourcePath: "/data/catalogue/cleaning-agents.md",
      text: "Cleaning agents: VC-118-02 for degreasing, VC-240-07 for descaling.",
      embedding: oneHot(200),
    });
    const first = await seedChunk({
      sourcePath: "/data/datasheets/degreaser.md",
      text: "VC-118-02: alkaline degreaser, pH 12.",
      embedding: oneHot(201),
    });
    const second = await seedChunk({
      sourcePath: "/data/datasheets/descaler.md",
      text: "VC-240-07: acidic descaler, pH 2.",
      embedding: oneHot(202),
    });
    const sibling = await seedChunk({
      sourcePath: "/data/datasheets/degreaser-concentrate.md",
      text: siblingText,
      embedding: oneHot(203),
    });
    const shifts: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/shifts/log-${i}.md`,
        text: `Shift 02 handover notes, line ${i}.`,
        embedding: oneHot(300 + i),
      });
      shifts.push(chunkId);
    }
    return { first: first.chunkId, second: second.chunkId, sibling: sibling.chunkId, shifts };
  }

  const PART_NUMBER_QUESTION = "difference between VC-118-02 and VC-240-07";

  it("keeps both data sheets when a question compares two part numbers the tokenizer splits into several numbers", async () => {
    const seeded = await seedPartNumbers();

    const { deps } = fakeDeps();
    // To the tokenizer each part number is three terms ("vc", "-118", "-02").
    // Counted one by one, the sheet for VC-240-07 named two codes and lost
    // the cutoff of its own, while the sheet for VC-118-05 named "-118" just
    // as the sheet for VC-118-02 did and was kept beside it.
    const ids = (
      await retrieve(ORG_ID, ["/data"], PART_NUMBER_QUESTION, deps, { candidateK: 10, k: 20 })
    ).map((r) => r.chunkId);

    expect(ids).toContain(seeded.first);
    expect(ids).toContain(seeded.second);
    expect(ids).not.toContain(seeded.sibling);
    // "02" alone weighs too little to bring a chunk in; this guards that.
    for (const shift of seeded.shifts) expect(ids).not.toContain(shift);
  });

  it("doesn't let a sibling part number stand in when the last part of the one asked about is too common to search for", async () => {
    const seeded = await seedPartNumbers();

    const { deps } = fakeDeps();
    // Five chunks hold "02", which a threshold of five makes too common to
    // search for, as dates and revisions do in a large knowledge base. The
    // sheet for VC-118-05 holds every other part of VC-118-02.
    const ids = (
      await retrieve(ORG_ID, ["/data"], PART_NUMBER_QUESTION, deps, {
        candidateK: 10,
        k: 20,
        commonTermDf: 5,
      })
    ).map((r) => r.chunkId);

    expect(ids).toContain(seeded.first);
    expect(ids).toContain(seeded.second);
    expect(ids).not.toContain(seeded.sibling);
  });

  it("doesn't count a sibling sheet as naming a part number when it holds the parts apart", async () => {
    // "VC-118-05 … Rev. 02" holds "vc", "118" and "02", in other places.
    const seeded = await seedPartNumbers("VC-118-05: degreaser concentrate, Rev. 02.");

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(ORG_ID, ["/data"], PART_NUMBER_QUESTION, deps, { candidateK: 10, k: 20 })
    ).map((r) => r.chunkId);

    expect(ids).toContain(seeded.first);
    expect(ids).toContain(seeded.second);
    expect(ids).not.toContain(seeded.sibling);
  });

  it("keeps both data sheets for two material numbers written into German compounds", async () => {
    await seedVectorNeighbours(10);
    await seedChunk({
      sourcePath: "/data/katalog/rohre.md",
      text: "Lagerware: 1.4404-Rohr und 1.4571-Rohr in allen Nennweiten.",
      embedding: oneHot(200),
    });
    const first = await seedChunk({
      sourcePath: "/data/datenblaetter/stahl-a.md",
      text: "1.4404: kohlenstoffarmer Molybdänstahl.",
      embedding: oneHot(201),
    });
    const second = await seedChunk({
      sourcePath: "/data/datenblaetter/stahl-b.md",
      text: "1.4571: titanstabilisierter Molybdänstahl.",
      embedding: oneHot(202),
    });

    const { deps } = fakeDeps();
    // "1.4404-Rohr" is "1.4404" and "rohr" to the tokenizer. A data sheet
    // names the steel without saying "Rohr".
    const ids = (
      await retrieve(
        ORG_ID,
        ["/data"],
        "Worin unterscheiden sich 1.4404-Rohr und 1.4571-Rohr?",
        deps,
        { candidateK: 10, k: 20 }
      )
    ).map((r) => r.chunkId);

    expect(ids).toContain(first.chunkId);
    expect(ids).toContain(second.chunkId);
  });

  /** A catalogue naming two codes, a data sheet for each, and `others`. */
  async function seedTwoCodes(catalogue: string, sheets: [string, string], others: string[] = []) {
    await seedVectorNeighbours(10);
    await seedChunk({
      sourcePath: "/data/catalogue/index.md",
      text: catalogue,
      embedding: oneHot(200),
    });
    const ids: string[] = [];
    for (const [i, text] of [...sheets, ...others].entries()) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/sheets/sheet-${i}.md`,
        text,
        embedding: oneHot(201 + i),
      });
      ids.push(chunkId);
    }
    return { first: ids[0], second: ids[1], others: ids.slice(2) };
  }

  it("keeps the short letters in front of a code's number, so a sibling with the same number doesn't stand in", async () => {
    // "70" is a hardness, in five chunks, which a threshold of five makes too
    // common to search for. NBR-70 is "nbr" and "-70" to the tokenizer. The
    // sheet for EPDM-70 holds both, apart, and weighs as much as the sheet for
    // NBR-70; only naming the code side by side tells them apart.
    const seeded = await seedTwoCodes(
      "Seals: NBR-70 for oil, FKM-75 for fuel.",
      ["NBR-70: nitrile seal.", "FKM-75: fluorocarbon seal."],
      [
        "EPDM-70: ethylene propylene seal, no substitute for NBR.",
        "Shore hardness 70, batch 1.",
        "Shore hardness 70, batch 2.",
        "Shore hardness 70, batch 3.",
      ]
    );

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(ORG_ID, ["/data"], "difference between NBR-70 and FKM-75", deps, {
        candidateK: 10,
        k: 20,
        commonTermDf: 5,
      })
    ).map((r) => r.chunkId);

    expect(ids).toContain(seeded.first);
    expect(ids).toContain(seeded.second);
    expect(ids).not.toContain(seeded.others[0]);
  });

  it("keeps both data sheets for two material numbers with a common word joined in front", async () => {
    // "Edelstahl" is in more chunks than the material numbers, so they find
    // the data sheets alone; neither sheet says "Edelstahl-1.4404".
    const seeded = await seedTwoCodes(
      "Lagerware: Edelstahl 1.4404 und Edelstahl 1.4571.",
      [
        "1.4404: kohlenstoffarmer Molybdänstahl.",
        "Werkstoff 1.4571 (Edelstahl): titanstabilisiert.",
      ],
      Array.from({ length: 6 }, (_, i) => `Edelstahl reinigen, Hinweis ${i + 1}.`)
    );

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(
        ORG_ID,
        ["/data"],
        "Worin unterscheiden sich Edelstahl-1.4404 und Edelstahl-1.4571?",
        deps,
        { candidateK: 10, k: 20 }
      )
    ).map((r) => r.chunkId);

    expect(ids).toContain(seeded.first);
    expect(ids).toContain(seeded.second);
  });

  it("keeps both data sheets for two codes with letters and digits written into German compounds", async () => {
    // "PX250-Rohr" is "px250-rohr", "px250" and "rohr" to the tokenizer; the
    // data sheet holds only "px250".
    const seeded = await seedTwoCodes("Lagerware: PX250-Rohr und PX300-Rohr.", [
      "PX250: Rohr aus Polyamid.",
      "PX300: Rohr aus Polyethylen.",
    ]);

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(
        ORG_ID,
        ["/data"],
        "Worin unterscheiden sich PX250-Rohr und PX300-Rohr?",
        deps,
        { candidateK: 10, k: 20 }
      )
    ).map((r) => r.chunkId);

    expect(ids).toContain(seeded.first);
    expect(ids).toContain(seeded.second);
  });

  it("doesn't let a sibling that holds a repeated part of a code once stand in for it", async () => {
    const seeded = await seedTwoCodes(
      "Cleaning agents: VC-118-118 for degreasing, VC-240-07 for descaling.",
      ["VC-118-118: alkaline degreaser.", "VC-240-07: acidic descaler."],
      ["VC-118-05: degreaser concentrate."]
    );

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(ORG_ID, ["/data"], "difference between VC-118-118 and VC-240-07", deps, {
        candidateK: 10,
        k: 20,
      })
    ).map((r) => r.chunkId);

    expect(ids).toContain(seeded.first);
    expect(ids).toContain(seeded.second);
    expect(ids).not.toContain(seeded.others[0]);
  });

  it("keeps both data sheets for two codes written with a hyphen and a dot, and leaves out a year", async () => {
    await seedVectorNeighbours(10);
    await seedChunk({
      sourcePath: "/data/catalogue/documents.md",
      text: "Documents we issue: EN 10204-3.1 for pressure parts, EN 10204-2.2 for the rest.",
      embedding: oneHot(200),
    });
    const first = await seedChunk({
      sourcePath: "/data/quality/inspection.md",
      text: "EN 10204-3.1: inspection by our quality department, independent of production.",
      embedding: oneHot(201),
    });
    const second = await seedChunk({
      sourcePath: "/data/quality/test-report.md",
      text: "EN 10204-2.2: test report by production, non-specific inspection.",
      embedding: oneHot(202),
    });
    const audits: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/audits/report-${i}.md`,
        text: `Audit ${i}: findings of 2024.`,
        embedding: oneHot(300 + i),
      });
      audits.push(chunkId);
    }

    const { deps } = fakeDeps();
    // "10204-3.1" is "10204" and "-3.1" to the tokenizer. The standard's
    // number is nearly as rare as the type, so counted on its own it was a
    // code too, and each sheet named two.
    const ids = (
      await retrieve(
        ORG_ID,
        ["/data"],
        "difference between 10204-3.1 and 10204-2.2 in the 2024 audit",
        deps,
        { candidateK: 10, k: 20 }
      )
    ).map((r) => r.chunkId);

    expect(ids).toContain(first.chunkId);
    expect(ids).toContain(second.chunkId);
    for (const audit of audits) expect(ids).not.toContain(audit);
  });

  it("keeps both data sheets for two dotted material numbers, which the tokenizer keeps whole, and leaves out a year", async () => {
    await seedVectorNeighbours(10);
    await seedChunk({
      sourcePath: "/data/catalogue/steels.md",
      text: "Stainless grades we stock: 1.4404 for chloride media, 1.4571 for welded parts.",
      embedding: oneHot(200),
    });
    const first = await seedChunk({
      sourcePath: "/data/datasheets/steel-a.md",
      text: "1.4404: low-carbon molybdenum grade.",
      embedding: oneHot(201),
    });
    const second = await seedChunk({
      sourcePath: "/data/datasheets/steel-b.md",
      text: "1.4571: titanium-stabilised molybdenum grade.",
      embedding: oneHot(202),
    });
    const audits: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { chunkId } = await seedChunk({
        sourcePath: `/data/audits/report-${i}.md`,
        text: `Audit ${i}: findings of 2024.`,
        embedding: oneHot(300 + i),
      });
      audits.push(chunkId);
    }

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(
        ORG_ID,
        ["/data"],
        "difference between 1.4404 and 1.4571 in the 2024 audit",
        deps,
        { candidateK: 10, k: 20 }
      )
    ).map((r) => r.chunkId);

    expect(ids).toContain(first.chunkId);
    expect(ids).toContain(second.chunkId);
    for (const audit of audits) expect(ids).not.toContain(audit);
  });

  it("lets the chunk nearest the question into the lexical arm when a whole folder matches equally", async () => {
    // Every chunk of CODE-1/big.md matches "CODE-1" through its path alone, so
    // all twelve tie in the lexical arm and only candidateK of them get in.
    // The nearest one must be among them: chosen by chunk id instead, the
    // target (largest id) stays out and every sibling in both arms beats it.
    const siblings = Array.from({ length: 11 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      text: `Page ${i} of the assembly manual.`,
      embedding: blend(0, 0.9, 10 + i, 0.1),
    }));
    const target = {
      id: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      text: "Torque values for the mounting bolts.",
      embedding: oneHot(0),
    };
    await seedDoc("/data/CODE-1/big.md", [...siblings, target]);

    const { deps } = fakeDeps();
    const results = await retrieve(ORG_ID, ["/data"], "CODE-1", deps, { candidateK: 5 });

    expect(results[0].chunkId).toBe(target.id);
  });

  it("finds a file named word for word in the question, though its text never names the code", async () => {
    await seedVectorNeighbours(2);
    // Ids chosen so a tie between the two would put the wrong sheet first.
    const sds = await seedChunk({
      chunkId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      sourcePath: "/data/suppliers/vela-chem/VC-118_SDS.md",
      text: "Flash point 62 °C, closed cup.",
      embedding: oneHot(200),
    });
    const otherSds = await seedChunk({
      chunkId: "00000000-0000-4000-8000-000000000000",
      sourcePath: "/data/suppliers/orrin/OR-560_SDS.md",
      text: "Flash point 75 °C, closed cup.",
      embedding: oneHot(201),
    });

    const { deps } = fakeDeps();
    // The tokenizer reads "VC-118_SDS.md" as one file-name token, which no
    // path holds: the index splits paths into vc, -118, sds, md.
    const ids = (
      await retrieve(ORG_ID, ["/data"], "VC-118_SDS.md flash point", deps, { candidateK: 2 })
    ).map((r) => r.chunkId);

    expect(ids).toContain(sds.chunkId);
    expect(ids.indexOf(sds.chunkId)).toBeLessThan(
      ids.includes(otherSds.chunkId) ? ids.indexOf(otherSds.chunkId) : Infinity
    );
  });

  it("keeps a dotted code in a folder name whole: a material number, a certificate type", async () => {
    await seedVectorNeighbours(2);
    const millCert = await seedChunk({
      sourcePath: "/data/certs/1.4404/mill-certificate.md",
      text: "Chemical composition and tensile test results for heat 5521.",
      embedding: oneHot(200),
    });
    const inspection = await seedChunk({
      sourcePath: "/data/certs/EN10204-3.1/heat-5521.md",
      text: "Signed by the authorised inspection representative of the works.",
      embedding: oneHot(201),
    });

    const { deps } = fakeDeps();
    const byMaterial = await retrieve(ORG_ID, ["/data"], "Which documents cover 1.4404?", deps, {
      candidateK: 2,
    });
    // The tokenizer reads "EN10204-3.1" as "en10204" and "-3.1": the type
    // keeps the hyphen as a sign, the way a part number does.
    const byType = await retrieve(ORG_ID, ["/data"], "Do we have a type 3.1 document?", deps, {
      candidateK: 2,
    });

    expect(byMaterial.map((r) => r.chunkId)).toContain(millCert.chunkId);
    expect(byType.map((r) => r.chunkId)).toContain(inspection.chunkId);
  });

  it("finds a short question made only of common words by the chunk that holds all of them", async () => {
    await seedVectorNeighbours(2);
    // With the bar for "too common to weigh" set at 3 chunks, both words are
    // common here, the way "vacation" and "policy" are in a corpus of
    // thousands of chunks.
    const halfMatches: string[] = [];
    for (let i = 0; i < 3; i++) {
      for (const [word, axis] of [
        ["Alpha", 300],
        ["Beta", 310],
      ] as const) {
        const { chunkId } = await seedChunk({
          sourcePath: `/data/${word.toLowerCase()}-${i}.md`,
          text: `${word} note ${i}.`,
          embedding: oneHot(axis + i),
        });
        halfMatches.push(chunkId);
      }
    }
    const both = await seedChunk({
      sourcePath: "/data/handbook.md",
      text: "Alpha and beta, side by side.",
      embedding: oneHot(200),
    });

    const { deps } = fakeDeps();
    const ids = (
      await retrieve(ORG_ID, ["/data"], "alpha beta", deps, {
        candidateK: 2,
        k: 8,
        commonTermDf: 3,
      })
    ).map((r) => r.chunkId);

    expect(ids).toContain(both.chunkId);
    // All of them, not any: a chunk with one common word is no lexical hit.
    for (const half of halfMatches) expect(ids).not.toContain(half);
  });

  it("still searches by the code when a question comes pasted with a whole email around it", async () => {
    await seedVectorNeighbours(2);
    const sds = await seedChunk({
      sourcePath: "/data/suppliers/vela-chem/sds.md",
      text: "Velaclean VC118: flash point 62 °C.",
      embedding: oneHot(200),
    });

    // More distinct words than the arm looks up, each longer than the code.
    const letter = (n: number) => String.fromCharCode(97 + (n % 26));
    const email = Array.from(
      { length: 100 },
      (_, i) => `correspondence${letter(i)}${letter(i / 26)}`
    ).join(" ");
    const { deps } = fakeDeps();
    const results = await retrieve(
      ORG_ID,
      ["/data"],
      `${email} What is the flash point of VC118?`,
      deps,
      {
        candidateK: 2,
      }
    );

    expect(results.map((r) => r.chunkId)).toContain(sds.chunkId);
  });

  it("matches a code written without its hyphen to the hyphenated code in the text", async () => {
    await seedVectorNeighbours(2);
    const datasheet = await seedChunk({
      sourcePath: "/data/suppliers/kestrel-seals/datasheet.md",
      // The tokenizer reads "KS-4410-C" as "ks", "-4410", "c": the number
      // keeps the hyphen as a sign. No other word of the question is here.
      text: "KS-4410-C: FKM compound, rated from -20 °C to 200 °C.",
      embedding: oneHot(200),
    });

    const { deps } = fakeDeps();
    const results = await retrieve(ORG_ID, ["/data"], "temperature range of seal 4410", deps, {
      candidateK: 2,
    });

    expect(results.map((r) => r.chunkId)).toContain(datasheet.chunkId);
  });

  it("breaks a tie in the fused score by the vector ranking, not by a random chunk id", async () => {
    // Each chunk is rank 1 in exactly one arm, so both fuse to 1/(rrfK+1).
    // The ids are chosen so the old id tiebreak would put the lexical hit first.
    const semantic = await seedChunk({
      chunkId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
      sourcePath: "/data/semantic.md",
      text: "Unrelated wording entirely.",
      embedding: oneHot(0),
    });
    const lexical = await seedChunk({
      chunkId: "00000000-0000-4000-8000-000000000000",
      sourcePath: "/data/lexical.md",
      text: "Heat number H-77812 inspection certificate.",
      embedding: oneHot(200),
    });

    const { deps } = fakeDeps();
    const results = await retrieve(ORG_ID, ["/data"], "H-77812", deps, { candidateK: 1 });

    expect(results.map((r) => r.chunkId)).toEqual([semantic.chunkId, lexical.chunkId]);
    expect(results[0].score).toBe(results[1].score);
  });

  it("keeps the lexical arm inside the agent's folders", async () => {
    await seedVectorNeighbours(2);
    const hidden = await seedChunk({
      sourcePath: "/hr/salaries/H-77812.md",
      text: "Heat number H-77812 inspection certificate.",
      embedding: oneHot(200),
    });

    const { deps } = fakeDeps();
    const results = await retrieve(ORG_ID, ["/data"], "H-77812", deps, { candidateK: 2 });

    expect(results.map((r) => r.chunkId)).not.toContain(hidden.chunkId);
  });

  it("reaches file names and folders through their index, not by reading every chunk", async () => {
    // The path search is an expression index; the planner uses it only for
    // the identical expression. A drift between the query and the migration
    // would still return correct results, just by scanning the whole table.
    const plan = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      return tx.execute<{ "QUERY PLAN": string }>(
        sql`EXPLAIN SELECT 1 FROM kb_chunks c WHERE ${CHUNK_PATH_TSVECTOR} @@ 'ks'::tsquery`
      );
    });

    expect(plan.map((r) => r["QUERY PLAN"]).join("\n")).toContain("idx_kb_chunks_path_tsv");
  });
});

describe("hasSearchableContent", () => {
  it("is false for an agent with no granted paths, without touching the index", async () => {
    await seedChunk({ sourcePath: "/data/a.pdf", text: "Anything.", embedding: oneHot(0) });
    expect(await hasSearchableContent(ORG_ID, [])).toBe(false);
  });

  it("is false while nothing is indexed under the granted paths", async () => {
    await seedChunk({ sourcePath: "/data/other/a.pdf", text: "Elsewhere.", embedding: oneHot(0) });
    expect(await hasSearchableContent(ORG_ID, ["/data/hr"])).toBe(false);
  });

  it("is false for another organization's index", async () => {
    await seedChunk({ sourcePath: "/data/hr/a.pdf", text: "Ours.", embedding: oneHot(0) });
    expect(await hasSearchableContent("some-other-org", ["/data/hr"])).toBe(false);
  });

  it("is true once a granted path holds an indexed chunk", async () => {
    await seedChunk({ sourcePath: "/data/hr/a.pdf", text: "Ours.", embedding: oneHot(0) });
    expect(await hasSearchableContent(ORG_ID, ["/data/hr"])).toBe(true);
  });

  it("is false while the only indexed chunks were read from a superseded Office artifact", async () => {
    // Search excludes those rows until the upgrade converts the file again, so
    // counting them would send the model off on searches that cannot succeed.
    await seedChunk({
      sourcePath: "/data/hr/deck.pptx",
      text: "Stale conversion.",
      embedding: oneHot(0),
      artifactFormatVersion: OFFICE_ARTIFACT_FORMAT_VERSION - 1,
    });
    expect(await hasSearchableContent(ORG_ID, ["/data/hr"])).toBe(false);
  });

  it("is true when only archived documents are indexed: the archive retry can still find them", async () => {
    await seedChunk({
      sourcePath: "/data/hr/OLD/a.pdf",
      text: "Old.",
      embedding: oneHot(0),
      status: "archived",
    });
    expect(await hasSearchableContent(ORG_ID, ["/data/hr"])).toBe(true);
  });
});
