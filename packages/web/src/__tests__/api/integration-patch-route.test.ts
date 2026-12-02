import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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

const mockProbeIntegrationCredentials = vi.fn();
vi.mock("@/lib/integrations/probe", () => ({
  probeIntegrationCredentials: (...args: unknown[]) => mockProbeIntegrationCredentials(...args),
}));

const mockClearIntegrationAuthError = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/integrations/auth-state", () => ({
  clearIntegrationAuthError: (...args: unknown[]) => mockClearIntegrationAuthError(...args),
  setIntegrationAuthFailed: vi.fn().mockResolvedValue(undefined),
}));

const { mockUpdateSet, mockSelectWhere } = vi.hoisted(() => ({
  mockUpdateSet: vi.fn(),
  mockSelectWhere: vi.fn(),
}));

const mockOdooConnection = {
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
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: mockSelectWhere,
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: mockUpdateSet.mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ ...mockOdooConnection, name: "Test Odoo" }]),
        }),
      }),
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

vi.mock("@/lib/integrations/odoo-schema", () => {
  // The route calls odooCredentialsSchema.partial() to allow partial updates.
  // The partial schema accepts any subset of odoo fields (no required fields check).
  const partialSchema = {
    safeParse: (data: unknown) => {
      return { success: true, data };
    },
  };
  const odooCredentialsSchema = {
    partial: () => partialSchema,
    safeParse: (data: unknown) => {
      const d = data as Record<string, unknown>;
      if (
        typeof d.url === "string" &&
        d.url.startsWith("https://") &&
        d.db &&
        d.login &&
        d.apiKey
      ) {
        return { success: true, data: d };
      }
      return { success: false, error: { errors: [{ message: "Invalid credentials" }] } };
    },
  };
  return { odooCredentialsSchema };
});

vi.mock("@/lib/integrations/url-validation", () => ({
  validateExternalUrl: (url: string) => {
    if (url.startsWith("https://")) return { valid: true };
    return { valid: false, error: "URL must use HTTPS" };
  },
}));

vi.mock("@/lib/integrations/mask-credentials", () => ({
  maskConnectionCredentials: (_type: string, _creds: unknown, _decrypt: unknown) => ({
    url: "https://odoo.example.com",
    db: "prod",
    login: "admin",
  }),
}));

vi.mock("@/lib/integrations/oauth-settings", () => ({
  deleteOAuthSettings: vi.fn().mockResolvedValue(undefined),
}));

const mockRegenerateOpenClawConfig = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/openclaw-config", () => ({
  regenerateOpenClawConfig: (...args: unknown[]) => mockRegenerateOpenClawConfig(...args),
}));

import { NextRequest } from "next/server";

function makeRequest(path: string, options?: ConstructorParameters<typeof NextRequest>[1]) {
  return new NextRequest(`http://localhost:7777${path}`, options);
}

const adminSession = { user: { id: "user-1", email: "admin@test.com", role: "admin" } };

const validOdooCredentials = {
  url: "https://odoo.example.com",
  db: "prod",
  login: "admin",
  apiKey: "secret-key",
  uid: 2,
};

