/**
 * The `knowledge.reindex` audit entry builder — specifically the shape of what
 * lands on the HMAC-signed row, which is immutable once written.
 */
import { describe, expect, expectTypeOf, it } from "vitest";

import type { AuditLogEntry } from "@/lib/audit";
import type { IngestResult } from "@/lib/knowledge/types";
import {
  KB_INDEX_WORKER_ACTOR,
  reindexAuditEntry,
  reindexDetail,
} from "@/lib/knowledge/reindex-audit";

/** The `knowledge.reindex` detail as `audit.ts` declares it — where every reader looks it up. */
type ReindexDetail = Extract<AuditLogEntry, { eventType: "knowledge.reindex" }>["detail"];

const agent = { id: "agent-1", name: "Smithers" };

const counts: IngestResult = {
  indexed: 3,
  skipped: 5,
  removed: 1,
  unsearchable: 2,
  failed: 1,
  archived: 4,
};

describe("the ocr detail", () => {
  it("carries the four documented fields and nothing else", () => {
    // The worker hands over its whole tally, which also carries the token
    // counters the usage row records. The audit docs enumerate exactly
    // `ocr.{model, documents, pages, skippedPages}`, and the builder's own
    // rule (see the `counts` comment) is to copy field by field rather than
    // spread — a spread puts whatever the caller's type grows into onto a row
    // that can never be rewritten.
    const workerTally = {
      model: "anthropic/claude-haiku-4-5-20251001",
      documents: 2,
      pages: 7,
      skippedPages: 1,
      inputTokens: 900,
      outputTokens: 40,
    };

    const entry = reindexAuditEntry({
      actorType: "system",
      actorId: KB_INDEX_WORKER_ACTOR,
      agent,
      outcome: "success",
      pathCount: 1,
      jobId: "job-1",
      trigger: "manual",
      ocr: workerTally,
    });

    expect((entry.detail as Record<string, unknown>).ocr).toEqual({
      model: "anthropic/claude-haiku-4-5-20251001",
      documents: 2,
      pages: 7,
      skippedPages: 1,
    });
  });

  it("is absent when the run sent nothing", () => {
    // Absent, not zeroed: a missing field reads as "nothing was sent", and a
    // zero row would claim we looked on runs that never resolved a model.
    const entry = reindexAuditEntry({
      actorType: "system",
      actorId: KB_INDEX_WORKER_ACTOR,
      agent,
      outcome: "success",
      pathCount: 1,
      jobId: "job-1",
      trigger: "manual",
    });

    expect(entry.detail).not.toHaveProperty("ocr");
  });
});

describe("the trigger", () => {
  // A run nobody asked for is still a run on the record. Whether an admin
  // clicked or the nightly schedule fired is the first question anyone reading
  // the trail asks, and `actorId` only answers it by spelling convention.
  it("says an admin's request was manual", () => {
    const entry = reindexAuditEntry({
      actorType: "user",
      actorId: "admin-1",
      agent,
      outcome: "success",
      pathCount: 1,
      jobId: "job-1",
      trigger: "manual",
    });

    expect(entry.detail).toMatchObject({ trigger: "manual" });
    expect(entry.detail).not.toHaveProperty("sweepId");
  });

  // One night is one sweep across every knowledge-base agent. The sweepId
  // correlates its rows from a single drill-down query, the same contract
  // every batched maintenance operation keeps (AGENTS.md).
  it("ties a scheduled run to the sweep it belongs to", () => {
    const entry = reindexAuditEntry({
      actorType: "system",
      actorId: KB_INDEX_WORKER_ACTOR,
      agent,
      outcome: "success",
      pathCount: 1,
      jobId: "job-1",
      trigger: "scheduled",
      sweepId: "sweep-1",
    });

    expect(entry.detail).toMatchObject({ trigger: "scheduled", sweepId: "sweep-1" });
  });
});

