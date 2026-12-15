import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ── Mocks ────────────────────────────────────────────────────────────────

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock("@/lib/auth", () => {
  const mockGetSession = vi.fn();
  return {
    getSession: mockGetSession,
    auth: {
      api: {
        getSession: mockGetSession,
      },
    },
  };
});

vi.mock("@/lib/audit-deferred", () => ({ deferAuditLog: vi.fn() }));

vi.mock("@/lib/invites", () => ({
  createInvite: vi.fn(),
}));

vi.mock("@/lib/domain", () => ({
  getDomain: vi.fn().mockResolvedValue(null),
  // auth.ts reads it in trustedOrigins when Better Auth initialises.
  getCachedDomain: vi.fn(() => null),
}));

vi.mock("@/db", () => ({
  db: {
    query: {
      users: {
        findFirst: vi.fn(),
      },
    },
  },
}));

import { auth } from "@/lib/auth";
import { createInvite } from "@/lib/invites";
import { db } from "@/db";
import { getDomain } from "@/lib/domain";

// ── POST /api/users/[userId]/reset ──────────────────────────────────────

describe("POST /api/users/[userId]/reset", () => {
  let POST: typeof import("@/app/api/users/[userId]/reset/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("@/app/api/users/[userId]/reset/route");
    POST = mod.POST;
  });

  it("returns 401 when not authenticated", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce(null);

    const request = new NextRequest("http://localhost:7777/api/users/user-1/reset", {
      method: "POST",
    });

    const response = await POST(request, {
      params: Promise.resolve({ userId: "user-1" }),
    });
    expect(response.status).toBe(401);

    const body = await response.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 403 when user is not admin", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
      expires: "",
    } as any);

    const request = new NextRequest("http://localhost:7777/api/users/user-2/reset", {
      method: "POST",
    });

    const response = await POST(request, {
      params: Promise.resolve({ userId: "user-2" }),
    });
    expect(response.status).toBe(403);

    const body = await response.json();
    expect(body.error).toBe("Forbidden");
  });

  it("returns 404 when user not found", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "admin-1", role: "admin" },
      expires: "",
    } as any);

    vi.mocked(db.query.users.findFirst).mockResolvedValueOnce(undefined);

    const request = new NextRequest("http://localhost:7777/api/users/nonexistent/reset", {
      method: "POST",
    });

    const response = await POST(request, {
      params: Promise.resolve({ userId: "nonexistent" }),
    });
    expect(response.status).toBe(404);

    const body = await response.json();
    expect(body.error).toBe("User not found");
  });

  it("returns 201 with token on success", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "admin-1", role: "admin" },
      expires: "",
    } as any);

    vi.mocked(db.query.users.findFirst).mockResolvedValueOnce({
      id: "user-1",
      name: "Alice",
      email: "alice@test.com",
      role: "member",
      emailVerified: true,
      image: null,
      banned: false,
      banReason: null,
      banExpires: null,
      context: null,
      auditPseudonym: "pseudo-1",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeInvite = {
      id: "invite-1",
      email: "alice@test.com",
      role: "member",
      type: "reset",
      token: "reset-token-abc123",
      createdAt: new Date(),
      expiresAt: new Date(),
    };
    vi.mocked(createInvite).mockResolvedValueOnce(fakeInvite as never);

    const request = new NextRequest("http://localhost:7777/api/users/user-1/reset", {
      method: "POST",
    });

    const response = await POST(request, {
      params: Promise.resolve({ userId: "user-1" }),
    });
    expect(response.status).toBe(201);

    const body = await response.json();
    expect(body.token).toBe("reset-token-abc123");
  });

  it("creates an invite with type 'reset' and the user's email", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "admin-1", role: "admin" },
      expires: "",
    } as any);

    vi.mocked(db.query.users.findFirst).mockResolvedValueOnce({
      id: "user-1",
      name: "Alice",
      email: "alice@test.com",
      role: "member",
      emailVerified: true,
      image: null,
      banned: false,
      banReason: null,
      banExpires: null,
      context: null,
      auditPseudonym: "pseudo-1",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeInvite = {
      id: "invite-1",
      email: "alice@test.com",
      role: "member",
      type: "reset",
      token: "reset-token-abc123",
      createdAt: new Date(),
      expiresAt: new Date(),
    };
    vi.mocked(createInvite).mockResolvedValueOnce(fakeInvite as never);

    const request = new NextRequest("http://localhost:7777/api/users/user-1/reset", {
      method: "POST",
    });

    await POST(request, {
      params: Promise.resolve({ userId: "user-1" }),
    });

    expect(createInvite).toHaveBeenCalledWith({
      email: "alice@test.com",
      role: "member",
      type: "reset",
      createdBy: "admin-1",
    });
  });

  it("handles user with no email (passes undefined)", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "admin-1", role: "admin" },
      expires: "",
    } as any);

    vi.mocked(db.query.users.findFirst).mockResolvedValueOnce({
      id: "user-1",
      name: "Alice",
      // Schema types email as NOT NULL, but the route defensively falls back
      // via `user.email ?? undefined` for legacy/corrupt rows — the boundary
      // cast below simulates that otherwise-unrepresentable runtime shape.
      email: null as unknown as string,
      role: "member",
      emailVerified: true,
      image: null,
      banned: false,
      banReason: null,
      banExpires: null,
      context: null,
      auditPseudonym: "pseudo-1",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const fakeInvite = {
      id: "invite-1",
      email: undefined,
      role: "member",
      type: "reset",
      token: "reset-token-abc123",
      createdAt: new Date(),
      expiresAt: new Date(),
    };
    vi.mocked(createInvite).mockResolvedValueOnce(fakeInvite as never);

    const request = new NextRequest("http://localhost:7777/api/users/user-1/reset", {
      method: "POST",
    });

    await POST(request, {
      params: Promise.resolve({ userId: "user-1" }),
    });

    expect(createInvite).toHaveBeenCalledWith({
      email: undefined,
      role: "member",
      type: "reset",
      createdBy: "admin-1",
    });
  });
});

