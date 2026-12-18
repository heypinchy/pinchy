import { PROVIDERS, resolveProviderBaseUrl, type ProviderName } from "@/lib/providers";
import { getSetting } from "@/lib/settings";
import { TOOL_CAPABLE_OLLAMA_CLOUD_MODEL_IDS } from "@/lib/ollama-cloud-models";
import { getModelCatalogForProvider } from "@/lib/openclaw-builtin-models";
import { getAgentModelBlockReason } from "@/lib/model-resolver/blocklist";
import { listProvidersForModelFetch } from "@/lib/openai-compatible-providers";
import {
  resolveCustomProviderModels,
  resetCustomModelCache,
} from "@/lib/openai-compatible-discovery";

export { isModelVisionCapable } from "@/lib/model-vision";
import { setOllamaLocalVisionModels } from "@/lib/model-vision";
import { hasFields, isMap, processWideCache } from "@/lib/process-wide-cache";

// Every cache in this module is process-wide (see process-wide-cache.ts): a
// regenerate reads them, and the instance that runs a regenerate is not always
// the one that called resetCache().

/** Cloud providers' catalogs, fetched together, kept for an hour. */
const cloudCatalog = () =>
  processWideCache<{ result: ProviderModels[] | null; at: number }>(
    "__pinchyCloudModelCatalogCache",
    () => ({ result: null, at: 0 }),
    hasFields("result", "at")
  );
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

// Per-URL cache for fetchOllamaLocalModelsFromUrl. regenerateOpenClawConfig()
// runs on every settings change and would otherwise issue 1 + N HTTP calls
// per regen (one /api/tags + one /api/show per model). A short TTL absorbs
// rapid back-to-back regens without making the data noticeably stale.
//
// The TTL is intentionally short: the model list is also displayed live in
// the setup wizard, and a long TTL would leak stale data into that surface.
const OLLAMA_LOCAL_CACHE_TTL_MS = 10_000;
const ollamaLocalCache = () =>
  processWideCache<Map<string, { fetchedAt: number; result: OllamaLocalModelInfo[] }>>(
    "__pinchyOllamaLocalModelCache",
    () => new Map(),
    isMap
  );

export function resetCache() {
  const cloud = cloudCatalog();
  cloud.result = null;
  cloud.at = 0;
  ollamaLocalCache().clear();
  // Custom OpenAI-compatible providers' live-model cache lives in
  // openai-compatible-discovery.ts (#894 backend redesign) — clear it too so
  // resetCache() remains the single "forget everything cached" entry point.
  resetCustomModelCache();
}

export interface ModelInfo {
  id: string;
  name: string;
  compatible?: boolean;
  incompatibleReason?: string;
}

export interface OllamaModelCapabilities {
  vision: boolean;
  tools: boolean;
  completion: boolean;
  thinking: boolean;
}

export interface OllamaLocalModelInfo extends ModelInfo {
  parameterSize: string;
  capabilities: OllamaModelCapabilities;
  /**
   * Real context window (in tokens) reported by Ollama's /api/show under
   * `model_info.<arch>.context_length`. Optional because older Ollama
   * versions omit `model_info` entirely. Consumers should fall back to a
   * sane default when undefined rather than blocking on this.
   */
  contextLength?: number;
}

/**
 * A provider identifier in the model list: a fixed built-in `ProviderName` OR
 * a custom OpenAI-compatible instance's dynamic slug. It collapses to `string`
 * in TS (the widening we want — every caller compares `id` against a string
 * literal like `p.id === "ollama-cloud"` or a `ProviderName`, both assignable),
 * but the named alias keeps the intent visible in the source.
 */
export type ProviderModelsId = ProviderName | string;

export interface ProviderModels {
  id: ProviderModelsId;
  name: string;
  models: ModelInfo[];
}

/**
 * The models a built-in API provider is known to serve, as qualified ids — i.e.
 * the curated catalog build.ts hands to OpenClaw. Offline, this is what the
 * model picker lists; online, it is what the balanced default prefers. Empty
 * for the Ollama providers, which have no such catalog.
 */
function curatedModels(provider: ProviderName): ModelInfo[] {
  return getModelCatalogForProvider(provider).map((m) => ({
    id: `${provider}/${m.id}`,
    name: m.name,
  }));
}

