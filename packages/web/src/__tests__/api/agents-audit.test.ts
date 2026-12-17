import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { routeContext } from "@/test-helpers/route";

// ── Mocks ────────────────────────────────────────────────────────────────

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock("@/lib/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/audit")>()),
  appendAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/groups", () => ({
  getUserGroupIds: vi.fn().mockResolvedValue([]),
  getAgentGroupIds: vi.fn().mockResolvedValue([]),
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

vi.mock("@/lib/agents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agents")>();
  return {
    ...actual,
    deleteAgent: vi.fn().mockResolvedValue({ id: "agent-1", name: "Test Agent" }),
    updateAgent: vi.fn(),
  };
});

vi.mock("@/lib/openclaw-config", () => ({
  regenerateOpenClawConfig: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/db", () => {
  const db: Record<string, unknown> = {
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue([
          {
            id: "new-agent-id",
            name: "Test Agent",
            model: "anthropic/claude-haiku-4-5-20251001",
            templateId: "custom",
            pluginConfig: null,
            ownerId: "user-1",
          },
        ]),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
    select: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([]),
      }),
    })),
  };
  // Default: run the callback against the SAME db object, so tx.delete /
  // tx.insert are the exact mocks above and existing per-test overrides via
  // db.delete/db.insert.mockReturnValueOnce keep working unchanged.
  db.transaction = vi.fn((cb: (tx: unknown) => unknown) => cb(db));
  return { db };
});

vi.mock("@/db/schema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/db/schema")>();
  return {
    ...actual,
    activeAgents: actual.activeAgents,
  };
});

vi.mock("@/lib/workspace", () => ({
  ensureWorkspace: vi.fn(),
  writeWorkspaceFile: vi.fn(),
  writeWorkspaceFileInternal: vi.fn(),
  writeIdentityFile: vi.fn(),
}));

vi.mock("@/lib/context-sync", () => ({
  getContextForAgent: vi.fn().mockResolvedValue(""),
}));

vi.mock("@/lib/path-validation", () => ({
  validateAllowedPaths: vi.fn((paths: string[]) =>
    paths.map((p) => (p.endsWith("/") ? p : p + "/"))
  ),
}));

// The org-wide default model has its own tests (org-default-model.test.ts,
// create-agent-service.test.ts); here no default is set, so creation takes the
// template-hint / provider-default path these tests pin.
vi.mock("@/lib/model-resolver/org-default-model", () => ({
  resolveOrgDefaultModel: vi.fn().mockResolvedValue({ kind: "unset" }),
}));

vi.mock("@/lib/settings", () => ({
  getSetting: vi.fn().mockResolvedValue("anthropic"),
  // recalculateTelegramAllowStores (triggered as a side effect) batches
  // bot-token lookups via getSettingsByPrefix now — no bots in this test (#261).
  getSettingsByPrefix: vi.fn().mockResolvedValue(new Map()),
  // The member-access policy reads its keys by name; nothing stored = on.
  getSettingsByKeys: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock("@/lib/provider-models", () => ({
  getDefaultModel: vi.fn().mockResolvedValue("anthropic/claude-haiku-4-5-20251001"),
  // The PATCH route validates model changes against configured providers;
  // these tests exercise audit behavior, so every model they use is listed.
  fetchProviderModels: vi.fn().mockResolvedValue([
    {
      id: "anthropic",
      name: "Anthropic",
      models: [
        { id: "anthropic/claude-haiku-4-5-20251001", name: "Claude Haiku 4.5" },
        { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
        { id: "anthropic/claude-opus-4-7", name: "Claude Opus 4.7" },
      ],
    },
    {
      id: "openai",
      name: "OpenAI",
      models: [
        { id: "openai/gpt-4o", name: "GPT-4o" },
        { id: "openai/gpt-5.4", name: "GPT-5.4" },
      ],
    },
  ]),
}));

import { auth } from "@/lib/auth";
import { appendAuditLog } from "@/lib/audit";
import { deleteAgent, updateAgent } from "@/lib/agents";
import { regenerateOpenClawConfig } from "@/lib/openclaw-config";
import { writeIdentityFile } from "@/lib/workspace";
import { getAgentGroupIds } from "@/lib/groups";
import { db } from "@/db";

function mockAgent(agent: Record<string, unknown> | undefined) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(agent ? [agent] : []),
    }),
  } as never);
}

