import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

// ── Mocks ────────────────────────────────────────────────────────────────

vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return {
    ...actual,
    appendAuditLog: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/lib/api-auth", () => ({
  requireAdmin: vi.fn(),
}));

vi.mock("@/lib/invites", () => ({
  createInvite: vi.fn(),
}));

vi.mock("@/lib/settings", () => ({
  getAllSettings: vi.fn().mockResolvedValue([]),
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
  // recalculateTelegramAllowStores (triggered as a side effect) batches
  // bot-token lookups via getSettingsByPrefix now — no bots in this test (#261).
  getSettingsByPrefix: vi.fn().mockResolvedValue(new Map()),
}));

// setup/provider resolves Smithers' model through the live-availability wrapper
// (#883); mock it directly (like the other setup/provider route tests) so this
// audit test stays decoupled from the wrapper's internal live-catalog fetch.
vi.mock("@/lib/model-resolver/resolve-available", () => ({
  resolveAvailableModelForTemplate: vi.fn().mockResolvedValue({
    model: "anthropic/claude-sonnet-4-6",
    reason: "balanced",
    fallbackUsed: false,
  }),
}));

vi.mock("@/lib/provider-models", () => ({
  resetCache: vi.fn(),
  getDefaultModel: vi.fn().mockResolvedValue("anthropic/claude-haiku-4-5-20251001"),
  fetchOllamaLocalModelsFromUrl: vi.fn().mockResolvedValue([
    {
      id: "ollama/qwen2.5:7b",
      name: "qwen2.5:7b",
      parameterSize: "7B",
      compatible: true,
      capabilities: { tools: true, vision: false, completion: true, thinking: false },
    },
  ]),
}));

vi.mock("@/lib/providers", () => ({
  validateProviderKey: vi.fn().mockResolvedValue({ valid: true }),
  PROVIDERS: {
    anthropic: {
      name: "Anthropic",
      authType: "api-key",
      settingsKey: "anthropic_api_key",
      envVar: "ANTHROPIC_API_KEY",
      defaultModel: "anthropic/claude-haiku-4-5-20251001",
      placeholder: "sk-ant-...",
    },
    openai: {
      name: "OpenAI",
      authType: "api-key",
      settingsKey: "openai_api_key",
      envVar: "OPENAI_API_KEY",
      defaultModel: "openai/gpt-5.4-mini",
      placeholder: "sk-...",
    },
    google: {
      name: "Google",
      authType: "api-key",
      settingsKey: "google_api_key",
      envVar: "GEMINI_API_KEY",
      defaultModel: "google/gemini-2.5-flash",
      placeholder: "AIza...",
    },
    "ollama-cloud": {
      name: "Ollama Cloud",
      authType: "api-key",
      settingsKey: "ollama_cloud_api_key",
      envVar: "OLLAMA_CLOUD_API_KEY",
      defaultModel: "ollama-cloud/gemini-3-flash-preview",
      placeholder: "sk-...",
    },
  },
}));

vi.mock("@/lib/openclaw-config", () => ({
  regenerateOpenClawConfig: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/workspace", () => ({
  deleteWorkspace: vi.fn(),
}));

vi.mock("@/lib/domain", () => ({
  getDomain: vi.fn().mockResolvedValue(null),
  // auth.ts reads it in trustedOrigins when Better Auth initialises.
  getCachedDomain: vi.fn(() => null),
}));

vi.mock("@/db", () => {
  const db: Record<string, unknown> = {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue(undefined),
      }),
    }),
    query: {
      agents: {
        findFirst: vi.fn().mockResolvedValue({
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-sonnet-4-20250514",
        }),
      },
    },
  };
  // Default: run the callback against the SAME db object, so tx.update /
  // tx.delete are the exact mocks above and existing per-test overrides via
  // db.update/db.delete.mockReturnValueOnce keep working unchanged.
  db.transaction = vi.fn((cb: (tx: unknown) => unknown) => cb(db));
  return { db };
});

import { appendAuditLog } from "@/lib/audit";
import { requireAdmin } from "@/lib/api-auth";
import { createInvite } from "@/lib/invites";
import { db } from "@/db";
import { mockSession } from "@/test-helpers/auth";

const adminSession = mockSession({
  user: { id: "admin-1", email: "admin@test.com", role: "admin" },
});

// ── user.invited: POST /api/users/invite ─────────────────────────────────