const FALLBACK_MODELS: Record<ProviderName, ModelInfo[]> = {
  anthropic: curatedModels("anthropic"),
  openai: curatedModels("openai"),
  google: curatedModels("google"),
  "ollama-cloud": TOOL_CAPABLE_OLLAMA_CLOUD_MODEL_IDS.map((id) => ({
    id: `ollama-cloud/${id}`,
    name: id,
  })),
  "ollama-local": [],
};

interface ProviderFetchConfig {
  url: (apiKey: string) => string;
  headers: (apiKey: string) => Record<string, string>;
  transform: (data: Record<string, unknown>) => ModelInfo[];
}

const PROVIDER_FETCH_CONFIG: Record<ProviderName, ProviderFetchConfig> = {
  anthropic: {
    // The list is paged, 20 per page by default, newest first. The curated
    // models are the oldest live ones, so the first page alone would lose them
    // as Anthropic ships more models — and the balanced default with them.
    url: () =>
      `${resolveProviderBaseUrl("anthropic", "https://api.anthropic.com")}/v1/models?limit=1000`,
    headers: (apiKey) => ({
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    }),
    transform: (data) =>
      (data.data as { id: string; display_name: string }[]).map((m) => ({
        id: `anthropic/${m.id}`,
        name: m.display_name,
      })),
  },
  openai: {
    url: () => `${resolveProviderBaseUrl("openai", "https://api.openai.com")}/v1/models`,
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
    transform: (data) =>
      (data.data as { id: string }[])
        .filter(
          (m) => (m.id.startsWith("gpt-") && !m.id.endsWith("-instruct")) || /^o\d/.test(m.id)
        )
        .map((m) => ({
          id: `openai/${m.id}`,
          name: m.id,
        })),
  },
  google: {
    url: (apiKey) =>
      `${resolveProviderBaseUrl("google", "https://generativelanguage.googleapis.com")}/v1beta/models`,
    // Header, not ?key=: query strings leak into proxy logs and error messages.
    headers: (apiKey) => ({ "x-goog-api-key": apiKey }),
    transform: (data) =>
      (data.models as { name: string; displayName: string; supportedGenerationMethods: string[] }[])
        .filter((m) => m.supportedGenerationMethods?.includes("generateContent"))
        .map((m) => ({
          id: `google/${m.name.replace("models/", "")}`,
          name: m.displayName,
        })),
  },
  "ollama-cloud": {
    url: () => `${resolveProviderBaseUrl("ollama-cloud", "https://ollama.com")}/v1/models`,
    headers: (apiKey) => ({ Authorization: `Bearer ${apiKey}` }),
    transform: (data) => {
      // Filter by the curated tool-capable set — see
      // @/lib/ollama-cloud-models.ts for the source list. The /v1/models
      // endpoint doesn't expose capability metadata, so we can't infer
      // tool-capability live; every new model has to be opted in there.
      const allowed = new Set<string>(TOOL_CAPABLE_OLLAMA_CLOUD_MODEL_IDS);
      return (data.data as { id: string }[])
        .filter((m) => allowed.has(m.id))
        .map((m) => ({
          id: `ollama-cloud/${m.id}`,
          name: m.id,
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
    },
  },
  "ollama-local": {
    url: () => "",
    headers: () => ({}),
    transform: () => [],
  },
};

// The cloud catalog fetch runs in request context — `/api/templates` awaits it
// before the agent-creation page can render — so it needs the same bound the
// key-validation probe (`PROVIDER_PROBE_TIMEOUT_MS`) and Ollama discovery
// (`OLLAMA_FETCH_TIMEOUT_MS`) already carry. It was the one provider call left
// unbounded, and undici's own fallback is coarse enough (minutes) to read as a
// page that simply never loads. Shorter than the 10s probe on purpose: the
// probe reports a key as valid or not, where a slow answer is worth waiting
// for, while here every miss has a good offline answer sitting in
// FALLBACK_MODELS.
//
// It bounds one provider call, not one request: `fetchProviderModels` walks the
// configured cloud providers sequentially, so a deployment with all four keys
// stored can still spend 4 × this before the page renders. That is a ceiling
// instead of undici's minutes, which is the point — but do not read it as a 5s
// page budget.
export const PROVIDER_CATALOG_FETCH_TIMEOUT_MS = 5_000;

async function fetchModelsForProvider(
  provider: ProviderName,
  apiKey: string
): Promise<ModelInfo[]> {
  const config = PROVIDER_FETCH_CONFIG[provider];
  // AbortController + setTimeout rather than `AbortSignal.timeout`: the latter
  // schedules on a libuv timer that vitest's fake clock cannot advance, so the
  // timeout would be untestable except in real time (see the equivalent in
  // `infrastructure.ts#checkOpenClaw`).
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_CATALOG_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(config.url(apiKey), {
      headers: config.headers(apiKey),
      signal: controller.signal,
    });

    if (!response.ok) {
      return FALLBACK_MODELS[provider];
    }

    const data = await response.json();
    return config.transform(data);
  } finally {
    clearTimeout(timeout);
  }
}

export const BALANCED_PATTERNS: Record<ProviderName, RegExp> = {
  // The minor version is optional: Sonnet 5 is plain `claude-sonnet-5`.
  anthropic: /^anthropic\/claude-sonnet-\d+(?:-\d+)?(?:-\d{8})?$/,
  openai: /^openai\/gpt-([5-9]|\d{2,})(\.\d+)?(?:-\d{4}-\d{2}-\d{2})?$/,
  // A stable Pro when Google ships one; until then the stable Flash that
  // replaced the deprecated gemini-2.5-pro (the anchor) is the balanced pick.
  google: /^google\/gemini-(?:[2-9](?:\.\d+)?-pro(?:-\d{3})?|3\.8-flash)$/,
  "ollama-cloud": /^ollama-cloud\/kimi-k2\.6$/,
  "ollama-local": /.*/,
};

import { BALANCED_ANCHORS } from "@/lib/provider-model-constants";
export { BALANCED_ANCHORS };

export function parseParameterSize(size: string): number {
  const match = size.match(/^([\d.]+)([BMK]?)$/i);
  if (!match) return 0;
  const num = parseFloat(match[1]);
  const unit = (match[2] || "").toUpperCase();
  if (unit === "B") return num * 1_000_000_000;
  if (unit === "M") return num * 1_000_000;
  if (unit === "K") return num * 1_000;
  return num;
}

const PREFERRED_MODEL_FAMILIES = [/^qwen/i];

export function selectOllamaLocalDefault(models: OllamaLocalModelInfo[]): string {
  if (models.length === 0) return "";

  const withTools = models.filter((m) => m.capabilities.tools);

  if (withTools.length > 0) {
    // Prefer models from known-good families (qwen has best tool-calling reliability)
    for (const pattern of PREFERRED_MODEL_FAMILIES) {
      const preferred = withTools
        .filter((m) => pattern.test(m.id.replace("ollama/", "")))
        .sort((a, b) => parseParameterSize(b.parameterSize) - parseParameterSize(a.parameterSize));
      if (preferred.length > 0) return preferred[0].id;
    }

    // Fallback: largest tool-capable model
    const sorted = [...withTools].sort(
      (a, b) => parseParameterSize(b.parameterSize) - parseParameterSize(a.parameterSize)
    );
    return sorted[0].id;
  }

  // Fallback: largest completion model
  const sorted = [...models].sort(
    (a, b) => parseParameterSize(b.parameterSize) - parseParameterSize(a.parameterSize)
  );
  return sorted[0].id;
}

/** The last local Ollama model list seen — what the ollama-local default is picked from. */
const lastOllamaLocal = () =>
  processWideCache<{ models: OllamaLocalModelInfo[] }>(
    "__pinchyOllamaLocalModels",
    () => ({ models: [] }),
    hasFields("models")
  );

export function getOllamaLocalModels(): OllamaLocalModelInfo[] {
  return lastOllamaLocal().models;
}

/**
 * Prime the ollama-local model cache that `getOllamaLocalModels()` (and
 * therefore `resolveModelForTemplate` for the ollama-local provider) reads.
 *
 * Normally the cache is populated as a side effect of `fetchProviderModels()`,
 * which runs on the dashboard's model-list fetch. The setup wizard's
 * `POST /api/setup/provider` URL branch fetches the model list directly via
 * `fetchOllamaLocalModelsFromUrl()` for its tool-capability check and never
 * calls `fetchProviderModels()` — so without this primer the cache is still
 * empty when the wizard then calls `resolveModelForTemplate` to pick Smithers'
 * model. The resolver would see zero installed models, throw
 * `TemplateCapabilityUnavailableError`, and leave Smithers on the
 * anthropic/claude-sonnet-4-6 cold-start fallback — producing
 * "No API key found for provider 'anthropic'" on the first chat of a fresh
 * ollama-local install.
 */
export function setOllamaLocalModels(models: OllamaLocalModelInfo[]): void {
  lastOllamaLocal().models = models;
}

// Per-call timeout for Ollama discovery requests. Each `/api/show` call
// runs sequentially today, so a hanging Ollama instance with many installed
// models could otherwise wedge the setup wizard for minutes. Five seconds
// per call is plenty for a healthy local Ollama on the same host.
const OLLAMA_FETCH_TIMEOUT_MS = 5_000;

function ollamaFetchSignal(): AbortSignal {
  // AbortSignal.timeout exists in Node 20+, which Pinchy already requires.
  return AbortSignal.timeout(OLLAMA_FETCH_TIMEOUT_MS);
}

/**
 * Pulls the architecture-prefixed `*.context_length` value out of Ollama's
 * `/api/show` `model_info` payload. Different model architectures use
 * different prefixes (`qwen2.context_length`, `llama.context_length`,
 * `phi3.context_length`, ...), so we scan for any key with that suffix.
 *
 * Returns `undefined` when:
 * - `model_info` is absent (older Ollama versions before model_info shipped)
 * - No matching key exists (unknown / unsupported architecture)
 * - The value isn't a positive number
 *
 * Callers should fall back to a sane default rather than treating a missing
 * value as an error — the rest of the model entry is still useful.
 */
function extractOllamaContextLength(showData: Record<string, unknown>): number | undefined {
  const modelInfo = showData.model_info;
  if (!modelInfo || typeof modelInfo !== "object") return undefined;
  for (const [key, value] of Object.entries(modelInfo as Record<string, unknown>)) {
    if (key.endsWith(".context_length") && typeof value === "number" && value > 0) {
      return value;
    }
  }
  return undefined;
}

export async function fetchOllamaLocalModelsFromUrl(
  baseUrl: string
): Promise<OllamaLocalModelInfo[]> {
  const url = baseUrl.replace(/\/$/, "");

  // Cache lookup — see OLLAMA_LOCAL_CACHE_TTL_MS doc-comment for rationale.
  const cached = ollamaLocalCache().get(url);
  if (cached && Date.now() - cached.fetchedAt < OLLAMA_LOCAL_CACHE_TTL_MS) {
    return cached.result;
  }

  let tagsResponse: Response;
  try {
    tagsResponse = await fetch(`${url}/api/tags`, { signal: ollamaFetchSignal() });
  } catch {
    return [];
  }
  if (!tagsResponse.ok) return [];

  const tagsData = await tagsResponse.json();
  const rawModels = tagsData.models as { name: string; details?: { parameter_size?: string } }[];

  const models: OllamaLocalModelInfo[] = [];
  for (const model of rawModels) {
    let showResponse: Response;
    try {
      showResponse = await fetch(`${url}/api/show`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: model.name }),
        signal: ollamaFetchSignal(),
      });
    } catch {
      // Per-model timeout — skip this model and keep going so a single
      // hanging model can't poison the whole list.
      continue;
    }

    if (!showResponse.ok) continue;

    const showData = await showResponse.json();
    const capabilities: string[] = showData.capabilities || [];

    // Skip embedding-only models (no "completion" capability)
    if (!capabilities.includes("completion")) continue;

    const paramSize = showData.details?.parameter_size || model.details?.parameter_size || "";
    const displayName = paramSize ? `${model.name} (${paramSize})` : model.name;
    const hasTools = capabilities.includes("tools");
    const contextLength = extractOllamaContextLength(showData);

    models.push({
      id: `ollama/${model.name}`,
      name: displayName,
      parameterSize: paramSize,
      compatible: hasTools,
      incompatibleReason: hasTools ? undefined : "Not compatible — does not support agent tools",
      capabilities: {
        vision: capabilities.includes("vision"),
        tools: capabilities.includes("tools"),
        completion: capabilities.includes("completion"),
        thinking: capabilities.includes("thinking"),
      },
      ...(contextLength !== undefined ? { contextLength } : {}),
    });
  }

  // Only cache successful results. An empty list from a failed /api/tags
  // is already short-circuited above, but if /api/tags returned 200 with
  // an empty model list we cache that too — the user just hasn't pulled
  // anything yet, and we want to avoid hammering the endpoint.
  ollamaLocalCache().set(url, { fetchedAt: Date.now(), result: models });

  return models;
}

