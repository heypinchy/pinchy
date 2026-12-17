/**
 * The worker's OCR wiring (#941): the tally the extractor feeds, the usage row
 * the run leaves behind, and the audit detail's exact shape — asserted at the
 * wire, against a real Postgres.
 *
 * The sibling suite (`kb-index-worker.integration.test.ts`) injects `opts.deps`
 * and therefore never enters `resolveIngestDeps`, which is where all of the OCR
 * plumbing lives. This file takes the other route: no injected deps, and the
 * collaborators `resolveIngestDeps` imports are module-mocked instead. Each
 * seam keeps its own owner — the scan DECISION is `pdf-ocr.test.ts`, the model
 * RESOLUTION is `kb-ocr.test.ts`; what is asserted here is only what the
 * worker itself adds on top of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { makeKbSourceRoot } from "@/test-helpers/kb-source-root";
import { and, eq, like } from "drizzle-orm";

import { db } from "@/db";
import { agents, auditLog, kbIndexJobs, usageRecords } from "@/db/schema";
import { enqueueIndexJob } from "@/lib/knowledge/index-jobs";
import { setSetting } from "@/lib/settings";
import { runNextIndexJob, _resetKbIndexWorkerForTest } from "@/server/kb-index-worker";

vi.mock("@/lib/knowledge/kb-embedder", () => ({
  kbEmbedderAvailable: () => true,
  kbEmbeddingConfig: () => ({}),
}));
vi.mock("@/lib/knowledge/embeddings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/knowledge/embeddings")>()),
  embedTexts: vi.fn(async (texts: string[]) => texts.map(() => Array(768).fill(0.01))),
}));
vi.mock("@/lib/knowledge/kb-ocr", () => ({ resolveKbOcr: vi.fn() }));
// The price table chat uses (OpenClaw's model config). Each case below sets
// what the table says about the OCR model; the default is "unknown".
vi.mock("@/lib/usage", () => ({ getModelPricing: vi.fn(async () => null) }));
vi.mock("@/server/openclaw-client", () => ({ getOpenClawClient: vi.fn(() => ({})) }));
// The production deps stage their source copies on the artifact volume, which
// exists only in the container. Here it is a directory of the test's own.
const artifactVolume = vi.hoisted(() => ({ staging: "" }));
vi.mock("@/lib/knowledge/office-artifacts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/knowledge/office-artifacts")>()),
  stagingDirOf: () => artifactVolume.staging,
}));
vi.mock("@/lib/knowledge/pdf-extract", () => ({ extractPdfPages: vi.fn() }));
// The spreadsheet reader the worker wires in: the isolated one, whose child
// process is what keeps a heavy workbook from OOM-killing the web container.
// Its own behaviour is xlsx-isolated.test.ts.
vi.mock("@/lib/knowledge/xlsx-isolated", () => ({
  extractXlsxIsolated: vi.fn(async () => ({
    chunks: [{ text: "Sheet: S\nName: Alice", sheet: "S", startRow: 2, endRow: 2 }],
    sheets: ["S"],
    hiddenSheets: [],
    hiddenRows: 0,
  })),
}));
// Only reached by the case that runs the REAL resolveKbOcr: a vision model is
// available, so the operator's switch is the only thing that can stop OCR.
vi.mock("@/lib/openclaw-config/default-media-models", () => ({
  resolveDefaultVisionModelChain: vi.fn(async () => ["anthropic/claude-haiku-4-5-20251001"]),
}));

const { resolveKbOcr } = await import("@/lib/knowledge/kb-ocr");
const { extractPdfPages } = await import("@/lib/knowledge/pdf-extract");
const { getModelPricing } = await import("@/lib/usage");
const mockGetModelPricing = vi.mocked(getModelPricing);
const mockResolveKbOcr = vi.mocked(resolveKbOcr);
const mockExtractPdfPages = vi.mocked(extractPdfPages);
const { extractXlsxIsolated } = await import("@/lib/knowledge/xlsx-isolated");

const ORG_ID = "org-kb-worker-ocr-test";
const OCR_MODEL = "anthropic/claude-haiku-4-5-20251001";

let tmpRoot: string;

beforeEach(async () => {
  tmpRoot = makeKbSourceRoot("pinchy-kb-worker-ocr-test-");
  artifactVolume.staging = join(tmpRoot, ".kb-artifacts", "staging");
  await db.delete(kbIndexJobs);
  await db.delete(usageRecords).where(like(usageRecords.sessionKey, "kb-index:%"));
  _resetKbIndexWorkerForTest();
  vi.clearAllMocks();

  // The extractor is mocked at the module seam, but it still honours the OCR
  // contract the real one implements: run the injected vision call on the one
  // scanned page and report the document. `skipped: 2` stands in for a cap
  // that left pages behind — the count that must reach the audit row.
  mockExtractPdfPages.mockImplementation(async (_absPath, opts) => {
    const ocr = opts?.ocr;
    if (!ocr) return [{ page: 1, text: "" }];
    const text = (await ocr.ocrPage(Buffer.from("png-bytes"))) ?? "";
    ocr.onDocumentOcr?.({ rendered: 1, skipped: 2 });
    return [{ page: 1, text }];
  });
});

afterEach(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function makeAgent(name = "Smithers") {
  const [agent] = await db
    .insert(agents)
    .values({ name, model: "test-model", greetingMessage: "Hi" })
    .returning();
  return agent;
}

function seedScanPdf(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "certificate.pdf"), "fake-scan-bytes");
}

async function enqueueAndRun() {
  const agent = await makeAgent();
  const dir = join(tmpRoot, "docs");
  seedScanPdf(dir);
  const { job } = await enqueueIndexJob({
    orgId: ORG_ID,
    agentId: agent.id,
    agentName: agent.name,
    requestedBy: "admin-1",
    paths: [dir],
  });
  const ran = await runNextIndexJob();
  expect(ran).not.toBeNull();
  return { agent, job };
}

async function outcomeAuditDetail(jobId: string) {
  const rows = await db
    .select()
    .from(auditLog)
    .where(and(eq(auditLog.eventType, "knowledge.reindex"), eq(auditLog.actorType, "system")));
  const row = rows.find((r) => (r.detail as { jobId?: string }).jobId === jobId);
  expect(row).toBeDefined();
  return row!.detail as Record<string, unknown>;
}

describe("with a vision model resolved", () => {
  beforeEach(() => {
    mockResolveKbOcr.mockImplementation(async (deps) => ({
      model: OCR_MODEL,
      ocrPage: async () => {
        // The real resolveKbOcr reports usage through the deps the WORKER
        // passed in — that hand-off is exactly the wiring under test.
        deps?.onUsage?.({ inputTokens: 900, outputTokens: 40 });
        return "AFNOR VALIDATION";
      },
    }));
  });

  it("writes one usage row for the run, keyed to the job", async () => {
    // "Pinchy writes a usage record whenever an LLM call completes" is the
    // Usage Dashboard's promise; index-time OCR spends real tokens against the
    // operator's own key and must not spend them invisibly.
    const { agent, job } = await enqueueAndRun();

    const rows = await db
      .select()
      .from(usageRecords)
      .where(eq(usageRecords.sessionKey, `kb-index:${job.id}`));

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: "system",
      agentId: agent.id,
      model: OCR_MODEL,
      inputTokens: 900,
      outputTokens: 40,
    });
  });

  describe("cost of the run", () => {
    async function usageRow(jobId: string) {
      const rows = await db
        .select()
        .from(usageRecords)
        .where(eq(usageRecords.sessionKey, `kb-index:${jobId}`));
      expect(rows).toHaveLength(1);
      return rows[0];
    }

    it("prices the run from the same price table chat uses", async () => {
      mockGetModelPricing.mockResolvedValue({ input: 2, output: 10 });

      const { job } = await enqueueAndRun();

      // (900 * 2 + 40 * 10) / 1e6 — the row the dashboard and budgets sum.
      expect((await usageRow(job.id)).estimatedCostUsd).toBe("0.002200");
      expect(mockGetModelPricing).toHaveBeenCalledWith(expect.anything(), OCR_MODEL);
    });

    it("picks the price tier per page request, not for the summed run", async () => {
      // Haiku 5.5 costs five times as much once ONE prompt passes 100k tokens.
      // A run of many small pages sums to far past 100k without a single page
      // ever crossing it, so pricing the sum would overcharge by 5x.
      const tier = (input: number, output: number) => ({
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
      });
      mockGetModelPricing.mockResolvedValue({
        input: 0.1,
        output: 0.5,
        tieredPricing: [
          { ...tier(0.1, 0.5), range: [0, 100001] },
          { ...tier(0.5, 2.5), range: [100001] },
        ],
      });
      mockResolveKbOcr.mockImplementation(async (deps) => ({
        model: OCR_MODEL,
        ocrPage: async () => {
          for (let i = 0; i < 3; i++) deps?.onUsage?.({ inputTokens: 60_000, outputTokens: 1_000 });
          return "text";
        },
      }));

      const { job } = await enqueueAndRun();

      // 3 * (60_000 * 0.1 + 1_000 * 0.5) / 1e6, all in the short tier.
      expect((await usageRow(job.id)).estimatedCostUsd).toBe("0.019500");
    });

    it("prices the run with the gateway as it is when the run ends, not as it was when it began", async () => {
      // The worker starts before the gateway client exists, and a config push
      // drops the connection for a few seconds. A lookup made at the start of a
      // long run would give the whole run a null cost for a blip long gone.
      let gatewayUp = false;
      mockGetModelPricing.mockImplementation(async () => {
        if (!gatewayUp) throw new Error("gateway not connected");
        return { input: 2, output: 10 };
      });
      mockResolveKbOcr.mockImplementation(async (deps) => ({
        model: OCR_MODEL,
        ocrPage: async () => {
          deps?.onUsage?.({ inputTokens: 900, outputTokens: 40 });
          gatewayUp = true;
          return "text";
        },
      }));

      const { job } = await enqueueAndRun();

      expect((await usageRow(job.id)).estimatedCostUsd).toBe("0.002200");
    });

    it("rounds once for the run, not once per page request", async () => {
      // Three requests of 0.0000005 USD each: the run is 0.0000015, which
      // rounds to 0.000002. Rounded per request it would be 0.000003 or 0.
      mockGetModelPricing.mockResolvedValue({ input: 0.5, output: 0 });
      mockResolveKbOcr.mockImplementation(async (deps) => ({
        model: OCR_MODEL,
        ocrPage: async () => {
          for (let i = 0; i < 3; i++) deps?.onUsage?.({ inputTokens: 1, outputTokens: 0 });
          return "text";
        },
      }));

      const { job } = await enqueueAndRun();

      expect((await usageRow(job.id)).estimatedCostUsd).toBe("0.000002");
    });

    it.each([
      [
        "a price entry that makes the calculation throw",
        { input: 2, output: 10, tieredPricing: 5 },
      ],
      ["a price entry that computes to NaN", { output: 10 }],
    ])("keeps the audit row, and the tokens, with %s", async (_label, pricing) => {
      // A broken entry in the model config is data we do not control. It must
      // cost the run its price, never the audit row of a state change.
      mockGetModelPricing.mockResolvedValue(pricing as never);

      const { job } = await enqueueAndRun();

      const row = await usageRow(job.id);
      expect(row.estimatedCostUsd).toBeNull();
      expect(row.inputTokens).toBe(900);
      expect(await outcomeAuditDetail(job.id)).toBeDefined();
    });

    it("leaves the cost empty when the table has no price for the model", async () => {
      mockGetModelPricing.mockResolvedValue(null);

      const { job } = await enqueueAndRun();

      // Null, not "0.000000": a model without a price is unknown, not free.
      expect((await usageRow(job.id)).estimatedCostUsd).toBeNull();
    });

    it("leaves the cost empty, and still records the tokens, when the price lookup throws", async () => {
      mockGetModelPricing.mockRejectedValue(new Error("gateway down"));

      const { job } = await enqueueAndRun();

      const row = await usageRow(job.id);
      expect(row.estimatedCostUsd).toBeNull();
      expect(row.inputTokens).toBe(900);
    });
  });

  it("audits exactly the documented ocr fields — counts and the model, no token totals", async () => {
    const { job } = await enqueueAndRun();

    const detail = await outcomeAuditDetail(job.id);

    // toEqual, not toMatchObject: the row is HMAC-signed and immutable, and
    // the docs enumerate exactly these four fields. The tally the worker holds
    // also carries token counters (for the usage row above); those leaking in
    // here is the regression this pins out.
    expect(detail.ocr).toEqual({
      model: OCR_MODEL,
      documents: 1,
      pages: 1,
      skippedPages: 2,
    });
  });
});

describe("a scan the vision model reads as empty", () => {
  it("is sent once, and again only once a different model is resolved", async () => {
    // The ingest skips an unchanged blank scan by comparing the model that
    // read it with the one this run reads with. That second name comes from
    // the worker; were it to pass the wrong one, every ingest test would stay
    // green while production re-sent, or never re-read, every blank scan.
    let model = OCR_MODEL;
    const ocrPage = vi.fn(async () => "");
    mockResolveKbOcr.mockImplementation(async () => ({ model, ocrPage }));

    const agent = await makeAgent();
    const dir = join(tmpRoot, "docs");
    seedScanPdf(dir);
    const run = async () => {
      await enqueueIndexJob({
        orgId: ORG_ID,
        agentId: agent.id,
        agentName: agent.name,
        requestedBy: "admin-1",
        paths: [dir],
      });
      expect(await runNextIndexJob()).not.toBeNull();
    };

    await run();
    await run();
    expect(ocrPage).toHaveBeenCalledTimes(1);

    model = "openai/gpt-5.5-mini";
    await run();
    expect(ocrPage).toHaveBeenCalledTimes(2);
  });
});

describe("without a vision model", () => {
  beforeEach(() => {
    mockResolveKbOcr.mockResolvedValue(null);
  });

  it("writes no usage row and no ocr detail", async () => {
    const { job } = await enqueueAndRun();

    const rows = await db
      .select()
      .from(usageRecords)
      .where(eq(usageRecords.sessionKey, `kb-index:${job.id}`));
    expect(rows).toHaveLength(0);

    // Absent, not zeroed: a missing field reads as "nothing was sent".
    const detail = await outcomeAuditDetail(job.id);
    expect(detail).not.toHaveProperty("ocr");
  });

  it("hands the extractor a copy staged on the artifact volume, never one in os.tmpdir()", async () => {
    // A run killed mid-read never removes its copy. In the container's /tmp
    // that copy — a full plaintext document — would survive every restart on
    // the writable layer; on the volume, the next worker start clears it.
    let handed = "";
    mockExtractPdfPages.mockImplementation(async (absPath) => {
      handed = absPath;
      return [{ page: 1, text: "a certificate" }];
    });

    await enqueueAndRun();

    expect(dirname(dirname(handed))).toBe(artifactVolume.staging);
  });
});

// The nightly schedule queues ordinary jobs and this worker runs them; there is
// no scheduled indexing path of its own. These two cases pin that for the one
// step that sends document content off the machine: a night OCRs new scans
// exactly as an admin's run would — and an operator's "off" stops it exactly
// as it stops an admin's run.
describe("a scheduled run", () => {
  async function enqueueScheduledAndRun() {
    const agent = await makeAgent();
    const dir = join(tmpRoot, "docs");
    seedScanPdf(dir);
    const { job } = await enqueueIndexJob({
      orgId: ORG_ID,
      agentId: agent.id,
      agentName: agent.name,
      requestedBy: "kb-index-scheduler",
      paths: [dir],
      trigger: "scheduled",
      sweepId: "4b0c8a52-1f5e-4f7e-9d0e-6a2b8f3c1d77",
    });
    const ran = await runNextIndexJob();
    expect(ran).not.toBeNull();
    return { job };
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("honours PINCHY_KB_OCR=off exactly as an admin's run does", async () => {
    // The real resolver, not a stand-in: the switch lives inside it, and the
    // claim is that a scheduled run reaches it like any other.
    const actual =
      await vi.importActual<typeof import("@/lib/knowledge/kb-ocr")>("@/lib/knowledge/kb-ocr");
    mockResolveKbOcr.mockImplementation(actual.resolveKbOcr);
    // Everything OCR needs is in place — a vision model in the chain and its
    // key — so the switch is the only thing left that can stop it.
    await setSetting("anthropic_api_key", "sk-ant-test-not-a-real-key");
    // Records what the worker asked for without ever calling the vision model:
    // if the switch fails, the assertion below says so instead of a request
    // leaving the test.
    mockExtractPdfPages.mockImplementation(async () => [{ page: 1, text: "" }]);
    vi.stubEnv("PINCHY_KB_OCR", "off");

    const { job } = await enqueueScheduledAndRun();

    expect(mockExtractPdfPages).toHaveBeenCalled();
    for (const [, opts] of mockExtractPdfPages.mock.calls) {
      expect(opts?.ocr).toBeUndefined();
    }
    const usage = await db
      .select()
      .from(usageRecords)
      .where(eq(usageRecords.sessionKey, `kb-index:${job.id}`));
    expect(usage).toHaveLength(0);
    const detail = await outcomeAuditDetail(job.id);
    expect(detail).toMatchObject({ trigger: "scheduled" });
    expect(detail).not.toHaveProperty("ocr");
  });

  it("sends new scans to the vision model and says so on the record", async () => {
    mockResolveKbOcr.mockImplementation(async (deps) => ({
      model: OCR_MODEL,
      ocrPage: async () => {
        deps?.onUsage?.({ inputTokens: 900, outputTokens: 40 });
        return "AFNOR VALIDATION";
      },
    }));

    const { job } = await enqueueScheduledAndRun();

    const detail = await outcomeAuditDetail(job.id);
    expect(detail).toMatchObject({
      trigger: "scheduled",
      ocr: { model: OCR_MODEL, documents: 1, pages: 1, skippedPages: 2 },
    });
  });
});

describe("the spreadsheet reader the worker wires in", () => {
  it("reads a workbook through the isolated child, never in the web process", async () => {
    mockResolveKbOcr.mockResolvedValue(null);
    const agent = await makeAgent();
    const dir = join(tmpRoot, "sheets");
    mkdirSync(dir, { recursive: true });
    const workbook = join(dir, "prices.xlsx");
    writeFileSync(workbook, "not read: the reader is mocked");
    await enqueueIndexJob({
      orgId: ORG_ID,
      agentId: agent.id,
      agentName: agent.name,
      requestedBy: "admin-1",
      paths: [dir],
    });

    expect(await runNextIndexJob()).not.toBeNull();

    // Handed the private copy on the artifact volume's staging, under the
    // workbook's own name — never the path on the share.
    expect(vi.mocked(extractXlsxIsolated)).toHaveBeenCalledTimes(1);
    const [handed] = vi.mocked(extractXlsxIsolated).mock.calls[0];
    expect(dirname(dirname(handed))).toBe(artifactVolume.staging);
    expect(basename(handed)).toBe("prices.xlsx");
  });
});
