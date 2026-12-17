import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock("next/cache", () => ({
  revalidatePath: vi.fn(),
}));

vi.mock("@/lib/auth", () => {
  const mockGetSession = vi
    .fn()
    .mockResolvedValue({ user: { id: "1", email: "admin@test.com", role: "admin" } });
  return {
    getSession: mockGetSession,
    auth: {
      api: {
        getSession: mockGetSession,
      },
    },
  };
});

const { insertValuesMock, permissionsInsertValuesMock, dbInsertMock, dbSelectFromMock } =
  vi.hoisted(() => ({
    insertValuesMock: vi.fn(),
    permissionsInsertValuesMock: vi.fn().mockReturnValue(Promise.resolve()),
    dbInsertMock: vi.fn(),
    dbSelectFromMock: vi.fn(),
  }));
vi.mock("@/db", () => {
  const agentsInsertChain = {
    values: insertValuesMock.mockReturnValue({
      returning: vi.fn().mockResolvedValue([
        {
          id: "new-agent-id",
          name: "HR Knowledge Base",
          model: "anthropic/claude-haiku-4-5-20251001",
          templateId: "knowledge-base",
          pluginConfig: { "pinchy-files": { allowed_paths: ["/data/hr-docs/"] } },
          ownerId: "1",
          tagline: "Answer questions from your docs",
        },
      ]),
    }),
  };
  const permissionsInsertChain = {
    values: permissionsInsertValuesMock,
  };

  const drizzleName = Symbol.for("drizzle:Name");
  dbInsertMock.mockImplementation((table: Record<symbol, string>) => {
    if (
      table &&
      typeof table === "object" &&
      drizzleName in table &&
      table[drizzleName] === "agent_connection_permissions"
    ) {
      return permissionsInsertChain;
    }
    return agentsInsertChain;
  });

  const whereMock = vi.fn().mockResolvedValue([]);
  dbSelectFromMock.mockReturnValue({ where: whereMock });

  return {
    db: {
      insert: dbInsertMock,
      select: vi.fn().mockReturnValue({
        from: dbSelectFromMock,
      }),
    },
  };
});

vi.mock("@/lib/workspace", () => ({
  ensureWorkspace: vi.fn(),
  writeWorkspaceFile: vi.fn(),
  writeWorkspaceFileInternal: vi.fn(),
  writeIdentityFile: vi.fn(),
}));

const mockGetContextForAgent = vi.fn().mockResolvedValue("");
vi.mock("@/lib/context-sync", () => ({
  getContextForAgent: (...args: unknown[]) => mockGetContextForAgent(...args),
}));

vi.mock("@/lib/openclaw-config", () => ({
  regenerateOpenClawConfig: vi.fn().mockResolvedValue(undefined),
}));

// Mocks for the post-regenerate "wait until OC has the agent" gate. Without
// these the route falls through the `getOpenClawClient()` catch (no global
// __openclawClient set in test env) and the polling code is never exercised
// here — leaving a regression like "someone removes the try/catch" invisible
// to the route's own unit tests.
const mockOpenClawClient = { config: { get: vi.fn() } };
vi.mock("@/server/openclaw-client", () => ({
  getOpenClawClient: vi.fn(() => mockOpenClawClient),
}));
const mockWaitForAgentInRuntime = vi.fn().mockResolvedValue(true);
vi.mock("@/server/agent-readiness", () => ({
  waitForAgentInRuntimeOnClient: (...args: unknown[]) => mockWaitForAgentInRuntime(...args),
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
}));

vi.mock("@/lib/provider-models", () => ({
  getDefaultModel: vi.fn().mockResolvedValue("anthropic/claude-haiku-4-5-20251001"),
  getOllamaLocalModels: vi.fn().mockReturnValue([]),
}));

const { mockResolveModelForTemplate } = vi.hoisted(() => ({
  mockResolveModelForTemplate: vi.fn().mockResolvedValue({
    model: "anthropic/claude-sonnet-4-6",
    reason: "anthropic: tier=balanced → claude-sonnet-4-6",
    fallbackUsed: false,
  }),
}));

// The route resolves the agent's model through the live-availability wrapper
// (#883). Mock that; the barrel stays real so TemplateCapabilityUnavailableError
// is the genuine class. (mockResolveModelForTemplate keeps its name — it now
// stands in for the wrapper, whose own live-catalog logic is unit-tested in
// model-resolver/__tests__/resolve-available.)
vi.mock("@/lib/model-resolver/resolve-available", () => ({
  resolveAvailableModelForTemplate: mockResolveModelForTemplate,
}));

vi.mock("@/lib/personality-presets", () => ({
  getPersonalityPreset: vi.fn((id: string) => {
    const presets: Record<string, { greetingMessage: string | null; soulMd: string }> = {
      "the-professor": {
        greetingMessage:
          "Hello! I'm {name}, and I'm here to help you find answers in your documents.",
        soulMd: "# Professor SOUL.md",
      },
      "the-butler": {
        greetingMessage: "Good day. I'm {name}. How may I be of assistance?",
        soulMd: "# Butler SOUL.md",
      },
      "the-pilot": {
        greetingMessage: null,
        soulMd: "# Pilot SOUL.md",
      },
      "the-coach": {
        greetingMessage: "Hey, {user}! I'm {name}. What are you working on?",
        soulMd: "# Coach SOUL.md",
      },
    };
    return presets[id];
  }),
  resolveGreetingMessage: (greeting: string | null, name: string) =>
    greeting ? greeting.replace("{name}", name) : null,
}));

