import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

const mockGetSession = vi.fn();
vi.mock("@/lib/auth", () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
  auth: { api: { getSession: (...args: unknown[]) => mockGetSession(...args) } },
}));

const mockEncrypt = vi.fn().mockReturnValue("encrypted-creds");
const mockDecrypt = vi.fn().mockReturnValue(
  JSON.stringify({
    url: "https://odoo.example.com",
    db: "prod",
    login: "admin",
    apiKey: "secret-key",
    uid: 2,
  })
);
vi.mock("@/lib/encryption", () => ({
  encrypt: (...args: unknown[]) => mockEncrypt(...args),
  decrypt: (...args: unknown[]) => mockDecrypt(...args),
  getOrCreateSecret: vi.fn().mockReturnValue(Buffer.alloc(32)),
}));

const mockAppendAuditLog = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/audit", () => ({
  appendAuditLog: (...args: unknown[]) => mockAppendAuditLog(...args),
  // Faithful stand-in for the real scrubEmails: email-shaped tokens become
  // <email-redacted>, everything else passes through unchanged.
  scrubEmails: (text: string) => text.replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "<email-redacted>"),
}));

const {
  mockAuthenticate,
  mockOdooClient,
  mockVersion,
  mockModels,
  mockFields,
  mockCheckAccessRights,
} = vi.hoisted(() => ({
  mockAuthenticate: vi.fn(),
  mockOdooClient: vi.fn(),
  mockVersion: vi.fn(),
  mockModels: vi.fn(),
  mockFields: vi.fn(),
  mockCheckAccessRights: vi.fn().mockResolvedValue(true),
}));

vi.mock("odoo-node", () => {
  function OdooClient(config: unknown) {
    mockOdooClient(config);
    return {
      version: mockVersion,
      models: mockModels,
      fields: mockFields,
      checkAccessRights: mockCheckAccessRights,
    };
  }
  OdooClient.authenticate = mockAuthenticate;
  return { OdooClient };
});

const { mockInsertValues, mockSelectFrom, mockUpdateSet, mockDeleteWhere } = vi.hoisted(() => ({
  mockInsertValues: vi.fn(),
  mockSelectFrom: vi.fn(),
  mockUpdateSet: vi.fn(),
  mockDeleteWhere: vi.fn(),
}));

const mockConnection = {
  id: "conn-1",
  type: "odoo",
  name: "Test Odoo",
  description: "Test connection",
  credentials: "encrypted-creds",
  data: null,
  status: "active",
  createdAt: new Date("2026-01-01"),
  updatedAt: new Date("2026-01-01"),
};

vi.mock("@/db", () => ({
  db: {
    insert: vi.fn().mockReturnValue({
      values: mockInsertValues.mockReturnValue({
        returning: vi.fn().mockResolvedValue([mockConnection]),
      }),
    }),
    select: vi.fn().mockReturnValue({
      from: mockSelectFrom.mockImplementation(() => {
        // Return a thenable with .where() — handles both list (await directly) and single-item (await .where()) cases
        const result = Promise.resolve([mockConnection]) as Promise<(typeof mockConnection)[]> & {
          where: ReturnType<typeof vi.fn>;
        };
        result.where = vi.fn().mockResolvedValue([mockConnection]);
        return result;
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: mockUpdateSet.mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ ...mockConnection, name: "Updated Odoo" }]),
        }),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: mockDeleteWhere.mockResolvedValue(undefined),
    }),
  },
}));

vi.mock("@/db/schema", () => ({
  integrationConnections: { id: "id" },
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col: unknown, val: unknown) => ({ col, val })),
  and: vi.fn((...args: unknown[]) => ({ and: args })),
}));

const mockDeleteOAuthSettings = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/integrations/oauth-settings", () => ({
  deleteOAuthSettings: (...args: unknown[]) => mockDeleteOAuthSettings(...args),
}));

const mockProbeIntegrationCredentials = vi.fn();
vi.mock("@/lib/integrations/probe", () => ({
  probeIntegrationCredentials: (...args: unknown[]) => mockProbeIntegrationCredentials(...args),
}));

const mockClearIntegrationAuthError = vi.fn().mockResolvedValue(undefined);
const mockSetIntegrationAuthFailed = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/integrations/auth-state", () => ({
  clearIntegrationAuthError: (...args: unknown[]) => mockClearIntegrationAuthError(...args),
  setIntegrationAuthFailed: (...args: unknown[]) => mockSetIntegrationAuthFailed(...args),
}));

const mockRegenerateOpenClawConfig = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/openclaw-config", () => ({
  regenerateOpenClawConfig: (...args: unknown[]) => mockRegenerateOpenClawConfig(...args),
}));

// The SSRF guard resolves the Odoo host. No test here may depend on real DNS:
// every name answers with one public address unless a test says otherwise.
const { mockDnsLookup } = vi.hoisted(() => ({ mockDnsLookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({
  lookup: mockDnsLookup,
  default: { lookup: mockDnsLookup },
}));

// A request Pinchy makes after the guard goes to the address the guard
// classified (`pinnedFetch`, real sockets in pinned-connection.test.ts). Here
// it hands over to the mocked global fetch and records that address.
const { mockPinnedFetch } = vi.hoisted(() => ({ mockPinnedFetch: vi.fn() }));
vi.mock("@/lib/pinned-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pinned-connection")>()),
  pinnedFetch: mockPinnedFetch,
}));

beforeEach(() => {
  mockDnsLookup.mockReset();
  mockDnsLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  mockPinnedFetch.mockReset();
  mockPinnedFetch.mockImplementation((url: string, init: RequestInit) => fetch(url, init));
});

import { NextRequest } from "next/server";
import { routeContext } from "@/test-helpers/route";

