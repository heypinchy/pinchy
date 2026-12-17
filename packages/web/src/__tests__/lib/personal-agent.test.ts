import { describe, it, expect, vi, beforeEach } from "vitest";
import { TemplateCapabilityUnavailableError } from "@/lib/model-resolver/types";

// ── Mock @/db ────────────────────────────────────────────────────────────────
const returningMock = vi.fn();
const valuesMock = vi.fn().mockReturnValue({ returning: returningMock });
const insertMock = vi.fn().mockReturnValue({ values: valuesMock });
const findFirstMock = vi.fn();

vi.mock("@/db", () => ({
  db: {
    insert: (...args: unknown[]) => insertMock(...args),
    query: {
      agents: {
        findFirst: (...args: unknown[]) => findFirstMock(...args),
      },
    },
  },
}));

// ── Mock @/lib/workspace ─────────────────────────────────────────────────────
vi.mock("@/lib/workspace", () => ({
  ensureWorkspace: vi.fn(),
  writeWorkspaceFile: vi.fn(),
  writeWorkspaceFileInternal: vi.fn(),
  writeIdentityFile: vi.fn(),
}));

// ── Mock @/lib/context-sync ─────────────────────────────────────────────────
const getContextForAgentMock = vi.fn().mockResolvedValue("");
vi.mock("@/lib/context-sync", () => ({
  getContextForAgent: (...args: unknown[]) => getContextForAgentMock(...args),
}));

// ── Mock @/lib/settings ──────────────────────────────────────────────────────
const getSettingMock = vi.fn();
vi.mock("@/lib/settings", () => ({
  getSetting: (...args: unknown[]) => getSettingMock(...args),
}));

// ── Mock @/lib/smithers-soul ────────────────────────────────────────────────
vi.mock("@/lib/smithers-soul", () => ({
  SMITHERS_SOUL_MD: "# Smithers\n\nTest soul content",
}));

// ── Mock @/lib/personality-presets ────────────────────────────────────────────
vi.mock("@/lib/personality-presets", () => ({
  PERSONALITY_PRESETS: {
    "the-butler": {
      id: "the-butler",
      greetingMessage: "Good day. I'm {name}. How may I be of assistance?",
    },
  },
  resolveGreetingMessage: (greeting: string | null, name: string) =>
    greeting ? greeting.replace("{name}", name) : null,
}));

// ── Mock @/lib/onboarding-prompt ─────────────────────────────────────────────
vi.mock("@/lib/onboarding-prompt", () => ({
  getOnboardingPrompt: vi.fn().mockReturnValue("## Onboarding\n\nTest onboarding content"),
  ONBOARDING_GREETING: "Test onboarding greeting",
}));

// ── Mock the live-availability resolver wrapper (personal-agent's dependency) ──
// personal-agent calls resolveAvailableModelForTemplate (#883); the wrapper's own
// live-catalog logic is unit-tested in model-resolver/__tests__/resolve-available.
const resolveAvailableModelForTemplateMock = vi.fn();
vi.mock("@/lib/model-resolver/resolve-available", () => ({
  resolveAvailableModelForTemplate: (...args: unknown[]) =>
    resolveAvailableModelForTemplateMock(...args),
}));

// ── Mock the org-wide default model (admin setting) ─────────────────────────
// Its policy is unit-tested in model-resolver/__tests__/org-default-model.test.ts.
const resolveOrgDefaultModelMock = vi.fn().mockResolvedValue({ kind: "unset" });
vi.mock("@/lib/model-resolver/org-default-model", () => ({
  resolveOrgDefaultModel: (...args: unknown[]) => resolveOrgDefaultModelMock(...args),
}));