vi.mock("@/lib/avatar", () => ({
  generateAvatarSeed: vi.fn().mockReturnValue("mock-seed-uuid"),
}));

vi.mock("@/lib/audit", () => ({
  appendAuditLog: vi.fn().mockResolvedValue(undefined),
}));

const { mockQueueFirstIndex } = vi.hoisted(() => ({
  mockQueueFirstIndex: vi.fn().mockResolvedValue({ status: "queued", jobId: "job-1" }),
}));
vi.mock("@/lib/knowledge/first-index", () => ({
  queueFirstIndex: mockQueueFirstIndex,
}));

const mockValidateOdooTemplate = vi.fn();
vi.mock("@/lib/integrations/odoo-template-validation", () => ({
  validateOdooTemplate: (...args: unknown[]) => mockValidateOdooTemplate(...args),
}));

import { POST } from "@/app/api/agents/route";
import { NextRequest } from "next/server";
import { routeContext } from "@/test-helpers/route";
import { mockSession } from "@/test-helpers/auth";
import { auth } from "@/lib/auth";
import { AGENT_TEMPLATES } from "@/lib/agent-templates";
import { validateAllowedPaths } from "@/lib/path-validation";
import { getDefaultModel } from "@/lib/provider-models";
import { TemplateCapabilityUnavailableError } from "@/lib/model-resolver";
import {
  ensureWorkspace,
  writeWorkspaceFile,
  writeWorkspaceFileInternal,
  writeIdentityFile,
} from "@/lib/workspace";
import { regenerateOpenClawConfig } from "@/lib/openclaw-config";
import { appendAuditLog } from "@/lib/audit";
import { getAuditWriteFailedCount, resetAuditWriteFailedCount } from "@/lib/audit-deferred";
import { buildKbSweepAgentPayload } from "../../../eval/kb/sweep-agent";