/** One `db.select().from()` result, awaitable directly or through `.where()`. */
function selectOnce(rows: unknown[]) {
  mockSelectFrom.mockImplementationOnce(() => {
    const result = Promise.resolve(rows) as Promise<unknown[]> & {
      where: ReturnType<typeof vi.fn>;
    };
    result.where = vi.fn().mockResolvedValue(rows);
    return result;
  });
}

function makeRequest(path: string, options?: ConstructorParameters<typeof NextRequest>[1]) {
  return new NextRequest(`http://localhost:7777${path}`, options);
}

const adminSession = { user: { id: "user-1", email: "admin@test.com", role: "admin" } };
const memberSession = { user: { id: "user-2", email: "member@test.com", role: "member" } };

const validCredentials = {
  url: "https://odoo.example.com",
  db: "prod",
  login: "admin",
  apiKey: "secret-key",
  uid: 2,
};

describe("GET /api/integrations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { GET } = await import("@/app/api/integrations/route");

    const response = await GET(makeRequest("/api/integrations"), routeContext());
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { GET } = await import("@/app/api/integrations/route");

    const response = await GET(makeRequest("/api/integrations"), routeContext());
    expect(response.status).toBe(403);
  });

  it("should return connections with masked credentials", async () => {
    const { GET } = await import("@/app/api/integrations/route");

    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(Array.isArray(body)).toBe(true);
    expect(body[0]).toHaveProperty("credentials");
    expect(body[0].credentials).toEqual({
      url: "https://odoo.example.com",
      db: "prod",
      login: "admin",
    });
    // Must NOT contain apiKey or uid
    expect(body[0].credentials).not.toHaveProperty("apiKey");
    expect(body[0].credentials).not.toHaveProperty("uid");
  });

  it("should include status field in each connection", async () => {
    const { GET } = await import("@/app/api/integrations/route");

    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0]).toHaveProperty("status", "active");
  });

  it("should include pending connections in the list", async () => {
    const pendingConnection = { ...mockConnection, id: "conn-pending", status: "pending" };
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([mockConnection, pendingConnection]) as Promise<
        (typeof mockConnection)[]
      > & { where: ReturnType<typeof vi.fn> };
      result.where = vi.fn().mockResolvedValue([mockConnection, pendingConnection]);
      return result;
    });

    const { GET } = await import("@/app/api/integrations/route");
    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toHaveLength(2);
    expect(body.find((c: { status: string }) => c.status === "pending")).toBeDefined();
  });

  it("flags a row instead of crashing when its credentials can't be decrypted", async () => {
    // Regression: if the ENCRYPTION_KEY changes (deliberately or accidentally),
    // existing rows can't be decrypted. The .map(decrypt) previously threw,
    // returning 500 — so the UI silently rendered "No integrations configured yet"
    // and ALL other rows disappeared too, including ones encrypted with the
    // current key. The endpoint must degrade gracefully, one row at a time.
    const unreadable = { ...mockConnection, id: "unreadable-1", name: "Old Odoo" };
    const readable = { ...mockConnection, id: "readable-1", name: "New Odoo" };

    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([unreadable, readable]) as Promise<
        (typeof mockConnection)[]
      > & { where: ReturnType<typeof vi.fn> };
      result.where = vi.fn().mockResolvedValue([unreadable, readable]);
      return result;
    });
    mockDecrypt.mockImplementationOnce(() => {
      throw new Error("Unsupported state or unable to authenticate data");
    });

    const { GET } = await import("@/app/api/integrations/route");
    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toHaveLength(2);

    const u = body.find((r: { id: string }) => r.id === "unreadable-1");
    expect(u).toMatchObject({
      id: "unreadable-1",
      name: "Old Odoo",
      cannotDecrypt: true,
      credentials: null,
    });

    const r = body.find((r: { id: string }) => r.id === "readable-1");
    expect(r).toMatchObject({
      id: "readable-1",
      name: "New Odoo",
      cannotDecrypt: false,
      credentials: { url: "https://odoo.example.com", db: "prod", login: "admin" },
    });
  });

  it("never exposes credentials for an unreadable row", async () => {
    // Defense in depth: even if decrypt fails, we must not return partial
    // ciphertext or apiKey fragments. The row carries name/id only.
    const unreadable = { ...mockConnection, id: "unreadable-1", credentials: "poisoned:data" };
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([unreadable]) as Promise<(typeof mockConnection)[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([unreadable]);
      return result;
    });
    mockDecrypt.mockImplementationOnce(() => {
      throw new Error("auth tag failed");
    });

    const { GET } = await import("@/app/api/integrations/route");
    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0].credentials).toBeNull();
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain("poisoned");
    expect(serialized).not.toContain("apiKey");
  });
});