const PREVIEW_PATTERN = /preview/i;

const REJECT_PATTERN =
  /-(preview|beta|alpha|rc|exp|experimental|thinking|instant|nano|search|realtime|audio|vision-only)\b/i;

export function isRejectedVariant(modelId: string): boolean {
  return REJECT_PATTERN.test(modelId);
}

/** Extract the YYYYMMDD date suffix from a model ID, or 0 if none found. */
export function extractModelDate(modelId: string): number {
  const ymd = /(\d{8})$/.exec(modelId);
  if (ymd) return parseInt(ymd[1], 10);

  const isoDate = /(\d{4})-(\d{2})-(\d{2})$/.exec(modelId);
  if (isoDate) return parseInt(`${isoDate[1]}${isoDate[2]}${isoDate[3]}`, 10);

  return 0;
}

export function selectDefaultModel(provider: ProviderName, models: ModelInfo[]): string {
  const pattern = BALANCED_PATTERNS[provider];
  // A tools-blocked model is never a default: every agent drives tools.
  const matching = models.filter(
    (m) =>
      pattern.test(m.id) &&
      !PREVIEW_PATTERN.test(m.id) &&
      !isRejectedVariant(m.id) &&
      !getAgentModelBlockReason(m.id)
  );

  // Curated models first. This default feeds the pdf/image vision chain and
  // the knowledge-base OCR, and both gate on the capability table — seeded from
  // the curated catalog only. A live model newer than this release has no row,
  // reads as "no vision", and silently takes its provider out of the chain. The
  // date-first ordering below made that the normal case: a real Anthropic
  // catalog lists the dated `claude-sonnet-4-5-20250929` next to the dateless
  // 4.6+ ids, and the dated (older) one won. An uncurated model still wins when
  // no curated one is live — the provider retired them all, and a model Pinchy
  // cannot vouch for beats one the provider no longer serves.
  const curated = new Set(curatedModels(provider).map((m) => m.id));
  const curatedMatching = matching.filter((m) => curated.has(m.id));
  const candidates = curatedMatching.length > 0 ? curatedMatching : matching;

  if (candidates.length > 0) {
    // Pick the most recent model by date suffix (YYYYMMDD), with lexicographic
    // descending as a tiebreaker so newer-named variants (e.g. claude-sonnet-5-0)
    // deterministically beat older sibling names (e.g. claude-sonnet-4-6) when
    // neither carries a date suffix.
    candidates.sort((a, b) => {
      const dateDelta = extractModelDate(b.id) - extractModelDate(a.id);
      if (dateDelta !== 0) return dateDelta;
      return b.id.localeCompare(a.id);
    });
    return candidates[0].id;
  }

  return BALANCED_ANCHORS[provider] || PROVIDERS[provider].defaultModel;
}