// ── POST /api/agents — agent.created audit ──────────────────────────────

describe("POST /api/agents audit logging", () => {
  let POST: typeof import("@/app/api/agents/route").POST;

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.mocked(auth.api.getSession).mockResolvedValue({
      user: { id: "user-1", email: "admin@test.com", role: "admin" },
      expires: "",
    } as any);
    const mod = await import("@/app/api/agents/route");
    POST = mod.POST;
  });

  it("calls appendAuditLog with agent.created after creating an agent", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Test Agent",
        templateId: "custom",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "user-1",
      eventType: "agent.created",
      resource: "agent:new-agent-id",
      outcome: "success",
      detail: {
        name: "Test Agent",
        model: "anthropic/claude-haiku-4-5-20251001",
        templateId: "custom",
        skills: [],
        modelSelection: {
          source: "provider-default",
          hint: null,
          reason: "provider-default (anthropic)",
        },
      },
    });
  });

  it("audits a runtime-apply failure event when regeneration fails, keeping create success (#880)", async () => {
    vi.mocked(regenerateOpenClawConfig).mockRejectedValueOnce(
      new Error("EACCES: permission denied, open '/config/openclaw.json'")
    );

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Test Agent", templateId: "custom" }),
    });

    const response = await POST(request, routeContext());
    // The agent row committed, so the create still succeeds...
    expect(response.status).toBe(201);
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "agent.created", outcome: "success" })
    );
    // ...but the trail also records that it never reached the runtime.
    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "config.changed",
        resource: "agent:new-agent-id",
        outcome: "failure",
        detail: expect.objectContaining({ action: "runtime_apply_failed" }),
      })
    );
  });
});

// ── PATCH /api/agents/[agentId] — agent.updated audit ───────────────────