describe("POST /api/integrations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({ type: "odoo", name: "Test", credentials: validCredentials }),
    });
    const response = await POST(request, routeContext());
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({ type: "odoo", name: "Test", credentials: validCredentials }),
    });
    const response = await POST(request, routeContext());
    expect(response.status).toBe(403);
  });

  it("should return 400 for invalid type", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({ type: "shopify", name: "Test", credentials: validCredentials }),
    });
    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
  });

  it("should return 400 when name is missing", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({ type: "odoo", name: "", credentials: validCredentials }),
    });
    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
  });

  it("should return 400 for invalid credentials", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "odoo",
        name: "Test",
        credentials: { url: "not-a-url", db: "", login: "", apiKey: "", uid: -1 },
      }),
    });
    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
  });

  it("should encrypt credentials and create connection", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "odoo",
        name: "Prod Odoo",
        description: "Production instance",
        credentials: validCredentials,
      }),
    });
    const response = await POST(request, routeContext());
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(mockEncrypt).toHaveBeenCalledWith(JSON.stringify(validCredentials));
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "odoo",
        name: "Prod Odoo",
        description: "Production instance",
        credentials: "encrypted-creds",
      })
    );
    // Response should have masked credentials
    expect(body.credentials).toEqual({
      url: "https://odoo.example.com",
      db: "prod",
      login: "admin",
    });
  });

  // #1297: web agents load pinchy-web without a connectionId while no
  // provider exists. Adding the key must rewrite openclaw.json, or search
  // keeps answering "not configured" until some unrelated save.
  it("regenerates the OpenClaw config after creating a web-search connection", async () => {
    selectOnce([]); // no existing web-search connection
    const { POST } = await import("@/app/api/integrations/route");

    const response = await POST(
      makeRequest("/api/integrations", {
        method: "POST",
        body: JSON.stringify({
          type: "web-search",
          name: "Brave Search",
          credentials: { apiKey: "BSA-test-key" },
        }),
      }),
      routeContext()
    );

    expect(response.status).toBe(201);
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
    // After the insert, or it reads the state without the new connection.
    expect(mockInsertValues.mock.invocationCallOrder[0]).toBeLessThan(
      mockRegenerateOpenClawConfig.mock.invocationCallOrder[0]
    );
  });

  it("still creates the web-search connection when the config regenerate fails", async () => {
    selectOnce([]);
    mockRegenerateOpenClawConfig.mockRejectedValueOnce(new Error("gateway down"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { POST } = await import("@/app/api/integrations/route");

    const response = await POST(
      makeRequest("/api/integrations", {
        method: "POST",
        body: JSON.stringify({
          type: "web-search",
          name: "Brave Search",
          credentials: { apiKey: "BSA-test-key" },
        }),
      }),
      routeContext()
    );

    expect(response.status).toBe(201);
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  // Every integration type feeds a plugin config (pinchy-odoo, pinchy-email,
  // pinchy-web), so a create regenerates whatever the type. For an Odoo
  // connection no agent holds a grant yet, so the push is a no-op — but the
  // route need not know which types matter.
  it("regenerates the OpenClaw config after creating an Odoo connection", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const response = await POST(
      makeRequest("/api/integrations", {
        method: "POST",
        body: JSON.stringify({ type: "odoo", name: "Prod Odoo", credentials: validCredentials }),
      }),
      routeContext()
    );

    expect(response.status).toBe(201);
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
    expect(mockInsertValues.mock.invocationCallOrder[0]).toBeLessThan(
      mockRegenerateOpenClawConfig.mock.invocationCallOrder[0]
    );
  });

  it("should return 409 when creating a duplicate web-search connection", async () => {
    // Mock: existing web-search connection found
    mockSelectFrom.mockImplementationOnce(() => {
      const webConn = { ...mockConnection, id: "ws-existing", type: "web-search" };
      const result = Promise.resolve([webConn]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([webConn]);
      return result;
    });

    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "web-search",
        name: "Brave Search",
        credentials: { apiKey: "BSA-test-key" },
      }),
    });
    const response = await POST(request, routeContext());
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toContain("already exists");
  });

  it("should call appendAuditLog on create", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "odoo",
        name: "Prod Odoo",
        credentials: validCredentials,
      }),
    });
    await POST(request, routeContext());

    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "user",
        actorId: "user-1",
        eventType: "integration.created",
        detail: expect.objectContaining({
          type: "odoo",
          name: "Prod Odoo",
        }),
      })
    );
  });

  it("keeps an email address in the connection name out of the create audit row", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "odoo",
        name: "Odoo jane@example.com",
        credentials: validCredentials,
      }),
    });
    await POST(request, routeContext());

    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "integration.created",
        detail: { type: "odoo", name: "Odoo <email-redacted>" },
      })
    );
  });

  it("still returns 201 and emits a structured failure signal when the deferred audit write fails (#231)", async () => {
    const { POST } = await import("@/app/api/integrations/route");
    const { getAuditWriteFailedCount, resetAuditWriteFailedCount } =
      await import("@/lib/audit-deferred");
    resetAuditWriteFailedCount();
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockAppendAuditLog.mockRejectedValueOnce(new Error("DB unreachable"));

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "odoo",
        name: "Prod Odoo",
        credentials: validCredentials,
      }),
    });
    const response = await POST(request, routeContext());
    // Flush the deferred after() callback's microtasks.
    await new Promise((r) => setImmediate(r));

    // The connection was created; audit failure must NOT roll that back.
    expect(response.status).toBe(201);
    // The structured failure signal must fire so alerts can hook into it.
    expect(getAuditWriteFailedCount()).toBe(1);
    const structured = consoleErrorSpy.mock.calls.find((call) => {
      try {
        return JSON.parse(call[0] as string).event === "audit_log_write_failed";
      } catch {
        return false;
      }
    });
    expect(structured).toBeDefined();

    consoleErrorSpy.mockRestore();
    resetAuditWriteFailedCount();
  });
});

describe("GET /api/integrations/[connectionId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { GET } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await GET(makeRequest("/api/integrations/conn-1"), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { GET } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await GET(makeRequest("/api/integrations/conn-1"), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(403);
  });

  it("should return 404 when connection not found", async () => {
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve<unknown[]>([]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([]);
      return result;
    });
    const { GET } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await GET(makeRequest("/api/integrations/nonexistent"), {
      params: Promise.resolve({ connectionId: "nonexistent" }),
    });
    expect(response.status).toBe(404);
  });

  it("should return connection with masked credentials", async () => {
    const { GET } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await GET(makeRequest("/api/integrations/conn-1"), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.credentials).toEqual({
      url: "https://odoo.example.com",
      db: "prod",
      login: "admin",
    });
    expect(body.credentials).not.toHaveProperty("apiKey");
  });
});

