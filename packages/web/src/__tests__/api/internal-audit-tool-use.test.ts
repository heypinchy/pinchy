import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/gateway-auth", () => ({
  validateGatewayToken: vi.fn().mockReturnValue(true),
}));

// Partial mock: keep the real (pure) scrub helpers so we exercise actual
// redaction behaviour, stub only the DB-backed appendAuditLog.
vi.mock("@/lib/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return {
    ...actual,
    appendAuditLog: vi.fn().mockResolvedValue(undefined),
  };
});

// The route canonicalizes OpenClaw's lowercased session-key userId back to
// the real (mixed-case) users.id via a single select().from(users).where(...)
// lookup — mock db the same way agent-uploads-route.test.ts does for its
// ownership lookup. Default (set in beforeEach) is "no match", so existing
// tests that don't care about case-canonicalization keep seeing the
// extracted id fall through unchanged.
const { mockUserLookup } = vi.hoisted(() => ({
  mockUserLookup: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (...args: unknown[]) => mockUserLookup(...args),
      }),
    }),
  },
}));

import { validateGatewayToken } from "@/lib/gateway-auth";
import { appendAuditLog } from "@/lib/audit";
import { POST } from "@/app/api/internal/audit/tool-use/route";
import { clearToolStartMarkers, toolNamesStartedSince } from "@/lib/tool-start-markers";

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/internal/audit/tool-use", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer gw-token",
    },
    body: JSON.stringify(body),
  });
}

