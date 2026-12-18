import type { ModelHint, ModelTier, ResolverResult } from "../types";

// Google deprecated gemini-2.5-pro (aistudio.google.com/docs/models, read
// 2026-12-18): it is no longer selectable and API calls are silently routed to
// gemini-3.8-flash. No stable Pro exists — the only Pro, gemini-3.1-pro-preview,
// is a preview and never a default — so balanced and reasoning take the stable
// Flash Google itself routes to. gemini-2.5-flash-lite is still active.
const TIER_MAP: Record<ModelTier, string> = {
  fast: "google/gemini-2.5-flash-lite",
  balanced: "google/gemini-3.8-flash",
  reasoning: "google/gemini-3.8-flash",
};

export function resolveGoogle(hint: ModelHint): ResolverResult {
  const model = TIER_MAP[hint.tier];
  return {
    model,
    reason: `google: tier=${hint.tier} → ${model.split("/")[1]}`,
    fallbackUsed: false,
  };
}