describe("PATCH /api/integrations/[connectionId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    // Probe succeeds by default so credential-update tests pass without extra setup
    mockProbeIntegrationCredentials.mockResolvedValue({ success: true });
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ name: "Updated" }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ name: "Updated" }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );
    expect(response.status).toBe(403);
  });

  it("should return 404 when connection not found", async () => {
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve<unknown[]>([]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([]);
      return result;
    });
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/nonexistent", {
        method: "PATCH",
        body: JSON.stringify({ name: "Updated" }),
      }),
      { params: Promise.resolve({ connectionId: "nonexistent" }) }
    );
    expect(response.status).toBe(404);
  });

  it("should update name and audit log the change", async () => {
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ name: "Updated Odoo" }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    expect(response.status).toBe(200);
    expect(mockUpdateSet).toHaveBeenCalledWith(expect.objectContaining({ name: "Updated Odoo" }));
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "integration.updated",
        detail: expect.objectContaining({
          id: "conn-1",
          changes: expect.objectContaining({
            name: { from: "Test Odoo", to: "Updated Odoo" },
          }),
        }),
      })
    );
  });

  it("should re-encrypt credentials when updated", async () => {
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const newCreds = { ...validCredentials, apiKey: "new-secret" };
    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: newCreds }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    expect(response.status).toBe(200);
    expect(mockEncrypt).toHaveBeenCalledWith(JSON.stringify(newCreds));
  });

  it("should return 400 for invalid credentials on update", async () => {
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: { url: "bad" } }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    expect(response.status).toBe(400);
  });

  it("should accept web-search credentials for web-search connections", async () => {
    const webSearchConnection = {
      ...mockConnection,
      id: "ws-1",
      type: "web-search",
      name: "Brave Search",
    };
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([webSearchConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([webSearchConnection]);
      return result;
    });
    // Existing web-search credentials stored in DB
    mockDecrypt.mockReturnValueOnce(JSON.stringify({ apiKey: "old-brave-key" }));

    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/ws-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: { apiKey: "new-brave-key" } }),
      }),
      { params: Promise.resolve({ connectionId: "ws-1" }) }
    );

    expect(response.status).toBe(200);
    // After merging existing { apiKey: "old-brave-key" } with new { apiKey: "new-brave-key" }
    // the merged result is { apiKey: "new-brave-key" }
    expect(mockEncrypt).toHaveBeenCalledWith(JSON.stringify({ apiKey: "new-brave-key" }));
  });

  it("should reject odoo credentials for web-search connections", async () => {
    const webSearchConnection = {
      ...mockConnection,
      id: "ws-1",
      type: "web-search",
      name: "Brave Search",
    };
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([webSearchConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([webSearchConnection]);
      return result;
    });

    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/ws-1", {
        method: "PATCH",
        body: JSON.stringify({
          credentials: { url: "https://odoo.example.com", db: "prod", login: "admin", apiKey: "x" },
        }),
      }),
      { params: Promise.resolve({ connectionId: "ws-1" }) }
    );

    expect(response.status).toBe(400);
  });
});

