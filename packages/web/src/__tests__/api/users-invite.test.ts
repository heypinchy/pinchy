import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { mockSession } from "@/test-helpers/auth";

// ── Mocks ────────────────────────────────────────────────────────────────

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock("@/lib/api-auth", () => ({
  requireAdmin: vi.fn(),
}));

vi.mock("@/lib/invites", () => ({
  createInvite: vi.fn(),
}));

vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return {
    ...actual,
    appendAuditLog: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock("@/lib/enterprise", () => ({
  getLicenseStatus: vi.fn(),
}));

vi.mock("@/lib/seat-usage", () => ({
  getSeatUsage: vi.fn(),
}));

vi.mock("@/lib/domain", () => ({
  getDomain: vi.fn().mockResolvedValue(null),
  // auth.ts reads it in trustedOrigins when Better Auth initialises.
  getCachedDomain: vi.fn(() => null),
}));

vi.mock("@/db", () => ({
  db: {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    }),
  },
}));

vi.mock("drizzle-orm", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    inArray: vi.fn(),
  };
});

import { requireAdmin } from "@/lib/api-auth";
import { createInvite } from "@/lib/invites";
import { appendAuditLog } from "@/lib/audit";
import { getAuditWriteFailedCount, resetAuditWriteFailedCount } from "@/lib/audit-deferred";
import { getLicenseStatus } from "@/lib/enterprise";
import { getSeatUsage } from "@/lib/seat-usage";
import { getDomain } from "@/lib/domain";

function makeRequest(body: object) {
  return new NextRequest("http://localhost/api/users/invite", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

describe("POST /api/users/invite — seat cap", () => {
  let POST: typeof import("@/app/api/users/invite/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    // redactEmail() runs while the audit entry is built, before it is deferred.
    vi.stubEnv("AUDIT_HMAC_SECRET", "f".repeat(64));
    vi.mocked(requireAdmin).mockResolvedValue(
      mockSession({ user: { id: "admin-1", role: "admin" } })
    );
    vi.mocked(createInvite).mockResolvedValue({
      id: "inv-1",
      tokenHash: "h",
    } as never);
    const mod = await import("@/app/api/users/invite/route");
    POST = mod.POST;
  });

  it("still creates invites at 100% (first grace seat — § 5 soft cap)", async () => {
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 10,
      features: ["enterprise"],
    });
    vi.mocked(getSeatUsage).mockResolvedValue({
      used: 10,
      max: 10,
      available: 0,
      unlimited: false,
      activeUsers: 8,
      pendingInvites: 2,
    });
    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));
    expect(res.status).toBe(201);
    expect(createInvite).toHaveBeenCalled();
  });

  it("still creates invites inside the grace window (11 of 10 seats)", async () => {
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 10,
      features: ["enterprise"],
    });
    vi.mocked(getSeatUsage).mockResolvedValue({
      used: 11,
      max: 10,
      available: 0,
      unlimited: false,
      activeUsers: 11,
      pendingInvites: 0,
    });
    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));
    expect(res.status).toBe(201);
    expect(createInvite).toHaveBeenCalled();
  });

  it("returns a structured 403 beyond the grace cap (12 of 10 seats)", async () => {
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 10,
      features: ["enterprise"],
    });
    vi.mocked(getSeatUsage).mockResolvedValue({
      used: 12,
      max: 10,
      available: 0,
      unlimited: false,
      activeUsers: 12,
      pendingInvites: 0,
    });
    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toBe("Seat limit reached");
    expect(body.seatsUsed).toBe(12);
    expect(body.maxUsers).toBe(10);
    expect(body.graceCap).toBe(12);
    expect(body.message).toContain("sales@heypinchy.com");
    expect(createInvite).not.toHaveBeenCalled();
  });

  it("logs an audit event with outcome=failure when blocked", async () => {
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 5,
      features: ["enterprise"],
    });
    vi.mocked(getSeatUsage).mockResolvedValue({
      used: 6,
      max: 5,
      available: 0,
      unlimited: false,
      activeUsers: 6,
      pendingInvites: 0,
    });
    await POST(makeRequest({ email: "new@test.com", role: "member" }));
    // after() runs synchronously in tests (see test-setup.ts)
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "user",
        actorId: "admin-1",
        eventType: "user.invite_blocked",
        outcome: "failure",
        error: { message: "Seat cap reached" },
        detail: expect.objectContaining({
          emailHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          emailPreview: "new@test.com",
          role: "member",
          reason: "seat_cap",
          seatsUsed: 6,
          maxUsers: 5,
          graceCap: 6,
        }),
      })
    );

    const call = vi
      .mocked(appendAuditLog)
      .mock.calls.find(([entry]) => entry.eventType === "user.invite_blocked");
    const detail = call![0].detail as Record<string, unknown>;
    expect(detail).not.toHaveProperty("email");
  });

  it("creates the invite when below the cap", async () => {
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 10,
      features: ["enterprise"],
    });
    vi.mocked(getSeatUsage).mockResolvedValue({
      used: 3,
      max: 10,
      available: 7,
      unlimited: false,
      activeUsers: 3,
      pendingInvites: 0,
    });
    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));
    expect(res.status).toBe(201);
    expect(createInvite).toHaveBeenCalled();
  });

  it("logs user.invited with redacted email (GDPR Art. 17 — no plaintext PII in audit detail)", async () => {
    vi.stubEnv("AUDIT_HMAC_SECRET", "f".repeat(64));
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: false,
      ver: 1,
      maxUsers: 0,
      features: [],
    });
    await POST(makeRequest({ email: "alice.example@company.com", role: "member" }));

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "user.invited",
        outcome: "success",
        detail: expect.objectContaining({
          emailHash: expect.stringMatching(/^[0-9a-f]{64}$/),
          emailPreview: "al…le@company.com",
          role: "member",
        }),
      })
    );

    const call = vi
      .mocked(appendAuditLog)
      .mock.calls.find(([entry]) => entry.eventType === "user.invited");
    const detail = call![0].detail as Record<string, unknown>;
    expect(detail).not.toHaveProperty("email");
    expect(JSON.stringify(detail)).not.toContain("alice.example@company.com");
  });

  it("still answers 201 and counts the failure when the user.invited audit write fails", async () => {
    resetAuditWriteFailedCount();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: false,
      ver: 1,
      maxUsers: 0,
      features: [],
    });
    vi.mocked(appendAuditLog).mockRejectedValueOnce(new Error("audit db down"));

    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));

    // The invite row exists; a retry would mint a second token, so the 201 stands.
    expect(res.status).toBe(201);
    expect(getAuditWriteFailedCount()).toBe(1);
  });

  it("still answers the 403 and counts the failure when the seat-cap refusal's audit write fails", async () => {
    resetAuditWriteFailedCount();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 5,
      features: ["enterprise"],
    });
    vi.mocked(getSeatUsage).mockResolvedValue({
      used: 6,
      max: 5,
      available: 0,
      unlimited: false,
      activeUsers: 6,
      pendingInvites: 0,
    });
    vi.mocked(appendAuditLog).mockRejectedValueOnce(new Error("audit db down"));

    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));

    expect(res.status).toBe(403);
    expect(getAuditWriteFailedCount()).toBe(1);
  });

  it("does not check seat usage when license is unlimited", async () => {
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 0,
      features: ["enterprise"],
    });
    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));
    expect(res.status).toBe(201);
    expect(getSeatUsage).not.toHaveBeenCalled();
  });

  it("does not check seat usage when no enterprise license", async () => {
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: false,
      ver: 1,
      maxUsers: 0,
      features: [],
    });
    const res = await POST(makeRequest({ email: "new@test.com", role: "member" }));
    expect(res.status).toBe(201);
    expect(getSeatUsage).not.toHaveBeenCalled();
  });
});