export async function getDefaultModel(provider: ProviderModelsId): Promise<string> {
  const allProviders = await fetchProviderModels();
  const providerModels = allProviders.find((p) => p.id === provider);

  // Custom OpenAI-compatible instance (#894): the slug is not one of the fixed
  // built-in ProviderNames, so BALANCED_PATTERNS/PROVIDERS have no entry for it.
  // fetchProviderModels() already namespaced its model ids `<slug>/<modelId>`,
  // and — with no tier metadata to pattern-match — its default is the first
  // persisted model, mirroring the delete-migration choice (providers DELETE).
  // `Object.hasOwn`, not `provider in PROVIDERS`: `in` walks the prototype
  // chain, so a slug equal to an Object.prototype key (`constructor`,
  // `toString`, `hasOwnProperty`, …) — all creatable, since RESERVED_PROVIDER_SLUGS
  // blocks only the real names + `ollama` — would be falsely read as a built-in
  // and then raw-TypeError on the missing BALANCED_PATTERNS/PROVIDERS entry.
  if (!Object.hasOwn(PROVIDERS, provider)) {
    if (!providerModels || providerModels.models.length === 0) {
      // Neither a built-in nor a live instance. Fail with a defined error
      // instead of dereferencing `PROVIDERS[slug].defaultModel` (a TypeError).
      throw new Error(`Unknown provider: ${provider}`);
    }
    return providerModels.models[0].id;
  }

  const builtIn = provider as ProviderName;

  if (!providerModels || providerModels.models.length === 0) {
    return PROVIDERS[builtIn].defaultModel;
  }

  // Local Ollama uses capability-based heuristic (largest model with tool support)
  if (builtIn === "ollama-local") {
    return selectOllamaLocalDefault(getOllamaLocalModels()) || PROVIDERS[builtIn].defaultModel;
  }

  return selectDefaultModel(builtIn, providerModels.models);
}