describe("refusedFiles", () => {
  const base = {
    actorType: "system" as const,
    actorId: KB_INDEX_WORKER_ACTOR,
    agent,
    outcome: "success" as const,
    pathCount: 1,
    jobId: "job-1",
    trigger: "manual" as const,
  };

  it("records how many files were refused as swapped links, as a bare count", () => {
    const entry = reindexAuditEntry({ ...base, refusedFiles: 2 });
    expect((entry.detail as Record<string, unknown>).refusedFiles).toBe(2);
  });

  it("is absent when nothing was refused", () => {
    expect(reindexAuditEntry(base).detail).not.toHaveProperty("refusedFiles");
  });

  it("is declared on the audit type the row is read against", () => {
    expectTypeOf<ReindexDetail["refusedFiles"]>().toEqualTypeOf<number | undefined>();
  });
});

describe("the detail's keys", () => {
  it("must all be declared on the audit type, even when written through a spread", () => {
    // The builder writes its optional fields as conditional spreads, and a
    // spread escapes TypeScript's excess-property check: `refusedFiles` once
    // reached the signed row without `audit.ts` declaring it. Building the
    // detail through `reindexDetail` makes an undeclared key a compile error.
    expectTypeOf(reindexDetail({ agent, pathCount: 1 })).toEqualTypeOf<ReindexDetail>();
    const undeclared = { agent, pathCount: 1, ...(agent ? { refusedPaths: ["/data/x"] } : {}) };
    // @ts-expect-error -- `refusedPaths` is not declared on the knowledge.reindex detail.
    reindexDetail(undeclared);
  });
});

describe("the unsupported count (#1267)", () => {
  const base = {
    actorType: "system" as const,
    actorId: KB_INDEX_WORKER_ACTOR,
    agent,
    outcome: "success" as const,
    pathCount: 1,
    jobId: "job-1",
    trigger: "manual" as const,
  };
  const counts = { indexed: 3, skipped: 0, removed: 0, unsearchable: 0, failed: 0, archived: 0 };

  // A count, never the list: a real share holds 100k such files, and their
  // paths are exactly what this signed row must not carry.
  it("carries how many files the run could not read, as a number", () => {
    const entry = reindexAuditEntry({ ...base, counts: { ...counts, unsupported: 12 } });

    expect((entry.detail as Record<string, unknown>).unsupported).toBe(12);
  });

  // A run that never got to discovery did not look; a zero would say it did.
  it("is absent when the run's counts never had one", () => {
    const entry = reindexAuditEntry({ ...base, counts });

    expect(entry.detail).not.toHaveProperty("unsupported");
    expect(entry.detail).not.toHaveProperty("ignored");
  });

  // #1410: files that are not documents are counted apart, and the row says
  // so — a count, like `unsupported`, never the list.
  it("carries how many non-document files the run ignored, as a number", () => {
    const entry = reindexAuditEntry({
      ...base,
      counts: { ...counts, unsupported: 2, ignored: 400 },
    });

    expect(entry.detail).toMatchObject({ unsupported: 2, ignored: 400 });
  });
});

describe("KB_INDEX_WORKER_ACTOR", () => {
  it("is a stable, human-readable system actor id", () => {
    expect(KB_INDEX_WORKER_ACTOR).toBe("kb-index-worker");
  });
});

