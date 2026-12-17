import { db } from "@/db";
import { models } from "@/db/schema";
import type { ModelCapability } from "@/lib/model-resolver/types";
import type { ModelCapabilities } from "@/lib/model-capabilities/types";
import { hasFields, processWideCache } from "@/lib/process-wide-cache";

export type { ModelCapabilities } from "@/lib/model-capabilities/types";

// Process-wide (see process-wide-cache.ts): a regenerate reads it (the vision
// chain), and the module instance that reloads it after a capability upsert is
// not always the one that runs the regenerate.
const state = () =>
  processWideCache<{
    cache: Map<string, ModelCapabilities> | null;
    /**
     * Models whose only row is one Pinchy wrote from local detection
     * (`source: "detected"`, setOllamaLocalVisionModels). Detection proves
     * vision and nothing else: the row's `tools` and `longContext` are
     * placeholders, so they read as unknown, not as unsupported.
     */
    visionOnlyRows: Set<string>;
    warnedAboutUnloadedCache: boolean;
  }>(
    "__pinchyModelCapabilityCache",
    () => ({ cache: null, visionOnlyRows: new Set(), warnedAboutUnloadedCache: false }),
    hasFields("cache", "visionOnlyRows", "warnedAboutUnloadedCache")
  );

export async function loadModelCapabilityCache(): Promise<void> {
  const rows = await db.select().from(models);
  const next = new Map<string, ModelCapabilities>();
  const visionOnly = new Set<string>();
  for (const r of rows) {
    if (r.source === "detected") visionOnly.add(`${r.provider}/${r.modelId}`);
    next.set(`${r.provider}/${r.modelId}`, {
      vision: r.vision ?? false,
      longContext: r.longContext ?? false,
      tools: r.tools ?? false,
    });
  }
  const s = state();
  s.cache = next;
  s.visionOnlyRows = visionOnly;
  s.warnedAboutUnloadedCache = false;
}

/**
 * Ensures the in-memory capability cache is populated. Safe to call from any
 * async server context that wants accurate capability data even if it runs
 * before bootInits has finished (e.g. an API route hit before the boot
 * sequence completes, or a test setup path).
 */
export async function ensureModelCapabilityCacheLoaded(): Promise<void> {
  if (state().cache === null) {
    await loadModelCapabilityCache();
  }
}

export function invalidateModelCapabilityCache(): void {
  state().cache = null;
}

export function getModelCapabilities(qualifiedModelId: string): ModelCapabilities | null {
  const s = state();
  const cache = s.cache;
  if (cache === null) {
    if (!s.warnedAboutUnloadedCache) {
      console.warn(
        "[pinchy] Model capability cache queried before load — returning null. " +
          "Call ensureModelCapabilityCacheLoaded() during boot or before this check."
      );
      s.warnedAboutUnloadedCache = true;
    }
    return null;
  }
  return cache.get(qualifiedModelId) ?? null;
}

/**
 * Three-valued capability lookup. Distinguishes "we know this model lacks the
 * capability" (`unsupported`) from "we have no cache row for this model"
 * (`unknown`) — a distinction `modelHasCapability` deliberately collapses to
 * `false`. Callers that must not treat a missing row as a proven absence (e.g.
 * the live-availability substitute check, which routinely sees models newer
 * than the curated capability catalog) use this instead.
 */
export function modelCapabilityStatus(
  qualifiedModelId: string,
  cap: ModelCapability
): "supported" | "unsupported" | "unknown" {
  const caps = getModelCapabilities(qualifiedModelId);
  if (!caps) return "unknown";
  if (cap !== "vision" && state().visionOnlyRows.has(qualifiedModelId)) return "unknown";
  const supported = (() => {
    switch (cap) {
      case "vision":
        return caps.vision;
      case "long-context":
        return caps.longContext;
      case "tools":
        return caps.tools;
    }
  })();
  return supported ? "supported" : "unsupported";
}

export function modelHasCapability(qualifiedModelId: string, cap: ModelCapability): boolean {
  return modelCapabilityStatus(qualifiedModelId, cap) === "supported";
}