describe("POST /api/agents", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("waits for the freshly-created agent to land in OC's runtime before returning 201", async () => {
    // The route's contract is "201 means the agent is dispatch-ready" — not
    // "201 means we've queued a config.apply". Without the post-regenerate
    // `waitForAgentInRuntime` gate, an immediate programmatic dispatch
    // (Odoo / Web Search / Email / Telegram E2E suites) races the OC
    // hot-reload and hits `invalid agent params: unknown agent id`. Lock
    // the gate in so a future refactor can't silently drop it back to the
    // fire-and-forget regenerate.
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Race Guard", templateId: "custom" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    expect(regenerateOpenClawConfig).toHaveBeenCalled();
    expect(mockWaitForAgentInRuntime).toHaveBeenCalledTimes(1);
    expect(mockWaitForAgentInRuntime).toHaveBeenCalledWith(mockOpenClawClient, "new-agent-id");

    // Order matters: the wait must be called AFTER the regenerate, not before
    // (otherwise we'd poll for an agent OC doesn't know about yet) and AFTER
    // the workspace/audit setup is committed in the route.
    const regenInvocations = vi.mocked(regenerateOpenClawConfig).mock.invocationCallOrder;
    const waitInvocations = mockWaitForAgentInRuntime.mock.invocationCallOrder;
    expect(waitInvocations[0]).toBeGreaterThan(regenInvocations[0]);
  });

  it("still returns 201 and counts the failure when the agent.created audit write fails", async () => {
    resetAuditWriteFailedCount();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(appendAuditLog).mockRejectedValueOnce(new Error("audit db down"));

    const response = await POST(
      new NextRequest("http://localhost:7777/api/agents", {
        method: "POST",
        body: JSON.stringify({ name: "Audit Down", templateId: "custom" }),
      }),
      routeContext()
    );

    // The agent row is committed; a retry would create a duplicate.
    expect(response.status).toBe(201);
    expect(getAuditWriteFailedCount()).toBe(1);
  });

  it("still returns 201 with the created agent and a warning when config regeneration fails", async () => {
    // Regression for #880: the agent row already committed, so a failed
    // runtime apply must not surface as a hard 500 that implies nothing saved.
    vi.mocked(regenerateOpenClawConfig).mockRejectedValueOnce(
      new Error("EACCES: permission denied, open '/config/openclaw.json'")
    );

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Best Effort", templateId: "custom" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
    const body = await response.json();
    // The persisted agent must still be returned so the UI can navigate to it.
    expect(body.id).toBe("new-agent-id");
    expect(typeof body.warning).toBe("string");
    expect(body.warning.length).toBeGreaterThan(0);
  });

  it("does not include a warning when config regeneration succeeds", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Happy Path", templateId: "custom" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.warning).toBeUndefined();
  });

  it("should return 403 for non-admin users", async () => {
    vi.mocked(auth.api.getSession).mockResolvedValueOnce(
      mockSession({ user: { id: "2", email: "user@test.com", role: "member" } })
    );

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Test Agent",
        templateId: "custom",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error).toBe("Forbidden");
  });

  it("should create an agent from a knowledge-base template", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    const response = await POST(request, routeContext());
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.name).toBe("HR Knowledge Base");
    expect(body.templateId).toBe("knowledge-base");
    expect(validateAllowedPaths).toHaveBeenCalledWith(["/data/hr-docs/"]);
    expect(ensureWorkspace).toHaveBeenCalledWith("new-agent-id");
    expect(writeWorkspaceFile).toHaveBeenCalledWith("new-agent-id", "SOUL.md", expect.any(String));
    expect(regenerateOpenClawConfig).toHaveBeenCalled();
  });

  it("starts the first index of the folders it was granted, as the admin who created it (#1280)", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/hr-docs/"] } },
      }),
    });

    const response = await POST(request, routeContext());

    expect(response.status).toBe(201);
    expect(mockQueueFirstIndex).toHaveBeenCalledWith(
      "new-agent-id",
      { actorType: "user", actorId: "1" },
      expect.any(Function)
    );
    // The rows it hands back reach the audit trail.
    const { appendAuditLog } = await import("@/lib/audit");
    const audit = mockQueueFirstIndex.mock.calls.at(-1)![2];
    const entry = { eventType: "knowledge.reindex", outcome: "success" };
    audit(entry);
    await vi.waitFor(() => expect(vi.mocked(appendAuditLog)).toHaveBeenCalledWith(entry));
  });

  it("still creates the agent when its first index cannot be queued", async () => {
    mockQueueFirstIndex.mockRejectedValueOnce(new Error("connection reset"));
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/hr-docs/"] } },
      }),
    });

    const response = await POST(request, routeContext());

    expect(response.status).toBe(201);
  });

  it("accepts the KB Layer-3 sweep's own create payload", async () => {
    // The sweep builds this body itself; putting it through the real handler
    // is the only check that does not restate the route's rules in a test
    // that would then drift from them. It used to create a bare `custom`
    // agent, whose template carries no `pluginId`, so the "at least one
    // directory" rule never applied — and switching to the KB template
    // (#869 item 4) turned the missing `pluginConfig` into a 400 that only a
    // live sweep could surface, after a full stack boot and a corpus seed.
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify(buildKbSweepAgentPayload("KB-Sweep-1")),
    });

    const response = await POST(request, routeContext());

    expect(response.status).toBe(201);
  });

  it("should set ownerId to the current user's id", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "1",
      })
    );
  });

  it("should set allowedTools from template", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    // knowledge-base grants knowledge_search (Task 11 of the KB plan), plus the
    // curated defaults every non-custom template carries.
    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedTools: ["knowledge_search", "pinchy_memory", "pinchy_write"],
      })
    );
  });

  it("should seed starterPrompts from the template's defaultStarterPrompts (#570)", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Contract Review",
        templateId: "contract-analyzer",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/contracts/"] },
        },
      }),
    });

    await POST(request, routeContext());

    const expected = AGENT_TEMPLATES["contract-analyzer"].defaultStarterPrompts;
    expect(expected, "contract-analyzer must define defaultStarterPrompts").toBeDefined();
    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        starterPrompts: expected,
      })
    );
  });

  it("seeds an empty starterPrompts array for a template without defaults (custom)", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Blank", templateId: "custom" }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        starterPrompts: [],
      })
    );
  });

  it("seeds no starter prompts for a knowledge-base agent (#1270)", async () => {
    // Pinchy cannot know what an organisation's documents cover, or in which
    // language — so a new knowledge base starts with no chips rather than
    // generic English ones that name topics the corpus may not contain.
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        starterPrompts: [],
      })
    );
  });

  it("should reject whitespace-only name", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "   ", templateId: "custom" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Validation failed");
    expect(body.details.fieldErrors.name).toBeDefined();
  });

  it("should reject pinchy-files.allowed_paths with non-string entries", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Test",
        templateId: "knowledge-base",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/", 42] } },
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Validation failed");
  });

  it("should reject name longer than 30 characters", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "A".repeat(31),
        templateId: "custom",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("Validation failed");
    expect(body.details.fieldErrors.name).toBeDefined();
  });

  it("should accept name with exactly 30 characters", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "A".repeat(30),
        templateId: "custom",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
  });

  it("should reject unknown template", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Test",
        templateId: "nonexistent",
        pluginConfig: {},
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
  });

  it("rejects invalid domains in pluginConfig['pinchy-web'].allowedDomains", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Bad Agent",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
          "pinchy-web": { allowedDomains: ["not a domain!!!"] },
        },
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/domain/i);
  });

  it("rejects invalid domains in pluginConfig['pinchy-web'].excludedDomains", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Bad Agent",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
          "pinchy-web": { excludedDomains: ["@@@"] },
        },
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/domain/i);
  });

  it("should reject knowledge-base agent without allowed_paths", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe("At least one directory must be selected");
  });

  it("should create a custom agent without pluginConfig", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Dev Assistant",
        templateId: "custom",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
    expect(validateAllowedPaths).not.toHaveBeenCalled();
  });

  it("should set greetingMessage from personality preset", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        greetingMessage:
          "Hello! I'm HR Knowledge Base, and I'm here to help you find answers in your documents.",
        personalityPresetId: "the-professor",
      })
    );
  });

  it("should use template greeting when template defines defaultGreetingMessage", async () => {
    mockValidateOdooTemplate.mockReturnValue({
      valid: true,
      warnings: [],
      availableModels: [],
      missingModels: [],
      deniedOperations: [],
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Sales Bot",
        templateId: "odoo-sales-analyst",
        connectionId: "conn-1",
      }),
    });

    await POST(request, routeContext());

    const insertedValues = insertValuesMock.mock.calls[0]?.[0];
    // Template greeting should win over preset greeting
    expect(insertedValues.greetingMessage).toContain("revenue");
    // Should NOT be the generic analyst greeting
    expect(insertedValues.greetingMessage).not.toBe(
      "Hi. I'm Sales Bot, your data analyst. What numbers should we look at?"
    );
  });

  it("should set avatarSeed from generateAvatarSeed", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        avatarSeed: "mock-seed-uuid",
      })
    );
  });

  it("should write SOUL.md from personality preset", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(writeWorkspaceFile).toHaveBeenCalledWith(
      "new-agent-id",
      "SOUL.md",
      "# Professor SOUL.md"
    );
  });

  it("should use tagline from request body when provided", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Bot",
        templateId: "custom",
        tagline: "Custom tagline",
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tagline: "Custom tagline",
      })
    );
  });

  it("should call writeIdentityFile after creating agent", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(writeIdentityFile).toHaveBeenCalledWith("new-agent-id", {
      name: "HR Knowledge Base",
      tagline: "Answer questions from your docs",
    });
  });

  it("should write AGENTS.md when template has defaultAgentsMd", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(writeWorkspaceFile).toHaveBeenCalledWith(
      "new-agent-id",
      "AGENTS.md",
      expect.stringContaining("knowledge base agent")
    );
  });

  it("should include allowed paths in AGENTS.md for knowledge-base agents", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(writeWorkspaceFile).toHaveBeenCalledWith(
      "new-agent-id",
      "AGENTS.md",
      expect.stringContaining("/data/hr-docs/")
    );
  });

  // The route-level counterpart to the generateAgentsMd unit test: the file that
  // actually lands in the workspace must not tell a KB agent to start from the
  // file tools. It used to prescribe "1. Always start with `pinchy_ls`", which
  // outranked the template's own "use knowledge_search for any question" and
  // sent the agent walking the folder tree — producing answers whose sources
  // carried no citation numbers, because only retrieval returns page anchors.
  // Which tool to prefer is now stated in the tool descriptions themselves.
  // The test above already pins that the granted paths still reach the file.
  it("should not prescribe file-tool steps in AGENTS.md for knowledge-base agents", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(writeWorkspaceFile).toHaveBeenCalledWith(
      "new-agent-id",
      "AGENTS.md",
      expect.not.stringContaining("pinchy_ls")
    );
  });

  it("should not write AGENTS.md when template has null defaultAgentsMd", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Dev Assistant",
        templateId: "custom",
      }),
    });

    await POST(request, routeContext());

    expect(writeWorkspaceFile).not.toHaveBeenCalledWith(
      expect.anything(),
      "AGENTS.md",
      expect.anything()
    );
  });

  it("should write org context to USER.md when creating shared agent", async () => {
    mockGetContextForAgent.mockResolvedValueOnce("We are a Vienna-based team");

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(mockGetContextForAgent).toHaveBeenCalledWith({
      isPersonal: false,
      ownerId: "1",
    });
    expect(writeWorkspaceFileInternal).toHaveBeenCalledWith(
      "new-agent-id",
      "USER.md",
      "We are a Vienna-based team"
    );
  });

  it("should write empty string to USER.md when no context exists", async () => {
    mockGetContextForAgent.mockResolvedValueOnce("");

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Dev Assistant",
        templateId: "custom",
      }),
    });

    await POST(request, routeContext());

    expect(writeWorkspaceFileInternal).toHaveBeenCalledWith("new-agent-id", "USER.md", "");
  });

  it("new agent defaults to restricted visibility", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Dev Assistant",
        templateId: "custom",
      }),
    });

    await POST(request, routeContext());

    // The POST handler does not explicitly set visibility, so Drizzle uses the
    // schema default ("restricted"). Verify the insert call does NOT include a
    // visibility field — the DB default takes care of it.
    const insertedValues = insertValuesMock.mock.calls[0][0];
    expect(insertedValues).not.toHaveProperty("visibility");
  });

  it("should use getDefaultModel to select model dynamically", async () => {
    vi.mocked(getDefaultModel).mockResolvedValueOnce("anthropic/claude-haiku-5-0");

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Test Agent",
        templateId: "custom",
      }),
    });

    await POST(request, routeContext());

    expect(getDefaultModel).toHaveBeenCalledWith("anthropic");
    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "anthropic/claude-haiku-5-0",
      })
    );
  });

  it("should use template defaultTagline when tagline not provided", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tagline: "Answer questions from your docs",
      })
    );
  });

  // #1208. The grants that COULD be made are audited as a success above. The
  // ones that could not used to be computed and dropped, so an agent came out
  // unable to do part of what its template describes and nothing anywhere said
  // so. On production that silence cost the whole reconciliation feature.
  //
  // Asserted at the route because that is where the actor and the writer live —
  // the service only hands over the moment.
  it("audits a config.changed failure naming the required models it could not grant", async () => {
    const { appendAuditLog } = await import("@/lib/audit");
    const spy = vi.mocked(appendAuditLog);

    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([
        {
          id: "conn-1",
          name: "My Odoo",
          type: "odoo",
          // The catalogue a stale sync leaves behind: no bank statement line.
          data: { models: [{ model: "sale.order", name: "Sales Order" }] },
        },
      ]),
    });

    mockValidateOdooTemplate.mockReturnValue({
      valid: false,
      warnings: ["account.bank.statement.line: model not available"],
      availableModels: [{ model: "sale.order", operations: ["read"] }],
      missingModels: ["account.bank.statement.line"],
      deniedOperations: [],
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Sales Analyst",
        templateId: "odoo-sales-analyst",
        connectionId: "conn-1",
      }),
    });

    // The agent is still created — a partly-capable agent beats a failed
    // create, and an admin can grant the rest by hand.
    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "config.changed",
        outcome: "failure",
        detail: expect.objectContaining({
          action: "agent_integration_permissions_incomplete",
          connectionId: "conn-1",
          // Snapshotted beside the id: the row may be deleted long before
          // anyone reads this, and the audit row cannot be rewritten.
          connectionName: "My Odoo",
          missingModels: ["account.bank.statement.line"],
          deniedOperations: [],
          warnings: ["account.bank.statement.line: model not available"],
        }),
      })
    );

    // An audit row nobody opens is not "being told". The admin who pressed
    // Create is standing right there, and the form raises `warning` as a
    // toast — so the 201 has to carry it.
    const body = await response.json();
    expect(body.warning).toContain("account.bank.statement.line");
    expect(body.warning).toContain("My Odoo");
  });

  // The sibling hole: `missingModels` only ever names a model the catalogue
  // has never heard of. A model it HAS, but may not write, produces the same
  // "Permission denied: write on …" at first use and left `valid` true — so
  // keying the report on missing models alone reported nothing at all.
  it("audits and warns when the connection denies an operation on a model it does have", async () => {
    const { appendAuditLog } = await import("@/lib/audit");
    const spy = vi.mocked(appendAuditLog);

    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([
        {
          id: "conn-1",
          name: "My Odoo",
          type: "odoo",
          data: { models: [{ model: "account.bank.statement.line", name: "Bank Transactions" }] },
        },
      ]),
    });

    mockValidateOdooTemplate.mockReturnValue({
      valid: true,
      warnings: ["account.bank.statement.line: write not available"],
      availableModels: [{ model: "account.bank.statement.line", operations: ["read"] }],
      missingModels: [],
      deniedOperations: [{ model: "account.bank.statement.line", operations: ["write"] }],
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Books",
        templateId: "odoo-sales-analyst",
        connectionId: "conn-1",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "config.changed",
        outcome: "failure",
        detail: expect.objectContaining({
          action: "agent_integration_permissions_incomplete",
          missingModels: [],
          deniedOperations: [{ model: "account.bank.statement.line", operations: ["write"] }],
        }),
      })
    );
    expect((await response.json()).warning).toContain("account.bank.statement.line (write)");
  });

  it("creates Odoo permissions when using Odoo template with connectionId", async () => {
    // Mock connection lookup: select().from().where() returns a connection
    const connectionData = {
      models: [
        {
          model: "sale.order",
          name: "Sales Order",
          access: { read: true, create: false, write: false, delete: false },
        },
        {
          model: "sale.order.line",
          name: "Sales Order Line",
          access: { read: true, create: false, write: false, delete: false },
        },
        {
          model: "res.partner",
          name: "Contact",
          access: { read: true, create: false, write: false, delete: false },
        },
        {
          model: "product.template",
          name: "Product Template",
          access: { read: true, create: false, write: false, delete: false },
        },
        {
          model: "product.product",
          name: "Product",
          access: { read: true, create: false, write: false, delete: false },
        },
      ],
    };
    dbSelectFromMock.mockReturnValueOnce({
      where: vi
        .fn()
        .mockResolvedValue([{ id: "conn-1", name: "My Odoo", type: "odoo", data: connectionData }]),
    });

    mockValidateOdooTemplate.mockReturnValue({
      valid: true,
      missingModels: [],
      deniedOperations: [],
      warnings: [],
      availableModels: [
        { model: "sale.order", operations: ["read"] },
        { model: "sale.order.line", operations: ["read"] },
        { model: "res.partner", operations: ["read"] },
        { model: "product.template", operations: ["read"] },
        { model: "product.product", operations: ["read"] },
      ],
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Sales Analyst",
        templateId: "odoo-sales-analyst",
        connectionId: "conn-1",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    // Verify permissions were inserted
    expect(permissionsInsertValuesMock).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          agentId: "new-agent-id",
          connectionId: "conn-1",
          model: "sale.order",
          operation: "read",
        }),
        expect.objectContaining({
          agentId: "new-agent-id",
          connectionId: "conn-1",
          model: "sale.order.line",
          operation: "read",
        }),
        expect.objectContaining({
          agentId: "new-agent-id",
          connectionId: "conn-1",
          model: "res.partner",
          operation: "read",
        }),
      ])
    );

    expect(regenerateOpenClawConfig).toHaveBeenCalled();
  });

  it("should create an email-assistant agent without pluginConfig (no directory required)", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Hermes",
        templateId: "email-assistant",
        connectionId: "email-conn-1",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
    expect(validateAllowedPaths).not.toHaveBeenCalled();
  });

  it("returns 400 when email template used without connectionId", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Hermes",
        templateId: "email-assistant",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/connection/i);
  });

  it("auto-configures email permissions when creating email agent with connectionId", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Hermes",
        templateId: "email-assistant",
        connectionId: "email-conn-1",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    // Email templates use semantic operations (read, draft, send) — not per-tool
    // operations (list, search, etc.). The plugin checks these semantic ops.
    expect(permissionsInsertValuesMock).toHaveBeenCalledWith([
      expect.objectContaining({
        agentId: "new-agent-id",
        connectionId: "email-conn-1",
        model: "email",
        operation: "read",
      }),
      expect.objectContaining({
        agentId: "new-agent-id",
        connectionId: "email-conn-1",
        model: "email",
        operation: "draft",
      }),
    ]);
  });

  it("returns 400 when Odoo template used without connectionId", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Sales Analyst",
        templateId: "odoo-sales-analyst",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toMatch(/connection/i);
  });

  it("does not create Odoo permissions for non-Odoo templates", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Dev Assistant",
        templateId: "custom",
      }),
    });

    await POST(request, routeContext());

    expect(permissionsInsertValuesMock).not.toHaveBeenCalled();
  });

  it("should save pinchy-web config alongside pinchy-files for knowledge-base template", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Research Agent",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/research/"] },
          "pinchy-web": { allowedDomains: ["arxiv.org"], language: "en" },
        },
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/research/"] },
          "pinchy-web": { allowedDomains: ["arxiv.org"], language: "en" },
        },
      })
    );
    expect(regenerateOpenClawConfig).toHaveBeenCalled();
  });

  it("should not save pluginConfig for custom template even with pinchy-web config", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Dev Assistant",
        templateId: "custom",
        pluginConfig: {
          "pinchy-web": { allowedDomains: ["github.com"] },
        },
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    // Custom template has pluginId: null, so pluginConfig is set to null
    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pluginConfig: null,
      })
    );
  });

  it("uses resolver when template has modelHint", async () => {
    mockResolveModelForTemplate.mockResolvedValueOnce({
      model: "anthropic/claude-opus-4-7",
      reason: "anthropic: tier=reasoning → claude-opus-4-7",
      fallbackUsed: false,
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Finance Controller",
        templateId: "odoo-finance-controller",
        connectionId: "conn-1",
      }),
    });

    mockValidateOdooTemplate.mockReturnValue({
      valid: true,
      warnings: [],
      availableModels: [],
      missingModels: [],
      deniedOperations: [],
    });
    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([{ id: "conn-1", name: "Odoo", type: "odoo", data: {} }]),
    });

    await POST(request, routeContext());

    expect(mockResolveModelForTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ hint: expect.objectContaining({ tier: "reasoning" }) })
    );
    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: "anthropic/claude-opus-4-7" })
    );
  });

  it("falls back to getDefaultModel for custom template (no modelHint)", async () => {
    vi.mocked(getDefaultModel).mockResolvedValueOnce("anthropic/claude-haiku-4-5-20251001");

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "My Agent", templateId: "custom" }),
    });

    await POST(request, routeContext());

    expect(mockResolveModelForTemplate).not.toHaveBeenCalled();
    expect(getDefaultModel).toHaveBeenCalledWith("anthropic");
  });

  it("returns 422 with template_capability_unavailable when resolver throws", async () => {
    const { appendAuditLog } = await import("@/lib/audit");
    const spy = vi.mocked(appendAuditLog);

    mockResolveModelForTemplate.mockRejectedValueOnce(
      new TemplateCapabilityUnavailableError(
        ["vision"],
        "ollama-local",
        "https://docs.heypinchy.com/guides/ollama-setup#models-for-agent-templates"
      )
    );

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Contract Bot",
        templateId: "contract-analyzer",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/contracts/"] } },
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body.error).toBe("template_capability_unavailable");
    expect(body.missingCapabilities).toContain("vision");
    expect(body.docsUrl).toContain("ollama-setup");

    // Should write a failure audit log
    const failureCall = spy.mock.calls.find(
      ([arg]) =>
        (arg as { eventType: string }).eventType === "agent.created" &&
        (arg as { outcome: string }).outcome === "failure"
    );
    expect(failureCall).toBeDefined();
    const detail = (failureCall![0] as { detail: Record<string, unknown> }).detail;
    expect(detail.missingCapabilities).toContain("vision");
  });

  it("merges defaultAllowedTools from request body into template allowedTools", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
        defaultAllowedTools: ["pinchy_write"],
      }),
    });

    await POST(request, routeContext());

    // Template has []; defaultAllowedTools adds "pinchy_write"
    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedTools: expect.arrayContaining(["pinchy_write"]),
      })
    );
    // Ensure no duplicates
    const insertedValues = insertValuesMock.mock.calls[0]?.[0] as { allowedTools: string[] };
    expect(new Set(insertedValues.allowedTools).size).toBe(insertedValues.allowedTools.length);
  });

  it("does not duplicate tools when defaultAllowedTools contains a repeated entry", async () => {
    // Sending "pinchy_write" twice in defaultAllowedTools — Set dedup must keep it once
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/hr-docs/"] } },
        defaultAllowedTools: ["pinchy_write", "pinchy_write"],
      }),
    });

    await POST(request, routeContext());

    const insertedValues = insertValuesMock.mock.calls[0]?.[0] as { allowedTools: string[] };
    expect(insertedValues.allowedTools.filter((t) => t === "pinchy_write").length).toBe(1);
  });

  it("uses template allowedTools unchanged when defaultAllowedTools is absent", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: {
          "pinchy-files": { allowed_paths: ["/data/hr-docs/"] },
        },
      }),
    });

    await POST(request, routeContext());

    // knowledge-base's template allowedTools is knowledge_search (Task 11 of
    // the KB plan) plus the curated defaults — this test asserts the template's
    // list passes through unmodified, i.e. the caller adds nothing.
    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedTools: ["knowledge_search", "pinchy_memory", "pinchy_write"],
      })
    );
  });

  // The skill layer (#543) only reaches an agent if creation copies the
  // template's defaultSkills onto the agent row: build.ts reads agent.skills,
  // not the template, when it materializes SKILL.md files and writes the
  // OpenClaw allowlist. Every "template X carries skill Y" contract test is
  // asserted one level above this hand-off, so without these two the whole
  // chain could stay green while no agent ever received a skill.
  it("seeds the agent's skills column from the template's defaultSkills", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "HR Knowledge Base",
        templateId: "knowledge-base",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/hr-docs/"] } },
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ skills: ["knowledge-search"] })
    );
  });

  it("seeds every skill when a template declares more than one", async () => {
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "Contract Bot",
        templateId: "contract-analyzer",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/contracts/"] } },
      }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ skills: ["files-search-and-read", "document-comparison"] })
    );
  });

  it("seeds an empty skills list for a template that declares none", async () => {
    // Backwards compatibility: a pre-migration template must produce [], not
    // undefined — build.ts treats an absent skills field as "let OpenClaw's 58
    // bundled desktop skills in", which is the opposite of fail-closed.
    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Blank", templateId: "custom" }),
    });

    await POST(request, routeContext());

    expect(insertValuesMock).toHaveBeenCalledWith(expect.objectContaining({ skills: [] }));
  });

  it("audit log includes modelSelection source and reason", async () => {
    const { appendAuditLog } = await import("@/lib/audit");
    const spy = vi.mocked(appendAuditLog);

    mockResolveModelForTemplate.mockResolvedValueOnce({
      model: "anthropic/claude-sonnet-4-6",
      reason: "anthropic: tier=balanced → claude-sonnet-4-6",
      fallbackUsed: false,
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        name: "KB Agent",
        templateId: "knowledge-base",
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/docs/"] } },
      }),
    });

    await POST(request, routeContext());

    // after() defers the audit log — find the call
    const call = spy.mock.calls.find(
      ([arg]) => (arg as { eventType: string }).eventType === "agent.created"
    );
    expect(call).toBeDefined();
    const detail = (call![0] as { detail: Record<string, unknown> }).detail;
    expect(detail.modelSelection).toMatchObject({
      source: "template-hint",
      hint: expect.objectContaining({ tier: "balanced" }),
      reason: expect.stringContaining("balanced"),
    });
  });

  // ── config.changed, on a failing tail ───────────────────────────────────
  //
  // This route's permission grants had NO test at all — which is how they came
  // to be read off createAgent's return value, a value that does not exist
  // when the tail throws. The grant commits, and nothing records who gave an
  // agent access to the mailbox. The entry is written the moment the grant
  // commits (onPermissionsConfigured) — the route has no other mechanism, the
  // return-value loop is gone — so it survives whatever the tail does next.
  //
  // #880 reconciled: a failed OpenClaw regen no longer 500s. The agent row is
  // committed, so the route catches the failure and returns 201 with a warning.
  // The grant audit still has to be there — it was written before the regen even
  // ran.
  it("STILL audits config.changed when the OpenClaw regen fails after the grants exist", async () => {
    const { appendAuditLog } = await import("@/lib/audit");
    const { regenerateOpenClawConfig } = await import("@/lib/openclaw-config");
    const spy = vi.mocked(appendAuditLog);

    vi.mocked(regenerateOpenClawConfig).mockRejectedValueOnce(new Error("openclaw unreachable"));

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({
        // email-assistant requires a connection and carries email_read /
        // email_draft, so this genuinely reaches the permission insert.
        name: "Mail Bot",
        templateId: "email-assistant",
        connectionId: "conn-1",
      }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
    // The regen failure surfaces as a non-blocking warning, not a 500.
    expect((await response.json()).warning).toEqual(expect.any(String));

    // Two config.changed rows now exist (the grant, and the #880
    // runtime_apply_failed) — assert on the grant one specifically.
    const call = spy.mock.calls.find(
      ([arg]) =>
        (arg as { eventType: string; detail?: { action?: string } }).eventType ===
          "config.changed" &&
        (arg as { detail?: { action?: string } }).detail?.action ===
          "agent_integration_permissions_auto_configured"
    );
    expect(call).toBeDefined();
    expect(call![0]).toMatchObject({
      actorType: "user",
      eventType: "config.changed",
      resource: "agent:new-agent-id",
      outcome: "success",
      detail: {
        action: "agent_integration_permissions_auto_configured",
        agentId: "new-agent-id",
        connectionId: "conn-1",
        permissions: [
          { model: "email", operation: "read" },
          { model: "email", operation: "draft" },
        ],
      },
    });
  });
});