describe("DELETE /api/integrations/[connectionId]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  // #1297: the plugin keeps a removed connection's id until the config is
  // rewritten, so search would fail with a stale id instead of "not configured".
  it("regenerates the OpenClaw config after deleting a web-search connection", async () => {
    selectOnce([{ ...mockConnection, id: "ws-1", type: "web-search", name: "Brave Search" }]);
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await DELETE(makeRequest("/api/integrations/ws-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "ws-1" }),
    });

    expect(response.status).toBe(200);
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
    // After the delete, or it reads the state that still has the old id.
    expect(mockDeleteWhere.mock.invocationCallOrder[0]).toBeLessThan(
      mockRegenerateOpenClawConfig.mock.invocationCallOrder[0]
    );
  });

  // Deleting a connection cascades its agent grants away, so pinchy-odoo and
  // pinchy-email must drop the agents that held it. Without a regenerate they
  // keep the deleted connectionId until some unrelated save rewrites the config.
  it.each(["odoo", "imap", "google", "microsoft"])(
    "regenerates the OpenClaw config after deleting a %s connection",
    async (type) => {
      selectOnce([{ ...mockConnection, id: "conn-1", type }]);
      const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await DELETE(makeRequest("/api/integrations/conn-1", { method: "DELETE" }), {
        params: Promise.resolve({ connectionId: "conn-1" }),
      });

      expect(response.status).toBe(200);
      expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
      expect(mockDeleteWhere.mock.invocationCallOrder[0]).toBeLessThan(
        mockRegenerateOpenClawConfig.mock.invocationCallOrder[0]
      );
    }
  );

  it("still deletes and audits an Odoo connection when the config regenerate fails", async () => {
    selectOnce([{ ...mockConnection, id: "conn-1", type: "odoo" }]);
    mockRegenerateOpenClawConfig.mockRejectedValueOnce(new Error("gateway down"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await DELETE(makeRequest("/api/integrations/conn-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });

    expect(response.status).toBe(200);
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalled();
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "integration.deleted", outcome: "success" })
    );
    consoleError.mockRestore();
  });

  it("still deletes and audits the web-search connection when the config regenerate fails", async () => {
    selectOnce([{ ...mockConnection, id: "ws-1", type: "web-search", name: "Brave Search" }]);
    mockRegenerateOpenClawConfig.mockRejectedValueOnce(new Error("gateway down"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await DELETE(makeRequest("/api/integrations/ws-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "ws-1" }),
    });

    expect(response.status).toBe(200);
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "integration.deleted", outcome: "success" })
    );
    consoleError.mockRestore();
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await DELETE(makeRequest("/api/integrations/conn-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await DELETE(makeRequest("/api/integrations/conn-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(403);
  });

  it("should return 404 when connection not found", async () => {
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve<unknown[]>([]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([]);
      return result;
    });
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await DELETE(
      makeRequest("/api/integrations/nonexistent", { method: "DELETE" }),
      { params: Promise.resolve({ connectionId: "nonexistent" }) }
    );
    expect(response.status).toBe(404);
  });

  it("should delete connection and audit log", async () => {
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await DELETE(makeRequest("/api/integrations/conn-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockDeleteWhere).toHaveBeenCalled();
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "integration.deleted",
        detail: expect.objectContaining({
          id: "conn-1",
          type: "odoo",
          name: "Test Odoo",
        }),
      })
    );
    // Every type refreshes the config on delete (#1297): pinchy-odoo carries a
    // per-agent connectionId that would otherwise point at the deleted row.
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
  });

  it("records the MCP server identity in the delete audit — the deleted row is the only other copy", async () => {
    // AGENTS.md: "Include resource names in delete-event details because
    // deleted rows may no longer be queryable." For an MCP connection the
    // server URL is exactly that: once the row is gone the audit log is the
    // only remaining record of which external endpoint this deployment could
    // reach, and when that access was withdrawn.
    const mcpConnection = {
      ...mockConnection,
      id: "conn-mcp-1",
      type: "mcp",
      name: "Our internal MCP",
      data: {
        type: "mcp",
        preset: "generic",
        transport: "http",
        url: "https://mcp.internal.example.com/rpc",
        tools: [],
        lastSyncAt: "2026-01-01T00:00:00.000Z",
      },
    };
    mockSelectFrom.mockImplementationOnce(() => {
      const r = Promise.resolve([mcpConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      r.where = vi.fn().mockResolvedValue([mcpConnection]);
      return r;
    });

    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");
    const response = await DELETE(
      makeRequest("/api/integrations/conn-mcp-1", { method: "DELETE" }),
      { params: Promise.resolve({ connectionId: "conn-mcp-1" }) }
    );

    expect(response.status).toBe(200);
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "integration.deleted",
        detail: expect.objectContaining({
          id: "conn-mcp-1",
          type: "mcp",
          name: "Our internal MCP",
          preset: "generic",
          transport: "http",
          origin: "https://mcp.internal.example.com",
        }),
      })
    );
    expect(mockAppendAuditLog.mock.calls[0][0].detail).not.toHaveProperty("url");
    // Unlike Odoo/email, MCP gating lives entirely in openclaw.json
    // (mcp.servers + tools.allow). Without regenerating on delete, a stale
    // mcp.servers entry (and any agent's tools.allow names for it) would
    // linger until an unrelated regenerate happened to notice — the
    // per-request proxy 404 (T4's Gone-Contract) is a safety net for that
    // window, not a substitute for cleaning it up promptly.
    expect(mockRegenerateOpenClawConfig).toHaveBeenCalledTimes(1);
  });

  it("leaves the delete audit detail of non-MCP connections untouched", async () => {
    // Guards the generic path: the MCP branch above must not leak server
    // fields onto every other connection type's delete event.
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");
    await DELETE(makeRequest("/api/integrations/conn-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });

    const call = mockAppendAuditLog.mock.calls.find(
      (c) => c[0].eventType === "integration.deleted"
    );
    expect(call).toBeDefined();
    // Exact shape, not objectContaining — an added key must fail this.
    expect(call![0].detail).toEqual({ id: "conn-1", type: "odoo", name: "Test Odoo" });
  });

  it("should NOT clear OAuth settings when the last Google connection is deleted (independent app lifecycle)", async () => {
    // The OAuth app has an independent lifecycle: deleting the last connection of a
    // provider must leave the stored app credentials in place so admins can manage
    // them explicitly via the "Connected apps" section (Edit/Reset).
    const googleConnection = { ...mockConnection, id: "conn-google-1", type: "google" };
    mockSelectFrom.mockImplementationOnce(() => {
      // Load connection by ID
      const r = Promise.resolve([googleConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      r.where = vi.fn().mockResolvedValue([googleConnection]);
      return r;
    });

    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");
    const response = await DELETE(
      makeRequest("/api/integrations/conn-google-1", { method: "DELETE" }),
      { params: Promise.resolve({ connectionId: "conn-google-1" }) }
    );

    expect(response.status).toBe(200);
    expect(mockDeleteWhere).toHaveBeenCalled();
    expect(mockDeleteOAuthSettings).not.toHaveBeenCalled();
  });

  it("should still audit integration.deleted when a Google connection is removed", async () => {
    const googleConnection = { ...mockConnection, id: "conn-google-1", type: "google" };
    mockSelectFrom.mockImplementationOnce(() => {
      const r = Promise.resolve([googleConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      r.where = vi.fn().mockResolvedValue([googleConnection]);
      return r;
    });

    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");
    await DELETE(makeRequest("/api/integrations/conn-google-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "conn-google-1" }),
    });

    expect(mockDeleteOAuthSettings).not.toHaveBeenCalled();
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "integration.deleted",
        detail: expect.objectContaining({
          id: "conn-google-1",
          type: "google",
        }),
      })
    );
  });

  it("should NOT clear OAuth settings when deleting a non-Google connection", async () => {
    const { DELETE } = await import("@/app/api/integrations/[connectionId]/route");
    await DELETE(makeRequest("/api/integrations/conn-1", { method: "DELETE" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });

    expect(mockDeleteOAuthSettings).not.toHaveBeenCalled();
  });
});

describe("POST /api/integrations/[connectionId]/test", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    mockAuthenticate.mockResolvedValue(2);
    // Route now delegates probe to probeIntegrationCredentials
    mockProbeIntegrationCredentials.mockResolvedValue({ success: true });
    mockClearIntegrationAuthError.mockResolvedValue(undefined);
    mockSetIntegrationAuthFailed.mockResolvedValue(undefined);
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/test", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/test", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(403);
  });

  it("should return 404 when connection not found", async () => {
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve<unknown[]>([]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([]);
      return result;
    });
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/test", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(404);
  });

  it("should run the Odoo uid self-heal and return success on valid credentials", async () => {
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/test", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    // Uid self-heal still calls OdooClient.authenticate
    expect(mockAuthenticate).toHaveBeenCalledWith({
      url: "https://odoo.example.com",
      db: "prod",
      login: "admin",
      apiKey: "secret-key",
      fetch: expect.any(Function),
    });
    expect(mockAuthenticate.mock.calls[0][0].fetch).not.toBe(globalThis.fetch);
    // Probe is delegated — version/uid are no longer in the response
    expect(body.version).toBeUndefined();
    expect(body.uid).toBeUndefined();
  });

  it("should return error when authentication fails", async () => {
    mockAuthenticate.mockRejectedValueOnce(new Error("Authentication failed"));
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/test", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("Authentication failed");
  });

  it("should update stored credentials when uid changes (self-heal)", async () => {
    mockAuthenticate.mockResolvedValueOnce(5);
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/test", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });

    expect(response.status).toBe(200);
    // Re-encryption with updated uid still happens
    expect(mockEncrypt).toHaveBeenCalledWith(
      JSON.stringify({
        url: "https://odoo.example.com",
        db: "prod",
        login: "admin",
        apiKey: "secret-key",
        uid: 5,
      })
    );
  });
});

