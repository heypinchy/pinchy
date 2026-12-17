import { afterEach, describe, expect, it, vi } from "vitest";

// The org-wide default chat model for new agents. Three I/O edges: the stored
// setting, the live-catalog validation every agent-model write already uses,
// and the capability cache. Mock the edges and assert the policy.
const getSetting = vi.fn<(key: string) => Promise<string | null>>();
const validateAgentModel = vi.fn<(model: string) => Promise<string | null>>();
const modelCapabilityStatus =
  vi.fn<(model: string, cap: string) => "supported" | "unsupported" | "unknown">();

vi.mock("@/lib/settings", () => ({
  getSetting: (k: string) => getSetting(k),
}));
vi.mock("@/lib/agent-model-validation", () => ({
  validateAgentModel: (m: string) => validateAgentModel(m),
}));
const ensureModelCapabilityCacheLoaded = vi.fn<() => Promise<void>>(() => Promise.resolve());
const getOllamaLocalModels = vi.fn<() => unknown[]>(() => []);
vi.mock("@/lib/provider-models", () => ({
  getOllamaLocalModels: () => getOllamaLocalModels(),
}));
vi.mock("@/lib/model-capabilities/cache", () => ({
  ensureModelCapabilityCacheLoaded: () => ensureModelCapabilityCacheLoaded(),
  modelCapabilityStatus: (m: string, c: string) => modelCapabilityStatus(m, c),
}));

import {
  DEFAULT_AGENT_MODEL_SETTING,
  resolveOrgDefaultModel,
} from "@/lib/model-resolver/org-default-model";

afterEach(() => {
  vi.clearAllMocks();
});