describe("MCP auto-grant from recommendedTools (T9)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("auto-grants recommended MCP tools from the first active connection matching each preset", async () => {
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");
    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([
        {
          id: "gh-conn-1",
          type: "mcp",
          status: "active",
          data: {
            preset: "github",
            tools: [
              { name: "pull_request_read" },
              { name: "list_pull_requests" },
              { name: "pull_request_review_write" },
            ],
          },
        },
      ]),
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Merlin", templateId: "github-pr-reviewer" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    expect(permissionsInsertValuesMock).toHaveBeenCalledWith([
      expect.objectContaining({
        agentId: "new-agent-id",
        connectionId: "gh-conn-1",
        model: "mcp",
        operation: "pull_request_read",
      }),
      expect.objectContaining({
        agentId: "new-agent-id",
        connectionId: "gh-conn-1",
        model: "mcp",
        operation: "list_pull_requests",
      }),
      expect.objectContaining({
        agentId: "new-agent-id",
        connectionId: "gh-conn-1",
        model: "mcp",
        operation: "pull_request_review_write",
      }),
    ]);

    expect(appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "config.changed",
        resource: "agent:new-agent-id",
        outcome: "success",
        detail: expect.objectContaining({
          action: "agent_integration_permissions_auto_configured",
          agentId: "new-agent-id",
          connectionId: "gh-conn-1",
          permissions: [
            { model: "mcp", operation: "pull_request_read" },
            { model: "mcp", operation: "list_pull_requests" },
            { model: "mcp", operation: "pull_request_review_write" },
          ],
        }),
      })
    );
  });

  it("silently skips recommended tools when no active connection matches the preset (agent creation still succeeds)", async () => {
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");
    // dbSelectFromMock's default resolves to [] — no MCP connections seeded.

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Merlin", templateId: "github-pr-reviewer" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
    expect(permissionsInsertValuesMock).not.toHaveBeenCalled();
  });

  it("returns the skipped tool names in the response so the client can tell the user", async () => {
    // Silently NOT FAILING is right (a renamed tool must not kill agent
    // creation); silently NOT INFORMING is not. Without this the user gets a
    // "GitHub PR Reviewer" quietly missing two of its tools and only finds
    // out when the agent says "I can't do that".
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");
    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([
        {
          id: "gh-conn-1",
          type: "mcp",
          status: "active",
          data: { preset: "github", tools: [{ name: "pull_request_read" }] },
        },
      ]),
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Merlin", templateId: "github-pr-reviewer" }),
    });

    const response = await POST(request, routeContext());
    const body = await response.json();

    expect(response.status).toBe(201);
    // Still the agent row (client reads agent.id to navigate) …
    expect(body.id).toBe("new-agent-id");
    // … plus the honest skip list.
    expect(body.skippedMcpTools).toEqual(["list_pull_requests", "pull_request_review_write"]);
  });

  it("returns an empty skip list when every recommended tool was granted", async () => {
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");
    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([
        {
          id: "gh-conn-1",
          type: "mcp",
          status: "active",
          data: {
            preset: "github",
            tools: [
              { name: "pull_request_read" },
              { name: "list_pull_requests" },
              { name: "pull_request_review_write" },
            ],
          },
        },
      ]),
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Merlin", templateId: "github-pr-reviewer" }),
    });

    const body = await (await POST(request, routeContext())).json();
    expect(body.skippedMcpTools).toEqual([]);
  });

  it("reports every recommended tool as skipped when no connection matches the preset", async () => {
    // The agent is still created (201) — but the user must learn it arrived
    // toolless rather than discovering it in conversation.
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Merlin", templateId: "github-pr-reviewer" }),
    });

    const response = await POST(request, routeContext());
    const body = await response.json();

    expect(response.status).toBe(201);
    expect(body.skippedMcpTools).toEqual([
      "pull_request_read",
      "list_pull_requests",
      "pull_request_review_write",
    ]);
  });

  it("silently skips a recommended tool the connection hasn't synced", async () => {
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");
    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([
        {
          id: "gh-conn-1",
          type: "mcp",
          status: "active",
          // Only one of the three recommended tools was actually synced —
          // e.g. the provider renamed the other two upstream.
          data: { preset: "github", tools: [{ name: "pull_request_read" }] },
        },
      ]),
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Merlin", templateId: "github-pr-reviewer" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);

    expect(permissionsInsertValuesMock).toHaveBeenCalledWith([
      expect.objectContaining({ operation: "pull_request_read" }),
    ]);
  });

  it("does not auto-grant MCP permissions when the feature flag is off", async () => {
    // PINCHY_MCP_ENABLED deliberately left unstubbed (off).
    dbSelectFromMock.mockReturnValueOnce({
      where: vi.fn().mockResolvedValue([
        {
          id: "gh-conn-1",
          type: "mcp",
          status: "active",
          data: { preset: "github", tools: [{ name: "pull_request_read" }] },
        },
      ]),
    });

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Merlin", templateId: "github-pr-reviewer" }),
    });

    const response = await POST(request, routeContext());
    expect(response.status).toBe(201);
    expect(permissionsInsertValuesMock).not.toHaveBeenCalled();
  });

  it("does not touch MCP connections for templates with no recommendedTools", async () => {
    vi.stubEnv("PINCHY_MCP_ENABLED", "1");

    const request = new NextRequest("http://localhost:7777/api/agents", {
      method: "POST",
      body: JSON.stringify({ name: "Dev Assistant", templateId: "custom" }),
    });

    await POST(request, routeContext());
    expect(permissionsInsertValuesMock).not.toHaveBeenCalled();
  });
});
