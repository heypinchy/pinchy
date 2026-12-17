import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

const mockGetSession = vi.fn();
vi.mock("@/lib/auth", () => ({
  getSession: () => mockGetSession(),
}));

const mockGetAgentWithAccess = vi.fn();
vi.mock("@/lib/agent-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent-access")>();
  return {
    ...actual,
    getAgentWithAccess: (...args: unknown[]) => mockGetAgentWithAccess(...args),
  };
});

const mockGetActive = vi.fn();
const mockDismiss = vi.fn();
const mockResolveRetryGate = vi.fn();
vi.mock("@/server/chat-session-errors", () => ({
  getActiveChatSessionError: (...args: unknown[]) => mockGetActive(...args),
  dismissChatSessionError: (...args: unknown[]) => mockDismiss(...args),
  resolveRetryGate: (...args: unknown[]) => mockResolveRetryGate(...args),
}));

const mockAppendAuditLog = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return { ...actual, appendAuditLog: (...args: unknown[]) => mockAppendAuditLog(...args) };
});

function getRequest(url = "http://localhost/api/agents/agent-1/active-error") {
  return new NextRequest(url, { method: "GET" });
}
function deleteRequest(id?: string) {
  const url = new URL("http://localhost/api/agents/agent-1/active-error");
  if (id !== undefined) url.searchParams.set("id", id);
  return new NextRequest(url, { method: "DELETE" });
}
const ctx = { params: Promise.resolve({ agentId: "agent-1" }) };

const activeRow = {
  id: "err-1",
  agentName: "Penny",
  errorClass: "transient",
  transientReason: "rate_limit",
  providerError: "API rate limit reached",
  sideEffects: true,
  model: "ollama-cloud/gemini-3-flash",
  clientMessageId: "cm-1",
  createdAt: new Date("2026-06-18T09:38:43Z"),
};