describe("PATCH /api/agents/[agentId] audit logging", () => {
  let PATCH: typeof import("@/app/api/agents/[agentId]/route").PATCH;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("@/app/api/agents/[agentId]/route");
    PATCH = mod.PATCH;
  });

  it("calls appendAuditLog with agent.updated after updating an agent", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Updated Agent",
      model: "anthropic/claude-opus-4-7",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "Updated Agent", model: "anthropic/claude-opus-4-7" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "user-1",
      eventType: "agent.updated",
      resource: "agent:agent-1",
      outcome: "success",
      detail: {
        changes: {
          name: { from: "Test Agent", to: "Updated Agent" },
          model: { from: "anthropic/claude-sonnet-4-6", to: "anthropic/claude-opus-4-7" },
        },
      },
    });
  });

  it("does not log audit when no fields actually changed", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "Test Agent", model: "anthropic/claude-sonnet-4-6" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).not.toHaveBeenCalled();
  });

  it("does not log a starterPrompts change when the content is identical (#570)", async () => {
    // Regression: starterPrompts is an array. A reference-equality (!==) diff
    // would flag it as changed on every general-tab save even when the content
    // is unchanged — audit noise that violates "log what changed".
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
      starterPrompts: ["Summarize my inbox", "Draft a reply"],
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      starterPrompts: ["Summarize my inbox", "Draft a reply"],
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ starterPrompts: ["Summarize my inbox", "Draft a reply"] }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).not.toHaveBeenCalled();
  });

  it("logs a starterPrompts change with before/after content (#570)", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
      starterPrompts: ["Old prompt"],
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      starterPrompts: ["New prompt"],
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ starterPrompts: ["New prompt"] }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "user-1",
      eventType: "agent.updated",
      resource: "agent:agent-1",
      outcome: "success",
      detail: {
        changes: {
          starterPrompts: { from: ["Old prompt"], to: ["New prompt"] },
        },
      },
    });
  });

  it("logs allowedGroups diff when groupIds change", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
    });

    // Old group assignments
    vi.mocked(getAgentGroupIds).mockResolvedValueOnce(["group-old", "group-keep"]);

    // Mock db.delete for removing old group assignments
    vi.mocked(db.delete).mockReturnValueOnce({
      where: vi.fn().mockResolvedValue(undefined),
    } as never);

    // Mock db.insert for new group assignments
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn().mockResolvedValue(undefined),
    } as never);

    // Mock db.select for resolving group names
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([
          { id: "group-new", name: "New Group" },
          { id: "group-old", name: "Old Group" },
        ]),
      }),
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ groupIds: ["group-keep", "group-new"] }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "user-1",
      eventType: "agent.updated",
      resource: "agent:agent-1",
      outcome: "success",
      detail: {
        changes: {},
        allowedGroups: {
          added: [{ id: "group-new", name: "New Group" }],
          removed: [{ id: "group-old", name: "Old Group" }],
        },
      },
    });
  });

  it("wraps the group delete+insert in a single transaction (atomic replace)", async () => {
    // As two standalone statements, an insert failure between them would strip
    // a restricted agent of every group with none re-added — silent access
    // loss. Mirrors the same assertion for user-groups and group-members.
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(getAgentGroupIds).mockResolvedValueOnce(["group-keep"]);
    vi.mocked(db.delete).mockReturnValueOnce({
      where: vi.fn().mockResolvedValue(undefined),
    } as never);
    vi.mocked(db.insert).mockReturnValueOnce({
      values: vi.fn().mockResolvedValue(undefined),
    } as never);
    vi.mocked(db.select).mockReturnValueOnce({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockResolvedValue([{ id: "group-keep", name: "Keep" }]),
      }),
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ groupIds: ["group-keep"] }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.delete).toHaveBeenCalled();
    expect(db.insert).toHaveBeenCalled();
  });

  it("rolls back the group delete when the insert fails, leaving previous groups intact", async () => {
    // Simulates a real transaction's rollback semantics with a stateful fake
    // store: the delete only takes effect once the whole callback commits.
    // Pre-fix, the route calls db.delete/db.insert directly (never touching
    // db.transaction), so this test's fake store never rejects and the PATCH
    // resolves 200 instead of rejecting — the red state this test starts from.
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(getAgentGroupIds).mockResolvedValueOnce(["group-keep"]);

    let committedGroupIds = ["group-keep"];
    vi.mocked(db.transaction).mockImplementationOnce((async (cb: (tx: unknown) => unknown) => {
      let pendingGroupIds = committedGroupIds;
      const tx = {
        delete: vi.fn().mockReturnValue({
          where: vi.fn().mockImplementation(async () => {
            pendingGroupIds = [];
          }),
        }),
        insert: vi.fn().mockReturnValue({
          values: vi.fn().mockImplementation(async () => {
            throw new Error("insert failed");
          }),
        }),
      };
      await cb(tx);
      // Only reached if cb() didn't throw — a real transaction rolls back on
      // any error inside the callback, so a thrown error must skip this line.
      committedGroupIds = pendingGroupIds;
    }) as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ groupIds: ["group-keep", "group-new"] }),
      headers: { "Content-Type": "application/json" },
    });

    await expect(
      PATCH(request, { params: Promise.resolve({ agentId: "agent-1" }) })
    ).rejects.toThrow("insert failed");

    expect(committedGroupIds).toEqual(["group-keep"]);
  });

  it("audits a stored change when a follow-up step throws", async () => {
    mockAgent({ id: "agent-1", name: "Old Name", isPersonal: false, ownerId: null });
    vi.mocked(updateAgent).mockResolvedValueOnce({ id: "agent-1", name: "New Name" } as never);
    vi.mocked(writeIdentityFile).mockImplementationOnce(() => {
      throw new Error("ENOSPC: no space left on device");
    });

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "New Name" }),
      headers: { "Content-Type": "application/json" },
    });

    await expect(
      PATCH(request, { params: Promise.resolve({ agentId: "agent-1" }) })
    ).rejects.toThrow("ENOSPC");

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "agent.updated",
        resource: "agent:agent-1",
        outcome: "failure",
        detail: {
          changes: { name: { from: "Old Name", to: "New Name" } },
          followUp: { error: "ENOSPC: no space left on device" },
        },
      })
    );
  });

  it("PATCH with model-only change writes audit entry with before/after snapshot", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      model: "openai/gpt-4o",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ model: "openai/gpt-4o" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "user-1",
      eventType: "agent.updated",
      resource: "agent:agent-1",
      outcome: "success",
      detail: {
        changes: {
          model: { from: "anthropic/claude-sonnet-4-6", to: "openai/gpt-4o" },
        },
      },
    });
  });

  it("logs pluginConfig changes in audit log", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    const oldConfig = { "pinchy-web": { allowedDomains: ["old.com"] } };
    const newConfig = { "pinchy-web": { allowedDomains: ["new.com", "other.com"] } };

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
      pluginConfig: oldConfig,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      pluginConfig: newConfig,
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ pluginConfig: newConfig }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          changes: expect.objectContaining({
            pluginConfig: { from: oldConfig, to: newConfig },
          }),
        }),
      })
    );
  });

  // Folder grants can name a person (`/data/hr/personnel/<name>` since
  // subfolder grants, #1269) and the audit row is immutable and HMAC-chained,
  // so GDPR erasure cannot reach it. The row records what changed — how many
  // grants were added and removed — never the paths themselves.
  it("logs folder grant changes as added/removed counts, never the paths", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    const oldConfig = {
      "pinchy-files": { allowed_paths: ["/data/hr", "/data/hr/personnel/Alice Example"] },
    };
    const newConfig = {
      "pinchy-files": {
        allowed_paths: [
          "/data/hr",
          "/data/hr/personnel/Maria Musterfrau",
          "/data/hr/personnel/Maria Musterfrau/reviews",
        ],
        write_paths: ["/data/hr/personnel/Maria Musterfrau"],
      },
    };

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
      pluginConfig: oldConfig,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      pluginConfig: newConfig,
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ pluginConfig: newConfig }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledTimes(1);
    const entry = vi.mocked(appendAuditLog).mock.calls[0][0];
    const serialized = JSON.stringify(entry.detail);
    expect(serialized).not.toContain("/data");
    expect(serialized).not.toContain("Alice");
    expect(serialized).not.toContain("Musterfrau");

    expect(entry).toMatchObject({
      eventType: "agent.updated",
      outcome: "success",
      detail: {
        changes: {
          pluginConfig: {
            from: { "pinchy-files": { allowedPathCount: 2 } },
            to: { "pinchy-files": { allowedPathCount: 3 } },
          },
        },
        folderAccess: { added: 2, removed: 1, count: 3 },
      },
    });
  });

  it("audits a folder swap even though the redacted from/to look the same", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    const oldConfig = { "pinchy-files": { allowed_paths: ["/data/hr/alice"] } };
    const newConfig = { "pinchy-files": { allowed_paths: ["/data/hr/bob"] } };

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      isPersonal: false,
      ownerId: null,
      pluginConfig: oldConfig,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      model: "anthropic/claude-sonnet-4-6",
      pluginConfig: newConfig,
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ pluginConfig: newConfig }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "agent.updated",
        detail: {
          changes: {},
          folderAccess: { added: 1, removed: 1, count: 1 },
        },
      })
    );
  });
});

