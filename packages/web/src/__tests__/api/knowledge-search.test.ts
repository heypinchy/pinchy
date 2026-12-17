import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ── Mocks ────────────────────────────────────────────────────────────────

const mockValidateGatewayToken = vi.fn();
vi.mock("@/lib/gateway-auth", () => ({
  validateGatewayToken: (...args: unknown[]) => mockValidateGatewayToken(...args),
}));

const mockLimit = vi.fn();
const mockWhere = vi.fn().mockReturnValue({ limit: mockLimit });
const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
const mockSelect = vi.fn().mockReturnValue({ from: mockFrom });
vi.mock("@/db", () => ({
  db: { select: (...args: unknown[]) => mockSelect(...args) },
}));

// activeAgents is referenced only as a query target; a sentinel is enough.
vi.mock("@/db/schema", () => ({
  activeAgents: { __table: "active_agents", id: "active_agents.id" },
}));

const mockGetSetting = vi.fn();
vi.mock("@/lib/settings", () => ({
  getSetting: (...args: unknown[]) => mockGetSetting(...args),
}));

const mockRetrieve = vi.fn();
const mockHasSearchableContent = vi.fn();
vi.mock("@/lib/knowledge/retrieve", () => ({
  retrieve: (...args: unknown[]) => mockRetrieve(...args),
  hasSearchableContent: (...args: unknown[]) => mockHasSearchableContent(...args),
}));

const mockKbEmbedderAvailable = vi.fn(() => true);
vi.mock("@/lib/knowledge/kb-embedder", () => ({
  kbEmbedderAvailable: () => mockKbEmbedderAvailable(),
  kbEmbeddingConfig: () => ({
    baseUrl: "",
    provider: "local",
    model: "embeddinggemma-300m",
    modelPath: "/opt/embedding-models/embeddinggemma-300m-qat-Q8_0.gguf",
    expectedDim: 768,
  }),
}));

const mockEmbedTexts = vi.fn();
vi.mock("@/lib/knowledge/embeddings", () => ({
  embedTexts: (...args: unknown[]) => mockEmbedTexts(...args),
}));

const mockDeferAuditLog = vi.fn();
vi.mock("@/lib/audit-deferred", () => ({
  deferAuditLog: (...args: unknown[]) => mockDeferAuditLog(...args),
}));

// ── Helpers ──────────────────────────────────────────────────────────────