describe("resolveOrgDefaultModel", () => {
  it("reports unset when no admin has chosen a default", async () => {
    getSetting.mockResolvedValue(null);

    const result = await resolveOrgDefaultModel(["tools"]);

    expect(result).toEqual({ kind: "unset" });
    expect(getSetting).toHaveBeenCalledWith(DEFAULT_AGENT_MODEL_SETTING);
    expect(validateAgentModel).not.toHaveBeenCalled();
  });

  it("uses the chosen model when it is live, allowed and capable", async () => {
    getSetting.mockResolvedValue("anthropic/claude-haiku-5-5");
    validateAgentModel.mockResolvedValue(null);
    modelCapabilityStatus.mockReturnValue("supported");

    const result = await resolveOrgDefaultModel(["tools", "vision"]);

    expect(result).toEqual({ kind: "use", model: "anthropic/claude-haiku-5-5" });
    expect(validateAgentModel).toHaveBeenCalledWith("anthropic/claude-haiku-5-5");
  });

  it("skips a default the live catalog or the blocklist no longer accepts, with the reason", async () => {
    // Provider removed, model retired, or a blocklist rule added after the admin
    // saved it. A new agent must not be pinned to a model that fails every run.
    getSetting.mockResolvedValue("openai/gpt-5.5");
    validateAgentModel.mockResolvedValue(
      "Model openai/gpt-5.5 is not available — its provider is not configured"
    );

    const result = await resolveOrgDefaultModel(["tools"]);

    expect(result).toEqual({
      kind: "skipped",
      model: "openai/gpt-5.5",
      reason: "Model openai/gpt-5.5 is not available — its provider is not configured",
    });
  });

  it("skips a default that is known to lack a capability the template requires", async () => {
    getSetting.mockResolvedValue("ollama-cloud/kimi-k2.6");
    validateAgentModel.mockResolvedValue(null);
    modelCapabilityStatus.mockImplementation((_m, cap) =>
      cap === "vision" ? "unsupported" : "supported"
    );

    const result = await resolveOrgDefaultModel(["tools", "vision"]);

    expect(result).toEqual({
      kind: "skipped",
      model: "ollama-cloud/kimi-k2.6",
      reason: "ollama-cloud/kimi-k2.6 lacks vision, which this agent needs",
    });
  });

  it("keeps a default whose capabilities are merely unknown", async () => {
    // A model newer than the curated capability catalog has no row. That is not
    // proof it lacks the capability (same rule as resolve-available.ts), and the
    // admin chose it on purpose.
    getSetting.mockResolvedValue("anthropic/claude-haiku-6");
    validateAgentModel.mockResolvedValue(null);
    modelCapabilityStatus.mockReturnValue("unknown");

    const result = await resolveOrgDefaultModel(["tools", "vision"]);

    expect(result).toEqual({ kind: "use", model: "anthropic/claude-haiku-6" });
  });

  describe("a local Ollama model", () => {
    // Local detection writes a capability row only for a model WITH vision, so a
    // local model without it has no row and reads as "unknown". Ollama's own
    // /api/show answer is the proof here: it is what the model picker listed,
    // and what the per-template resolver for local Ollama already trusts.
    const local = (id: string, caps: { vision: boolean; tools: boolean }) => ({
      id,
      name: id,
      parameterSize: "1B",
      capabilities: { ...caps, completion: true, thinking: false },
    });

    it("skips one Ollama reports without vision for an agent that needs vision", async () => {
      getSetting.mockResolvedValue("ollama/llama3.2");
      validateAgentModel.mockResolvedValue(null);
      modelCapabilityStatus.mockReturnValue("unknown");
      getOllamaLocalModels.mockReturnValue([
        local("ollama/llama3.2", { vision: false, tools: true }),
      ]);

      const result = await resolveOrgDefaultModel(["tools", "vision"]);

      expect(result).toEqual({
        kind: "skipped",
        model: "ollama/llama3.2",
        reason: "ollama/llama3.2 lacks vision, which this agent needs",
      });
    });

    it("uses one Ollama reports with every capability the agent needs", async () => {
      getSetting.mockResolvedValue("ollama/qwen3-vl");
      validateAgentModel.mockResolvedValue(null);
      modelCapabilityStatus.mockReturnValue("unknown");
      getOllamaLocalModels.mockReturnValue([
        local("ollama/qwen3-vl", { vision: true, tools: true }),
      ]);

      const result = await resolveOrgDefaultModel(["tools", "vision", "long-context"]);

      expect(result).toEqual({ kind: "use", model: "ollama/qwen3-vl" });
    });

    it("skips one missing from Ollama's list rather than reading the catalog's unknown", async () => {
      // Fail closed: with no answer from Ollama, "unknown" would let a model
      // without vision through again, which is the bug this check exists for.
      getSetting.mockResolvedValue("ollama/x");
      validateAgentModel.mockResolvedValue(null);
      modelCapabilityStatus.mockReturnValue("unknown");
      getOllamaLocalModels.mockReturnValue([]);

      const result = await resolveOrgDefaultModel(["tools", "vision"]);

      expect(result).toEqual({
        kind: "skipped",
        model: "ollama/x",
        reason: "ollama/x lacks tools and vision, which this agent needs",
      });
    });

    it("reads the list Ollama answered for the validation, not one a parallel refresh replaced", async () => {
      // /api/templates runs this check for several templates at once; another
      // fetchProviderModels can re-prime the shared list while this one awaits.
      getSetting.mockResolvedValue("ollama/qwen3-vl");
      validateAgentModel.mockResolvedValue(null);
      modelCapabilityStatus.mockReturnValue("unknown");
      getOllamaLocalModels.mockReturnValue([
        local("ollama/qwen3-vl", { vision: true, tools: true }),
      ]);
      ensureModelCapabilityCacheLoaded.mockImplementationOnce(async () => {
        getOllamaLocalModels.mockReturnValue([]);
      });

      const result = await resolveOrgDefaultModel(["tools", "vision"]);

      expect(result).toEqual({ kind: "use", model: "ollama/qwen3-vl" });
    });

    it("keeps the catalog rule for long context", async () => {
      // A deliberate choice: Ollama reports a context length, but no threshold
      // makes that a yes or no, so the catalog decides as for every model.
      getSetting.mockResolvedValue("ollama/qwen3-vl");
      validateAgentModel.mockResolvedValue(null);
      modelCapabilityStatus.mockImplementation((_m, cap) =>
        cap === "long-context" ? "unsupported" : "unknown"
      );
      getOllamaLocalModels.mockReturnValue([
        { ...local("ollama/qwen3-vl", { vision: true, tools: true }), contextLength: 262144 },
      ]);

      const result = await resolveOrgDefaultModel(["tools", "vision", "long-context"]);

      expect(result).toEqual({
        kind: "skipped",
        model: "ollama/qwen3-vl",
        reason: "ollama/qwen3-vl lacks long-context, which this agent needs",
      });
    });
  });
});