// ── Mock @/lib/providers ─────────────────────────────────────────────────────
vi.mock("@/lib/providers", () => ({
  PROVIDERS: {
    anthropic: {
      name: "Anthropic",
      settingsKey: "anthropic_api_key",
      envVar: "ANTHROPIC_API_KEY",
      defaultModel: "anthropic/claude-haiku-4-5-20251001",
      placeholder: "sk-ant-...",
    },
    openai: {
      name: "OpenAI",
      settingsKey: "openai_api_key",
      envVar: "OPENAI_API_KEY",
      defaultModel: "openai/gpt-5.4-mini",
      placeholder: "sk-...",
    },
    google: {
      name: "Google",
      settingsKey: "google_api_key",
      envVar: "GEMINI_API_KEY",
      defaultModel: "google/gemini-2.5-flash",
      placeholder: "AIza...",
    },
    "ollama-cloud": {
      name: "Ollama Cloud",
      settingsKey: "ollama_cloud_api_key",
      envVar: "OLLAMA_CLOUD_API_KEY",
      defaultModel: "ollama-cloud/gemini-3-flash-preview",
      placeholder: "sk-...",
    },
    "ollama-local": {
      name: "Ollama (Local)",
      authType: "url",
      settingsKey: "ollama_local_url",
      envVar: "",
      defaultModel: "",
      placeholder: "http://host.docker.internal:11434",
    },
  },
}));

import {
  ensureWorkspace,
  writeWorkspaceFile,
  writeWorkspaceFileInternal,
  writeIdentityFile,
} from "@/lib/workspace";

describe("createSmithersAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("inserts an agent with the given model, ownerId, and isPersonal", async () => {
    const fakeAgent = {
      id: "agent-shared-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    const agent = await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
    });

    expect(valuesMock).toHaveBeenCalledWith({
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      tagline: "Your reliable personal assistant",
      avatarSeed: "__smithers__",
      personalityPresetId: "the-butler",
      greetingMessage: "Test onboarding greeting",
      allowedTools: ["pinchy_memory", "pinchy_save_user_context"],
    });
    expect(agent).toEqual(fakeAgent);
  });

  it("uses Butler preset greeting message", async () => {
    const fakeAgent = {
      id: "agent-greeting-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      greetingMessage: "Test onboarding greeting",
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
    });

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        greetingMessage: "Test onboarding greeting",
      })
    );
  });

  it("sets up workspace and writes SOUL.md", async () => {
    const fakeAgent = {
      id: "agent-shared-2",
      name: "Smithers",
      model: "openai/gpt-5.4-mini",
      ownerId: null,
      isPersonal: false,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "openai/gpt-5.4-mini",
      ownerId: null,
      isPersonal: false,
    });

    expect(ensureWorkspace).toHaveBeenCalledWith("agent-shared-2");
    expect(writeWorkspaceFile).toHaveBeenCalledWith(
      "agent-shared-2",
      "SOUL.md",
      "# Smithers\n\nTest soul content"
    );
  });

  it("writes IDENTITY.md after creating agent", async () => {
    const fakeAgent = {
      id: "agent-identity-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      tagline: "Your reliable personal assistant",
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
    });

    expect(writeIdentityFile).toHaveBeenCalledWith("agent-identity-1", {
      name: "Smithers",
      tagline: "Your reliable personal assistant",
    });
  });

  it("writes user context to USER.md in workspace", async () => {
    getContextForAgentMock.mockResolvedValueOnce("I am a developer in Vienna");
    const fakeAgent = {
      id: "agent-context-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      tagline: "Your reliable personal assistant",
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
    });

    expect(getContextForAgentMock).toHaveBeenCalledWith({
      isPersonal: true,
      ownerId: "user-1",
    });
    expect(writeWorkspaceFileInternal).toHaveBeenCalledWith(
      "agent-context-1",
      "USER.md",
      "I am a developer in Vienna"
    );
  });

  it("writes onboarding prompt to USER.md when no context exists", async () => {
    getContextForAgentMock.mockResolvedValueOnce("");
    const fakeAgent = {
      id: "agent-context-2",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-2",
      isPersonal: true,
      tagline: "Your reliable personal assistant",
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-2",
      isPersonal: true,
    });

    expect(writeWorkspaceFileInternal).toHaveBeenCalledWith(
      "agent-context-2",
      "USER.md",
      expect.stringContaining("Onboarding")
    );
  });

  it("returns the created agent", async () => {
    const fakeAgent = {
      id: "agent-shared-3",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-99",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    const agent = await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-99",
      isPersonal: true,
    });

    expect(agent).toEqual(fakeAgent);
  });

  it("sets allowedTools with save_user_context for non-admin user", async () => {
    getContextForAgentMock.mockResolvedValueOnce("");
    const fakeAgent = {
      id: "agent-tools-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      isAdmin: false,
    });

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedTools: ["pinchy_memory", "pinchy_save_user_context"],
      })
    );
  });

  it("sets allowedTools with both context tools for admin user", async () => {
    getContextForAgentMock.mockResolvedValueOnce("");
    const fakeAgent = {
      id: "agent-tools-2",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "admin-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "admin-1",
      isPersonal: true,
      isAdmin: true,
    });

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        allowedTools: ["pinchy_memory", "pinchy_save_user_context", "pinchy_save_org_context"],
      })
    );
  });

  it("writes onboarding prompt to USER.md when no context exists (admin)", async () => {
    getContextForAgentMock.mockResolvedValueOnce("");
    const fakeAgent = {
      id: "agent-onboard-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      isAdmin: false,
    });

    expect(writeWorkspaceFileInternal).toHaveBeenCalledWith(
      "agent-onboard-1",
      "USER.md",
      expect.stringContaining("Onboarding")
    );
  });

  it("writes actual context to USER.md when user has context", async () => {
    getContextForAgentMock.mockResolvedValueOnce("I am a developer");
    const fakeAgent = {
      id: "agent-onboard-2",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { createSmithersAgent } = await import("@/lib/personal-agent");
    await createSmithersAgent({
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      isAdmin: false,
    });

    expect(writeWorkspaceFileInternal).toHaveBeenCalledWith(
      "agent-onboard-2",
      "USER.md",
      "I am a developer"
    );
  });
});

