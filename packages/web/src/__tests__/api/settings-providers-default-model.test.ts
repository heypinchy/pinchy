import { describe, it, expect, vi, beforeEach } from "vitest";
import { GET, PUT } from "@/app/api/settings/providers/default-model/route";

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

const URL = "http://localhost/api/settings/providers/default-model";

function putRequest(body: object) {
  return makeNextRequest(URL, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/api/settings/providers/default-model", () => {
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

    it("reports no default when none was chosen", async () => {
      const res = await GET(makeNextRequest(URL), routeContext());

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ model: null, problem: null });
    });

    it("reports why a saved default would be skipped today", async () => {
      // A provider removed or a model retired after the admin saved it: new
      // agents fall back to the per-template pick, and the admin should see why.
      vi.mocked(getSetting).mockResolvedValue("openai/gpt-5.5");
      vi.mocked(validateAgentModel).mockResolvedValue(
        "Model openai/gpt-5.5 is not available — its provider is not configured"
      );

      const res = await GET(makeNextRequest(URL), routeContext());

      expect(await res.json()).toEqual({
        model: "openai/gpt-5.5",
        problem: "Model openai/gpt-5.5 is not available — its provider is not configured",
      });
    });
  });

  describe("PUT", () => {
    it("is admin-only", async () => {
      vi.mocked(auth.api.getSession).mockResolvedValueOnce(
        mockSession({ user: { id: "2", role: "member" } })
      );

      const res = await PUT(putRequest({ model: "anthropic/claude-haiku-5-5" }), routeContext());

      expect(res.status).toBe(403);
      expect(setSetting).not.toHaveBeenCalled();
    });

    it("rejects an empty model id with a structured 400", async () => {
      const res = await PUT(putRequest({ model: "" }), routeContext());

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("Validation failed");
      expect(setSetting).not.toHaveBeenCalled();
    });

    it("refuses a model the catalog or the blocklist rejects, naming the reason", async () => {
      vi.mocked(validateAgentModel).mockResolvedValue(
        "Claude Opus 5.5 needs a newer agent runtime than this Pinchy release ships"
      );

      const res = await PUT(putRequest({ model: "anthropic/claude-opus-5-5" }), routeContext());

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe(
        "Claude Opus 5.5 needs a newer agent runtime than this Pinchy release ships"
      );
      expect(setSetting).not.toHaveBeenCalled();
      expect(appendAuditLog).not.toHaveBeenCalled();
    });

    it("saves a valid model and audits the change from → to", async () => {
      vi.mocked(getSetting).mockResolvedValue("anthropic/claude-sonnet-5");

      const res = await PUT(putRequest({ model: "anthropic/claude-haiku-5-5" }), routeContext());

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ model: "anthropic/claude-haiku-5-5", problem: null });
      expect(validateAgentModel).toHaveBeenCalledWith("anthropic/claude-haiku-5-5");
      expect(setSetting).toHaveBeenCalledWith(
        "default_agent_model",
        "anthropic/claude-haiku-5-5",
        false
      );
      expect(appendAuditLog).toHaveBeenCalledTimes(1);
      const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
      expect(entry.eventType).toBe("config.changed");
      expect(entry.outcome).toBe("success");
      expect(entry.detail).toEqual({
        action: "default_agent_model_changed",
        previousModel: "anthropic/claude-sonnet-5",
        newModel: "anthropic/claude-haiku-5-5",
      });
    });

    it("clears the default with null, without validating anything", async () => {
      vi.mocked(getSetting).mockResolvedValue("anthropic/claude-haiku-5-5");

      const res = await PUT(putRequest({ model: null }), routeContext());

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ model: null, problem: null });
      expect(validateAgentModel).not.toHaveBeenCalled();
      expect(deleteSetting).toHaveBeenCalledWith("default_agent_model");
      const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
      expect(entry.detail).toEqual({
        action: "default_agent_model_changed",
        previousModel: "anthropic/claude-haiku-5-5",
        newModel: null,
      });
    });

    it("writes nothing when the model did not change", async () => {
      vi.mocked(getSetting).mockResolvedValue("anthropic/claude-haiku-5-5");

      const res = await PUT(putRequest({ model: "anthropic/claude-haiku-5-5" }), routeContext());

      expect(res.status).toBe(200);
      expect(setSetting).not.toHaveBeenCalled();
      expect(appendAuditLog).not.toHaveBeenCalled();
    });
  });
});
