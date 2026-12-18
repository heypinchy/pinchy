import { isOpenClawCompatibleOllamaUrl } from "@/lib/openclaw-local-url";

export type ProviderName = "anthropic" | "openai" | "google" | "ollama-cloud" | "ollama-local";

interface ProviderConfig {
  name: string;
  authType: "api-key" | "url";
  settingsKey: string;
  envVar: string;
  defaultModel: string;
  placeholder: string;
}

export const PROVIDERS: Record<ProviderName, ProviderConfig> = {
  anthropic: {
    name: "Anthropic",
    authType: "api-key",
    settingsKey: "anthropic_api_key",
    envVar: "ANTHROPIC_API_KEY",
    defaultModel: "anthropic/claude-sonnet-5",
    placeholder: "sk-ant-...",
  },
  openai: {
    name: "OpenAI",
    authType: "api-key",
    settingsKey: "openai_api_key",
    envVar: "OPENAI_API_KEY",
    defaultModel: "openai/gpt-5.5",
    placeholder: "sk-...",
  },
  google: {
    name: "Google",
    authType: "api-key",
    settingsKey: "google_api_key",
    envVar: "GEMINI_API_KEY",
    defaultModel: "google/gemini-3.8-flash",
    placeholder: "AIza...",
  },
  "ollama-cloud": {
    name: "Ollama Cloud",
    authType: "api-key",
    settingsKey: "ollama_cloud_api_key",
    envVar: "OLLAMA_CLOUD_API_KEY",
    // kimi-k2.6 is the balanced-tier general pick in the resolver (#669):
    // gemma4:31b corrupted a Graph message ID, and glm-4.7 is
    // reasoning-by-default and loops on the /v1 reasoning_content round-trip.
    // kimi-k2.6 is a strong non-thinking-preferred tool driver, and this
    // provider default mirrors that resolver pick. qwen3-next:80b (an
    // earlier default) was dropped from the catalog — it cannot tool-call
    // on the OpenAI-completions endpoint (see ollama-cloud-models.ts).
    defaultModel: "ollama-cloud/kimi-k2.6",
    placeholder: "sk-...",
  },
  "ollama-local": {
    name: "Ollama (Local)",
    authType: "url",
    settingsKey: "ollama_local_url",
    envVar: "",
    defaultModel: "ollama/llama3.2",
    placeholder: "http://host.docker.internal:11434",
  },
};

export type ValidationResult =
  | { valid: true }
  | { valid: false; error: "invalid_key" }
  | { valid: false; error: "network_error" }
  | { valid: false; error: "provider_error"; status: number }
  | { valid: false; error: "no_compatible_models" }
  | { valid: false; error: "unsupported_local_host"; host: string };

// Per-provider baseUrl override. Used by the LLM-providers mock server in
// E2E/smoke tests so the wizard's key-validation probe can hit a local
// stand-in instead of the real provider. Production deployments leave these
// unset and we fall back to the canonical hostnames.
export function resolveProviderBaseUrl(provider: ProviderName, fallback: string): string {
  const envMap: Partial<Record<ProviderName, string>> = {
    anthropic: "PINCHY_PROVIDER_BASEURL_ANTHROPIC",
    openai: "PINCHY_PROVIDER_BASEURL_OPENAI",
    google: "PINCHY_PROVIDER_BASEURL_GOOGLE",
    "ollama-cloud": "PINCHY_PROVIDER_BASEURL_OLLAMA_CLOUD",
  };
  const envVar = envMap[provider];
  return (envVar && process.env[envVar]) || fallback;
}

// Credential/URL probes run in request context. Without a timeout, a host that
// accepts the connection but never responds pins the request handler until
// undici's coarse internal timeout (minutes). Bound every probe explicitly,
// mirroring the Ollama discovery path (provider-models.ts ollamaFetchSignal).
export const PROVIDER_PROBE_TIMEOUT_MS = 10_000;

// Delay before the single 401/403 retry. Shared with the OpenAI-compatible
// discovery probe so both retry shapes stay in lockstep.
export const AUTH_RETRY_DELAY_MS = 1000;