// ── DELETE /api/agents/[agentId] — agent.deleted audit ──────────────────

describe("DELETE /api/agents/[agentId] audit logging", () => {
  let DELETE: typeof import("@/app/api/agents/[agentId]/route").DELETE;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("@/app/api/agents/[agentId]/route");
    DELETE = mod.DELETE;
  });

  it("calls appendAuditLog with agent.deleted after deleting an agent", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "admin-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Shared Agent",
      isPersonal: false,
    });

    // Fires onDeleted — the route registers its audit from that callback the
    // moment the soft-delete commits, so a mock that skips it proves nothing.
    vi.mocked(deleteAgent).mockImplementationOnce((async (
      _id: unknown,
      onDeleted?: (agent: unknown, removed: { channelLinksCleared: number }) => void
    ) => {
      const row = { id: "agent-1", name: "Shared Agent" };
      onDeleted?.(row, { channelLinksCleared: 2 });
      return row;
    }) as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "DELETE",
    });

    const response = await DELETE(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(appendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "admin-1",
      eventType: "agent.deleted",
      resource: "agent:agent-1",
      outcome: "success",
      detail: { name: "Shared Agent", channelLinksCleared: 2 },
    });
  });
});

// ── PATCH /api/agents/[agentId] — IDENTITY.md regeneration ────────────