describe("POST /api/users/invite — link URL", () => {
  let POST: typeof import("@/app/api/users/invite/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.stubEnv("AUDIT_HMAC_SECRET", "f".repeat(64));
    vi.mocked(requireAdmin).mockResolvedValue(
      mockSession({ user: { id: "admin-1", role: "admin" } })
    );
    vi.mocked(createInvite).mockResolvedValue({
      id: "inv-1",
      token: "tok-123",
      tokenHash: "h",
    } as never);
    vi.mocked(getLicenseStatus).mockResolvedValue({
      active: true,
      ver: 1,
      maxUsers: 0,
      features: ["enterprise"],
    });
    vi.mocked(getSeatUsage).mockResolvedValue({
      used: 1,
      max: 0,
      available: 0,
      unlimited: true,
      activeUsers: 1,
      pendingInvites: 0,
    });
    POST = (await import("@/app/api/users/invite/route")).POST;
  });

  it("builds the link on the locked domain, not on the host the admin is browsing", async () => {
    // Inside Citrix the admin reaches Pinchy through an internal hostname. A
    // link built from that host cannot be opened by the person it is sent to.
    vi.mocked(getDomain).mockResolvedValue("pinchy.example.com");
    const request = new NextRequest("http://pinchy-internal:7777/api/users/invite", {
      method: "POST",
      body: JSON.stringify({ email: "new@test.com", role: "member" }),
    });

    const res = await POST(request);

    expect(res.status).toBe(201);
    expect((await res.json()).url).toBe("https://pinchy.example.com/invite/tok-123");
  });

  it("builds the link on the request's host when no domain is locked", async () => {
    vi.mocked(getDomain).mockResolvedValue(null);
    // Next builds request.url as http://localhost:3000<path> whatever the admin
    // browsed (server.ts passes no hostname/port); only Host says where he is.
    const request = new NextRequest("http://localhost:3000/api/users/invite", {
      method: "POST",
      headers: { host: "10.0.0.5:7777" },
      body: JSON.stringify({ email: "new@test.com", role: "member" }),
    });

    const res = await POST(request);

    expect((await res.json()).url).toBe("http://10.0.0.5:7777/invite/tok-123");
  });

  it("resolves the origin before creating the invite, so a failing lookup leaves no orphan", async () => {
    vi.mocked(getDomain).mockRejectedValue(new Error("db down"));
    const request = new NextRequest("http://localhost:3000/api/users/invite", {
      method: "POST",
      body: JSON.stringify({ email: "new@test.com", role: "member" }),
    });

    await expect(POST(request)).rejects.toThrow("db down");

    expect(createInvite).not.toHaveBeenCalled();
  });
});