describe("seedPersonalAgent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resolveOrgDefaultModelMock.mockResolvedValue({ kind: "unset" });
  });

  it("starts the personal Smithers on the org default model when an admin chose one", async () => {
    findFirstMock.mockResolvedValue(undefined);
    getSettingMock.mockResolvedValue("anthropic");
    resolveOrgDefaultModelMock.mockResolvedValue({
      kind: "use",
      model: "anthropic/claude-haiku-5-5",
    });
    returningMock.mockResolvedValue([{ id: "agent-9", ownerId: "user-1", isPersonal: true }]);

    const { seedPersonalAgent, SMITHERS_MODEL_HINT } = await import("@/lib/personal-agent");
    await seedPersonalAgent("user-1");

    expect(resolveOrgDefaultModelMock).toHaveBeenCalledWith(SMITHERS_MODEL_HINT.capabilities);
    expect(resolveAvailableModelForTemplateMock).not.toHaveBeenCalled();
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: "anthropic/claude-haiku-5-5" })
    );
  });

  it("falls back to the per-template pick when the org default cannot serve Smithers", async () => {
    findFirstMock.mockResolvedValue(undefined);
    getSettingMock.mockResolvedValue("anthropic");
    resolveOrgDefaultModelMock.mockResolvedValue({
      kind: "skipped",
      model: "openai/gpt-5.5",
      reason: "Model openai/gpt-5.5 is not available — its provider is not configured",
    });
    resolveAvailableModelForTemplateMock.mockResolvedValue({
      model: "anthropic/claude-sonnet-5",
      reason: "stub",
      fallbackUsed: false,
    });
    returningMock.mockResolvedValue([{ id: "agent-10", ownerId: "user-1", isPersonal: true }]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    await seedPersonalAgent("user-1");

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ model: "anthropic/claude-sonnet-5" })
    );
  });

  it("creates agent with ownerId and isPersonal = true", async () => {
    getSettingMock.mockResolvedValue(null);
    const fakeAgent = {
      id: "agent-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    const agent = await seedPersonalAgent("user-1");

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "user-1",
        isPersonal: true,
      })
    );
    expect(agent.ownerId).toBe("user-1");
    expect(agent.isPersonal).toBe(true);
  });

  it("names the agent Smithers", async () => {
    getSettingMock.mockResolvedValue(null);
    const fakeAgent = {
      id: "agent-2",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    const agent = await seedPersonalAgent("user-1");

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Smithers",
      })
    );
    expect(agent.name).toBe("Smithers");
  });

  it("calls ensureWorkspace with the new agent ID", async () => {
    getSettingMock.mockResolvedValue(null);
    const fakeAgent = {
      id: "agent-workspace-test",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    await seedPersonalAgent("user-1");

    expect(ensureWorkspace).toHaveBeenCalledWith("agent-workspace-test");
  });

  it("writes Smithers SOUL.md to the workspace", async () => {
    getSettingMock.mockResolvedValue(null);
    const fakeAgent = {
      id: "agent-soul-test",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    await seedPersonalAgent("user-1");

    expect(writeWorkspaceFile).toHaveBeenCalledWith(
      "agent-soul-test",
      "SOUL.md",
      "# Smithers\n\nTest soul content"
    );
  });

  it("uses the default model from provider settings when available", async () => {
    getSettingMock.mockResolvedValue("openai");
    resolveAvailableModelForTemplateMock.mockResolvedValue({
      model: "openai/gpt-5.4-mini",
      reason: "balanced tier match",
      fallbackUsed: false,
    });
    const fakeAgent = {
      id: "agent-3",
      name: "Smithers",
      model: "openai/gpt-5.4-mini",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    await seedPersonalAgent("user-1");

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "openai/gpt-5.4-mini",
      })
    );
  });

  it("uses fallback model when no provider is configured", async () => {
    getSettingMock.mockResolvedValue(null);
    const fakeAgent = {
      id: "agent-4",
      name: "Smithers",
      model: "anthropic/claude-sonnet-5",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    await seedPersonalAgent("user-1");

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "anthropic/claude-sonnet-5",
      })
    );
  });

  it("returns the created agent", async () => {
    getSettingMock.mockResolvedValue(null);
    const fakeAgent = {
      id: "agent-5",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    const agent = await seedPersonalAgent("user-1");

    expect(agent).toEqual(fakeAgent);
  });

  it("returns existing agent without inserting when user already has a personal agent", async () => {
    const existingAgent = {
      id: "agent-existing",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    findFirstMock.mockResolvedValue(existingAgent);
    getSettingMock.mockResolvedValue(null);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    const agent = await seedPersonalAgent("user-1");

    expect(agent).toEqual(existingAgent);
    expect(insertMock).not.toHaveBeenCalled();
  });

  it("resolves Smithers model via resolveModelForTemplate with balanced hint when provider is configured", async () => {
    findFirstMock.mockResolvedValue(undefined);
    getSettingMock.mockResolvedValue("anthropic");
    resolveAvailableModelForTemplateMock.mockResolvedValue({
      model: "anthropic/claude-sonnet-4-6",
      reason: "balanced tier match",
      fallbackUsed: false,
    });
    const fakeAgent = {
      id: "agent-hint-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-4-6",
      ownerId: "user-1",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent, SMITHERS_MODEL_HINT } = await import("@/lib/personal-agent");
    await seedPersonalAgent("user-1");

    expect(resolveAvailableModelForTemplateMock).toHaveBeenCalledWith({
      hint: SMITHERS_MODEL_HINT,
      provider: "anthropic",
    });
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "anthropic/claude-sonnet-4-6",
      })
    );
  });

  it("exports SMITHERS_MODEL_HINT with balanced tier and tools+long-context capabilities", async () => {
    const { SMITHERS_MODEL_HINT } = await import("@/lib/personal-agent");

    expect(SMITHERS_MODEL_HINT).toEqual({
      tier: "balanced",
      capabilities: ["tools", "long-context"],
    });
  });

  it("falls back to claude-sonnet-5 when resolveModelForTemplate throws TemplateCapabilityUnavailableError", async () => {
    vi.mocked(getSettingMock).mockResolvedValue("anthropic");
    resolveAvailableModelForTemplateMock.mockRejectedValue(
      new TemplateCapabilityUnavailableError(["tools"], "anthropic", "https://docs.heypinchy.com")
    );
    const fakeAgent = {
      id: "agent-fallback-1",
      name: "Smithers",
      model: "anthropic/claude-sonnet-5",
      ownerId: "user-fallback",
      isPersonal: true,
      createdAt: new Date(),
    };
    returningMock.mockResolvedValue([fakeAgent]);

    const { seedPersonalAgent } = await import("@/lib/personal-agent");
    const smithers = await seedPersonalAgent("user-fallback");

    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "anthropic/claude-sonnet-5",
      })
    );
    expect(smithers.model).toBe("anthropic/claude-sonnet-5");
  });
});