describe("audit: POST /api/users/invite", () => {
  let POST: typeof import("@/app/api/users/invite/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(requireAdmin).mockResolvedValue(adminSession);

    vi.mocked(createInvite).mockResolvedValue({
      id: "invite-1",
      email: "newuser@test.com",
      role: "member",
      type: "invite",
      token: "abc123",
      createdAt: new Date(),
      expiresAt: new Date(),
    } as never);

    const mod = await import("@/app/api/users/invite/route");
    POST = mod.POST;
  });

  it("logs user.invited audit event with redacted email (no plaintext PII)", async () => {
    vi.stubEnv("AUDIT_HMAC_SECRET", "f".repeat(64));
    const request = new NextRequest("http://localhost:7777/api/users/invite", {
      method: "POST",
      body: JSON.stringify({ email: "newuser@test.com", role: "member" }),
    });

    const response = await POST(request);
    expect(response.status).toBe(201);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "admin-1",
      eventType: "user.invited",
      outcome: "success",
      detail: {
        emailHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        emailPreview: "ne…er@test.com",
        role: "member",
      },
    });
  });

  it("does not log audit event when invite fails (bad role)", async () => {
    const request = new NextRequest("http://localhost:7777/api/users/invite", {
      method: "POST",
      body: JSON.stringify({ role: "superadmin" }),
    });

    const response = await POST(request);
    expect(response.status).toBe(400);

    expect(appendAuditLog).not.toHaveBeenCalled();
  });
});

// ── user.deleted: DELETE /api/users/[userId] ─────────────────────────────

describe("audit: DELETE /api/users/[userId]", () => {
  let DELETE: typeof import("@/app/api/users/[userId]/route").DELETE;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(requireAdmin).mockResolvedValue(adminSession);

    const mod = await import("@/app/api/users/[userId]/route");
    DELETE = mod.DELETE;
  });

  it("logs user.deleted audit event on successful deletion", async () => {
    // Mock: select personal agents returns empty
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    // Mock: update returns the deactivated user (name only — email must NOT
    // surface in audit detail per GDPR Art. 17).
    vi.mocked(db.update).mockReturnValueOnce({
      set: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnValue({
        returning: vi
          .fn()
          .mockResolvedValue([{ id: "user-1", name: "Deleted User", email: "deleted@test.com" }]),
      }),
    } as never);

    const request = new NextRequest("http://localhost:7777/api/users/user-1", { method: "DELETE" });

    const response = await DELETE(request, {
      params: Promise.resolve({ userId: "user-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "admin-1",
      eventType: "user.deleted",
      resource: "user:user-1",
      outcome: "success",
      detail: { name: "Deleted User", personalAgents: [], channelLinksCleared: 0 },
    });
  });

  it("does not log audit event when user not found", async () => {
    // Mock: select personal agents returns empty
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    // Mock: update returns empty (user not found)
    vi.mocked(db.update).mockReturnValueOnce({
      set: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([]),
      }),
    } as never);

    const request = new NextRequest("http://localhost:7777/api/users/nonexistent", {
      method: "DELETE",
    });

    const response = await DELETE(request, {
      params: Promise.resolve({ userId: "nonexistent" }),
    });
    expect(response.status).toBe(404);

    expect(appendAuditLog).not.toHaveBeenCalled();
  });
});

// ── config.changed: POST /api/setup/provider ─────────────────────────────

describe("audit: POST /api/setup/provider", () => {
  let POST: typeof import("@/app/api/setup/provider/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    // setup/provider uses requireAdmin directly — mock it to return session
    vi.mocked(requireAdmin).mockResolvedValue(
      mockSession({ user: { id: "admin-1", email: "admin@test.com", role: "admin" } })
    );

    const mod = await import("@/app/api/setup/provider/route");
    POST = mod.POST;
  });

  it("logs config.changed audit event on successful provider setup", async () => {
    const request = new Request("http://localhost/api/setup/provider", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "anthropic", apiKey: "sk-ant-valid" }),
    });

    const response = await POST(request as any);
    expect(response.status).toBe(200);

    // CLAUDE.md convention: snapshot human-readable name + id, plus enough
    // structure to know whether the change involved a key or a URL.
    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "admin-1",
      eventType: "config.changed",
      outcome: "success",
      detail: {
        provider: { id: "anthropic", name: "Anthropic" },
        authType: "api-key",
        // Records whether the setting also reached the OpenClaw runtime (#880).
        configRegenerated: true,
      },
    });
  });

  it("does not log audit event when provider is invalid", async () => {
    const request = new Request("http://localhost/api/setup/provider", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "unknown", apiKey: "key" }),
    });

    const response = await POST(request as any);
    expect(response.status).toBe(400);

    expect(appendAuditLog).not.toHaveBeenCalled();
  });
});

// ── POST /api/settings refuses keys with their own route ───────────────────────────────────

describe("audit: POST /api/settings", () => {
  let POST: typeof import("@/app/api/settings/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(requireAdmin).mockResolvedValue(adminSession);

    const mod = await import("@/app/api/settings/route");
    POST = mod.POST;
  });

  it("writes no audit row and no setting for a key outside the allow-list", async () => {
    const request = new NextRequest("http://localhost/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: "default_provider", value: "openai" }),
    });

    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(appendAuditLog).not.toHaveBeenCalled();
  });
});
