import { describe, it, expect } from "vitest";
import { resolveModelForTemplate } from "../index";
import { getModelCatalogForProvider } from "@/lib/openclaw-builtin-models";
import { BALANCED_ANCHORS } from "@/lib/provider-model-constants";
import { PROVIDERS } from "@/lib/providers";

// A tier pick, anchor or provider default that the built-in list omits is a
// model OpenClaw has no definition for: it is sized by guesswork and reads as
// "not vision-capable". It also hides a retired upstream ID — Google deprecated
// gemini-2.5-pro and silently routes it to another model — so every default
// must be one this list carries.
const BUILT_IN_PROVIDERS = ["anthropic", "openai", "google"] as const;
const TIERS = ["fast", "balanced", "reasoning"] as const;

describe.each(BUILT_IN_PROVIDERS)("%s defaults are in the built-in model list", (provider) => {
  const qualified = getModelCatalogForProvider(provider).map((m) => `${provider}/${m.id}`);

  it.each(TIERS)("resolver tier %s", async (tier) => {
    const { model } = await resolveModelForTemplate({ hint: { tier }, provider });
    expect(qualified).toContain(model);
  });

  it("BALANCED_ANCHORS", () => {
    expect(qualified).toContain(BALANCED_ANCHORS[provider]);
  });

  it("PROVIDERS defaultModel", () => {
    expect(qualified).toContain(PROVIDERS[provider].defaultModel);
  });
});