function makeRequest(body: unknown, token = "correct-token") {
  return new NextRequest("http://localhost/api/internal/knowledge/search", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

const validBody = { query: "What is our vacation policy?", agentId: "agent-1" };

const agentRow = {
  id: "agent-1",
  name: "Smithers",
  pluginConfig: { "pinchy-files": { allowed_paths: ["/data/hr"] } },
};

const retrievedChunks = [
  {
    chunkId: "chunk-1",
    documentId: "doc-1",
    text: "Employees get 25 days of vacation per year.",
    sourcePath: "/data/hr/handbook.pdf",
    locator: { kind: "page" as const, page: 4 },
    archived: false,
    score: 0.9,
  },
  {
    chunkId: "chunk-2",
    documentId: "doc-1",
    text: "Unused vacation carries over up to 5 days.",
    sourcePath: "/data/hr/handbook.pdf",
    locator: { kind: "page" as const, page: 5 },
    archived: false,
    score: 0.7,
  },
];

describe("POST /api/internal/knowledge/search", () => {
  let POST: typeof import("@/app/api/internal/knowledge/search/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockValidateGatewayToken.mockReturnValue(true);
    mockLimit.mockResolvedValue([agentRow]);
    mockKbEmbedderAvailable.mockReturnValue(true);
    mockEmbedTexts.mockResolvedValue([[0.1, 0.2, 0.3]]);
    mockRetrieve.mockResolvedValue(retrievedChunks);
    mockHasSearchableContent.mockResolvedValue(true);
    POST = (await import("@/app/api/internal/knowledge/search/route")).POST;
  });

  it("returns 401 and never calls retrieve when the gateway token is invalid", async () => {
    mockValidateGatewayToken.mockReturnValueOnce(false);
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(401);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it("returns 401 and never calls retrieve when the Authorization header is missing", async () => {
    mockValidateGatewayToken.mockReturnValueOnce(false);
    const res = await POST(makeRequest(validBody, ""));
    expect(res.status).toBe(401);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it("returns 400 via parseRequestBody when the query is missing", async () => {
    const res = await POST(makeRequest({ agentId: "agent-1" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Validation failed");
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it("returns 400 via parseRequestBody when agentId is missing", async () => {
    const res = await POST(makeRequest({ query: "hello" }));
    expect(res.status).toBe(400);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it("returns 200 with the results shape mapped from retrieve()", async () => {
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      results: [
        {
          chunkId: "chunk-1",
          text: "Employees get 25 days of vacation per year.",
          sourcePath: "/data/hr/handbook.pdf",
          citationPath: "hr/handbook.pdf",
          locator: { kind: "page", page: 4 },
          docName: "handbook.pdf",
          archived: false,
        },
        {
          chunkId: "chunk-2",
          text: "Unused vacation carries over up to 5 days.",
          sourcePath: "/data/hr/handbook.pdf",
          citationPath: "hr/handbook.pdf",
          locator: { kind: "page", page: 5 },
          docName: "handbook.pdf",
          archived: false,
        },
      ],
      searchable: true,
    });
  });

  describe("nothing to search vs. no hit", () => {
    // A miss is "no passage answers this"; an empty corpus is "there is nothing
    // to answer from". The agent retries on the first and must stop at once on
    // the second, or every question against an agent with no grants or no index
    // costs four or five pointless searches.
    it("flags searchable: false when nothing came back and nothing is indexed under the granted paths", async () => {
      mockRetrieve.mockResolvedValueOnce([]);
      mockHasSearchableContent.mockResolvedValueOnce(false);
      const body = await (await POST(makeRequest(validBody))).json();
      expect(body).toEqual({ results: [], searchable: false });
      expect(mockHasSearchableContent).toHaveBeenCalledWith(expect.any(String), ["/data/hr"]);
    });

    it("keeps searchable: true for a plain miss in an indexed corpus", async () => {
      mockRetrieve.mockResolvedValueOnce([]);
      mockHasSearchableContent.mockResolvedValueOnce(true);
      const body = await (await POST(makeRequest(validBody))).json();
      expect(body).toEqual({ results: [], searchable: true });
    });

    it("does not look at the index when there are results", async () => {
      await POST(makeRequest(validBody));
      expect(mockHasSearchableContent).not.toHaveBeenCalled();
    });

    it("answers 502 and audits a failure when the index check itself fails", async () => {
      mockRetrieve.mockResolvedValueOnce([]);
      mockHasSearchableContent.mockRejectedValueOnce(new Error("db unavailable"));
      const res = await POST(makeRequest(validBody));
      expect(res.status).toBe(502);
      expect(mockDeferAuditLog.mock.calls[0][0].outcome).toBe("failure");
    });
  });

  it("derives citationPath from the data root so the container path never reaches the model", async () => {
    // The response keeps `sourcePath` absolute — the audit trail and anything
    // that opens the file need the path the filesystem answers to — but the
    // model is shown `citationPath`, and that one must not carry /data/<mount>.
    mockRetrieve.mockResolvedValueOnce([
      {
        chunkId: "chunk-9",
        documentId: "doc-9",
        text: "Incubate 24 h.",
        sourcePath: "/data/customer/OLD/archive-2012/datasheets/product-insert.pdf",
        locator: { kind: "page" as const, page: 2 },
        score: 0.5,
      },
    ]);
    const res = await POST(makeRequest(validBody));
    const body = await res.json();

    expect(body.results[0].sourcePath).toBe(
      "/data/customer/OLD/archive-2012/datasheets/product-insert.pdf"
    );
    expect(body.results[0].citationPath).toBe(
      "customer/OLD/archive-2012/datasheets/product-insert.pdf"
    );
  });

  it("passes the document's archived status through, whatever its path looks like", async () => {
    // The model reads the path to decide whether a passage is archived, and the
    // path misleads both ways: a current file under /Archiv/Projekte/ (a folder
    // above the grant, #1420) looks archived, and an archived one need not say
    // so. The status is the one fact that does not.
    mockRetrieve.mockResolvedValueOnce([
      {
        chunkId: "c-current",
        documentId: "d1",
        text: "Current.",
        sourcePath: "/data/Archiv/Projekte/plan.pdf",
        locator: null,
        archived: false,
        score: 0.5,
      },
      {
        chunkId: "c-old",
        documentId: "d2",
        text: "Old.",
        sourcePath: "/data/hr/policy-2019.pdf",
        locator: null,
        archived: true,
        score: 0.4,
      },
    ]);
    const body = await (await POST(makeRequest(validBody))).json();
    expect(body.results.map((r: { archived: boolean }) => r.archived)).toEqual([false, true]);
  });

  it("passes a null locator through instead of inventing a page for it", async () => {
    // A chunk from a document with no stable anchor (a Word file with no
    // outline) has none. The citation then names the document and nothing
    // more, which is honest; a fabricated "p. 1" would not be.
    mockRetrieve.mockResolvedValueOnce([
      {
        chunkId: "chunk-8",
        documentId: "doc-8",
        text: "No anchor here.",
        sourcePath: "/data/hr/notes.pdf",
        locator: null,
        score: 0.4,
      },
    ]);
    const res = await POST(makeRequest(validBody));
    const body = await res.json();

    expect(body.results[0].locator).toBeNull();
  });

  it("resolves agentId -> allowedPaths from the agent's pinchy-files admin config and denies by default with []", async () => {
    mockLimit.mockResolvedValueOnce([{ id: "agent-1", name: "Smithers", pluginConfig: null }]);
    await POST(makeRequest(validBody));
    expect(mockRetrieve).toHaveBeenCalledTimes(1);
    const [, allowedPaths] = mockRetrieve.mock.calls[0];
    expect(allowedPaths).toEqual([]);
  });

  it("passes the agent's configured allowed_paths through to retrieve()", async () => {
    await POST(makeRequest(validBody));
    const [, allowedPaths] = mockRetrieve.mock.calls[0];
    expect(allowedPaths).toEqual(["/data/hr"]);
  });

  it("returns 404 and never calls retrieve when the agent does not exist (or is deleted)", async () => {
    mockLimit.mockResolvedValueOnce([]);
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(404);
    expect(mockRetrieve).not.toHaveBeenCalled();
  });

  it("writes a retrieval.query audit row with outcome success, {id,name} document refs, a queryHash, and no plaintext query", async () => {
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(200);

    expect(mockDeferAuditLog).toHaveBeenCalledTimes(1);
    const entry = mockDeferAuditLog.mock.calls[0][0];

    expect(entry.eventType).toBe("retrieval.query");
    expect(entry.outcome).toBe("success");
    expect(entry.detail.resultCount).toBe(2);
    expect(entry.detail.returnedDocumentIds).toEqual([{ id: "doc-1", name: "handbook.pdf" }]);
    expect(entry.detail.agent).toEqual({ id: "agent-1", name: "Smithers" });

    // No plaintext PII: the raw query text must never appear anywhere in the
    // serialized audit entry, only a hash of it.
    expect(typeof entry.detail.queryHash).toBe("string");
    expect(entry.detail.queryHash).not.toBe(validBody.query);
    const serialized = JSON.stringify(entry);
    expect(serialized).not.toContain(validBody.query);
    expect(serialized).not.toMatch(/[^\s@]+@[^\s@]+\.[^\s@]+/); // no email-shaped strings
  });

  it("audits a failure outcome (and still surfaces an error response) when retrieve() throws", async () => {
    mockRetrieve.mockRejectedValueOnce(new Error("db unavailable"));
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(502);

    expect(mockDeferAuditLog).toHaveBeenCalledTimes(1);
    const entry = mockDeferAuditLog.mock.calls[0][0];
    expect(entry.eventType).toBe("retrieval.query");
    expect(entry.outcome).toBe("failure");
    expect(entry.detail.resultCount).toBe(0);
  });

  it("wires embedTexts as the retrieve() embedder using the native in-process embeddinggemma config", async () => {
    await POST(makeRequest(validBody));
    expect(mockRetrieve).toHaveBeenCalledTimes(1);
    const deps = mockRetrieve.mock.calls[0][3];
    await deps.embed(["hello"]);
    expect(mockEmbedTexts).toHaveBeenCalledWith(
      ["hello"],
      expect.objectContaining({ provider: "local", expectedDim: 768 })
    );
  });

  it("passes includeArchived: true through to retrieve() and flags it in the audit detail", async () => {
    const res = await POST(makeRequest({ ...validBody, includeArchived: true }));
    expect(res.status).toBe(200);

    const opts = mockRetrieve.mock.calls[0][4];
    expect(opts).toMatchObject({ includeArchived: true });

    const entry = mockDeferAuditLog.mock.calls[0][0];
    expect(entry.detail.includeArchived).toBe(true);
  });

  it("defaults to excluding archived documents and keeps the audit detail free of the flag", async () => {
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(200);

    const opts = mockRetrieve.mock.calls[0][4];
    expect(opts?.includeArchived ?? false).toBe(false);

    const entry = mockDeferAuditLog.mock.calls[0][0];
    expect(entry.detail).not.toHaveProperty("includeArchived");
  });

  it("returns 503 and audits a failure when the bundled embedding model is missing", async () => {
    mockKbEmbedderAvailable.mockReturnValueOnce(false);
    const res = await POST(makeRequest(validBody));
    expect(res.status).toBe(503);
    expect(mockRetrieve).not.toHaveBeenCalled();

    expect(mockDeferAuditLog).toHaveBeenCalledTimes(1);
    const entry = mockDeferAuditLog.mock.calls[0][0];
    expect(entry.eventType).toBe("retrieval.query");
    expect(entry.outcome).toBe("failure");
    expect(entry.detail.reason).toBe("embedding_model_missing");
  });
});