describe("/api/agents/[agentId]/active-error", () => {
  let GET: typeof import("@/app/api/agents/[agentId]/active-error/route").GET;
  let DELETE: typeof import("@/app/api/agents/[agentId]/active-error/route").DELETE;

  beforeEach(async () => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue({ user: { id: "user-1", role: "member" } });
    mockGetAgentWithAccess.mockResolvedValue({ id: "agent-1", name: "Penny" });
    mockResolveRetryGate.mockResolvedValue(true);
    const mod = await import("@/app/api/agents/[agentId]/active-error/route");
    GET = mod.GET;
    DELETE = mod.DELETE;
  });

  describe("GET", () => {
    it("returns 401 when unauthenticated", async () => {
      mockGetSession.mockResolvedValueOnce(null);
      const res = await GET(getRequest(), ctx as never);
      expect(res.status).toBe(401);
    });

    it("propagates the access decision (403/404)", async () => {
      mockGetAgentWithAccess.mockResolvedValueOnce(
        NextResponse.json({ error: "Forbidden" }, { status: 403 })
      );
      const res = await GET(getRequest(), ctx as never);
      expect(res.status).toBe(403);
      expect(mockGetActive).not.toHaveBeenCalled();
    });

    it("returns the active error for the caller's per-user session", async () => {
      mockGetActive.mockResolvedValueOnce(activeRow);
      const res = await GET(getRequest(), ctx as never);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.error).toMatchObject({
        id: "err-1",
        transientReason: "rate_limit",
        sideEffects: true,
        agentName: "Penny",
      });
      expect(mockGetActive).toHaveBeenCalledWith("agent:agent-1:direct:user-1");
    });

    it("includes a role-appropriate hint for the generic provider-rejection envelope (#584)", async () => {
      // The durable banner shows no hint of its own; without one, a provider
      // rejection reads like a malformed-request bug. The server computes the
      // hint from providerError + role so the banner can point an admin at
      // their provider configuration.
      mockGetSession.mockResolvedValueOnce({ user: { id: "user-1", role: "admin" } });
      mockGetActive.mockResolvedValueOnce({
        ...activeRow,
        errorClass: "unknown",
        transientReason: null,
        providerError: "LLM request failed: provider rejected the request schema or tool payload.",
      });
      const res = await GET(getRequest(), ctx as never);
      const body = await res.json();
      expect(body.error.hint).toBe("Go to Settings > AI Provider to check your API configuration.");
    });

    it("computes the member hint from the caller's role", async () => {
      // Default session role is `member`; non-admins can't fix provider config.
      mockGetActive.mockResolvedValueOnce({
        ...activeRow,
        errorClass: "unknown",
        transientReason: null,
        providerError: "LLM request failed: provider rejected the request schema or tool payload.",
      });
      const res = await GET(getRequest(), ctx as never);
      const body = await res.json();
      expect(body.error.hint).toBe("Please contact your administrator.");
    });

    it("tells the owner of a personal agent to change the model themselves", async () => {
      // A refusal or a retired model is fixed in the agent settings, and the
      // owner of a personal agent may open them — "ask your administrator" would
      // send them away from something they can do.
      mockGetAgentWithAccess.mockResolvedValueOnce({
        id: "agent-1",
        name: "Penny",
        isPersonal: true,
        ownerId: "user-1",
      });
      mockGetActive.mockResolvedValueOnce({
        ...activeRow,
        errorClass: "provider_refusal",
        transientReason: null,
        providerError:
          "The provider refused this request (category: bio). Revise the request and try again.",
      });
      const res = await GET(getRequest(), ctx as never);
      const body = await res.json();
      expect(body.error.hint).toMatch(/different model for this agent in its settings/);
    });

    it("still tells a member on a shared agent to ask an administrator", async () => {
      mockGetActive.mockResolvedValueOnce({
        ...activeRow,
        errorClass: "provider_refusal",
        transientReason: null,
        providerError:
          "The provider refused this request (category: bio). Revise the request and try again.",
      });
      const res = await GET(getRequest(), ctx as never);
      const body = await res.json();
      expect(body.error.hint).toMatch(/administrator/);
    });

    it("scopes the lookup to the chatId when provided", async () => {
      mockGetActive.mockResolvedValueOnce(null);
      await GET(
        getRequest("http://localhost/api/agents/agent-1/active-error?chatId=chat-7"),
        ctx as never
      );
      expect(mockGetActive).toHaveBeenCalledWith("agent:agent-1:direct:user-1:chat-7");
    });

    it("returns null when the session has no active error", async () => {
      mockGetActive.mockResolvedValueOnce(null);
      const res = await GET(getRequest(), ctx as never);
      const body = await res.json();
      expect(body.error).toBeNull();
      // Nothing to gate, so don't pay for the audit lookup.
      expect(mockResolveRetryGate).not.toHaveBeenCalled();
    });

    it("re-derives sideEffects instead of trusting the stored flag (#1013)", async () => {
      // The row was written while the run's `tool.*` audit row could still have
      // been in flight, so `row.sideEffects` may be a false `false`. The banner
      // is fetched a reload later at the earliest — long enough for the truth.
      mockGetActive.mockResolvedValueOnce({ ...activeRow, sideEffects: false });
      mockResolveRetryGate.mockResolvedValueOnce(true);

      const res = await GET(getRequest(), ctx as never);

      expect((await res.json()).error.sideEffects).toBe(true);
      expect(mockResolveRetryGate).toHaveBeenCalledWith({
        sessionKey: "agent:agent-1:direct:user-1",
        agentId: "agent-1",
      });
    });
  });

  describe("DELETE (dismiss)", () => {
    it("returns 401 when unauthenticated", async () => {
      mockGetSession.mockResolvedValueOnce(null);
      const res = await DELETE(deleteRequest("err-1"), ctx as never);
      expect(res.status).toBe(401);
      expect(mockDismiss).not.toHaveBeenCalled();
    });

    it("dismisses the error scoped to the owner and audits it", async () => {
      mockDismiss.mockResolvedValueOnce({ ...activeRow, dismissedAt: new Date() });
      const res = await DELETE(deleteRequest("err-1"), ctx as never);
      expect(res.status).toBe(200);
      expect(mockDismiss).toHaveBeenCalledWith({ id: "err-1", userId: "user-1" });
      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "chat.error_dismissed", outcome: "success" })
      );
    });

    it("returns 404 when no matching error is owned by the user", async () => {
      mockDismiss.mockResolvedValueOnce(null);
      const res = await DELETE(deleteRequest("err-x"), ctx as never);
      expect(res.status).toBe(404);
      expect(mockAppendAuditLog).not.toHaveBeenCalled();
    });

    it("rejects a missing id with a 400", async () => {
      const res = await DELETE(deleteRequest(), ctx as never);
      expect(res.status).toBe(400);
      expect(mockDismiss).not.toHaveBeenCalled();
    });
  });
});