describe("POST /api/users/[userId]/reset — link URL", () => {
  let POST: typeof import("@/app/api/users/[userId]/reset/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(auth.api.getSession).mockResolvedValue({
      user: { id: "admin-1", role: "admin" },
      expires: "",
    } as never);
    vi.mocked(db.query.users.findFirst).mockResolvedValue({
      id: "user-1",
      name: "Alice",
      email: "alice@test.com",
      role: "member",
    } as never);
    vi.mocked(createInvite).mockResolvedValue({
      id: "invite-1",
      token: "reset-tok",
      expiresAt: new Date(),
    } as never);
    POST = (await import("@/app/api/users/[userId]/reset/route")).POST;
  });

  it("builds the reset link on the locked domain, not on the host the admin is browsing", async () => {
    vi.mocked(getDomain).mockResolvedValue("pinchy.example.com");
    const request = new NextRequest("http://pinchy-internal:7777/api/users/user-1/reset", {
      method: "POST",
    });

    const res = await POST(request, { params: Promise.resolve({ userId: "user-1" }) });

    expect(res.status).toBe(201);
    expect((await res.json()).url).toBe("https://pinchy.example.com/invite/reset-tok");
  });

  it("builds the reset link on the request's host when no domain is locked", async () => {
    vi.mocked(getDomain).mockResolvedValue(null);
    // Next builds request.url as http://localhost:3000<path> whatever the admin
    // browsed (server.ts passes no hostname/port); only Host says where he is.
    const request = new NextRequest("http://localhost:3000/api/users/user-1/reset", {
      method: "POST",
      headers: { host: "10.0.0.5:7777" },
    });

    const res = await POST(request, { params: Promise.resolve({ userId: "user-1" }) });

    expect((await res.json()).url).toBe("http://10.0.0.5:7777/invite/reset-tok");
  });

  it("resolves the origin before creating the reset token, so a failing lookup leaves no orphan", async () => {
    vi.mocked(getDomain).mockRejectedValue(new Error("db down"));
    const request = new NextRequest("http://localhost:3000/api/users/user-1/reset", {
      method: "POST",
    });

    await expect(POST(request, { params: Promise.resolve({ userId: "user-1" }) })).rejects.toThrow(
      "db down"
    );

    expect(createInvite).not.toHaveBeenCalled();
  });
});