function makeValidationRequest(provider: ProviderName, apiKey: string): Promise<Response> {
  switch (provider) {
    case "anthropic":
      return fetch(
        `${resolveProviderBaseUrl("anthropic", "https://api.anthropic.com")}/v1/models`,
        {
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          signal: AbortSignal.timeout(PROVIDER_PROBE_TIMEOUT_MS),
        }
      );
    case "openai":
      return fetch(`${resolveProviderBaseUrl("openai", "https://api.openai.com")}/v1/models`, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(PROVIDER_PROBE_TIMEOUT_MS),
      });
    case "google":
      return fetch(
        `${resolveProviderBaseUrl("google", "https://generativelanguage.googleapis.com")}/v1beta/models`,
        {
          // Header, not ?key=: query strings leak into proxy logs and error messages.
          headers: { "x-goog-api-key": apiKey },
          signal: AbortSignal.timeout(PROVIDER_PROBE_TIMEOUT_MS),
        }
      );
    case "ollama-cloud":
      // /v1/models is a public catalog and returns 200 for any token, so it
      // can't distinguish a real key from a typo. /v1/chat/completions checks
      // auth before body validation: with an empty body a valid key gets 400,
      // an invalid key gets 401. No tokens consumed either way.
      return fetch(
        `${resolveProviderBaseUrl("ollama-cloud", "https://ollama.com")}/v1/chat/completions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: "{}",
          signal: AbortSignal.timeout(PROVIDER_PROBE_TIMEOUT_MS),
        }
      );
    case "ollama-local":
      throw new Error("Use validateProviderUrl for URL-based providers");
  }
}

export async function validateProviderUrl(url: string): Promise<ValidationResult> {
  // Layered guardrail #2 for #280 (#296): reject hosts that won't pass
  // OpenClaw's isLocalBaseUrl allowlist BEFORE the URL is saved. A bare
  // Docker service name like `http://ollama:11434` happily answers
  // /api/tags, so the network probe alone can't catch it — but the
  // emitted baseUrl is rejected by OpenClaw at chat time and the user
  // sees the opaque "No API key found for provider 'ollama'" error.
  let parsedHost: string | null = null;
  try {
    parsedHost = new URL(url).hostname;
  } catch {
    // Malformed URL — fall through to the network probe so the existing
    // network_error path handles it.
  }
  if (parsedHost && !isOpenClawCompatibleOllamaUrl(url)) {
    return { valid: false, error: "unsupported_local_host", host: parsedHost };
  }
  try {
    const response = await fetch(`${url.replace(/\/$/, "")}/api/tags`, {
      signal: AbortSignal.timeout(PROVIDER_PROBE_TIMEOUT_MS),
    });
    if (response.ok) return { valid: true };
    return { valid: false, error: "provider_error", status: response.status };
  } catch {
    return { valid: false, error: "network_error" };
  }
}

export async function validateProviderKey(
  provider: ProviderName,
  apiKey: string
): Promise<ValidationResult> {
  const config = PROVIDERS[provider];
  if (!config) throw new Error(`Unknown provider: ${provider}`);

  try {
    const response = await makeValidationRequest(provider, apiKey);

    if (response.ok) return { valid: true };

    // Ollama Cloud's validation probe sends an empty body to chat/completions.
    // A 400 response means auth passed and the body was (as intended) rejected —
    // so the key is valid.
    if (provider === "ollama-cloud" && response.status === 400) {
      return { valid: true };
    }

    // 401/403 could be a genuinely invalid key, or a transient auth issue
    // (observed with Claude Max OAuth tokens). Retry once before declaring invalid.
    if (response.status === 401 || response.status === 403) {
      await new Promise((r) => setTimeout(r, AUTH_RETRY_DELAY_MS));
      const retry = await makeValidationRequest(provider, apiKey);
      if (retry.ok) return { valid: true };
      return { valid: false, error: "invalid_key" };
    }

    // Anything else (429, 5xx, etc.) = provider issue, not necessarily a bad key
    return { valid: false, error: "provider_error", status: response.status };
  } catch {
    return { valid: false, error: "network_error" };
  }
}