describe("POST /api/integrations/[connectionId]/test (web-search)", () => {
  const webSearchConnection = {
    ...mockConnection,
    id: "conn-ws-1",
    type: "web-search",
    name: "Brave Search",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    mockDecrypt.mockReturnValue(JSON.stringify({ apiKey: "BSA-valid-key" }));
    mockClearIntegrationAuthError.mockResolvedValue(undefined);
    mockSetIntegrationAuthFailed.mockResolvedValue(undefined);
    mockSelectFrom.mockImplementation(() => {
      const result = Promise.resolve([webSearchConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([webSearchConnection]);
      return result;
    });
  });

  afterEach(() => {
    mockDecrypt.mockReturnValue(
      JSON.stringify({
        url: "https://odoo.example.com",
        db: "prod",
        login: "admin",
        apiKey: "secret-key",
        uid: 2,
      })
    );
  });

  it("should return success when probe succeeds for a valid Brave API key", async () => {
    mockProbeIntegrationCredentials.mockResolvedValueOnce({ success: true });
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(
      makeRequest("/api/integrations/conn-ws-1/test", { method: "POST" }),
      { params: Promise.resolve({ connectionId: "conn-ws-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
      "web-search",
      {
        apiKey: "BSA-valid-key",
      },
      { data: null }
    );
  });

  it("should return error when probe fails for an invalid Brave API key", async () => {
    mockProbeIntegrationCredentials.mockResolvedValueOnce({
      success: false,
      reason: "Authentication failed (HTTP 401)",
    });
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(
      makeRequest("/api/integrations/conn-ws-1/test", { method: "POST" }),
      { params: Promise.resolve({ connectionId: "conn-ws-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("Authentication failed (HTTP 401)");
  });

  it("should return error when credentials have no apiKey", async () => {
    mockProbeIntegrationCredentials.mockResolvedValueOnce({
      success: false,
      reason: "apiKey is required",
    });
    const { POST } = await import("@/app/api/integrations/[connectionId]/test/route");

    const response = await POST(
      makeRequest("/api/integrations/conn-ws-1/test", { method: "POST" }),
      { params: Promise.resolve({ connectionId: "conn-ws-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("apiKey is required");
  });
});

describe("POST /api/integrations/test-credentials", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    mockAuthenticate.mockResolvedValue(2);
    mockVersion.mockResolvedValue({ serverVersion: "17.0" });
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "odoo",
          credentials: {
            url: "https://odoo.example.com",
            db: "prod",
            login: "admin",
            apiKey: "key",
          },
        }),
      }),
      routeContext()
    );
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "odoo",
          credentials: {
            url: "https://odoo.example.com",
            db: "prod",
            login: "admin",
            apiKey: "key",
          },
        }),
      }),
      routeContext()
    );
    expect(response.status).toBe(403);
  });

  it("should return 400 for invalid type", async () => {
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "shopify",
          credentials: {
            url: "https://odoo.example.com",
            db: "prod",
            login: "admin",
            apiKey: "key",
          },
        }),
      }),
      routeContext()
    );
    expect(response.status).toBe(400);
  });

  it("should return 400 for missing credentials fields", async () => {
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "odoo",
          credentials: { url: "not-a-url" },
        }),
      }),
      routeContext()
    );
    expect(response.status).toBe(400);
  });

  it("should return success with version and uid on valid credentials", async () => {
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "odoo",
          credentials: {
            url: "https://odoo.example.com",
            db: "prod",
            login: "admin",
            apiKey: "key",
          },
        }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.version).toBe("17.0");
    expect(body.uid).toBe(2);
    expect(mockAuthenticate).toHaveBeenCalledWith({
      url: "https://odoo.example.com",
      db: "prod",
      login: "admin",
      apiKey: "key",
      fetch: expect.any(Function),
    });
    // Login and version go through the same pinned fetch, never the global one.
    const pinned = mockAuthenticate.mock.calls[0][0].fetch;
    expect(pinned).not.toBe(globalThis.fetch);
    expect(mockOdooClient).toHaveBeenCalledWith(expect.objectContaining({ fetch: pinned }));
    expect(mockVersion).toHaveBeenCalled();
  });

  it("should return error when authentication fails", async () => {
    mockAuthenticate.mockRejectedValueOnce(new Error("Invalid API key"));
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "odoo",
          credentials: {
            url: "https://odoo.example.com",
            db: "prod",
            login: "admin",
            apiKey: "bad-key",
          },
        }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("Invalid API key");
  });
});

