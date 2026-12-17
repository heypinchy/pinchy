import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET, PUT } from "@/app/api/settings/providers/refusal-fallback/route";

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock("@/lib/auth", () => {
  const mockGetSession = vi.fn().mockResolvedValue({
    user: { id: "1", email: "admin@test.com", role: "admin" },
  });
  return {
    getSession: mockGetSession,
    auth: { api: { getSession: mockGetSession } },
  };
});

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
  deleteSetting: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/agent-model-validation", () => ({
  validateAgentModel: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/audit", () => ({
  appendAuditLog: vi.fn().mockResolvedValue(undefined),
}));

import { auth } from "@/lib/auth";
import { getSetting, setSetting, deleteSetting } from "@/lib/settings";
import { validateAgentModel } from "@/lib/agent-model-validation";
import { appendAuditLog } from "@/lib/audit";
import { mockSession } from "@/test-helpers/auth";
import { makeNextRequest, routeContext } from "@/test-helpers/route";

const URL = "http://localhost/api/settings/providers/refusal-fallback";

function putRequest(body: object) {
  return makeNextRequest(URL, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function stored(values: Record<string, string | null>) {
  vi.mocked(getSetting).mockImplementation(async (key: string) => values[key] ?? null);
}

describe("/api/settings/providers/refusal-fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getSetting).mockResolvedValue(null);
    vi.mocked(validateAgentModel).mockResolvedValue(null);
  });

  describe("GET", () => {
    it("is admin-only", async () => {
      vi.mocked(auth.api.getSession).mockResolvedValueOnce(
        mockSession({ user: { id: "2", role: "member" } })
      );

      const res = await GET(makeNextRequest(URL), routeContext());

      expect(res.status).toBe(403);
    });

    it("reports no fallback when none was chosen", async () => {
      const res = await GET(makeNextRequest(URL), routeContext());

      expect(await res.json()).toEqual({ model: null, allowCrossProvider: false, problem: null });
    });

    it("reports the saved fallback and why it would fail today", async () => {
      stored({
        refusal_fallback_model: "anthropic/claude-sonnet-5",
        refusal_fallback_cross_provider: "true",
      });
      vi.mocked(validateAgentModel).mockResolvedValue(
        "Model anthropic/claude-sonnet-5 is not available — its provider is not configured"
      );

      const res = await GET(makeNextRequest(URL), routeContext());

      expect(await res.json()).toEqual({
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: true,
        problem:
          "Model anthropic/claude-sonnet-5 is not available — its provider is not configured",
      });
    });
  });

  describe("PUT", () => {
    it("is admin-only", async () => {
      vi.mocked(auth.api.getSession).mockResolvedValueOnce(
        mockSession({ user: { id: "2", role: "member" } })
      );

      const res = await PUT(
        putRequest({ model: "anthropic/claude-sonnet-5", allowCrossProvider: false }),
        routeContext()
      );

      expect(res.status).toBe(403);
      expect(setSetting).not.toHaveBeenCalled();
    });

    it("rejects a body without the cross-provider choice with a structured 400", async () => {
      const res = await PUT(putRequest({ model: "anthropic/claude-sonnet-5" }), routeContext());

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Validation failed");
      expect(setSetting).not.toHaveBeenCalled();
    });

    it("refuses a model the catalog or the blocklist rejects, naming the reason", async () => {
      vi.mocked(validateAgentModel).mockResolvedValue("Model x/y is not available");

      const res = await PUT(
        putRequest({ model: "x/y", allowCrossProvider: false }),
        routeContext()
      );

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Model x/y is not available");
      expect(setSetting).not.toHaveBeenCalled();
      expect(appendAuditLog).not.toHaveBeenCalled();
    });

    it("saves the model and the cross-provider choice and audits both from → to", async () => {
      const res = await PUT(
        putRequest({ model: "anthropic/claude-sonnet-5", allowCrossProvider: true }),
        routeContext()
      );

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: true,
        problem: null,
      });
      expect(setSetting).toHaveBeenCalledWith(
        "refusal_fallback_model",
        "anthropic/claude-sonnet-5",
        false
      );
      expect(setSetting).toHaveBeenCalledWith("refusal_fallback_cross_provider", "true", false);
      expect(appendAuditLog).toHaveBeenCalledTimes(1);
      const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
      expect(entry.eventType).toBe("config.changed");
      expect(entry.outcome).toBe("success");
      expect(entry.detail).toEqual({
        action: "refusal_fallback_changed",
        previous: { model: null, allowCrossProvider: false },
        new: { model: "anthropic/claude-sonnet-5", allowCrossProvider: true },
      });
    });

    it("turns the fallback off with null, clearing the cross-provider consent too", async () => {
      stored({
        refusal_fallback_model: "anthropic/claude-sonnet-5",
        refusal_fallback_cross_provider: "true",
      });

      const res = await PUT(putRequest({ model: null, allowCrossProvider: true }), routeContext());

      expect(await res.json()).toEqual({ model: null, allowCrossProvider: false, problem: null });
      expect(validateAgentModel).not.toHaveBeenCalled();
      expect(deleteSetting).toHaveBeenCalledWith("refusal_fallback_model");
      expect(deleteSetting).toHaveBeenCalledWith("refusal_fallback_cross_provider");
      const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
      expect(entry.detail).toEqual({
        action: "refusal_fallback_changed",
        previous: { model: "anthropic/claude-sonnet-5", allowCrossProvider: true },
        new: { model: null, allowCrossProvider: false },
      });
    });

    // Consent to another provider was given for one provider. A client that
    // sends the old consent along with a model on a different provider has not
    // asked the admin again, so the server drops it.
    it("drops the cross-provider consent when the model moves to another provider", async () => {
      stored({
        refusal_fallback_model: "anthropic/claude-sonnet-5",
        refusal_fallback_cross_provider: "true",
      });

      const res = await PUT(
        putRequest({ model: "openai/gpt-5", allowCrossProvider: true }),
        routeContext()
      );

      expect(await res.json()).toEqual({
        model: "openai/gpt-5",
        allowCrossProvider: false,
        problem: null,
      });
      expect(setSetting).toHaveBeenCalledWith("refusal_fallback_cross_provider", "false", false);
      const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
      expect(entry.detail).toMatchObject({
        new: { model: "openai/gpt-5", allowCrossProvider: false },
      });
    });

    it("keeps consent given in the same request that moves to another provider", async () => {
      stored({
        refusal_fallback_model: "anthropic/claude-sonnet-5",
        refusal_fallback_cross_provider: "false",
      });

      const res = await PUT(
        putRequest({ model: "openai/gpt-5", allowCrossProvider: true }),
        routeContext()
      );

      expect(await res.json()).toMatchObject({ model: "openai/gpt-5", allowCrossProvider: true });
    });

    it("keeps the cross-provider consent when the model stays on the same provider", async () => {
      stored({
        refusal_fallback_model: "anthropic/claude-sonnet-5",
        refusal_fallback_cross_provider: "true",
      });

      const res = await PUT(
        putRequest({ model: "anthropic/claude-opus-5", allowCrossProvider: true }),
        routeContext()
      );

      expect(await res.json()).toMatchObject({
        model: "anthropic/claude-opus-5",
        allowCrossProvider: true,
      });
      expect(setSetting).toHaveBeenCalledWith("refusal_fallback_cross_provider", "true", false);
    });

    it("writes nothing when neither value changed", async () => {
      stored({ refusal_fallback_model: "anthropic/claude-sonnet-5" });

      const res = await PUT(
        putRequest({ model: "anthropic/claude-sonnet-5", allowCrossProvider: false }),
        routeContext()
      );

      expect(res.status).toBe(200);
      expect(setSetting).not.toHaveBeenCalled();
      expect(appendAuditLog).not.toHaveBeenCalled();
    });
  });
});
