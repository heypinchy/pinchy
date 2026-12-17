import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { routeContext } from "@/test-helpers/route";

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock("@/lib/auth", () => {
  const mockGetSession = vi.fn().mockResolvedValue({ user: { id: "1", email: "admin@test.com" } });
  return {
    getSession: mockGetSession,
    auth: {
      api: {
        getSession: mockGetSession,
      },
    },
  };
});

const { mockLimit, mockWhere, matchSeededConnections } = vi.hoisted(() => {
  const mockLimit = vi.fn();

  /**
   * Extracts the comparison value(s) from a drizzle-orm SQL condition's
   * `queryChunks` — works for both `eq(col, "x")` (value chunk is a string)
   * and `inArray(col, [...])` (value chunk is an array). Locates the " = " /
   * " in " operator chunk by its actual text (not just "first chunk with an
   * array value" — the leading empty-prefix chunk `{value: [""]}` also has
   * an array value and would otherwise be matched first) and reads the
   * chunk immediately after it. Returns null if the shape is unrecognized.
   */
  function readConditionValues(condition: unknown): string[] | null {
    const chunks = (condition as { queryChunks?: unknown[] } | undefined)?.queryChunks;
    if (!Array.isArray(chunks)) return null;
    const operatorIndex = chunks.findIndex(
      (c) =>
        typeof c === "object" &&
        c !== null &&
        Array.isArray((c as { value?: unknown[] }).value) &&
        ((c as { value: unknown[] }).value[0] === " = " ||
          (c as { value: unknown[] }).value[0] === " in ")
    );
    if (operatorIndex === -1) return null;
    const rawValue = chunks[operatorIndex + 1];
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    return values.filter((v): v is string => typeof v === "string");
  }

  /**
   * Given a fake "table" of connection rows (by type) and the condition
   * passed to `.where()`, returns the rows that would actually match — so
   * `eq(type, "google")` and `inArray(type, [...])` produce genuinely
   * different results for the same seeded data. Used by tests that need the
   * assertion to be causally tied to the real query shape, rather than a
   * hardcoded call-order queue on `mockLimit`.
   */
  function matchSeededConnections(
    seeded: { type: string; id: string }[],
    condition: unknown
  ): { id: string }[] {
    const values = readConditionValues(condition);
    if (!values) return [];
    return seeded.filter((row) => values.includes(row.type)).map((row) => ({ id: row.id }));
  }

  const mockWhere = vi.fn().mockReturnValue({ limit: mockLimit });
  return { mockLimit, mockWhere, matchSeededConnections };
});

vi.mock("@/db", () => {
  const mockFrom = vi.fn().mockReturnValue({ where: mockWhere });
  const mockSelect = vi.fn().mockReturnValue({ from: mockFrom });
  return {
    db: { select: mockSelect },
  };
});

vi.mock("@/db/schema", () => ({
  integrationConnections: {
    type: "type",
    id: "id",
    data: "data",
  },
}));

const mockGetConnectionModels = vi.fn();
vi.mock("@/lib/integrations/odoo-connection-models", () => ({
  getConnectionModels: (...args: unknown[]) => mockGetConnectionModels(...args),
}));

const mockGetActiveMcpPresets = vi.fn();
vi.mock("@/lib/integrations/mcp-connections", () => ({
  getActiveMcpPresets: (...args: unknown[]) => mockGetActiveMcpPresets(...args),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn().mockResolvedValue("anthropic"),
}));

vi.mock("@/lib/provider-models", () => ({
  getOllamaLocalModels: vi.fn().mockReturnValue([]),
}));

const { mockResolveModelForTemplate: mockResolveTemplate } = vi.hoisted(() => ({
  mockResolveModelForTemplate: vi.fn().mockResolvedValue({
    model: "anthropic/claude-sonnet-4-6",
    reason: "test",
    fallbackUsed: false,
  }),
}));

// The route previews each template's model through the live-availability
// wrapper (#883). Mock that; the barrel stays real for the genuine
// TemplateCapabilityUnavailableError class.
vi.mock("@/lib/model-resolver/resolve-available", () => ({
  resolveAvailableModelForTemplate: mockResolveTemplate,
}));