export async function fetchProviderModels(): Promise<ProviderModels[]> {
  // Cache only cloud providers (their model lists rarely change).
  // Ollama local is always fetched live — users expect newly pulled models immediately.
  const now = Date.now();
  let cloudResults: ProviderModels[];

  const cloud = cloudCatalog();
  if (cloud.result && now - cloud.at < CACHE_TTL_MS) {
    cloudResults = cloud.result;
  } else {
    cloudResults = [];

    for (const [providerName, providerConfig] of Object.entries(PROVIDERS)) {
      const provider = providerName as ProviderName;

      if (provider === "ollama-local") continue;

      const apiKey = await getSetting(providerConfig.settingsKey);

      if (!apiKey) {
        continue;
      }

      try {
        const models = await fetchModelsForProvider(provider, apiKey);
        cloudResults.push({ id: provider, name: providerConfig.name, models });
      } catch {
        cloudResults.push({
          id: provider,
          name: providerConfig.name,
          models: FALLBACK_MODELS[provider],
        });
      }
    }

    cloud.result = cloudResults;
    cloud.at = now;
  }

  const results = [...cloudResults];

  const ollamaUrl = await getSetting(PROVIDERS["ollama-local"].settingsKey);
  if (ollamaUrl) {
    try {
      const ollamaModels = await fetchOllamaLocalModelsFromUrl(ollamaUrl);
      setOllamaLocalModels(ollamaModels);

      const visionModels = new Set(
        ollamaModels.filter((m) => m.capabilities.vision).map((m) => m.id.replace("ollama/", ""))
      );
      await setOllamaLocalVisionModels(visionModels);

      results.push({
        id: "ollama-local" as ProviderName,
        name: PROVIDERS["ollama-local"].name,
        models: ollamaModels,
      });
    } catch {
      results.push({
        id: "ollama-local" as ProviderName,
        name: PROVIDERS["ollama-local"].name,
        models: [],
      });
    }
  }

  // Append one entry per custom OpenAI-compatible instance (#894). Identity +
  // decrypted key + snapshot are fetched from the DB every call (not
  // cloud-cached), and the model LIST itself is resolved live from the
  // endpoint via `resolveCustomProviderModels` (short-TTL cache + snapshot
  // fallback — mirrors ollama-local's `fetchOllamaLocalModelsFromUrl`, #894
  // backend redesign) so a just-created/edited instance, or a newly added
  // model on the endpoint, shows up without a manual re-discover step. Model
  // ids are namespaced `<slug>/<modelId>`, matching how an agent's model is
  // emitted into openclaw.json for these providers.
  const customProviders = await listProvidersForModelFetch();
  for (const p of customProviders) {
    const models = await resolveCustomProviderModels(p);
    results.push({
      id: p.slug,
      name: p.displayName,
      models: models.map((m) => ({ id: `${p.slug}/${m.id}`, name: m.name })),
    });
  }

  return results;
}