describe("POST /api/integrations/test-credentials (web-search)", () => {
  // The route only reads `.ok`/`.status` off the fetch response, so tests
  // resolve minimal partial fakes rather than full `Response` objects — type
  // the mock's return value as `Partial<Response>` to match, and cast once at
  // the `global.fetch` assignment (the only place the two shapes must meet).
  let mockFetch: ReturnType<
    typeof vi.fn<(...args: Parameters<typeof fetch>) => Promise<Partial<Response>>>
  >;
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    mockFetch = vi.fn();
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("should return success for valid Brave API key", async () => {
    mockFetch.mockResolvedValueOnce({ ok: true });
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "web-search",
          credentials: { apiKey: "BSAxxxxxxxxxxxxxxxxxxxxxxxx" },
        }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.search.brave.com/res/v1/web/search?q=test&count=1",
      { headers: { "X-Subscription-Token": "BSAxxxxxxxxxxxxxxxxxxxxxxxx" } }
    );
  });

  it("should return error for invalid Brave API key", async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "web-search",
          credentials: { apiKey: "invalid-key" },
        }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("Invalid API key");
  });

  it("should return error when fetch throws", async () => {
    mockFetch.mockRejectedValueOnce(new Error("Network error"));
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "web-search",
          credentials: { apiKey: "BSAxxxxxxxxxxxxxxxxxxxxxxxx" },
        }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("Network error");
  });

  it("should return 400 when apiKey is missing", async () => {
    const { POST } = await import("@/app/api/integrations/test-credentials/route");

    const response = await POST(
      makeRequest("/api/integrations/test-credentials", {
        method: "POST",
        body: JSON.stringify({
          type: "web-search",
          credentials: {},
        }),
      }),
      routeContext()
    );
    expect(response.status).toBe(400);
  });
});

describe("POST /api/integrations (web-search)", () => {
  // Helper: mock the duplicate-check select to return empty (no existing web-search)
  function mockNoDuplicateWebSearch() {
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve<unknown[]>([]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([]);
      return result;
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  it("should create a web-search integration", async () => {
    mockNoDuplicateWebSearch();
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "web-search",
        name: "Brave Search",
        credentials: { apiKey: "BSAxxxxxxxxxxxxxxxxxxxxxxxx" },
      }),
    });
    const response = await POST(request, routeContext());
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(mockEncrypt).toHaveBeenCalledWith(
      JSON.stringify({ apiKey: "BSAxxxxxxxxxxxxxxxxxxxxxxxx" })
    );
    expect(mockInsertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "web-search",
        name: "Brave Search",
        credentials: "encrypted-creds",
        data: null,
      })
    );
    // Response should have masked credentials (not the API key)
    expect(body.credentials).toEqual({ configured: true });
    expect(body.credentials).not.toHaveProperty("apiKey");
  });

  it("should call appendAuditLog on create", async () => {
    mockNoDuplicateWebSearch();
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "web-search",
        name: "Brave Search",
        credentials: { apiKey: "BSAxxxxxxxxxxxxxxxxxxxxxxxx" },
      }),
    });
    await POST(request, routeContext());

    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "user",
        actorId: "user-1",
        eventType: "integration.created",
        detail: expect.objectContaining({
          type: "web-search",
          name: "Brave Search",
        }),
        outcome: "success",
      })
    );
  });

  it("should return 400 when apiKey is missing for web-search", async () => {
    const { POST } = await import("@/app/api/integrations/route");

    const request = makeRequest("/api/integrations", {
      method: "POST",
      body: JSON.stringify({
        type: "web-search",
        name: "Brave Search",
        credentials: {},
      }),
    });
    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
  });
});

describe("GET /api/integrations (lastError/lastErrorAt)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  it("returns lastError and lastErrorAt for auth_failed connections", async () => {
    const lastErrorAt = new Date("2026-05-01T10:00:00Z");
    const authFailedConnection = {
      ...mockConnection,
      id: "conn-failed",
      status: "auth_failed",
      lastError: "Access denied",
      lastErrorAt,
    };
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([authFailedConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([authFailedConnection]);
      return result;
    });

    const { GET } = await import("@/app/api/integrations/route");
    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0].status).toBe("auth_failed");
    expect(body[0].lastError).toBe("Access denied");
    expect(body[0].lastErrorAt).toBeTruthy();
  });

  it("returns lastError: null and lastErrorAt: null for active connections", async () => {
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([
        { ...mockConnection, lastError: null, lastErrorAt: null },
      ]) as Promise<unknown[]> & { where: ReturnType<typeof vi.fn> };
      result.where = vi
        .fn()
        .mockResolvedValue([{ ...mockConnection, lastError: null, lastErrorAt: null }]);
      return result;
    });

    const { GET } = await import("@/app/api/integrations/route");
    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0].status).toBe("active");
    expect(body[0].lastError).toBeNull();
    expect(body[0].lastErrorAt).toBeNull();
  });
});

describe("GET /api/integrations/[connectionId] (lastError/lastErrorAt)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  it("returns lastError and lastErrorAt for auth_failed connection", async () => {
    const lastErrorAt = new Date("2026-05-01T10:00:00Z");
    const authFailedConnection = {
      ...mockConnection,
      id: "conn-failed",
      status: "auth_failed",
      lastError: "Access denied",
      lastErrorAt,
    };
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve([authFailedConnection]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([authFailedConnection]);
      return result;
    });

    const { GET } = await import("@/app/api/integrations/[connectionId]/route");
    const response = await GET(makeRequest("/api/integrations/conn-failed"), {
      params: Promise.resolve({ connectionId: "conn-failed" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.status).toBe("auth_failed");
    expect(body.lastError).toBe("Access denied");
    expect(body.lastErrorAt).toBeTruthy();
  });
});