describe("PATCH /api/agents/[agentId] IDENTITY.md regeneration", () => {
  let PATCH: typeof import("@/app/api/agents/[agentId]/route").PATCH;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("@/app/api/agents/[agentId]/route");
    PATCH = mod.PATCH;
  });

  it("calls writeIdentityFile when PATCH includes name", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Old Name",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "New Name",
      tagline: "Some tagline",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "New Name" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(writeIdentityFile).toHaveBeenCalledWith("agent-1", {
      name: "New Name",
      tagline: "Some tagline",
    });
  });

  it("treats a blank tagline on an agent without one as no change", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);
    mockAgent({ id: "agent-1", name: "Agent", tagline: null, isPersonal: false, ownerId: null });
    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Agent",
      tagline: null,
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ tagline: "" }),
      headers: { "Content-Type": "application/json" },
    });
    const response = await PATCH(request, { params: Promise.resolve({ agentId: "agent-1" }) });

    expect(response.status).toBe(200);
    expect(updateAgent).toHaveBeenLastCalledWith("agent-1", { tagline: null });
    expect(JSON.stringify(vi.mocked(appendAuditLog).mock.calls)).not.toContain('"tagline"');
  });

  it("calls writeIdentityFile when PATCH includes tagline", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Agent",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Agent",
      tagline: "New tagline",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ tagline: "New tagline" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(writeIdentityFile).toHaveBeenCalledWith("agent-1", {
      name: "Agent",
      tagline: "New tagline",
    });
  });

  it("does not call writeIdentityFile when PATCH only includes model", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Agent",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Agent",
      model: "openai/gpt-5.4",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ model: "openai/gpt-5.4" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(writeIdentityFile).not.toHaveBeenCalled();
  });
});

// ── PATCH /api/agents/[agentId] — name length validation ──────────────

describe("PATCH /api/agents/[agentId] name length validation", () => {
  let PATCH: typeof import("@/app/api/agents/[agentId]/route").PATCH;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("@/app/api/agents/[agentId]/route");
    PATCH = mod.PATCH;
  });

  it("should reject name longer than 30 characters", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      isPersonal: false,
      ownerId: null,
    });

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "A".repeat(31) }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Validation failed");
    expect(body.details.fieldErrors.name).toBeDefined();
  });

  it("should accept name with exactly 30 characters", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "A".repeat(30),
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "A".repeat(30) }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);
  });
});

// ── PATCH /api/agents/[agentId] — write access control ────────────────

describe("PATCH /api/agents/[agentId] write access control", () => {
  let PATCH: typeof import("@/app/api/agents/[agentId]/route").PATCH;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("@/app/api/agents/[agentId]/route");
    PATCH = mod.PATCH;
  });

  it("should deny non-admin user from modifying shared agent", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Shared Agent",
      isPersonal: false,
      ownerId: null,
    });

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "Hacked Agent" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(403);
    expect(updateAgent).not.toHaveBeenCalled();
  });

  it("should allow personal agent owner to modify their agent", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "member" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "My Agent",
      isPersonal: true,
      ownerId: "user-1",
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Renamed Agent",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "Renamed Agent" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);
    expect(updateAgent).toHaveBeenCalled();
  });

  it("should allow admin to modify shared agent", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "admin-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Shared Agent",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Updated Shared Agent",
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ name: "Updated Shared Agent" }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);
    expect(updateAgent).toHaveBeenCalled();
  });
});

// ── PATCH /api/agents/[agentId] — config regeneration ─────────────────

describe("PATCH /api/agents/[agentId] config regeneration", () => {
  let PATCH: typeof import("@/app/api/agents/[agentId]/route").PATCH;

  beforeEach(async () => {
    vi.clearAllMocks();
    const mod = await import("@/app/api/agents/[agentId]/route");
    PATCH = mod.PATCH;
  });

  it("calls regenerateOpenClawConfig when allowedTools change", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce({
      user: { id: "user-1", role: "admin" },
      expires: "",
    } as any);

    mockAgent({
      id: "agent-1",
      name: "Test Agent",
      isPersonal: false,
      ownerId: null,
    });

    vi.mocked(updateAgent).mockResolvedValueOnce({
      id: "agent-1",
      name: "Test Agent",
      allowedTools: ["odoo_read"],
    } as never);

    const request = new NextRequest("http://localhost:7777/api/agents/agent-1", {
      method: "PATCH",
      body: JSON.stringify({ allowedTools: ["odoo_read"] }),
      headers: { "Content-Type": "application/json" },
    });

    const response = await PATCH(request, {
      params: Promise.resolve({ agentId: "agent-1" }),
    });
    expect(response.status).toBe(200);

    expect(regenerateOpenClawConfig).toHaveBeenCalled();
  });
});