// createAgent tries the admin's org default first; the preview must agree.
const { mockResolveOrgDefault } = vi.hoisted(() => ({
  mockResolveOrgDefault: vi.fn().mockResolvedValue({ kind: "unset" }),
}));
vi.mock("@/lib/model-resolver/org-default-model", () => ({
  resolveOrgDefaultModel: mockResolveOrgDefault,
}));

import { inArray } from "drizzle-orm";
import { GET } from "@/app/api/templates/route";
import { auth } from "@/lib/auth";
import { TemplateCapabilityUnavailableError } from "@/lib/model-resolver";
import { EMAIL_CONNECTION_TYPES } from "@/lib/integrations/oauth-providers";
import { integrationConnections } from "@/db/schema";

describe("GET /api/templates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveOrgDefault.mockResolvedValue({ kind: "unset" });
    // Default: no Odoo connections
    mockLimit.mockResolvedValue([]);
    mockGetConnectionModels.mockResolvedValue(null);
    // Default: no MCP connections of any preset (flag is off by default too,
    // so this mock isn't even called in most of these tests).
    mockGetActiveMcpPresets.mockResolvedValue(new Set<string>());
  });

  it("should return available templates", async () => {
    // With Odoo connection present, all templates are returned
    mockLimit.mockResolvedValue([{ id: "conn-1" }]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    expect(body.templates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "knowledge-base",
          name: "Knowledge Base",
          description: "Answer questions from your docs",
          requiresDirectories: true,
          requiresOdooConnection: false,
          defaultTagline: "Answer questions from your docs",
        }),
        expect.objectContaining({
          id: "custom",
          name: "Custom Agent",
          description: "Start from scratch",
          requiresDirectories: false,
          requiresOdooConnection: false,
          defaultTagline: null,
        }),
      ])
    );
  });

  it("should return 401 without auth", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce(null);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());

    expect(response.status).toBe(401);
  });

  it("includes odoo templates when odoo connection exists", async () => {
    mockLimit.mockResolvedValue([{ id: "conn-1" }]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const odooTemplates = body.templates.filter(
      (t: { requiresOdooConnection: boolean }) => t.requiresOdooConnection
    );
    expect(odooTemplates.length).toBeGreaterThan(0);

    const salesAnalyst = body.templates.find((t: { id: string }) => t.id === "odoo-sales-analyst");
    expect(salesAnalyst).toMatchObject({
      id: "odoo-sales-analyst",
      name: "Sales Analyst",
      requiresOdooConnection: true,
      odooAccessLevel: "read-only",
    });
  });

  it("includes odoo templates when no odoo connection exists, marked unavailable with reason", async () => {
    mockLimit.mockResolvedValue([]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const odooTemplates = body.templates.filter(
      (t: { requiresOdooConnection: boolean }) => t.requiresOdooConnection
    );
    expect(odooTemplates.length).toBeGreaterThan(0);
    for (const t of odooTemplates) {
      expect(t.available).toBe(false);
      expect(t.unavailableReason).toBe("no-connection");
    }
  });

  it("marks odoo templates as available when all required models exist", async () => {
    mockLimit.mockResolvedValue([{ id: "conn-1" }]);
    mockGetConnectionModels.mockResolvedValue([
      {
        model: "sale.order",
        name: "Sales Order",
        access: { read: true, create: true, write: true, delete: false },
      },
      {
        model: "sale.order.line",
        name: "Sales Order Line",
        access: { read: true, create: false, write: false, delete: false },
      },
      {
        model: "res.partner",
        name: "Contact",
        access: { read: true, create: true, write: true, delete: false },
      },
      {
        model: "product.template",
        name: "Product Template",
        access: { read: true, create: false, write: false, delete: false },
      },
      {
        model: "product.product",
        name: "Product",
        access: { read: true, create: false, write: false, delete: false },
      },
    ]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const salesAnalyst = body.templates.find((t: { id: string }) => t.id === "odoo-sales-analyst");
    expect(salesAnalyst.available).toBe(true);
    expect(salesAnalyst.unavailableReason).toBeNull();
  });

  it("marks odoo templates as unavailable when required models are missing", async () => {
    mockLimit.mockResolvedValue([{ id: "conn-1" }]);
    // Only provide res.partner — sale.order etc. are missing
    mockGetConnectionModels.mockResolvedValue([
      {
        model: "res.partner",
        name: "Contact",
        access: { read: true, create: true, write: true, delete: false },
      },
    ]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const salesAnalyst = body.templates.find((t: { id: string }) => t.id === "odoo-sales-analyst");
    expect(salesAnalyst.available).toBe(false);
    expect(salesAnalyst.unavailableReason).toBe("missing-modules");
  });

  it("marks non-odoo templates as always available", async () => {
    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const kb = body.templates.find((t: { id: string }) => t.id === "knowledge-base");
    expect(kb.available).toBe(true);
    expect(kb.unavailableReason).toBeNull();

    const custom = body.templates.find((t: { id: string }) => t.id === "custom");
    expect(custom.available).toBe(true);
    expect(custom.unavailableReason).toBeNull();
  });

  it("marks template as disabled when resolver throws TemplateCapabilityUnavailableError", async () => {
    mockResolveTemplate.mockImplementation(({ hint }: { hint: { capabilities?: string[] } }) => {
      if (hint.capabilities?.includes("vision")) {
        throw new TemplateCapabilityUnavailableError(
          ["vision"],
          "ollama-local",
          "https://docs.heypinchy.com/guides/ollama-setup#models-for-agent-templates"
        );
      }
      return Promise.resolve({ model: "x", reason: "test", fallbackUsed: false });
    });

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const contract = body.templates.find((t: { id: string }) => t.id === "contract-analyzer");
    expect(contract.disabled).toBe(true);
    expect(contract.disabledReason).toContain("vision");

    // custom has no modelHint (no capabilities) so it should never be disabled
    const custom = body.templates.find((t: { id: string }) => t.id === "custom");
    expect(custom.disabled).toBe(false);
  });

  it("does not disable a template the org default model can serve", async () => {
    // Default provider is local Ollama without a vision model, but the admin's
    // org default is a vision model elsewhere: creating the template works, so
    // the picker must not block it.
    mockResolveTemplate.mockImplementation(({ hint }: { hint: { capabilities?: string[] } }) => {
      if (hint.capabilities?.includes("vision")) {
        throw new TemplateCapabilityUnavailableError(
          ["vision"],
          "ollama-local",
          "https://docs.heypinchy.com/guides/ollama-setup#models-for-agent-templates"
        );
      }
      return Promise.resolve({ model: "x", reason: "test", fallbackUsed: false });
    });
    mockResolveOrgDefault.mockResolvedValue({ kind: "use", model: "anthropic/claude-haiku-5-5" });

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const contract = body.templates.find((t: { id: string }) => t.id === "contract-analyzer");
    expect(contract.disabled).toBe(false);
    expect(mockResolveOrgDefault).toHaveBeenCalledWith(expect.arrayContaining(["vision"]));
  });

  it("always includes non-odoo templates", async () => {
    // Without Odoo connection
    mockLimit.mockResolvedValue([]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const ids = body.templates.map((t: { id: string }) => t.id);
    expect(ids).toContain("knowledge-base");
    expect(ids).toContain("custom");

    // With Odoo connection
    mockLimit.mockResolvedValue([{ id: "conn-1" }]);

    const response2 = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body2 = await response2.json();

    const ids2 = body2.templates.map((t: { id: string }) => t.id);
    expect(ids2).toContain("knowledge-base");
    expect(ids2).toContain("custom");
  });

  it("marks email templates as unavailable when no email connection exists", async () => {
    // No Odoo, no email connections
    mockLimit.mockResolvedValue([]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const emailTemplates = body.templates.filter(
      (t: { requiresEmailConnection?: boolean }) => t.requiresEmailConnection
    );
    expect(emailTemplates.length).toBeGreaterThan(0);
    for (const t of emailTemplates) {
      expect(t.available).toBe(false);
      expect(t.unavailableReason).toBe("no-connection");
    }
  });

  it("marks email templates as available when email connection exists", async () => {
    // First call: Odoo (none), second call: email (one)
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "email-conn-1" }]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const emailAssistant = body.templates.find((t: { id: string }) => t.id === "email-assistant");
    expect(emailAssistant).toBeDefined();
    expect(emailAssistant.available).toBe(true);
    expect(emailAssistant.unavailableReason).toBeNull();
  });

  it("marks email templates as available when a microsoft-only connection exists", async () => {
    // Seed a fake table with ONLY a microsoft-type connection (no google). The
    // mockLimit implementation below evaluates the actual condition passed to
    // `.where()` against this seeded row, so this assertion is causally tied
    // to the real query shape: if the route reverted to
    // `eq(type, "google")`, the microsoft row would not match and this test
    // would go red — unlike a hardcoded mockResolvedValueOnce queue, which
    // would stay green regardless of the query.
    const seededConnections = [{ type: "microsoft", id: "ms-conn-1" }];
    const resolveFromSeed = (n: number) => {
      const condition = mockWhere.mock.calls.at(-1)?.[0];
      return Promise.resolve(matchSeededConnections(seededConnections, condition).slice(0, n));
    };
    // Scoped with `Once` (twice, one per query the route makes: Odoo, then
    // email) so this test's condition-aware behavior does not leak into
    // later tests via mockLimit's persistent base implementation.
    mockLimit.mockImplementationOnce(resolveFromSeed).mockImplementationOnce(resolveFromSeed);
    // First where()/limit() call is the Odoo check — no odoo-type rows seeded,
    // so it naturally resolves to [] via the same condition-matching logic.

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const emailAssistant = body.templates.find((t: { id: string }) => t.id === "email-assistant");
    expect(emailAssistant).toBeDefined();
    expect(emailAssistant.available).toBe(true);
    expect(emailAssistant.unavailableReason).toBeNull();
  });

  it("queries the email-connection existence check for every email-capable connection type", async () => {
    mockLimit.mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    await GET(request, routeContext());

    // The second where() call is the email-availability check (the first is Odoo).
    const emailWhereCall = mockWhere.mock.calls[1][0];
    expect(emailWhereCall).toEqual(
      inArray(integrationConnections.type, [...EMAIL_CONNECTION_TYPES])
    );
  });

  // #1297: web templates stay creatable without a search provider (page fetch
  // needs no key), but the form must know search is not set up.
  it("keeps web templates available and reports webSearchConfigured=false without a web-search connection", async () => {
    mockLimit.mockResolvedValue([]);

    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const monitor = body.templates.find((t: { id: string }) => t.id === "market-monitor");
    expect(monitor.requiresWeb).toBe(true);
    expect(monitor.available).toBe(true);
    expect(monitor.webSearchConfigured).toBe(false);
  });

  it("reports webSearchConfigured=true when a web-search connection exists", async () => {
    const seededConnections = [{ type: "web-search", id: "brave-1" }];
    mockLimit.mockImplementation((n: number) => {
      const condition = mockWhere.mock.calls.at(-1)?.[0];
      return Promise.resolve(matchSeededConnections(seededConnections, condition).slice(0, n));
    });

    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const monitor = body.templates.find((t: { id: string }) => t.id === "market-monitor");
    expect(monitor.webSearchConfigured).toBe(true);
  });

  it("includes requiresEmailConnection flag in email template response", async () => {
    mockLimit.mockResolvedValue([]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    const emailAssistant = body.templates.find((t: { id: string }) => t.id === "email-assistant");
    expect(emailAssistant).toBeDefined();
    expect(emailAssistant.requiresEmailConnection).toBe(true);
  });

  it("email templates have requiresDirectories=false (no file-access plugin)", async () => {
    mockLimit.mockResolvedValue([]);

    const request = new NextRequest("http://localhost:7777/api/templates");
    const response = await GET(request, routeContext());
    const body = await response.json();

    for (const id of ["email-assistant", "email-sales-assistant", "email-support-assistant"]) {
      const t = body.templates.find((t: { id: string }) => t.id === id);
      expect(t, `${id} should be in response`).toBeDefined();
      expect(t.requiresDirectories, `${id} requiresDirectories`).toBe(false);
    }
  });
});

describe("GET /api/templates — MCP template gating", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLimit.mockResolvedValue([]);
    mockGetConnectionModels.mockResolvedValue(null);
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("marks an MCP template unavailable when its preset has no active connection", async () => {
    mockGetActiveMcpPresets.mockResolvedValue(new Set<string>()); // nothing connected

    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const ghReviewer = body.templates.find((t: { id: string }) => t.id === "github-pr-reviewer");
    expect(ghReviewer).toBeDefined();
    expect(ghReviewer.available).toBe(false);
    expect(ghReviewer.unavailableReason).toBe("no-connection");
    expect(ghReviewer.requiresMcpConnection).toBe("github");

    // Linear Triage must NOT look available just because the flag is on —
    // this is the exact "Triage talks about Linear with no Linear connected"
    // confusion the gating fixes.
    const linear = body.templates.find((t: { id: string }) => t.id === "linear-triage");
    expect(linear.available).toBe(false);
    expect(linear.requiresMcpConnection).toBe("linear");
  });

  it("marks an MCP template available once its preset is connected", async () => {
    mockGetActiveMcpPresets.mockResolvedValue(new Set(["github"]));

    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const ghReviewer = body.templates.find((t: { id: string }) => t.id === "github-pr-reviewer");
    expect(ghReviewer.available).toBe(true);
    expect(ghReviewer.unavailableReason).toBeNull();
    // A different preset stays gated.
    const linear = body.templates.find((t: { id: string }) => t.id === "linear-triage");
    expect(linear.available).toBe(false);
  });

  it("non-MCP templates get requiresMcpConnection: null", async () => {
    mockGetActiveMcpPresets.mockResolvedValue(new Set<string>());

    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const custom = body.templates.find((t: { id: string }) => t.id === "custom");
    expect(custom.requiresMcpConnection).toBeNull();
  });

  it("exposes the auto-granted tool names so the card can show the access badge and preview", async () => {
    // Without these the MCP card renders a blank badge — silently hiding
    // that creating the agent grants access to an external system, while
    // the Odoo card beside it advertises "Odoo · Read & Write".
    mockGetActiveMcpPresets.mockResolvedValue(new Set(["github"]));

    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const ghReviewer = body.templates.find((t: { id: string }) => t.id === "github-pr-reviewer");
    expect(ghReviewer.mcpRecommendedTools).toEqual([
      "pull_request_read",
      "list_pull_requests",
      "pull_request_review_write",
    ]);
  });

  it("non-MCP templates expose no recommended tool names", async () => {
    mockGetActiveMcpPresets.mockResolvedValue(new Set<string>());

    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const custom = body.templates.find((t: { id: string }) => t.id === "custom");
    expect(custom.mcpRecommendedTools).toEqual([]);
  });
});

describe("GET /api/templates — MCP flag off", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLimit.mockResolvedValue([]);
    mockGetConnectionModels.mockResolvedValue(null);
    // PINCHY_MCP_ENABLED deliberately left unset.
  });

  it("hides MCP templates entirely instead of merely marking them unavailable (D3: entire MCP surface absent)", async () => {
    const response = await GET(
      new NextRequest("http://localhost:7777/api/templates"),
      routeContext()
    );
    const body = await response.json();

    const ids = body.templates.map((t: { id: string }) => t.id);
    expect(ids).not.toContain("github-pr-reviewer");
    expect(ids).not.toContain("linear-triage");
  });

  it("never calls getActiveMcpPresets when the flag is off", async () => {
    await GET(new NextRequest("http://localhost:7777/api/templates"), routeContext());
    expect(mockGetActiveMcpPresets).not.toHaveBeenCalled();
  });
});