describe("reindexAuditEntry", () => {
  it("builds a request row for a synchronous no-op (nothing granted)", () => {
    const entry = reindexAuditEntry({
      actorType: "user",
      actorId: "user-1",
      agent,
      outcome: "success",
      pathCount: 0,
      trigger: "manual",
    });

    expect(entry).toEqual({
      actorType: "user",
      actorId: "user-1",
      eventType: "knowledge.reindex",
      resource: "agent:agent-1",
      outcome: "success",
      detail: {
        agent,
        pathCount: 0,
        trigger: "manual",
      },
    });
  });

  it("omits jobId, counts, and reason entirely rather than writing them as undefined", () => {
    const entry = reindexAuditEntry({
      actorType: "user",
      actorId: "user-1",
      agent,
      outcome: "success",
      pathCount: 0,
      trigger: "manual",
    });

    expect(Object.keys(entry.detail as object)).toEqual(["agent", "pathCount", "trigger"]);
  });

  it("builds a request-rejection row with a reason but no jobId or counts (rejected before enqueue)", () => {
    const entry = reindexAuditEntry({
      actorType: "user",
      actorId: "user-1",
      agent,
      outcome: "failure",
      pathCount: 12,
      trigger: "manual",
      reason: "embedding_model_missing",
    });

    expect(entry.outcome).toBe("failure");
    expect(entry.detail).toEqual({
      agent,
      pathCount: 12,
      trigger: "manual",
      reason: "embedding_model_missing",
    });
  });

  it("builds a request-rejection row with a jobId when blocked by an already-running job", () => {
    const entry = reindexAuditEntry({
      actorType: "user",
      actorId: "user-1",
      agent,
      outcome: "failure",
      pathCount: 12,
      trigger: "manual",
      jobId: "job-1",
      reason: "index_job_already_running",
    });

    expect(entry.detail).toEqual({
      agent,
      pathCount: 12,
      trigger: "manual",
      jobId: "job-1",
      reason: "index_job_already_running",
    });
  });

  it("builds a successful request-acceptance row with a jobId and no counts (nothing has run yet)", () => {
    const entry = reindexAuditEntry({
      actorType: "user",
      actorId: "user-1",
      agent,
      outcome: "success",
      pathCount: 12,
      trigger: "manual",
      jobId: "job-1",
    });

    expect(entry.detail).toEqual({
      agent,
      pathCount: 12,
      trigger: "manual",
      jobId: "job-1",
    });
  });

  it("builds a worker outcome row with counts copied field by field, signed by the system actor", () => {
    const entry = reindexAuditEntry({
      actorType: "system",
      actorId: KB_INDEX_WORKER_ACTOR,
      agent,
      outcome: "success",
      pathCount: 16,
      trigger: "manual",
      jobId: "job-1",
      counts,
    });

    expect(entry).toEqual({
      actorType: "system",
      actorId: "kb-index-worker",
      eventType: "knowledge.reindex",
      resource: "agent:agent-1",
      outcome: "success",
      detail: {
        agent,
        pathCount: 16,
        trigger: "manual",
        jobId: "job-1",
        indexed: 3,
        skipped: 5,
        removed: 1,
        unsearchable: 2,
        failed: 1,
        archived: 4,
      },
    });
  });

  it("builds a worker failure outcome row with both counts and a scrubbed reason", () => {
    const entry = reindexAuditEntry({
      actorType: "system",
      actorId: KB_INDEX_WORKER_ACTOR,
      agent,
      outcome: "failure",
      pathCount: 16,
      trigger: "manual",
      jobId: "job-1",
      counts,
      reason: "embed_failed",
    });

    expect(entry.detail).toEqual({
      agent,
      pathCount: 16,
      trigger: "manual",
      jobId: "job-1",
      indexed: 3,
      skipped: 5,
      removed: 1,
      unsearchable: 2,
      failed: 1,
      archived: 4,
      reason: "embed_failed",
    });
  });

  it("never writes filesystem paths into detail, even when the input carries them", () => {
    // The builder copies counts field by field. A caller's tally that grows a
    // path-bearing field (a list of failed files, say) must not reach the
    // signed row — a spread of the input would put it there.
    const countsWithPaths = { ...counts, failedPaths: ["/data/x.pdf"] };

    const entry = reindexAuditEntry({
      actorType: "system",
      actorId: KB_INDEX_WORKER_ACTOR,
      agent,
      outcome: "failure",
      pathCount: 16,
      trigger: "manual",
      jobId: "job-1",
      counts: countsWithPaths,
      reason: "embed_failed",
    });

    expect(entry.detail).not.toHaveProperty("failedPaths");
    expect(JSON.stringify(entry.detail)).not.toMatch(/\.pdf|\/data\//);
  });
});