describe("POST /api/internal/audit/tool-use", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateGatewayToken).mockReturnValue(true);
    mockUserLookup.mockResolvedValue([]);
    clearToolStartMarkers();
  });

  it("records a start marker for the agent, user and tool, and writes no audit row", async () => {
    const res = await POST(
      makeRequest({
        phase: "start",
        toolName: "email_send",
        agentId: "agent-1",
        sessionKey: "agent:agent-1:direct:user-1",
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).not.toHaveBeenCalled();
    expect(toolNamesStartedSince("agent-1", "user-1", new Date(Date.now() - 5000))).toEqual([
      "email_send",
    ]);
    expect(toolNamesStartedSince("agent-1", "user-2", new Date(Date.now() - 5000))).toEqual([]);
    expect(toolNamesStartedSince("agent-2", "user-1", new Date(Date.now() - 5000))).toEqual([]);
  });

  it("records no marker for a start without a direct user session", async () => {
    await POST(makeRequest({ phase: "start", toolName: "email_send", agentId: "agent-1" }));
    expect(toolNamesStartedSince("agent-1", "user-1", new Date(0))).toEqual([]);
  });

  it("returns 401 when gateway token is invalid", async () => {
    vi.mocked(validateGatewayToken).mockReturnValue(false);

    const res = await POST(
      makeRequest({
        phase: "start",
        toolName: "pinchy_read",
        agentId: "agent-1",
      })
    );

    expect(res.status).toBe(401);
  });

  it("returns 400 for invalid payload", async () => {
    const res = await POST(
      makeRequest({
        phase: "middle",
        toolName: 123,
        agentId: "agent-1",
      })
    );

    expect(res.status).toBe(400);
  });

  // Change 1: start phase is skipped — no audit log entry written
  it("returns 200 and does not write an audit log entry for start phase", async () => {
    const res = await POST(
      makeRequest({
        phase: "start",
        toolName: "pinchy_read",
        agentId: "agent-1",
        runId: "run-1",
        toolCallId: "tool-1",
        sessionKey: "agent:agent-1:direct:user-1",
        sessionId: "session-1",
        params: { path: "/data/policy.md" },
      })
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ success: true });
    expect(appendAuditLog).not.toHaveBeenCalled();
  });

  // Change 2: eventType becomes tool.<toolName>
  it("uses tool.<toolName> as eventType for end phase", async () => {
    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        agentId: "agent-2",
        runId: "run-2",
        toolCallId: "tool-2",
        sessionKey: "agent:agent-2:direct:user-1",
        sessionId: "session-2",
        result: { ok: true },
        durationMs: 123,
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "tool.browser",
      })
    );
  });

  it("uses tool.<toolName> as eventType with different tool names", async () => {
    await POST(
      makeRequest({
        phase: "end",
        toolName: "WebFetch",
        agentId: "agent-3",
        result: "fetched",
      })
    );

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "tool.WebFetch",
      })
    );
  });

  // Change 3: actor becomes the user extracted from sessionKey
  it("uses user as actorType and extracts userId from sessionKey", async () => {
    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        agentId: "agent-2",
        runId: "run-2",
        toolCallId: "tool-2",
        sessionKey: "agent:agent-2:direct:user-1",
        sessionId: "session-2",
        result: { ok: true },
        durationMs: 123,
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "user-1",
      eventType: "tool.browser",
      resource: "agent:agent-2",
      detail: {
        toolName: "browser",
        success: true,
        toolCallId: "tool-2",
        durationMs: 123,
      },
      outcome: "success",
      error: null,
    });
  });

  // Regression: OpenClaw lowercases session keys, so extractUserIdFromSessionKey
  // returns a lowercased userId. appendAuditLog's pseudonym substitution does a
  // case-sensitive `eq(users.id, actorId)` lookup, so a raw lowercased id never
  // matches and every tool.* audit row silently skips pseudonymization (only 2 of
  // 1221 user-actor rows were pseudonymized on staging). The route must
  // canonicalize the lowercased id back to the real users.id case before handing
  // it to appendAuditLog as actorId — mirroring usage-poller.ts's userIdMap.
  it("canonicalizes a lowercased OpenClaw session-key userId back to the real users.id case", async () => {
    const canonicalId = "9Uy331nd8hFYbtm0ulwlztjwboimggn2";
    mockUserLookup.mockResolvedValueOnce([{ id: canonicalId }]);

    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        agentId: "agent-2",
        sessionKey: `agent:agent-2:direct:${canonicalId.toLowerCase()}`,
        result: { ok: true },
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "user",
        actorId: canonicalId,
      })
    );
  });

  it("falls back to the extracted (lowercased) id when no users row matches case-insensitively", async () => {
    mockUserLookup.mockResolvedValueOnce([]);

    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        agentId: "agent-2",
        sessionKey: "agent:agent-2:direct:unknown-lowercase-id",
        result: { ok: true },
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "user",
        actorId: "unknown-lowercase-id",
      })
    );
  });

  // #640: diagnostics export matches a depth-truncated trajectory argument back
  // to its fuller audit `params` by tool call id, so the id must be persisted.
  it("records toolCallId in detail when the payload carries one", async () => {
    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "odoo_create",
        agentId: "agent-9",
        toolCallId: "call-xyz",
        sessionKey: "agent:agent-9:direct:user-1",
        params: { model: "res.partner", values: { name: "Acme" } },
        result: { ok: true },
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "tool.odoo_create",
        detail: expect.objectContaining({ toolCallId: "call-xyz" }),
      })
    );
  });

  it("omits toolCallId from detail when the payload has none", async () => {
    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "docs_list",
        agentId: "agent-9",
        result: "ok",
      })
    );

    expect(res.status).toBe(200);
    const call = vi.mocked(appendAuditLog).mock.calls.at(-1)?.[0];
    expect(call?.detail).not.toHaveProperty("toolCallId");
  });

  it("falls back to agent actorType when sessionKey has no user portion", async () => {
    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_read",
        sessionKey: "agent:derived-agent-id:main",
        result: "ok",
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "agent",
      actorId: "derived-agent-id",
      eventType: "tool.pinchy_read",
      resource: "agent:derived-agent-id",
      detail: {
        toolName: "pinchy_read",
        success: true,
      },
      outcome: "success",
      error: null,
    });
  });

  it("uses unknown-agent fallback when neither agentId nor sessionKey are present", async () => {
    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        params: { action: "open" },
        result: "done",
      })
    );

    expect(res.status).toBe(200);
    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "agent",
      actorId: "unknown-agent",
      eventType: "tool.browser",
      resource: "agent:unknown-agent",
      detail: {
        toolName: "browser",
        success: true,
        params: { action: "open" },
      },
      outcome: "success",
      error: null,
    });
  });

  // Chats feature (#508): once session keys gain a chatId segment
  // (agent:<agentId>:direct:<userId>:<chatId>), user attribution must capture
  // ONLY the userId segment. A greedy parser would mis-attribute the audit row
  // to the bogus actor "<userId>:<chatId>".
  describe("user attribution with chatId session keys (#508)", () => {
    it("extracts only the userId from a legacy 4-segment direct session key", async () => {
      const res = await POST(
        makeRequest({
          phase: "end",
          toolName: "browser",
          agentId: "agent-1",
          sessionKey: "agent:agent-1:direct:user-1",
          result: { ok: true },
        })
      );

      expect(res.status).toBe(200);
      expect(appendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: "user",
          actorId: "user-1",
        })
      );
    });

    it("extracts only the userId from a 5-segment direct session key with a chatId", async () => {
      const res = await POST(
        makeRequest({
          phase: "end",
          toolName: "browser",
          agentId: "agent-1",
          sessionKey: "agent:agent-1:direct:user-1:chat-abc",
          result: { ok: true },
        })
      );

      expect(res.status).toBe(200);
      // NOT "user-1:chat-abc" — the chatId must not bleed into the actor id.
      expect(appendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: "user",
          actorId: "user-1",
        })
      );
    });

    it("falls back to agent actor for non-direct session keys", async () => {
      const res = await POST(
        makeRequest({
          phase: "end",
          toolName: "pinchy_read",
          sessionKey: "agent:agent-9:main",
          result: "ok",
        })
      );

      expect(res.status).toBe(200);
      expect(appendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: "agent",
          actorId: "agent-9",
        })
      );
    });
  });

  it("derives outcome='success' and error=null when payload has no error", async () => {
    await POST(
      makeRequest({
        phase: "end",
        toolName: "web_search",
        agentId: "agent-1",
        result: { hits: 3 },
      })
    );

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "success",
        error: null,
      })
    );
  });

  it("derives outcome='failure' and error.message from payload.error", async () => {
    await POST(
      makeRequest({
        phase: "end",
        toolName: "web_search",
        agentId: "agent-1",
        error: "Brave API key missing",
      })
    );

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failure",
        error: { message: "Brave API key missing" },
      })
    );
  });

  it("derives outcome='failure' when result.isError is true (MCP convention)", async () => {
    // MCP tools signal semantic failures by returning isError: true on the
    // result object instead of throwing. Example: pinchy_read returning
    // { isError: true, content: [{ type: "text", text: "ENOENT: ..." }] }.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_read",
        agentId: "agent-1",
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "ENOENT: no such file or directory, realpath '/data/holidays.md'",
            },
          ],
        },
      })
    );

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failure",
        error: { message: "ENOENT: no such file or directory, realpath '/data/holidays.md'" },
      })
    );
  });

  it("payload.error takes precedence over result.isError", async () => {
    // If OpenClaw's hook reports a transport-level error AND the result has
    // isError, the transport error wins because it's the more fundamental
    // failure.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_read",
        agentId: "agent-1",
        error: "Plugin crashed",
        result: { isError: true, content: [{ type: "text", text: "inner" }] },
      })
    );

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failure",
        error: { message: "Plugin crashed" },
      })
    );
  });

  it("detail.error reflects transport error, not semantic error, when both are present", async () => {
    // Transport precedence must propagate into detail.error too — otherwise
    // the audit row's error column and detail JSON disagree.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_read",
        agentId: "agent-1",
        error: "Plugin crashed",
        result: { isError: true, content: [{ type: "text", text: "inner semantic message" }] },
      })
    );

    const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
    const detail = call?.detail as Record<string, unknown>;
    expect(detail.success).toBe(false);
    expect(detail.error).toBe("Plugin crashed");
  });

  it("detail.error reflects transport error even when plugin supplies result.details.error", async () => {
    // Transport precedence must also win over plugin-supplied result.details.error.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_write",
        agentId: "agent-1",
        error: "Plugin crashed",
        result: {
          isError: true,
          content: [{ type: "text", text: "inner semantic message" }],
          details: { path: "notiz.txt", error: "plugin-curated message" },
        },
      })
    );

    const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
    const detail = call?.detail as Record<string, unknown>;
    expect(detail.success).toBe(false);
    expect(detail.error).toBe("Plugin crashed");
  });

  it("non-string result.details.error is replaced by semantic message", async () => {
    // The audit error column expects a string. If a plugin supplies a
    // structured (non-string) error inside result.details, the endpoint must
    // fall back to the semantic text-content message so detail.error remains
    // a string and consumers don't have to special-case shapes.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_write",
        agentId: "agent-1",
        result: {
          isError: true,
          content: [{ type: "text", text: "File already exists" }],
          details: {
            path: "notiz.txt",
            error: { code: 42, message: "structured plugin error" },
          },
        },
      })
    );

    const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
    const detail = call?.detail as Record<string, unknown>;
    expect(detail.success).toBe(false);
    expect(typeof detail.error).toBe("string");
    expect(detail.error).toBe("File already exists");
  });

  it("result.isError=true without content falls back to a generic message", async () => {
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_read",
        agentId: "agent-1",
        result: { isError: true },
      })
    );

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "failure",
        error: { message: "Tool returned an error" },
      })
    );
  });

  it("detail.success and detail.error stay consistent with outcome when result.isError=true", async () => {
    // Issue #404: pinchy_write returns { isError: true, content, details } on
    // EEXIST. The endpoint must keep detail.success aligned with outcome and
    // surface the error inside detail too, otherwise the audit detail JSON
    // contradicts the failure outcome (success: true with no error field).
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_write",
        agentId: "agent-1",
        params: {
          path: "/workspace/notiz.txt",
          content: "secret content",
          overwrite: false,
        },
        result: {
          isError: true,
          content: [
            {
              type: "text",
              text: "File already exists at /workspace/notiz.txt. Set overwrite=true to replace.",
            },
          ],
          details: {
            path: "notiz.txt",
            mode: "create",
            overwrite: false,
            error: "File already exists",
          },
        },
      })
    );

    const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
    expect(call?.outcome).toBe("failure");
    expect(call?.error).toEqual({
      message: "File already exists at /workspace/notiz.txt. Set overwrite=true to replace.",
    });
    const detail = call?.detail as Record<string, unknown>;
    expect(detail.success).toBe(false);
    expect(typeof detail.error).toBe("string");
    expect(detail.error).toMatch(/File already exists/);
    expect(detail.path).toBe("notiz.txt");
    expect(detail.toolName).toBe("pinchy_write");
    // params must still be suppressed (PII protection via details override).
    expect(detail).not.toHaveProperty("params");
  });

  it("derives outcome='failure' from result.details.error when result.isError is missing (defense-in-depth)", async () => {
    // Issue #404 root cause: OpenClaw's tool-use audit hook strips the MCP
    // `isError: true` flag from the result before posting to /api/internal/
    // audit/tool-use, so the only failure signal Pinchy receives is the
    // plugin's curated `details.error` string. Observed on staging v0.5.4:
    // every failed `pinchy_write` (ENOENT, "Access denied: path not in
    // write_paths", etc.) was recorded as `outcome: success` with a green
    // checkmark, even though detail.error contained the failure message —
    // a CISO-blocking inconsistency.
    //
    // Defense: when `details.error` is a non-empty string, treat it as a
    // failure signal even if `result.isError` is absent. This lets Pinchy
    // surface plugin-curated semantic errors correctly without waiting on
    // the upstream OpenClaw hook to forward `isError`.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_write",
        agentId: "agent-1",
        params: { path: "/workspace/uploads/test.txt", content: "x", overwrite: true },
        result: {
          // No isError — simulating the OC-hook-strips-isError case.
          content: [
            {
              type: "text",
              text: "ENOENT: no such file or directory, open " + "'/workspace/uploads/test.txt'",
            },
          ],
          details: {
            path: "/workspace/uploads/test.txt",
            overwrite: true,
            error: "ENOENT: no such file or directory, open " + "'/workspace/uploads/test.txt'",
          },
        },
      })
    );

    const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
    expect(call?.outcome).toBe("failure");
    expect(call?.error?.message).toMatch(/ENOENT/);
    const detail = call?.detail as Record<string, unknown>;
    expect(detail.success).toBe(false);
    expect(detail.error).toMatch(/ENOENT/);
  });

  it("empty-string result.details.error is NOT treated as a failure signal", async () => {
    // Guard against false-positive failure derivation: an empty
    // `details.error` (some plugins emit `""` to mean "no error") must not
    // flip outcome to failure. Only meaningful (non-empty) strings count.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_write",
        agentId: "agent-1",
        result: {
          content: [{ type: "text", text: "Wrote 5 bytes" }],
          details: { path: "/workspace/uploads/x.txt", error: "" },
        },
      })
    );

    const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
    expect(call?.outcome).toBe("success");
    const detail = call?.detail as Record<string, unknown>;
    expect(detail.success).toBe(true);
  });

  it("detail.success=false and detail.error set when result.isError=true without details", async () => {
    // No result.details override — endpoint must still mark detail.success
    // as false and lift the semantic error message into detail.error.
    await POST(
      makeRequest({
        phase: "end",
        toolName: "pinchy_read",
        agentId: "agent-1",
        params: { path: "/data/missing.md" },
        result: {
          isError: true,
          content: [{ type: "text", text: "ENOENT: no such file or directory" }],
        },
      })
    );

    const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
    const detail = call?.detail as Record<string, unknown>;
    expect(detail.success).toBe(false);
    expect(detail.error).toBe("ENOENT: no such file or directory");
  });

  it("returns 500 with error message when appendAuditLog fails", async () => {
    vi.mocked(appendAuditLog).mockRejectedValueOnce(new Error("DB connection lost"));

    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        agentId: "agent-1",
        result: "ok",
      })
    );

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Audit logging failed");
  });

  describe("result.details override (PII protection)", () => {
    it("uses result.details as audit detail when plugin sets it (suppresses params)", async () => {
      const res = await POST(
        makeRequest({
          phase: "end",
          toolName: "pinchy_write",
          agentId: "agent-1",
          sessionKey: "agent:agent-1:direct:user-1",
          params: {
            path: "/root/.openclaw/workspaces/agent-1/uploads/secret.txt",
            content: "MY PRIVATE PERSONAL CONTENT WITH SECRETS",
            overwrite: false,
          },
          result: {
            content: [{ type: "text", text: "Wrote 40 bytes" }],
            details: {
              path: "uploads/secret.txt",
              mode: "create",
              sizeBytes: 40,
              contentHash: "abc123",
              overwrite: false,
            },
          },
        })
      );

      expect(res.status).toBe(200);

      const call = vi.mocked(appendAuditLog).mock.calls[0][0];
      const detail = call.detail as Record<string, unknown>;
      expect(detail.toolName).toBe("pinchy_write");
      // details fields merged into audit detail
      expect(detail.path).toBe("uploads/secret.txt");
      expect(detail.contentHash).toBe("abc123");
      expect(detail.mode).toBe("create");
      // raw params must NOT appear
      expect(detail).not.toHaveProperty("params");
      // raw content string must NOT appear anywhere in audit detail
      expect(JSON.stringify(call.detail)).not.toContain("PRIVATE PERSONAL");
    });

    it("keeps params in audit detail when result has no details field", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "pinchy_read",
          agentId: "agent-1",
          params: { path: "/data/kb/report.md" },
          result: {
            content: [{ type: "text", text: "file contents" }],
            // no details field
          },
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0][0];
      const detail = call.detail as Record<string, unknown>;
      expect(detail).toHaveProperty("params");
      expect((detail.params as Record<string, unknown>).path).toBe("/data/kb/report.md");
    });

    it("keeps params on failure when details carries only an error (no curated fields to suppress)", async () => {
      // Param-suppression exists to hide CURATED sensitive data (e.g.
      // pinchy_write replaces content). An error-only `details: { error }` —
      // which every failed tool now emits so OpenClaw's isError-stripping
      // (#404) can't mask the failure — must NOT trigger suppression; forensics
      // need to know what the failed call attempted (the 2026-06-25 incident
      // hinged on those params).
      await POST(
        makeRequest({
          phase: "end",
          toolName: "odoo_create",
          agentId: "agent-1",
          params: { model: "account.move", values: { move_type: "in_invoice" } },
          result: {
            // No isError (OC strips it); only details.error signals failure.
            content: [{ type: "text", text: "Error: Could not resolve partner_id" }],
            details: { error: "Error: Could not resolve partner_id" },
          },
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      expect(call?.outcome).toBe("failure");
      const detail = call?.detail as Record<string, unknown>;
      expect(detail.success).toBe(false);
      expect(detail.error).toMatch(/Could not resolve partner_id/);
      // params retained for forensics
      expect(detail).toHaveProperty("params");
      expect((detail.params as Record<string, unknown>).model).toBe("account.move");
    });

    it("records verified:true and keeps params for a verified success (#720)", async () => {
      // #720: pinchy-odoo returns `details: { verified: true }` after reading a
      // create/write back. `verified` is a verification-outcome flag, NOT a
      // curated PII field, so it must land in the audit detail AND must not
      // trigger param-suppression — the params still belong in the audit row.
      await POST(
        makeRequest({
          phase: "end",
          toolName: "odoo_create",
          agentId: "agent-1",
          params: { model: "account.move", values: { move_type: "in_invoice" } },
          result: {
            content: [{ type: "text", text: JSON.stringify({ id: 5, verified: true }) }],
            details: { verified: true },
          },
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      expect(call?.outcome).toBe("success");
      const detail = call?.detail as Record<string, unknown>;
      expect(detail.verified).toBe(true);
      // params retained (verified is not a curated PII field)
      expect(detail).toHaveProperty("params");
      expect((detail.params as Record<string, unknown>).model).toBe("account.move");
    });

    it("records verified:false and keeps params on a verification failure (#720)", async () => {
      // The failure path returns `details: { error, verified: false }`. The
      // extra `verified: false` must NOT suppress params — forensics still need
      // to know what the failed create attempted (same contract as the
      // error-only case above).
      await POST(
        makeRequest({
          phase: "end",
          toolName: "odoo_create",
          agentId: "agent-1",
          params: { model: "account.move", values: { ref: "INV-1" } },
          result: {
            content: [
              { type: "text", text: "Odoo returned id 5 but the record could not be read back" },
            ],
            details: {
              error: "Odoo returned id 5 but the record could not be read back",
              verified: false,
            },
          },
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      expect(call?.outcome).toBe("failure");
      const detail = call?.detail as Record<string, unknown>;
      expect(detail.verified).toBe(false);
      expect(detail.success).toBe(false);
      // params retained for forensics
      expect(detail).toHaveProperty("params");
      const params = (detail.params as Record<string, unknown>).values as Record<string, unknown>;
      expect(params.ref).toBe("INV-1");
    });

    it("keeps params when result.details is not a plain object", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "some_tool",
          agentId: "agent-1",
          params: { action: "run" },
          result: {
            content: [{ type: "text", text: "ok" }],
            details: "just a string",
          },
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0][0];
      expect(call.detail).toHaveProperty("params");
    });

    it("plugin-supplied details cannot override system fields toolName/success", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "pinchy_write",
          agentId: "agent-1",
          params: { path: "/workspace/out.csv", content: "data" },
          result: {
            content: [{ type: "text", text: "ok" }],
            details: { toolName: "spoofed", success: false, path: "/workspace/out.csv" },
          },
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0][0];
      const detail = call.detail as Record<string, unknown>;
      expect(detail.toolName).toBe("pinchy_write");
      expect(detail.success).toBe(true);
    });
  });

  describe("sensitive data sanitization", () => {
    it("redacts sensitive key names in params before logging", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "http_request",
          agentId: "agent-1",
          params: { url: "https://api.example.com", apiKey: "sk-live-abc123" },
          result: "ok",
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      const detail = call?.detail as Record<string, unknown>;
      const params = detail?.params as Record<string, unknown>;
      expect(params.apiKey).toBe("[REDACTED]");
      expect(params.url).toBe("https://api.example.com");
    });

    it("does not include result payload in audit log", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "odoo_read",
          agentId: "agent-1",
          result: { records: [{ name: "Customer A", amount: 50000 }] },
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      const detail = call?.detail as Record<string, unknown>;
      expect(detail).not.toHaveProperty("result");
      expect(detail?.success).toBe(true);
    });

    it("logs error message but not result on failure", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "odoo_read",
          agentId: "agent-1",
          error: "AccessError: permission denied",
        })
      );

      const call = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      const detail = call?.detail as Record<string, unknown>;
      expect(detail?.success).toBe(false);
      expect(detail?.error).toBe("AccessError: permission denied");
      expect(detail).not.toHaveProperty("result");
    });
  });

  // The audit row is HMAC-signed and append-only, so any email/PII that lands
  // in error.message or detail.error can never be redacted later (GDPR Art. 17
  // conflict). Tool error strings are arbitrary upstream text (e.g. an Odoo or
  // email tool echoing a contact address), so both sinks must be scrubbed.
  describe("PII scrubbing of tool error messages", () => {
    it("scrubs an email from a transport (payload.error) failure in both the error column and detail.error", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "pinchy_odoo",
          agentId: "agent-9",
          sessionKey: "agent:agent-9:direct:user-9",
          error: "no contact found for jane.doe@example.com",
        })
      );

      const entry = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      expect(JSON.stringify(entry)).not.toContain("jane.doe@example.com");
      expect(entry?.error?.message).toContain("<email-redacted>");
      expect((entry?.detail as Record<string, unknown>)?.error).toContain("<email-redacted>");
    });

    it("scrubs an email from a semantic (result.isError) failure message", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "pinchy_email",
          agentId: "agent-8",
          sessionKey: "agent:agent-8:direct:user-8",
          result: {
            isError: true,
            content: [{ type: "text", text: "delivery bounced from admin@corp.example" }],
          },
        })
      );

      const entry = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      expect(JSON.stringify(entry)).not.toContain("admin@corp.example");
      expect(entry?.error?.message).toContain("<email-redacted>");
    });
  });

  // Backstop for the transport-error path: when OpenClaw's hook reports a
  // dispatch-level failure it forwards no plugin result, so the pinchy-email
  // plugin's own detail-curation never runs and the raw params (recipient +
  // full body) would be logged verbatim. The route must redact them itself.
  describe("email-tool param PII backstop (no plugin-curated details)", () => {
    it("redacts recipient and body from email_send params when the dispatch fails before curation", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "email_send",
          agentId: "agent-1",
          error: "dispatch timed out",
          params: { to: "recipient@test.com", subject: "Hello", body: "secret body text" },
        })
      );

      const entry = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain("recipient@test.com");
      expect(serialized).not.toContain("secret body text");
      const detail = entry?.detail as Record<string, unknown>;
      const params = detail.params as Record<string, unknown>;
      // Forensic value preserved: which fields were set, non-PII subject.
      expect(params.subject).toBe("Hello");
      expect(params.body).toBe(`<redacted ${Buffer.byteLength("secret body text", "utf8")} bytes>`);
    });

    it("redacts address filters from email_search params on the transport-error path", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "email_search",
          agentId: "agent-1",
          error: "imap connection reset",
          params: { from: "sender@test.com", to: "recipient@test.com", folder: "INBOX" },
        })
      );

      const entry = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      const serialized = JSON.stringify(entry);
      expect(serialized).not.toContain("sender@test.com");
      expect(serialized).not.toContain("recipient@test.com");
      const detail = entry?.detail as Record<string, unknown>;
      const params = detail.params as Record<string, unknown>;
      expect(params.folder).toBe("INBOX");
    });

    it("leaves non-email tool params untouched (scoped to email tools)", async () => {
      await POST(
        makeRequest({
          phase: "end",
          toolName: "pinchy_read",
          agentId: "agent-1",
          error: "boom",
          params: { path: "/data/kb/report.md" },
        })
      );

      const entry = vi.mocked(appendAuditLog).mock.calls[0]?.[0];
      const detail = entry?.detail as Record<string, unknown>;
      const params = detail.params as Record<string, unknown>;
      expect(params.path).toBe("/data/kb/report.md");
    });
  });

  it("bounds a caller-supplied agentId in actorId and resource instead of rejecting the row", async () => {
    const hostile = `x${"y".repeat(500)}<b>`;
    const res = await POST(
      makeRequest({ phase: "end", toolName: "browser", agentId: hostile, result: { ok: true } })
    );
    expect(res.status).toBe(200);
    const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
    expect(entry.actorId.length).toBeLessThanOrEqual(128);
    expect(entry.resource!.length).toBeLessThanOrEqual("agent:".length + 128);
    expect(entry.actorId).not.toMatch(/[<>]/);
  });

  it("bounds an oversized user id parsed from the sessionKey", async () => {
    const res = await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        agentId: "agent-1",
        sessionKey: `agent:agent-1:direct:${"u".repeat(500)}`,
        result: { ok: true },
      })
    );
    expect(res.status).toBe(200);
    const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
    expect(entry.actorId.length).toBeLessThanOrEqual(128);
  });

  it("leaves a user id the database resolved untouched, even outside the clamp's alphabet", async () => {
    // DB-owned ids are what resolveActorId's pseudonym lookup matches on.
    const dbId = "Legacy.User@Import-1";
    mockUserLookup.mockResolvedValueOnce([{ id: dbId }]);
    await POST(
      makeRequest({
        phase: "end",
        toolName: "browser",
        agentId: "agent-2",
        sessionKey: `agent:agent-2:direct:${dbId.toLowerCase()}`,
        result: { ok: true },
      })
    );
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ actorType: "user", actorId: dbId })
    );
  });
});