describe("PATCH /api/integrations/[connectionId] — credential probe", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(adminSession);
    mockSelectWhere.mockResolvedValue([mockOdooConnection]);
    mockProbeIntegrationCredentials.mockResolvedValue({ success: true });
    mockDecrypt.mockReturnValue(JSON.stringify(validOdooCredentials));
    mockEncrypt.mockReturnValue("encrypted-creds");
  });

  it("PATCH with new credentials probes upstream and updates on success", async () => {
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const newCredentials = { ...validOdooCredentials, apiKey: "new-secret-key" };
    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: newCredentials }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    expect(response.status).toBe(200);
    // Probe was called with merged credentials, plus the connection's `data`
    // column as the third arg (mcp-only concern; every other type ignores it).
    expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
      "odoo",
      expect.objectContaining({ apiKey: "new-secret-key" }),
      { data: null }
    );
    // DB update was called
    expect(mockUpdateSet).toHaveBeenCalled();
    // clearIntegrationAuthError was called
    expect(mockClearIntegrationAuthError).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "conn-1" })
    );
    // Audit log for credentials_updated was written with fields
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "integration.credentials_updated",
        resource: "integration:conn-1",
        detail: expect.objectContaining({
          fields: expect.arrayContaining(["apiKey"]),
        }),
        outcome: "success",
      })
    );
    // ONLY the credentials_updated audit fires for a credentials-only PATCH.
    // We deliberately do NOT emit an additional integration.updated event for
    // the credentials field — that would produce two audit rows per mutation
    // and force CISO filters to deduplicate.
    expect(mockAppendAuditLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "integration.updated" })
    );
    // Odoo's gating is a runtime plugin checkPermission, never baked into
    // openclaw.json — rotating its credentials doesn't need a regenerate
    // (unlike MCP, see the "mcp connections" describe block below).
    expect(mockRegenerateOpenClawConfig).not.toHaveBeenCalled();
  });

  it("PATCH with both name AND credentials emits BOTH integration.updated and integration.credentials_updated", async () => {
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({
          name: "Renamed Odoo",
          credentials: { ...validOdooCredentials, apiKey: "rotated-key" },
        }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    // integration.updated for the name change
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "integration.updated",
        detail: expect.objectContaining({
          changes: expect.objectContaining({ name: { from: "Test Odoo", to: "Renamed Odoo" } }),
        }),
      })
    );
    // The integration.updated diff must NOT include credentials — that gets
    // its own dedicated event so the change types stay separable in the log.
    const updatedCall = mockAppendAuditLog.mock.calls.find(
      (c) => (c[0] as { eventType?: string }).eventType === "integration.updated"
    );
    const updatedDetail = (updatedCall?.[0] as { detail: { changes: Record<string, unknown> } })
      .detail;
    expect(updatedDetail.changes).not.toHaveProperty("credentials");

    // Separate integration.credentials_updated event still fires
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "integration.credentials_updated" })
    );
  });

  it("PATCH with bad new credentials returns 400 with reason and writes nothing", async () => {
    mockProbeIntegrationCredentials.mockResolvedValue({
      success: false,
      reason: "Access denied",
    });

    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: validOdooCredentials }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toContain("Access denied");
    // db.update should NOT have been called
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it("audits a failed probe of new credentials, without the upstream reason or any secret", async () => {
    mockProbeIntegrationCredentials.mockResolvedValue({
      success: false,
      reason: "Access denied for admin@odoo.example.com",
    });
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: { apiKey: "rotated-key" } }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    expect(mockAppendAuditLog).toHaveBeenCalledTimes(1);
    const entry = mockAppendAuditLog.mock.calls[0]![0];
    expect(entry).toMatchObject({
      eventType: "integration.credentials_updated",
      outcome: "failure",
      detail: { id: "conn-1", name: "Test Odoo", reason: "probe_failed", fields: ["apiKey"] },
    });
    // The destination did not move, so there is no diff to record.
    expect(entry.detail).not.toHaveProperty("destinationChange");
    // The upstream reason is the provider's text (it can name the login); the
    // response carries it, the immutable row does not.
    expect(JSON.stringify(entry)).not.toContain("admin@odoo.example.com");
    expect(JSON.stringify(entry)).not.toContain("rotated-key");
  });

  it("PATCH on google connection rejects credentials field", async () => {
    const googleConnection = {
      ...mockOdooConnection,
      id: "conn-google-1",
      type: "google",
    };
    mockSelectWhere.mockResolvedValueOnce([googleConnection]);

    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-google-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: { accessToken: "x" } }),
      }),
      { params: Promise.resolve({ connectionId: "conn-google-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toMatch(/Google|OAuth|Reconnect/i);
    // Probe should not have been called
    expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
    // DB update should not have been called
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it("PATCH on microsoft connection rejects credentials field with the same Reconnect guidance as google", async () => {
    const microsoftConnection = {
      ...mockOdooConnection,
      id: "conn-microsoft-1",
      type: "microsoft",
    };
    mockSelectWhere.mockResolvedValueOnce([microsoftConnection]);

    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-microsoft-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: { accessToken: "x" } }),
      }),
      { params: Promise.resolve({ connectionId: "conn-microsoft-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(400);
    // Must NOT fall through to the generic "Unknown connection type" branch —
    // microsoft is an OAuth provider just like google and needs the same
    // actionable "use Reconnect" guidance, not a misleading unknown-type error.
    expect(body.error).not.toMatch(/Unknown connection type/i);
    expect(body.error).toMatch(/Microsoft|OAuth|Reconnect/i);
    // Probe should not have been called
    expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
    // DB update should not have been called
    expect(mockUpdateSet).not.toHaveBeenCalled();
  });

  it("PATCH with only name (no credentials) skips probe and updates normally", async () => {
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ name: "New Name" }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    expect(response.status).toBe(200);
    // Probe should NOT have been called
    expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
    // DB update was still called (for name change)
    expect(mockUpdateSet).toHaveBeenCalled();
    // No credentials_updated audit log
    expect(mockAppendAuditLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "integration.credentials_updated" })
    );
  });

  it("persists freshCredentials returned by probe (e.g. new uid after login change)", async () => {
    // When the user changes their Odoo login, the stored uid becomes stale.
    // The probe re-authenticates and returns the fresh uid; the route must
    // merge that into the encrypted credentials so future syncs use it.
    mockProbeIntegrationCredentials.mockResolvedValue({
      success: true,
      freshCredentials: { uid: 99 },
    });

    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({
          credentials: { ...validOdooCredentials, login: "new-user", apiKey: "new-key" },
        }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    // encrypt() must have been called with JSON containing the FRESH uid (99),
    // not the stale stored uid (2).
    const encryptedPayload = mockEncrypt.mock.calls[0]?.[0] as string;
    const persistedCreds = JSON.parse(encryptedPayload);
    expect(persistedCreds.uid).toBe(99);
    expect(persistedCreds.login).toBe("new-user");
    expect(persistedCreds.apiKey).toBe("new-key");
  });

  describe("a stored Odoo API key never follows the connection to a new destination", () => {
    it("refuses a new URL without the API key: 422 on apiKey, no probe, no write, a failure audit", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { url: "https://attacker.example" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-1" }) }
      );

      expect(response.status).toBe(422);
      const body = await response.json();
      expect(body.details.fieldErrors.apiKey).toEqual([
        "Enter the API key again when you change the URL or database — the stored key is never sent to a new destination.",
      ]);
      // The stored login + key never reach OdooClient.authenticate.
      expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(mockAppendAuditLog).toHaveBeenCalledTimes(1);
      const entry = mockAppendAuditLog.mock.calls[0]![0];
      expect(entry).toMatchObject({
        eventType: "integration.credentials_updated",
        resource: "integration:conn-1",
        outcome: "failure",
        detail: {
          id: "conn-1",
          name: "Test Odoo",
          reason: "secret_required_for_new_destination",
          // The submitted field names, like every other row of this event —
          // never their values.
          fields: ["url"],
          destinationChange: {
            url: { from: "https://odoo.example.com", to: "https://attacker.example" },
          },
        },
      });
      expect(JSON.stringify(entry)).not.toContain("secret-key");
    });

    it("caps each audited URL so a 3 KB path cannot push reason and destinationChange into a truncation summary", async () => {
      const { truncateDetail } = await vi.importActual<typeof import("@/lib/audit")>("@/lib/audit");
      mockDecrypt.mockReturnValueOnce(
        JSON.stringify({
          url: `https://odoo.example.com/${"a".repeat(3000)}`,
          db: "prod",
          login: "admin",
          apiKey: "secret-key",
          uid: 2,
        })
      );
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-1", {
          method: "PATCH",
          body: JSON.stringify({
            credentials: { url: `https://attacker.example/${"b".repeat(3000)}` },
          }),
        }),
        { params: Promise.resolve({ connectionId: "conn-1" }) }
      );

      expect(response.status).toBe(422);
      const stored = truncateDetail(mockAppendAuditLog.mock.calls[0]![0].detail);
      expect(stored).not.toHaveProperty("_truncated");
      expect(stored).toMatchObject({ reason: "secret_required_for_new_destination" });
      const { from, to } = (stored as { destinationChange: { url: { from: string; to: string } } })
        .destinationChange.url;
      expect(from.startsWith("https://odoo.example.com/aaa")).toBe(true);
      expect(to.startsWith("https://attacker.example/bbb")).toBe(true);
      for (const value of [from, to]) {
        expect(new TextEncoder().encode(value).length).toBeLessThanOrEqual(256);
        expect(value.endsWith("…")).toBe(true);
      }
    });

    it("reports an invalid URL as invalid rather than asking for the key", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { url: "http://odoo.example.com" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-1" }) }
      );

      expect(response.status).toBe(400);
      expect((await response.json()).error).toBe("URL must use HTTPS");
      expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
    });

    it("refuses a new database without the API key", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { db: "someone-elses-db" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-1" }) }
      );

      expect(response.status).toBe(422);
      expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
    });

    it("keeps the stored key for an unchanged destination (trailing slash) and a changed login", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-1", {
          method: "PATCH",
          body: JSON.stringify({
            credentials: { url: "https://odoo.example.com/", db: "prod", login: "bob" },
          }),
        }),
        { params: Promise.resolve({ connectionId: "conn-1" }) }
      );

      expect(response.status).toBe(200);
      expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
        "odoo",
        expect.objectContaining({ login: "bob", apiKey: "secret-key" }),
        { data: null }
      );
    });

    it("lets a new URL through with a fresh key, and records the change on the success audit", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-1", {
          method: "PATCH",
          body: JSON.stringify({
            credentials: { url: "https://odoo2.example.com", apiKey: "fresh-key" },
          }),
        }),
        { params: Promise.resolve({ connectionId: "conn-1" }) }
      );

      expect(response.status).toBe(200);
      expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
        "odoo",
        expect.objectContaining({ url: "https://odoo2.example.com", apiKey: "fresh-key" }),
        { data: null }
      );
      const entry = mockAppendAuditLog.mock.calls.find(
        (c) => (c[0] as { eventType?: string }).eventType === "integration.credentials_updated"
      )![0];
      expect(entry.outcome).toBe("success");
      expect(entry.detail.destinationChange).toEqual({
        url: { from: "https://odoo.example.com", to: "https://odoo2.example.com" },
      });
      expect(JSON.stringify(entry)).not.toContain("fresh-key");
    });

    // A fresh key sent to a new destination that then rejected it: the secret
    // DID leave the building, so the attempt belongs in the trail as much as
    // the refusal above does.
    it("audits a probe that failed against a new destination, naming where the key went", async () => {
      mockProbeIntegrationCredentials.mockResolvedValue({
        success: false,
        reason: "Authentication failed. Please verify your login and API key.",
      });
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-1", {
          method: "PATCH",
          body: JSON.stringify({
            credentials: { url: "https://odoo2.example.com", apiKey: "fresh-key" },
          }),
        }),
        { params: Promise.resolve({ connectionId: "conn-1" }) }
      );

      expect(response.status).toBe(400);
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(mockAppendAuditLog).toHaveBeenCalledTimes(1);
      const entry = mockAppendAuditLog.mock.calls[0]![0];
      expect(entry).toMatchObject({
        actorType: "user",
        actorId: "user-1",
        eventType: "integration.credentials_updated",
        resource: "integration:conn-1",
        outcome: "failure",
        error: { message: "The new credentials could not be verified." },
        detail: {
          id: "conn-1",
          name: "Test Odoo",
          reason: "probe_failed",
          fields: ["url", "apiKey"],
          destinationChange: {
            url: { from: "https://odoo.example.com", to: "https://odoo2.example.com" },
          },
        },
      });
      expect(JSON.stringify(entry)).not.toContain("fresh-key");
      expect(JSON.stringify(entry)).not.toContain("secret-key");
    });
  });

  describe("imap connections", () => {
    const mockImapConnection = {
      ...mockOdooConnection,
      id: "conn-imap-1",
      type: "imap",
      name: "Team Mailbox",
    };
    const existingImapCredentials = {
      imapHost: "imap.example.com",
      imapPort: 993,
      smtpHost: "smtp.example.com",
      smtpPort: 587,
      username: "team@example.com",
      password: "old-app-password",
      security: "tls",
    };

    beforeEach(() => {
      mockSelectWhere.mockResolvedValue([mockImapConnection]);
      mockDecrypt.mockReturnValue(JSON.stringify(existingImapCredentials));
      mockUpdateSet.mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([mockImapConnection]),
        }),
      });
    });

    it("PATCH with a valid partial merges, probes, clears the auth error, and returns 200", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-imap-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { password: "new-app-password" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
      );

      expect(response.status).toBe(200);
      // Probe was called with the merged blob (existing fields + new password),
      // and ports stay numeric so the plugin's strict typeof-number shape holds.
      expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
        "imap",
        expect.objectContaining({
          imapHost: "imap.example.com",
          imapPort: 993,
          smtpPort: 587,
          username: "team@example.com",
          password: "new-app-password",
        }),
        { data: null }
      );
      // Persisted blob keeps numeric ports.
      const encryptedPayload = mockEncrypt.mock.calls[0]?.[0] as string;
      const persisted = JSON.parse(encryptedPayload);
      expect(persisted.imapPort).toBe(993);
      expect(persisted.smtpPort).toBe(587);
      expect(persisted.password).toBe("new-app-password");
      // Auth error cleared + dedicated credentials_updated audit row with key NAMES only.
      expect(mockClearIntegrationAuthError).toHaveBeenCalledWith(
        expect.objectContaining({ connectionId: "conn-imap-1" })
      );
      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "integration.credentials_updated",
          detail: expect.objectContaining({ fields: ["password"] }),
          outcome: "success",
        })
      );
    });

    // Corrected expectation: this test used to change `imapHost` without a
    // password and assert the stored password was merged in — i.e. that the
    // stored password follows the mailbox to a new server, which is the leak
    // this PR closes. The merge itself is still pinned, through a field that
    // is not a destination.
    it("PATCH omitting password keeps the existing password via merge", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      await PATCH(
        makeRequest("/api/integrations/conn-imap-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { username: "support@example.com" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
      );

      const encryptedPayload = mockEncrypt.mock.calls[0]?.[0] as string;
      const persisted = JSON.parse(encryptedPayload);
      expect(persisted.username).toBe("support@example.com");
      // Untouched password preserved from the decrypted existing blob.
      expect(persisted.password).toBe("old-app-password");
    });

    describe("a stored password never follows the mailbox to a new server", () => {
      it("refuses a new IMAP host without the password: 422 on password, no probe, no write, a failure audit", async () => {
        const emailNamedConn = { ...mockImapConnection, name: "team@example.com" };
        mockSelectWhere.mockResolvedValue([emailNamedConn]);
        const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

        const response = await PATCH(
          makeRequest("/api/integrations/conn-imap-1", {
            method: "PATCH",
            body: JSON.stringify({ credentials: { imapHost: "imap.attacker.example" } }),
          }),
          { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
        );

        expect(response.status).toBe(422);
        const body = await response.json();
        expect(body.details.fieldErrors.password).toEqual([
          "Enter the password again when you change the server, a port or the security setting — the stored password is never sent to a new destination.",
        ]);
        expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
        expect(mockUpdateSet).not.toHaveBeenCalled();
        expect(mockAppendAuditLog).toHaveBeenCalledTimes(1);
        const entry = mockAppendAuditLog.mock.calls[0]![0];
        expect(entry).toMatchObject({
          eventType: "integration.credentials_updated",
          resource: "integration:conn-imap-1",
          outcome: "failure",
          detail: {
            id: "conn-imap-1",
            name: "<email-redacted>",
            reason: "secret_required_for_new_destination",
            fields: ["imapHost"],
            destinationChange: {
              imapHost: { from: "imap.example.com", to: "imap.attacker.example" },
            },
          },
        });
        expect(JSON.stringify(entry)).not.toContain("team@example.com");
        expect(JSON.stringify(entry)).not.toContain("old-app-password");
      });

      it.each([
        ["smtpHost", "smtp.attacker.example"],
        ["imapPort", 143],
        ["smtpPort", 2525],
        ["security", "none"],
      ])("refuses a changed %s without the password", async (field, value) => {
        const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

        const response = await PATCH(
          makeRequest("/api/integrations/conn-imap-1", {
            method: "PATCH",
            body: JSON.stringify({ credentials: { [field]: value } }),
          }),
          { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
        );

        expect(response.status).toBe(422);
        expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
        expect(mockUpdateSet).not.toHaveBeenCalled();
      });

      it("accepts the dialog's prefilled, unchanged server fields without a password", async () => {
        const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

        const response = await PATCH(
          makeRequest("/api/integrations/conn-imap-1", {
            method: "PATCH",
            body: JSON.stringify({
              credentials: {
                imapHost: "IMAP.example.com",
                imapPort: "993",
                smtpHost: "smtp.example.com",
                smtpPort: "587",
                security: "tls",
                senderName: "Team",
              },
            }),
          }),
          { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
        );

        expect(response.status).toBe(200);
      });

      it("lets a new server through with a fresh password, probing with that password", async () => {
        const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

        const response = await PATCH(
          makeRequest("/api/integrations/conn-imap-1", {
            method: "PATCH",
            body: JSON.stringify({
              credentials: { imapHost: "imap2.example.com", password: "fresh-password" },
            }),
          }),
          { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
        );

        expect(response.status).toBe(200);
        expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
          "imap",
          expect.objectContaining({ imapHost: "imap2.example.com", password: "fresh-password" }),
          { data: null }
        );
        expect(mockAppendAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({
            eventType: "integration.credentials_updated",
            outcome: "success",
            detail: expect.objectContaining({
              destinationChange: {
                imapHost: { from: "imap.example.com", to: "imap2.example.com" },
              },
            }),
          })
        );
      });
    });

    it("PATCH with an out-of-range port returns 400 structured validation and writes nothing", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-imap-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { imapPort: 999999 } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
      );

      expect(response.status).toBe(400);
      // Must not fall through to the "Unknown connection type: imap" branch.
      const body = await response.json();
      expect(JSON.stringify(body)).not.toMatch(/Unknown connection type/i);
      expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
      expect(mockUpdateSet).not.toHaveBeenCalled();
    });

    it("PATCH with senderName merges it into the encrypted credentials blob", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-imap-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { senderName: "Team Support" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
      );

      expect(response.status).toBe(200);
      expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
        "imap",
        expect.objectContaining({ senderName: "Team Support" }),
        { data: null }
      );
      const encryptedPayload = mockEncrypt.mock.calls[0]?.[0] as string;
      const persisted = JSON.parse(encryptedPayload);
      expect(persisted.senderName).toBe("Team Support");
      // Existing fields are preserved via merge.
      expect(persisted.imapHost).toBe("imap.example.com");
    });

    it("scrubs an email-shaped connection name from the credentials_updated audit detail", async () => {
      // IMAP connections default their name to the mailbox address at create
      // time. That email-shaped name must not propagate raw into the
      // append-only audit row when credentials are later edited.
      const emailNamedConn = { ...mockImapConnection, name: "team@example.com" };
      mockSelectWhere.mockResolvedValue([emailNamedConn]);
      mockUpdateSet.mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([emailNamedConn]),
        }),
      });

      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      await PATCH(
        makeRequest("/api/integrations/conn-imap-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { password: "new-app-password" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
      );

      const credCall = mockAppendAuditLog.mock.calls.find(
        (c) => (c[0] as { eventType?: string }).eventType === "integration.credentials_updated"
      );
      expect(credCall).toBeDefined();
      expect(JSON.stringify(credCall![0].detail)).not.toContain("team@example.com");
      expect(credCall![0].detail.name).toBe("<email-redacted>");
    });

    it("scrubs an email address from a changed description in the audit detail", async () => {
      const described = { ...mockImapConnection, description: "Ask anna@example.com" };
      mockSelectWhere.mockResolvedValue([described]);
      mockUpdateSet.mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi
            .fn()
            .mockResolvedValue([{ ...described, description: "Ask bob@example.com" }]),
        }),
      });

      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      await PATCH(
        makeRequest("/api/integrations/conn-imap-1", {
          method: "PATCH",
          body: JSON.stringify({ description: "Ask bob@example.com" }),
        }),
        { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
      );

      // The connection itself keeps what the admin typed; only the row is scrubbed.
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ description: "Ask bob@example.com" })
      );
      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "integration.updated",
          detail: expect.objectContaining({
            changes: {
              description: { from: "Ask <email-redacted>", to: "Ask <email-redacted>" },
            },
          }),
        })
      );
    });

    it("PATCH with a CR/LF senderName returns 400 and writes nothing", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-imap-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { senderName: "x\r\nBcc: evil@example.com" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-imap-1" }) }
      );

      expect(response.status).toBe(400);
      expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
      expect(mockUpdateSet).not.toHaveBeenCalled();
    });
  });

  describe("mcp connections", () => {
    const mockMcpData = {
      type: "mcp",
      preset: "github",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      tools: [],
      lastSyncAt: "2026-01-01T00:00:00.000Z",
    };
    const mockMcpConnection = {
      ...mockOdooConnection,
      id: "conn-mcp-1",
      type: "mcp",
      name: "GitHub",
      data: mockMcpData,
    };
    const existingMcpCredentials = { token: "old-token" };

    beforeEach(() => {
      vi.stubEnv("PINCHY_MCP_ENABLED", "1");
      mockSelectWhere.mockResolvedValue([mockMcpConnection]);
      mockDecrypt.mockReturnValue(JSON.stringify(existingMcpCredentials));
      mockUpdateSet.mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([mockMcpConnection]),
        }),
      });
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("returns 404 with the MCP flag off, before probing, writing or auditing", async () => {
      vi.stubEnv("PINCHY_MCP_ENABLED", undefined);
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-mcp-1", {
          method: "PATCH",
          body: JSON.stringify({ name: "Renamed", credentials: { token: "new-token" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-mcp-1" }) }
      );

      expect(response.status).toBe(404);
      expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(mockAppendAuditLog).not.toHaveBeenCalled();
    });

    it("PATCH with a rotated token validates via mcpEditSchema, probes with connection.data as the third arg, and persists", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-mcp-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { token: "new-token" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-mcp-1" }) }
      );

      expect(response.status).toBe(200);
      // The probe registry (probe.ts) needs connection.data to reach the
      // stored url/transport/extraHeaders — the route must pass it through.
      expect(mockProbeIntegrationCredentials).toHaveBeenCalledWith(
        "mcp",
        expect.objectContaining({ token: "new-token" }),
        { data: mockMcpData }
      );
      const encryptedPayload = mockEncrypt.mock.calls[0]?.[0] as string;
      expect(JSON.parse(encryptedPayload).token).toBe("new-token");
      // The PATCH itself must NOT regenerate openclaw.json. For MCP a
      // credential edit can only change the token (mcpEditSchema is
      // token-only), and the token never enters the config — the proxy
      // fetches it per request — so the emitted config is byte-identical.
      // The one config-relevant thing a credential edit CAN do is recover the
      // connection from auth_failed, and that regen is triggered by
      // clearIntegrationAuthError at the status transition itself (see
      // auth-state.ts + auth-state.test.ts). auth-state is mocked here, so
      // this asserts the route adds nothing of its own on top.
      expect(mockRegenerateOpenClawConfig).not.toHaveBeenCalled();
    });

    it("PATCH with an unknown key in credentials is rejected by mcpEditSchema (strict) before probing", async () => {
      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-mcp-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { token: "new-token", extraHeaders: {} } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-mcp-1" }) }
      );

      expect(response.status).toBe(400);
      expect(mockProbeIntegrationCredentials).not.toHaveBeenCalled();
      expect(mockUpdateSet).not.toHaveBeenCalled();
    });

    it("PATCH with bad token credentials returns 400 with reason and writes nothing", async () => {
      mockProbeIntegrationCredentials.mockResolvedValue({
        success: false,
        reason: "The server rejected this token. Check that it's still valid, then reconnect.",
      });

      const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

      const response = await PATCH(
        makeRequest("/api/integrations/conn-mcp-1", {
          method: "PATCH",
          body: JSON.stringify({ credentials: { token: "bad-token" } }),
        }),
        { params: Promise.resolve({ connectionId: "conn-mcp-1" }) }
      );
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body.error).toMatch(/rejected this token/);
      expect(mockUpdateSet).not.toHaveBeenCalled();
      expect(mockRegenerateOpenClawConfig).not.toHaveBeenCalled();
    });
  });

  it("returns 409 when credentials were updated concurrently (optimistic lock)", async () => {
    // Simulate concurrent update: db.update returns 0 rows
    mockUpdateSet.mockReturnValueOnce({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      }),
    });

    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({ credentials: validOdooCredentials }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );
    const body = await response.json();

    expect(response.status).toBe(409);
    expect(body.error).toMatch(/concurrent/i);
    // Probe still ran before the write
    expect(mockProbeIntegrationCredentials).toHaveBeenCalled();
  });

  it("audits a credential update that lost the compare-and-swap as a failure", async () => {
    mockUpdateSet.mockReturnValueOnce({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      }),
    });
    const { PATCH } = await import("@/app/api/integrations/[connectionId]/route");

    const response = await PATCH(
      makeRequest("/api/integrations/conn-1", {
        method: "PATCH",
        body: JSON.stringify({
          credentials: { url: "https://odoo2.example.com", apiKey: "fresh-key" },
        }),
      }),
      { params: Promise.resolve({ connectionId: "conn-1" }) }
    );

    expect(response.status).toBe(409);
    // Nothing was written: no success row, and the auth error stays as it was.
    expect(mockClearIntegrationAuthError).not.toHaveBeenCalled();
    expect(mockAppendAuditLog).toHaveBeenCalledTimes(1);
    const entry = mockAppendAuditLog.mock.calls[0]![0];
    expect(entry).toMatchObject({
      actorType: "user",
      actorId: "user-1",
      eventType: "integration.credentials_updated",
      resource: "integration:conn-1",
      outcome: "failure",
      error: { message: "Credentials were updated concurrently, please try again" },
      detail: {
        id: "conn-1",
        name: "Test Odoo",
        reason: "credentials_changed_during_save",
        fields: ["url", "apiKey"],
        destinationChange: {
          url: { from: "https://odoo.example.com", to: "https://odoo2.example.com" },
        },
      },
    });
    expect(JSON.stringify(entry)).not.toContain("fresh-key");
    expect(JSON.stringify(entry)).not.toContain("secret-key");
  });
});
