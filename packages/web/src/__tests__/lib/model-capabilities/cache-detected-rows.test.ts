// A row Pinchy wrote itself from local Ollama detection (`source: "detected"`,
// setOllamaLocalVisionModels) knows one thing: the model sees images. Its
// `tools` and `longContext` columns are placeholders, not findings — reading
// them as "unsupported" made a local vision model look less capable than a
// model with no row at all.
import { beforeEach, describe, expect, it, vi } from "vitest";

const rows = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/db", () => ({
  db: { select: () => ({ from: async () => rows }) },
}));

vi.mock("@/lib/settings", () => ({
  getSetting: async () => "ollama/qwen2.5vl:7b",
}));
vi.mock("@/lib/agent-model-validation", () => ({
  validateAgentModel: async () => null,
}));
// What validateAgentModel's fetch primes in the app: Ollama's own answer for
// the installed model, which the org-default check reads for vision and tools.
vi.mock("@/lib/provider-models", () => ({
  getOllamaLocalModels: () => [
    {
      id: "ollama/qwen2.5vl:7b",
      name: "qwen2.5vl:7b",
      parameterSize: "7B",
      capabilities: { vision: true, tools: true, completion: true, thinking: false },
    },
  ],
}));

import { resolveOrgDefaultModel } from "@/lib/model-resolver/org-default-model";
import {
  invalidateModelCapabilityCache,
  loadModelCapabilityCache,
  modelCapabilityStatus,
} from "@/lib/model-capabilities/cache";

describe("modelCapabilityStatus for detected rows", () => {
  beforeEach(() => {
    rows.length = 0;
    invalidateModelCapabilityCache();
  });

  it("trusts a detected row for vision only", async () => {
    rows.push({
      provider: "ollama",
      modelId: "qwen2.5vl:7b",
      vision: true,
      longContext: false,
      tools: false,
      source: "detected",
    });
    await loadModelCapabilityCache();

    expect(modelCapabilityStatus("ollama/qwen2.5vl:7b", "vision")).toBe("supported");
    expect(modelCapabilityStatus("ollama/qwen2.5vl:7b", "tools")).toBe("unknown");
    expect(modelCapabilityStatus("ollama/qwen2.5vl:7b", "long-context")).toBe("unknown");
  });

  it("lets a local vision model be the org default for Smithers and templates", async () => {
    rows.push({
      provider: "ollama",
      modelId: "qwen2.5vl:7b",
      vision: true,
      longContext: false,
      tools: false,
      source: "detected",
    });
    await loadModelCapabilityCache();

    // Personal Smithers asks for tools + long-context; a vision template for
    // tools + vision.
    expect(await resolveOrgDefaultModel(["tools", "long-context"])).toEqual({
      kind: "use",
      model: "ollama/qwen2.5vl:7b",
    });
    expect(await resolveOrgDefaultModel(["tools", "vision"])).toEqual({
      kind: "use",
      model: "ollama/qwen2.5vl:7b",
    });
  });

  it("keeps a curated row's false as unsupported", async () => {
    rows.push({
      provider: "anthropic",
      modelId: "claude-old",
      vision: false,
      longContext: false,
      tools: false,
      source: "curated",
    });
    await loadModelCapabilityCache();

    expect(modelCapabilityStatus("anthropic/claude-old", "tools")).toBe("unsupported");
  });
});