describe("GET /api/integrations (web-search masking)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
  });

  it("should return { configured: true } for web-search connections", async () => {
    const webSearchConnection = {
      ...mockConnection,
      id: "conn-ws-1",
      type: "web-search",
      name: "Brave Search",
    };
    mockSelectFrom.mockImplementationOnce(() => Promise.resolve([webSearchConnection]));
    // No mockDecrypt override needed — maskConnectionCredentials for web-search
    // returns { configured: true } without calling decrypt

    const { GET } = await import("@/app/api/integrations/route");

    const response = await GET(makeRequest("/api/integrations"), routeContext());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body[0].credentials).toEqual({ configured: true });
    expect(body[0].credentials).not.toHaveProperty("apiKey");
  });
});

describe("POST /api/integrations/list-databases", () => {
  // The route only reads `response.json()`, so tests resolve minimal partial
  // fakes rather than full `Response` objects — type the mock's return value
  // as `Partial<Response>` to match, and cast once at the `global.fetch`
  // assignment (the only place the two shapes must meet).
  let mockFetch: ReturnType<
    typeof vi.fn<(...args: Parameters<typeof fetch>) => Promise<Partial<Response>>>
  >;
  const originalFetch = global.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    mockFetch = vi.fn();
    global.fetch = mockFetch as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "https://odoo.example.com" }),
      }),
      routeContext()
    );
    expect(response.status).toBe(401);
  });

  it("should return 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce(memberSession);
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "https://odoo.example.com" }),
      }),
      routeContext()
    );
    expect(response.status).toBe(403);
  });

  it("should return 400 when url is missing", async () => {
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({}),
      }),
      routeContext()
    );
    expect(response.status).toBe(400);
  });

  it("should return 400 when url is invalid", async () => {
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "not-a-url" }),
      }),
      routeContext()
    );
    expect(response.status).toBe(400);
  });

  it("should return databases on success", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: ["production", "staging"] }),
    });
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "https://odoo.example.com" }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.databases).toEqual(["production", "staging"]);
    expect(mockFetch).toHaveBeenCalledWith("https://odoo.example.com/web/database/list", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "call", params: {} }),
      redirect: "manual",
      signal: expect.any(AbortSignal),
    });
  });

  it("sends the request to the address the guard classified, not to a second lookup", async () => {
    // DNS rebinding: checked against a public answer, then fetched by name —
    // and the second lookup is free to say 127.0.0.1.
    mockDnsLookup
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: ["production"] }),
    });
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "https://odoo.example.com" }),
      }),
      routeContext()
    );

    expect(mockPinnedFetch).toHaveBeenCalledWith(
      "https://odoo.example.com/web/database/list",
      expect.objectContaining({ redirect: "manual" }),
      [{ address: "93.184.216.34", family: 4 }]
    );
    expect(mockDnsLookup).toHaveBeenCalledTimes(1);
  });

  it("requests nothing when the host does not resolve", async () => {
    mockDnsLookup.mockRejectedValue(
      Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" })
    );
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "https://odoo.example.com" }),
      }),
      routeContext()
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/resolve/);
    expect(mockPinnedFetch).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("should return error when fetch throws", async () => {
    mockFetch.mockRejectedValueOnce(new Error("Network error"));
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "https://odoo.example.com" }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("Could not list databases");
  });

  it("should return error when Odoo returns error response", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        error: { message: "Access denied", code: 200, data: {} },
      }),
    });
    const { POST } = await import("@/app/api/integrations/list-databases/route");

    const response = await POST(
      makeRequest("/api/integrations/list-databases", {
        method: "POST",
        body: JSON.stringify({ url: "https://odoo.example.com" }),
      }),
      routeContext()
    );
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toBe("Could not list databases");
  });
});

describe("POST /api/integrations/[connectionId]/sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    mockModels.mockResolvedValue([
      { model: "sale.order", name: "Sales Order" },
      { model: "res.partner", name: "Contact" },
      { model: "ir.model", name: "Model" }, // should be filtered out
    ]);
    mockFields.mockResolvedValue([
      { name: "name", string: "Name", type: "char", required: true, readonly: false },
    ]);
  });

  it("should return 401 when not authenticated", async () => {
    mockGetSession.mockResolvedValueOnce(null);
    const { POST } = await import("@/app/api/integrations/[connectionId]/sync/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/sync", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(401);
  });

  it("should return 404 when connection not found", async () => {
    mockSelectFrom.mockImplementationOnce(() => {
      const result = Promise.resolve<unknown[]>([]) as Promise<unknown[]> & {
        where: ReturnType<typeof vi.fn>;
      };
      result.where = vi.fn().mockResolvedValue([]);
      return result;
    });
    const { POST } = await import("@/app/api/integrations/[connectionId]/sync/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/sync", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    expect(response.status).toBe(404);
  });

  it("should sync models by probing fields_get and return count", async () => {
    mockFields.mockResolvedValue([
      { name: "name", string: "Name", type: "char", required: true, readonly: false },
    ]);
    const { POST } = await import("@/app/api/integrations/[connectionId]/sync/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/sync", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.models).toBeGreaterThan(0);
    expect(body.lastSyncAt).toBeDefined();
    // Should call fields_get for each curated model, not client.models()
    expect(mockFields).toHaveBeenCalled();
    expect(mockModels).not.toHaveBeenCalled();
  });

  it("should include resource field in audit log on sync", async () => {
    const { POST } = await import("@/app/api/integrations/[connectionId]/sync/route");

    await POST(makeRequest("/api/integrations/conn-1/sync", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });

    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: "integration:conn-1",
      })
    );
  });

  it("should return error when all models are inaccessible", async () => {
    mockFields.mockRejectedValue(new Error("AccessError"));
    const { POST } = await import("@/app/api/integrations/[connectionId]/sync/route");

    const response = await POST(makeRequest("/api/integrations/conn-1/sync", { method: "POST" }), {
      params: Promise.resolve({ connectionId: "conn-1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.success).toBe(false);
    expect(body.error).toContain("Could not access any Odoo models");
  });
});
