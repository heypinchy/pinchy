// @vitest-environment jsdom
import { OPENCLAW_SAFETY_REJECTION } from "@/test-helpers/openclaw-write-refusal";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { dirname } from "path";
import { isOpenClawLocalBaseUrl } from "@/lib/openclaw-local-url";
import { computeAllowedTools } from "@/lib/tool-registry";
import { loadOpenClawDistExport } from "../helpers/openclaw-dist";

// The capability cache is process-wide and starts cold in every test (the
// shared setup resets it). Loading it is one more `db.select()`, which would
// shift every call-order-keyed db mock below. `@/lib/model-vision` is mocked
// right after this, so the cache's contents never matter here — only that
// loading it reads nothing. (Eight tests used to pass only because an earlier
// test had warmed the cache; each failed when run alone.)
vi.mock("@/lib/model-capabilities/cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/model-capabilities/cache")>()),
  ensureModelCapabilityCacheLoaded: vi.fn(async () => undefined),
}));

vi.mock("@/lib/model-vision", () => ({
  isModelVisionCapable: vi.fn((modelId: string) => {
    const provider = modelId.split("/")[0];
    return ["anthropic", "google", "openai", "ollama-cloud"].includes(provider);
  }),
  setOllamaLocalVisionModels: vi.fn(async () => undefined),
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  const writeFileSyncMock = vi.fn();
  const readFileSyncMock = vi.fn();
  const existsSyncMock = vi.fn(() => true);
  const mkdirSyncMock = vi.fn();
  const renameSyncMock = vi.fn();
  const chmodSyncMock = vi.fn();
  // Wraps the real call: only here so a test can count who lists a directory.
  const readdirSyncMock = vi.fn(actual.readdirSync);
  return {
    ...actual,
    default: {
      ...actual,
      writeFileSync: writeFileSyncMock,
      readFileSync: readFileSyncMock,
      existsSync: existsSyncMock,
      mkdirSync: mkdirSyncMock,
      renameSync: renameSyncMock,
      chmodSync: chmodSyncMock,
      readdirSync: readdirSyncMock,
    },
    writeFileSync: writeFileSyncMock,
    readFileSync: readFileSyncMock,
    existsSync: existsSyncMock,
    mkdirSync: mkdirSyncMock,
    renameSync: renameSyncMock,
    chmodSync: chmodSyncMock,
    readdirSync: readdirSyncMock,
  };
});

vi.mock("@/db", () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn(() =>
        Object.assign(Promise.resolve([]), {
          innerJoin: vi.fn(() =>
            Object.assign(Promise.resolve([]), {
              where: vi.fn(async () => []),
            })
          ),
          where: vi.fn(async () => []),
        })
      ),
    })),
  },
}));

// getSettingsByPrefix is mocked to resolve against the SAME `getSetting` mock
// implementation each test already sets up (probing a fixed set of candidate
// agent IDs used with `telegram_bot_token:` across this file). This keeps
// every existing telegram-bot-token test working unchanged while letting the
// production bot-token loop switch from per-agent getSetting calls to one
// batched prefix query (#261).
const { mockGetSetting, mockGetSettingsByPrefix, mockGetSettingsByKeys } = vi.hoisted(() => {
  const TELEGRAM_BOT_TOKEN_TEST_AGENT_IDS = [
    "agent-1",
    "agent-2",
    "agent-42",
    "admin-smithers",
    "agent-id-with-bot",
  ];
  const getSetting = vi.fn<typeof import("@/lib/settings").getSetting>(async () => null);
  return {
    mockGetSetting: getSetting,
    mockGetSettingsByPrefix: vi.fn(async (prefix: string) => {
      const map = new Map<string, string>();
      for (const id of TELEGRAM_BOT_TOKEN_TEST_AGENT_IDS) {
        const key = `${prefix}${id}`;
        const value = await getSetting(key);
        if (value) map.set(key, value);
      }
      return map;
    }),
    // The member-access policy reads its keys by name. Default: nothing
    // stored, so both switches read as on.
    mockGetSettingsByKeys: vi.fn(async () => new Map<string, string>()),
  };
});

vi.mock("@/lib/settings", () => ({
  getSetting: mockGetSetting,
  getSettingsByPrefix: mockGetSettingsByPrefix,
  getSettingsByKeys: mockGetSettingsByKeys,
  setSetting: vi.fn(async () => undefined),
}));

const { mockDecrypt } = vi.hoisted(() => ({
  mockDecrypt: vi.fn((val: string) => val),
}));

vi.mock("@/lib/encryption", () => ({
  decrypt: (val: string) => mockDecrypt(val),
  encrypt: (val: string) => val,
  getOrCreateSecret: vi.fn(() => Buffer.alloc(32)),
}));

vi.mock("@/server/restart-state", () => ({
  restartState: { notifyRestart: vi.fn() },
}));

// Generic "OpenAI-compatible" providers (#894). Regenerate reads every custom
// provider ONCE, through `listProvidersWithApiKeys` (identity, base URL, models
// and the decrypted key + version from one SELECT); the secrets bundle, the
// models.providers emission and the default-model guard all use that read.
// `listOpenAiCompatibleProviders` is mocked so a test can prove regenerate
// never consults a second read. Default to empty lists so every existing test
// in this file (which configures no custom instances) is unaffected.
const { mockListOpenAiCompatibleProviders, mockListProvidersWithApiKeys } = vi.hoisted(() => ({
  mockListOpenAiCompatibleProviders: vi.fn<
    typeof import("@/lib/openai-compatible-providers").listOpenAiCompatibleProviders
  >(async () => []),
  mockListProvidersWithApiKeys: vi.fn<
    typeof import("@/lib/openai-compatible-providers").listProvidersWithApiKeys
  >(async () => []),
}));

vi.mock("@/lib/openai-compatible-providers", () => ({
  listOpenAiCompatibleProviders: mockListOpenAiCompatibleProviders,
  listProvidersWithApiKeys: mockListProvidersWithApiKeys,
}));

// #894 backend redesign: build.ts's model-providers emission resolves each
// custom provider's list via `resolveCustomProviderModels` (live fetch +
// cache + snapshot fallback), not by reading `p.models` directly. Default
// mock is an identity pass-through of the snapshot it's given — every
// existing emission test below asserts against `makeProvider()`'s `models`
// verbatim, so a pass-through default keeps them green unchanged. Tests that
// want to exercise the live-vs-snapshot distinction override this.
const { mockResolveCustomProviderModels } = vi.hoisted(() => ({
  mockResolveCustomProviderModels: vi.fn(async (p: { models: unknown }) => p.models),
}));

vi.mock("@/lib/openai-compatible-discovery", () => ({
  resolveCustomProviderModels: mockResolveCustomProviderModels,
  // No live list cached: a refused provider's list comes from the existing
  // file, else its snapshot.
  cachedCustomProviderModels: vi.fn(() => undefined),
}));

// Emission re-checks each custom provider's saved base URL with the SSRF guard
// (openai-compatible-stored-url.ts), which resolves hostnames. No real DNS in
// this file: every name is unresolvable, which the guard lets through (fail
// open), so the hostname fixtures below emit as before. The refusal test uses
// an address literal, which is classified without DNS.
vi.mock("dns/promises", () => {
  const lookup = vi.fn(async () => {
    throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
  });
  return { default: { lookup }, lookup };
});

const { mockWriteAgentSettings } = vi.hoisted(() => ({
  mockWriteAgentSettings:
    vi.fn<typeof import("@/lib/openclaw-config/agent-settings").writeAgentSettings>(),
}));

vi.mock("@/lib/openclaw-config/agent-settings", () => ({
  writeAgentSettings: mockWriteAgentSettings,
}));

const { mockValidateBuiltConfig } = vi.hoisted(() => ({
  mockValidateBuiltConfig: vi.fn<
    typeof import("@/lib/openclaw-config/validate-built-config").validateBuiltConfig
  >(() => ({ ok: true })),
}));

vi.mock("@/lib/openclaw-config/validate-built-config", () => ({
  validateBuiltConfig: mockValidateBuiltConfig,
}));

const { mockedGetOrCreateGatewayToken } = vi.hoisted(() => ({
  mockedGetOrCreateGatewayToken: vi.fn(async () => "test-gateway-token"),
}));

vi.mock("@/lib/gateway-token-source", () => ({
  getOrCreateGatewayToken: mockedGetOrCreateGatewayToken,
}));

const { mockWriteSecretsFile, mockReadSecretsFile, actualSecrets } = vi.hoisted(() => ({
  mockWriteSecretsFile: vi.fn(),
  mockReadSecretsFile: vi.fn(() => ({})),
  // The real functions, for tests that run them on top of the mocked fs
  // (secretsUnreadableToPinchy).
  actualSecrets: {} as Pick<
    typeof import("@/lib/openclaw-secrets"),
    "writeSecretsFile" | "readSecretsFile"
  >,
}));

vi.mock("@/lib/openclaw-secrets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openclaw-secrets")>();
  actualSecrets.writeSecretsFile = actual.writeSecretsFile;
  actualSecrets.readSecretsFile = actual.readSecretsFile;
  return {
    ...actual,
    writeSecretsFile: mockWriteSecretsFile,
    readSecretsFile: mockReadSecretsFile,
  };
});

vi.mock("@/lib/provider-models", () => {
  // Map instead of a Record so the lookup below is not a
  // security/detect-object-injection sink (Map#get is not one).
  const defaults = new Map<string, string>([
    ["anthropic", "anthropic/claude-haiku-4-5-20251001"],
    ["openai", "openai/gpt-5.4-mini"],
    ["google", "google/gemini-2.5-flash"],
    ["ollama-cloud", "ollama-cloud/minimax-m3"],
    ["ollama-local", ""],
  ]);
  // Default "live" catalog: all three ollama-cloud image-preference models are
  // present. Individual tests override this to simulate an upstream retirement
  // (a model dropping out of /v1/models).
  const fetchProviderModels = vi.fn(async () => [
    {
      id: "ollama-cloud",
      name: "Ollama Cloud",
      models: [
        { id: "ollama-cloud/minimax-m3", name: "minimax-m3" },
        { id: "ollama-cloud/kimi-k2.6", name: "kimi-k2.6" },
        { id: "ollama-cloud/gemma4:31b", name: "gemma4:31b" },
      ],
    },
  ]);
  return {
    getDefaultModel: vi.fn(async (provider: string) => defaults.get(provider) ?? ""),
    fetchProviderModels,
    fetchOllamaLocalModelsFromUrl: vi.fn(async () => []),
  };
});

const { mockGetClient, mockConfigGet, mockConfigApply } = vi.hoisted(() => ({
  // Default: no WS client. A test simulating a connected client overrides it.
  mockGetClient: vi.fn((): unknown => {
    throw new Error("OpenClaw client not initialized");
  }),
  mockConfigGet: vi.fn(),
  mockConfigApply: vi.fn(),
}));

vi.mock("@/server/openclaw-client", () => ({
  getOpenClawClient: () => mockGetClient(),
}));

import { writeFileSync, readFileSync, existsSync } from "fs";
import {
  writtenOpenClawConfig,
  findOpenClawConfigWrite,
  isOpenClawConfigWrite,
} from "../helpers/openclaw-config-write";
import {
  regenerateOpenClawConfig,
  sanitizeOpenClawConfig,
  seedRestartClassOverridesIfMissing,
  seedGatewayTokenIfMissing,
  updateTelegramChannelConfig,
  DEFAULT_DOCS_PUBLIC_BASE_URL,
  DOCS_PUBLIC_BASE_URL_SETTING_KEY,
  MEMORY_EMBEDDING_MODEL_PATH,
} from "@/lib/openclaw-config";
import { CONVERSATION_HOOK_PLUGINS } from "@/lib/openclaw-config/build";
import {
  LLAMA_SERVER_COMMAND,
  LLAMA_SERVER_PRESET_PATH,
  OPENCLAW_GATEWAY_BIND,
  OPENCLAW_GATEWAY_MODE,
} from "@/lib/openclaw-config/paths";
import { REFUSED_BASE_URL } from "@/lib/openai-compatible-stored-url";
import { TOOL_CAPABLE_OLLAMA_CLOUD_MODELS } from "@/lib/ollama-cloud-models";
import { pushConfigInBackground, _supersedePendingPushes } from "@/lib/openclaw-config/write";
import { regenerateOnConnect } from "@/server/openclaw-connect-regenerate";
import {
  _resetSecretsReloadQueue,
  reloadSecretsInBackground,
} from "@/lib/openclaw-config/secrets-reload";
import {
  getPendingConfigPushCount,
  _resetConfigPushState,
  nextRegenerateSequence,
  noteUndeliveredConfigChange,
  undeliveredConfigChange,
  noteFileOnlyDelivery,
  fileOnlyDeliveryPending,
  nextConfigPushGeneration,
  trackConfigPushStarted,
  trackConfigPushSettled,
  scheduleShrinkResume,
  SHRINK_RESUME_DELAY_MS,
} from "@/lib/openclaw-config/push-state";
import { db } from "@/db";
import { getSetting } from "@/lib/settings";
import { mockJoinedPermissionsDb } from "@/test-helpers/db-mock";
import {
  fetchOllamaLocalModelsFromUrl,
  fetchProviderModels,
  getDefaultModel,
} from "@/lib/provider-models";

const mockedFetchProviderModels = vi.mocked(fetchProviderModels);
const mockedWriteFileSync = vi.mocked(writeFileSync);
const mockedReadFileSync = vi.mocked(readFileSync);
const mockedExistsSync = vi.mocked(existsSync);

const mockedDb = vi.mocked(db);
const mockedGetSetting = vi.mocked(getSetting);

/**
 * Helper: create a mock `innerJoin()` that returns a thenable supporting `.where()`.
 * This models the new query chain: select().from().innerJoin().where().
 */
function mockInnerJoin(data: unknown[] = []) {
  return vi.fn().mockReturnValue(
    Object.assign(Promise.resolve(data), {
      where: vi.fn().mockResolvedValue(data),
    })
  );
}

/** Helper: create a mock `from()` that returns a thenable with `.innerJoin()` and `.where()` */
function mockFrom(data: unknown[] = []) {
  return vi.fn().mockImplementation(() =>
    Object.assign(Promise.resolve(data), {
      innerJoin: mockInnerJoin([]),
      where: vi.fn().mockResolvedValue(data),
    })
  );
}

/**
 * Drain `regenerateOpenClawConfig`'s fire-and-forget background coroutine
 * (see `pushConfigInBackground` in openclaw-config.ts) before continuing.
 *
 * Two `setImmediate` rounds are enough for the success path: round 1 lets
 * the dynamic `import()` resolve; round 2 lets the `await client.config.get`
 * → `await client.config.apply` → `return` chain settle. Without this
 * drain, an unsettled continuation can call into mocks that the *next*
 * test's `beforeEach` has already reconfigured (cross-test pollution).
 */
async function drainBackgroundCoroutine(): Promise<void> {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
}

// Every test starts from the mocks' defaults, whatever ran before it.
//
// vi.clearAllMocks() in the describe-level hooks clears call history only: an
// implementation a test sets (a configured custom provider, a connected
// client) and any `mockReturnValueOnce` it did not consume survive into the
// next test. In file order every describe happened to re-set what it needs;
// under `--sequence.shuffle` the swisscom-ai provider from the custom-provider
// block showed up in "no provider configured" tests. So each module-level mock
// carries its default as `vi.fn(impl)`, and vi.resetAllMocks() — which in
// Vitest 4 restores exactly that impl and drops queued once-values — runs
// before every describe-level beforeEach. A new default belongs in the
// `vi.fn(impl)`, never in a chained `.mockReturnValue(...)`: reset drops those.
//
// Verify a change here by shuffling, not by reading:
//   pnpm -C packages/web exec vitest run src/__tests__/lib/openclaw-config.test.ts \
//     --sequence.shuffle --sequence.seed=<n>
let envBeforeTest: NodeJS.ProcessEnv;
beforeEach(() => {
  envBeforeTest = { ...process.env };
  vi.resetAllMocks();
  // Same cross-describe class, one layer deeper. A push coroutine OUTLIVES the
  // test that spawned it — the not-connected path naps 2 s at a time for up to
  // 60 s, the rate-limit path parks 33–53 s — and on resume it calls into
  // whatever mocks are current. Cancelling belongs here rather than in the
  // individual describes: only three of the eighteen used to call it, so the
  // guarantee rested on an audit of which tests happen to leak today instead of
  // on an invariant, while `restart-state integration` and `pinchy-web config`
  // push config with no cancellation at all.
  //
  // This BUMPS the generation counter and must never reset it — a reset
  // recycles the very tokens the parked coroutines hold, and is the only way
  // one gets past the supersede check at all. See `_supersedePendingPushes`
  // in write.ts.
  _supersedePendingPushes();
  // And the process-wide follow-up a stranded provider deletion queues
  // (scheduleShrinkResume): it is a timer, not a coroutine, so superseding
  // does not reach it — left alone it fires a regenerate into a later test.
  _resetConfigPushState();
});

// Tests here set provider base URLs and E2E switches directly on process.env,
// and several switch to fake timers; not every one undoes it on every path.
afterEach(() => {
  vi.useRealTimers();
  for (const key of Object.keys(process.env)) {
    if (!Object.hasOwn(envBeforeTest, key)) Reflect.deleteProperty(process.env, key);
  }
  Object.assign(process.env, envBeforeTest);
});

// The regenerate queue is reset after every test by the shared setup
// (src/test-setup.ts): a test that fails while it holds a run open (the
// "overlapping regenerates" block does, on purpose) would otherwise leave that
// run in flight, and every later regenerate in this file would wait behind it.

// Drift guard: re-export the shared `isOpenClawLocalBaseUrl` (see
// @/lib/openclaw-local-url) under the local name used by the assertions in
// this file. The shared module is a 1:1 port of OpenClaw's `isLocalBaseUrl`
// predicate and now also backs save-time rejection in `validateProviderUrl`
// (#296), so this file no longer ships a private duplicate.
const mirrorOpenClawIsLocalBaseUrl = isOpenClawLocalBaseUrl;

/**
 * Load OpenClaw's REAL pre-compaction memory-flush plan resolver from the
 * installed `openclaw` package. We feed Pinchy's emitted config to OpenClaw's
 * own gate logic instead of re-asserting our field name in isolation: if a
 * future OpenClaw bump renames or moves the disable flag, this resolver stops
 * honoring our config and the contract test goes red — a behavior guard that
 * survives key renames (see test_real_dependency_not_mock memory).
 *
 * The flush plan resolver is registered by the memory-core plugin via
 * `registerMemoryCapability({ flushPlanResolver })`. We invoke the plugin's
 * `register()` with a capturing stub to extract it. The deep dist path is
 * intentional: if OpenClaw restructures it, the import throws loudly, which is
 * the signal to re-verify the contract against the new version.
 */
async function loadOpenClawFlushResolver(): Promise<(params: { cfg: unknown }) => unknown | null> {
  const { createRequire } = await import("module");
  const { pathToFileURL } = await import("url");
  const pathMod = await import("path");
  const require = createRequire(import.meta.url);
  // `openclaw`'s exports map blocks `./package.json`, so resolve the main entry
  // (`.` → dist/index.js) and walk to the sibling extensions dir.
  const distIndex = require.resolve("openclaw");
  const memCorePath = pathMod.join(pathMod.dirname(distIndex), "extensions/memory-core/index.js");
  const mod = await import(pathToFileURL(memCorePath).href);
  const plugin = mod.default;

  let captured: { flushPlanResolver?: (params: { cfg: unknown }) => unknown } | undefined;
  const noop = () => undefined;
  const capturingApi = new Proxy(
    {
      registerMemoryCapability: (cap: typeof captured) => {
        captured = cap;
      },
      logger: { warn: noop, info: noop, debug: noop, error: noop },
    } as Record<string, unknown>,
    { get: (target, prop) => (prop in target ? target[prop as string] : noop) }
  );
  plugin.register(capturingApi);

  const resolver = captured?.flushPlanResolver;
  if (typeof resolver !== "function") {
    throw new Error(
      "OpenClaw memory-core no longer exposes a flushPlanResolver — re-verify the memory-flush disable contract against the installed openclaw version."
    );
  }
  return resolver;
}

/**
 * memory-core reads its dreaming switch in two steps: which plugin entry holds
 * the memory config (the `plugins.slots.memory` owner, memory-core by default),
 * then the dreaming block inside it. Both come from OpenClaw so a moved key or
 * a changed slot rule turns the contract test red.
 */
async function loadOpenClawDreamingResolver(): Promise<{
  resolvePluginConfig: (cfg: unknown) => unknown;
  resolveDreaming: (params: { pluginConfig: unknown; cfg: unknown }) => { enabled: boolean };
}> {
  return {
    resolvePluginConfig: (await loadOpenClawDistExport(
      /^dreaming-.*\.mjs$/,
      "resolveMemoryDreamingPluginConfig"
    )) as (cfg: unknown) => unknown,
    resolveDreaming: (await loadOpenClawDistExport(
      /^dreaming-.*\.mjs$/,
      "resolveMemoryDreamingConfig"
    )) as (params: { pluginConfig: unknown; cfg: unknown }) => { enabled: boolean },
  };
}

/**
 * The agent roster OpenClaw 2026.9 reads: `agents.entries`, keyed by id, in
 * emission order. Projected back to `{ id, ...entry }` so assertions read the
 * way they did against the retired `agents.list` array — typed `any` like the
 * parsed JSON that array came from, so `.find(...)` reads the same too.
 */
function rosterOf(config: { agents?: { entries?: Record<string, object> } }): any[] {
  return Object.entries(config.agents?.entries ?? {}).map(([id, entry]) => ({
    id,
    ...(entry as Record<string, unknown>),
  }));
}

describe("regenerateOpenClawConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetOrCreateGatewayToken.mockResolvedValue("test-gateway-token");
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockReadSecretsFile.mockReturnValue({});
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);
    delete process.env.PINCHY_E2E_OLLAMA_LOCAL_API_KEY;
    // Default: no OpenClaw client connected — exercises the cold-start path
    // that falls back to writing the file directly. Individual tests can
    // override mockGetClient to return a connected client.
    mockGetClient.mockImplementation(() => {
      throw new Error("OpenClaw client not initialized");
    });
  });

  it("should write config with shared-volume file permissions (Pinchy + OpenClaw both r/w)", async () => {
    // Mode 0o666 (was 0o644 until May 2026): both Pinchy (uid 999) and
    // OpenClaw (root) need to read AND write openclaw.json on the shared
    // /openclaw-config volume. With 0o644, every Pinchy write set the file
    // back to mode 644, then OpenClaw's next internal SIGUSR1 restart wrote
    // it as root:0600, then start-openclaw.sh's permission repair ran 0o666 →
    // 200 ms race window where Pinchy could read 600 in the Docker smoke
    // test's `Verify OpenClaw config writable by Pinchy` check. Writing
    // 0o666 directly closes Pinchy's contribution to that race. (OpenClaw's
    // 600 writes still need start-openclaw.sh's permission watcher.)
    await regenerateOpenClawConfig();

    expect(mockedWriteFileSync).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      encoding: "utf-8",
      mode: 0o666,
    });
  });

  it("emits no heartbeat setting, which OpenClaw 2026.11.5 retired", async () => {
    // Heartbeat monitors are ordinary automation jobs now, created only by an
    // operator or by `doctor --fix`. A leftover `heartbeat` key makes the whole
    // config invalid, so neither the roster nor the defaults may carry one.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        { id: "a1", name: "Smithers", model: "anthropic/claude-opus-4-7", createdAt: new Date() },
        { id: "a2", name: "Jeeves", model: "openai/gpt-5.4", createdAt: new Date() },
      ]),
    } as never);
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({ agents: { defaults: { heartbeat: { agentId: "a1" } } } })
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(rosterOf(config)).toHaveLength(2);
    for (const agent of rosterOf(config)) {
      expect(agent).not.toHaveProperty("heartbeat");
    }
    expect(config.agents.defaults).not.toHaveProperty("heartbeat");
  });

  it("keeps the agent capabilities OpenClaw 2026.9 turned on by default switched off", async () => {
    // Each of these changes what an agent or an operator can do without anyone
    // having decided it. Tool Search and Code Mode put meta-tools in front of
    // the per-agent allowlist, `notifyOnCreate` writes one user's session title
    // into a shared agent's main session, and CLI agents start external coding
    // engines from the gateway. Enabling any of them is its own decision.
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.tools.toolSearch).toBe(false);
    expect(config.tools.codeMode).toBe(false);
    expect(config.session.notifyOnCreate).toBe(false);
    expect(config.gateway.cliAgents).toEqual({ enabled: false });
    // Uploads stay at their default: Pinchy sends chat attachments through the
    // gateway, and `false` would reject them.
    expect(config.gateway).not.toHaveProperty("uploads");
  });

  it("keeps every chat a user can open out of OpenClaw's session cleanup", async () => {
    // OpenClaw's session maintenance archives (2026.12) or deletes (2026.7–9)
    // any session idle for 30 days, and archives the oldest past `maxEntries`.
    // An archived session drops out of `sessions.list` and refuses `chat.send`,
    // so a user's chat would vanish from Pinchy and stop taking messages. A
    // chat is the user's data; it goes when they delete it, not when it idles.
    // `preserveRecent` exempts interactive sessions from age, count and disk
    // cleanup while cron, sub-agent and other runtime sessions stay disposable.
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.session.maintenance).toEqual({ preserveRecent: "36500d" });
  });

  it("re-pins the chat retention over an existing value and keeps the rest of maintenance", async () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
        session: { maintenance: { preserveRecent: "7d", maxDiskBytes: "20gb" } },
      })
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.session.maintenance).toEqual({
      preserveRecent: "36500d",
      maxDiskBytes: "20gb",
    });
  });

  it("writes each live agent's own settings, and none for a deleted one", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        { id: "a1", name: "Smithers", model: "anthropic/claude-opus-4-7", createdAt: new Date() },
        {
          id: "gone",
          name: "Gone",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          deletedAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    expect(mockWriteAgentSettings.mock.calls).toEqual([["a1"]]);
  });

  it("reads the config by path, not by call order, when workspace writes precede it", async () => {
    // Regression guard for the writtenOpenClawConfig helper. regenerate
    // materializes each live agent's workspace (SOUL.md/AGENTS.md via
    // ensureWorkspace) BEFORE it writes openclaw.json, so writeFileSync
    // mock.calls[0] is a workspace file — not the config. existsSync=true
    // normally short-circuits those writes and masks the ordering; forcing
    // it false exposes the exact fragility that `mock.calls[0][1]` used to
    // assume away. The helper must still return the openclaw.json content.
    mockedExistsSync.mockReturnValue(false);
    const agentsData = [
      { id: "a1", name: "Smithers", model: "anthropic/claude-opus-4-7", createdAt: new Date() },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);

    await regenerateOpenClawConfig();

    // The scenario must actually put a non-config write first, otherwise the
    // guard would pass trivially and prove nothing about call order.
    expect(isOpenClawConfigWrite(mockedWriteFileSync.mock.calls[0] ?? [])).toBe(false);

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(rosterOf(config).map((a: { id: string }) => a.id)).toContain("a1");
  });

  it("should disable OpenClaw features that have no purpose in a containerized Pinchy deployment", async () => {
    // Three OpenClaw features serve no purpose in the Pinchy server stack
    // (Pinchy is the user-facing UI on port 7777 and the only operator
    // surface; OpenClaw runs inside a Docker container with no human ever
    // hitting its HTTP port directly):
    //
    //   - update.checkOnStart=true (default): runs `npm view openclaw versions`
    //     on every gateway boot to surface "update available" log lines.
    //     Pinchy controls the OpenClaw version through the Docker image tag
    //     and ignores the notice; the network call is wasted I/O at startup.
    //
    //   - gateway.controlUi.enabled=true (default): exposes OpenClaw's own
    //     web UI under /__openclaw__/control/* on the gateway HTTP port.
    //     Pinchy IS the external control surface (per the schema's own
    //     guidance: "disable when an external control surface replaces it").
    //     Disabling cuts memory + reduces the attack surface — and makes
    //     the controlUi.dangerously* sub-toggles moot.
    //
    //   - the canvas plugin's host.enabled=true (default; root `canvasHost`
    //     until OpenClaw 2026.7): hosts OpenClaw's "canvas"
    //     artifact server. Pinchy doesn't render OpenClaw canvases anywhere
    //     in its UI; the schema says "Keep disabled when canvas workflows
    //     are inactive to reduce exposed local services."
    //
    //   - gateway.terminal.enabled (OpenClaw 2026.7.1+): lets authenticated
    //     admins open an interactive shell in an agent workspace. OC defaults it
    //     to false, but Pinchy pins it off explicitly — it's an uncontrolled side
    //     channel that bypasses Pinchy's permission checks and audit trail (the
    //     governance surface Pinchy exists to own), and emitting it keeps the
    //     config-reload diff empty since OC materializes the block in its compare
    //     config. Disabled until it can return as an RBAC-scoped, audited feature.
    //
    // All four are written by regenerateOpenClawConfig() BEFORE the first
    // gateway boot (OpenClaw's depends_on Pinchy's healthcheck ensures this).
    // The paths are restart-classified by OpenClaw, so writing them once at
    // startup avoids any SIGUSR1 on the first Pinchy regenerate.
    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written) as {
      update?: { checkOnStart?: boolean };
      gateway?: { controlUi?: { enabled?: boolean }; terminal?: { enabled?: boolean } };
      plugins?: { entries?: { canvas?: { config?: { host?: { enabled?: boolean } } } } };
    };
    expect(config.update?.checkOnStart).toBe(false);
    expect(config.gateway?.controlUi?.enabled).toBe(false);
    // The canvas host lives in the bundled `canvas` plugin since OpenClaw 2026.8.
    expect(config.plugins?.entries?.canvas?.config?.host?.enabled).toBe(false);
    expect(config.gateway?.terminal?.enabled).toBe(false);
  });

  it("emits gateway.controlUi.allowedOrigins so OpenClaw's in-memory seed never diffs", async () => {
    // OpenClaw 2026.2.26+ seeds gateway.controlUi.allowedOrigins in memory for a
    // bind:"lan" gateway but never writes it to openclaw.json. If Pinchy's
    // regenerate omits it, OC's reload diff sees gateway.controlUi.allowedOrigins
    // removed → restart-class change → SIGUSR1 cascade that delays agents.list
    // hot-reload (the setup-wizard "unknown agent id" / #193 flake on 2026.5.28).
    // Pinchy must always emit the same origins OC seeds.
    mockedReadFileSync.mockReturnValue(""); // cold start: no existing config
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-key";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();
    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written) as {
      gateway?: { controlUi?: { enabled?: boolean; allowedOrigins?: string[] } };
    };
    expect(config.gateway?.controlUi?.enabled).toBe(false);
    expect(config.gateway?.controlUi?.allowedOrigins).toEqual([
      "http://localhost:18789",
      "http://127.0.0.1:18789",
    ]);
  });

  it("preserves an existing controlUi.allowedOrigins value emitted by OpenClaw", async () => {
    // If OpenClaw enriched controlUi.allowedOrigins with a different value (e.g.
    // a prior config.apply persisted it), Pinchy must round-trip that exact
    // value rather than clobber it with the default — otherwise the round-trip
    // itself becomes the restart-class diff.
    const ocEnriched = JSON.stringify({
      gateway: {
        mode: "local",
        bind: "lan",
        controlUi: { enabled: false, allowedOrigins: ["http://oc-enriched.example:18789"] },
      },
    });
    mockedReadFileSync.mockReturnValue(ocEnriched);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-key";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();
    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written) as {
      gateway?: { controlUi?: { allowedOrigins?: string[] } };
    };
    expect(config.gateway?.controlUi?.allowedOrigins).toEqual(["http://oc-enriched.example:18789"]);
  });

  it("disables OpenClaw's default daily session reset so chat history persists across days", async () => {
    // OpenClaw's default session reset (`session.reset.mode: "daily"`,
    // `atHour: 4` — confirmed in openclaw@2026.5.7
    // dist/reset-L5yC6_6J.js: `const DEFAULT_RESET_MODE = "daily"`) rotates
    // the `sessionId` for each session key at 4:00 AM local gateway time.
    // The old transcript JSONL stays on disk but the live session pointer
    // moves to a fresh empty transcript, so Pinchy's UI — which loads
    // history for the deterministic `agent:<agentId>:direct:<userId>` key
    // via `client-router.ts:computeSessionKey` — appears to "lose" every
    // user's conversation every morning. The first user to notice was the
    // one whose cron job fired into the post-reset session, surfacing the
    // empty new transcript with the cron message as the only content.
    //
    // Pinchy is an enterprise chat platform: users expect continuous chat
    // history. Setting `mode: "idle"` with `idleMinutes: 525600` (1 year)
    // passes OpenClaw's schema validation (`idleMinutes` must be > 0) while
    // being large enough to never trigger in practice. No daily branch fires
    // (mode is not "daily"), and the idle branch only fires after a full year
    // of inactivity. Manual `/new` / `/reset` are still respected when a
    // user explicitly wants a fresh chat — this only disables the silent
    // auto-rotation.
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.session?.reset).toEqual({ mode: "idle", idleMinutes: 525600 });
  });

  it("preserves OpenClaw-enriched sub-fields under discovery, update and the canvas plugin entry across regenerate (C1)", async () => {
    // Regression guard for review feedback on PR #269: writing
    // `discovery`, `update`, the canvas host as fresh objects without
    // spreading `existing.<field>` first re-introduces the same bug
    // class this PR is meant to close (#193, #237). If OpenClaw enriches
    // a sub-field under any of these three new top-level paths and we
    // strip it on the next regenerate, OpenClaw re-stamps it on the
    // following reload — endless restart cascade.
    //
    // We seed `existing` with one OpenClaw-style enrichment under each
    // path and assert it survives Pinchy's regenerate.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
        discovery: {
          mdns: { mode: "minimal", lastAnnouncedAt: "2026-05-03T00:00:00Z" },
          lan: { discoveredPeers: ["peer-1"] },
        },
        update: { lastCheckedAt: "2026-05-03T00:00:00Z", channel: "stable" },
        plugins: { entries: { canvas: { enabled: true, config: { host: { enabled: true } } } } },
      })
    );

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written) as {
      discovery?: {
        mdns?: { mode?: string; lastAnnouncedAt?: string };
        lan?: { discoveredPeers?: string[] };
      };
      update?: { checkOnStart?: boolean; lastCheckedAt?: string; channel?: string };
      plugins?: {
        entries?: { canvas?: { enabled?: boolean; config?: { host?: { enabled?: boolean } } } };
      };
    };

    // Pinchy's intent: mode=off, checkOnStart=false, enabled=false (the
    // disables this PR adds).
    expect(config.discovery?.mdns?.mode).toBe("off");
    expect(config.update?.checkOnStart).toBe(false);
    expect(config.plugins?.entries?.canvas?.config?.host?.enabled).toBe(false);

    // OpenClaw's enrichments must survive byte-for-byte. If any of these
    // assertions fail, regenerate is stripping them and the cascade is
    // back.
    expect(config.discovery?.mdns?.lastAnnouncedAt).toBe("2026-05-03T00:00:00Z");
    expect(config.discovery?.lan?.discoveredPeers).toEqual(["peer-1"]);
    expect(config.update?.lastCheckedAt).toBe("2026-05-03T00:00:00Z");
    expect(config.update?.channel).toBe("stable");
    expect(config.plugins?.entries?.canvas?.enabled).toBe(true);
  });

  it("enables OpenClaw's media TTL so ~/.openclaw/media doesn't grow unboundedly", async () => {
    // Inbound Telegram media is mirrored into the agent workspace within
    // milliseconds of arrival by the pinchy-transcript plugin's mirrorMedia
    // (reported via POST /api/internal/channel-messages), so the original
    // OpenClaw copies under ~/.openclaw/media are disposable shortly after
    // capture. OpenClaw only
    // runs its own media-cleanup sweep when `attachments.ttlHours` is set in
    // config — verified against OpenClaw 2026.9.2's server maintenance, which
    // reads `getRuntimeConfig().attachments?.ttlHours` and otherwise prunes
    // outbound media only. (Root `media.ttlHours` until OpenClaw 2026.7.) Without this field the media directory
    // grows without bound. 48h is a generous safety margin over the
    // millisecond-scale mirror, covering mirror outages/retries.
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync)) as {
      attachments?: { ttlHours?: number };
    };
    expect(config.attachments?.ttlHours).toBe(48);
  });

  it("owns attachments.ttlHours deterministically but preserves other keys under an existing attachments block", async () => {
    // Same "Pinchy-owned field, spread the rest" pattern as
    // channels.telegram's PINCHY_OWNED_TELEGRAM_FIELDS and the canvas host flag
    // above: an admin- or OpenClaw-tuned ttlHours must not survive a
    // regenerate (Pinchy is the source of truth for this operational value,
    // matching the disposable-original rationale above), but any OTHER
    // sibling OpenClaw enriches under `attachments` must round-trip untouched.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        attachments: { ttlHours: 12, someOtherEnrichedField: "keep-me" },
      })
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync)) as {
      attachments?: { ttlHours?: number; someOtherEnrichedField?: string };
    };
    expect(config.attachments?.ttlHours).toBe(48);
    expect(config.attachments?.someOtherEnrichedField).toBe("keep-me");
  });

  it("should disable mDNS discovery so the Bonjour watchdog can't kill the gateway", async () => {
    // Rationale: OpenClaw's gateway tries to advertise itself via mDNS
    // (Bonjour) on startup. In Docker bridge networks multicast doesn't
    // route out of the container, so OpenClaw's announcer hangs in
    // `state=announcing`. After 16 s its internal watchdog raises a
    // SIGTERM ("[bonjour] restarting advertiser (service stuck in
    // announcing for 16622ms)") and forces a full gateway restart —
    // costing ~30 s of "Reconnecting to the agent…" downtime per cold
    // start (observed on staging 2026-05-03).
    //
    // Pinchy always runs OpenClaw inside a container, so mDNS is never
    // useful for us — we connect via OPENCLAW_WS_URL on the bridge
    // network. Writing `discovery.mdns.mode = "off"` into the config
    // disables the announcer up-front, the watchdog never fires, no
    // restart cascade.
    //
    // Schema reference (openclaw 2026.4.x):
    //   discovery.mdns.mode: "off" | "minimal" | "full"
    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written) as { discovery?: { mdns?: { mode?: string } } };
    expect(config.discovery?.mdns?.mode).toBe("off");
  });

  it("should keep bundled OpenClaw plugins Pinchy never uses out of plugins.allow without touching plugins.entries", async () => {
    // OpenClaw 2026.4.x ships seven plugins enabledByDefault:
    //   acpx, bonjour, browser, device-pair, memory-core, phone-control, talk-voice
    //
    // Pinchy uses none of acpx, bonjour, device-pair, phone-control:
    //   - acpx: Agent Client Protocol bridge for desktop chat clients
    //     (Claude.app, Zed Codex). Pinchy talks to OpenClaw via openclaw-
    //     node over its WebSocket gateway, never via ACP.
    //   - bonjour: mDNS gateway advertiser. Pinchy reaches OpenClaw on the
    //     Docker bridge via OPENCLAW_WS_URL; multicast doesn't route there.
    //     `discovery.mdns.mode=off` already silences the watchdog but
    //     ~1 MB of @homebridge/ciao deps still load and an announcer starts.
    //   - device-pair: QR-code pairing flow. Pinchy auto-approves devices
    //     with the gateway token in start-openclaw.sh.
    //   - phone-control: phone-node high-risk command arming. Pinchy has
    //     no phone integration.
    //
    // browser, memory-core, talk-voice stay enabled: browser is a planned
    // feature (and gated by Pinchy's tool-registry deny-list anyway),
    // memory-core has activation.onStartup=false (zero startup cost),
    // talk-voice is a tiny TTS picker.
    //
    // Disable mechanism: `plugins.allow` is a hard whitelist per the
    // OpenClaw schema — "when set, only listed plugins are eligible to
    // load". Filtering the four IDs out of `allow` blocks them entirely.
    //
    // We deliberately do NOT also stamp `plugins.entries.<id>.enabled =
    // false`. OpenClaw enriches `plugins.entries.*` at runtime (e.g.
    // sibling `hooks` blocks), and overwriting/removing entries surfaces
    // as a `plugins` config-diff classification → full SIGUSR1 gateway
    // restart (caught by agent-create-no-restart.spec.ts:207). Existing
    // entries for disabled plugins are preserved byte-for-byte; the
    // allowlist alone keeps them from loading and leftover entries are
    // inert.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
        plugins: {
          // Simulate OpenClaw having auto-populated allow with all bundled
          // plugins after a previous boot.
          allow: [
            "acpx",
            "bonjour",
            "browser",
            "device-pair",
            "memory-core",
            "phone-control",
            "talk-voice",
          ],
          entries: {
            // OpenClaw-side enrichment with a sibling field — Pinchy must
            // NOT strip this on regenerate (would trigger the
            // agent-create-no-restart fingerprint).
            acpx: { enabled: true, hooks: { allowPromptInjection: true } },
            bonjour: { enabled: true },
          },
        },
      })
    );

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written) as {
      plugins?: {
        allow?: string[];
        entries?: Record<string, unknown>;
      };
    };

    const allow = config.plugins?.allow ?? [];
    expect(allow).not.toContain("acpx");
    expect(allow).not.toContain("bonjour");
    expect(allow).not.toContain("device-pair");
    expect(allow).not.toContain("phone-control");

    // browser, memory-core, talk-voice must stay — they're either planned
    // features or zero-cost lazily-activated plugins.
    expect(allow).toContain("browser");
    expect(allow).toContain("memory-core");
    expect(allow).toContain("talk-voice");

    // Existing entries for disabled plugins are preserved byte-for-byte
    // (including OpenClaw's sibling enrichments). Removing them would diff
    // `plugins` and OpenClaw classifies that as restart-required.
    expect(config.plugins?.entries?.acpx).toEqual({
      enabled: true,
      hooks: { allowPromptInjection: true },
    });
    expect(config.plugins?.entries?.bonjour).toEqual({ enabled: true });

    // Insertion order matters too: a future refactor that sorted entries
    // alphabetically (or otherwise reordered them) would still pass the
    // byte-for-byte equality above but would surface as a `plugins` diff
    // at runtime and trigger the SIGUSR1 cascade. Lock the order
    // explicitly: existing non-pinchy keys keep their original positions
    // after the (currently empty) pinchy-* prefix block.
    const entryKeys = Object.keys(config.plugins?.entries ?? {});
    const acpxIdx = entryKeys.indexOf("acpx");
    const bonjourIdx = entryKeys.indexOf("bonjour");
    expect(acpxIdx).toBeGreaterThanOrEqual(0);
    expect(bonjourIdx).toBe(acpxIdx + 1);
  });

  it("should write the roster (agents.entries) with all agents from DB", async () => {
    const agentsData = [
      {
        id: "uuid-agent-1",
        name: "Smithers",
        model: "anthropic/claude-opus-4-7",
        createdAt: new Date(),
      },
      {
        id: "uuid-agent-2",
        name: "Jeeves",
        model: "openai/gpt-5.4",
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);

    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(rosterOf(config)).toHaveLength(2);
    expect(rosterOf(config)[0]).toEqual({
      id: "uuid-agent-1",
      name: "Smithers",
      model: "anthropic/claude-opus-4-7",
      workspace: "/root/.openclaw/workspaces/uuid-agent-1",
      tools: {
        allow: computeAllowedTools([]),
        fs: { workspaceOnly: true },
      },
      // Empty skills allowlist is intentional — see master issue #543.
      // Excludes OC's 58 bundled desktop skills (1password, apple-notes,
      // ...) from agents Pinchy never opted into them on.
      skills: [],
    });
    expect(rosterOf(config)[1]).toEqual({
      id: "uuid-agent-2",
      name: "Jeeves",
      model: "openai/gpt-5.4",
      workspace: "/root/.openclaw/workspaces/uuid-agent-2",
      tools: {
        allow: computeAllowedTools([]),
        fs: { workspaceOnly: true },
      },
      skills: [],
    });
  });

  it("emits a same-provider { primary, fallbacks } chain for the chat model when its provider is configured (#881)", async () => {
    // A retired chat model was written verbatim into agents.*.model with no
    // fallback, so an Ollama 410 killed every run permanently. We now emit the
    // provider's LIVE default (getDefaultModel mock → haiku) as a fallback
    // OpenClaw retries — same provider only, no silent cross-provider switch.
    const agentsData = [
      {
        id: "uuid-agent-1",
        name: "Smithers",
        model: "anthropic/claude-opus-4-7",
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-decrypted" : null
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

    expect(rosterOf(config)[0].model).toEqual({
      primary: "anthropic/claude-opus-4-7",
      fallbacks: ["anthropic/claude-haiku-4-5-20251001"],
    });
  });

  it("keeps the chat model a bare string when no same-provider fallback resolves (#881)", async () => {
    // The primary is already the provider's live default, so there is nothing
    // useful to add — the emitted shape must stay a bare string, not a
    // single-entry chain that just repeats the primary.
    const agentsData = [
      {
        id: "uuid-agent-1",
        name: "Smithers",
        model: "anthropic/claude-haiku-4-5-20251001",
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-decrypted" : null
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

    expect(rosterOf(config)[0].model).toBe("anthropic/claude-haiku-4-5-20251001");
  });

  it("keys the chat fallback per agent id — one agent gets a chain, another a bare string (#881)", async () => {
    // The resolver runs once per agent into a Map keyed by agent id; a mis-keyed
    // lookup would hand agent B's chain to agent A. First agent's model has a
    // live-default sibling (opus → haiku) so it gets { primary, fallbacks };
    // second agent already IS the live default so it stays a bare string.
    const agentsData = [
      {
        id: "uuid-agent-chain",
        name: "Smithers",
        model: "anthropic/claude-opus-4-7",
        createdAt: new Date(),
      },
      {
        id: "uuid-agent-bare",
        name: "Penny",
        model: "anthropic/claude-haiku-4-5-20251001",
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-decrypted" : null
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const byId = Object.fromEntries(
      rosterOf(config).map((a: { id: string; model: unknown }) => [a.id, a.model])
    );

    expect(byId["uuid-agent-chain"]).toEqual({
      primary: "anthropic/claude-opus-4-7",
      fallbacks: ["anthropic/claude-haiku-4-5-20251001"],
    });
    expect(byId["uuid-agent-bare"]).toBe("anthropic/claude-haiku-4-5-20251001");
  });

  it("keeps a retired chat model a bare string when the provider's live default is tools-blocklisted (#881)", async () => {
    // apsa-shaped: a retired ollama-cloud primary whose provider's live default
    // (minimax-m3) is itself tools-blocklisted. The resolver deliberately emits
    // NO fallback rather than hand a tool loop a model that mangles nested tool
    // args — so the agent keeps its bare string and does not silently recover
    // onto a broken model. This exercises the real blocklist (not mocked here).
    const agentsData = [
      {
        id: "uuid-agent-1",
        name: "Smithers",
        model: "ollama-cloud/gemini-3-flash-preview",
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "ollama_cloud_api_key" ? "sk-oc-decrypted" : null
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

    // getDefaultModel("ollama-cloud") → minimax-m3 (mock), which the tools
    // blocklist rejects → no fallback → bare string kept.
    expect(rosterOf(config)[0].model).toBe("ollama-cloud/gemini-3-flash-preview");
  });

  it("excludes soft-deleted (tombstoned) agents from the roster", async () => {
    const agentsData = [
      {
        id: "live-1",
        name: "Smithers",
        model: "anthropic/claude-opus-4-7",
        createdAt: new Date(),
        deletedAt: null,
      },
      {
        id: "dead-1",
        name: "Ghost",
        model: "openai/gpt-5.4",
        createdAt: new Date(),
        deletedAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({ from: mockFrom(agentsData) } as never);
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const ids = rosterOf(config).map((a: { id: string }) => a.id);
    expect(ids).toContain("live-1");
    // A tombstoned agent must not be a live, addressable agent in the runtime
    // config (it would point at a deleted workspace + keep its tool config).
    expect(ids).not.toContain("dead-1");
  });

  it("includes the OpenClaw bundled `document-extract` extension in plugins.allow so the pdf tool's extraction fallback works", async () => {
    // Simulate existing plugins.allow WITHOUT document-extract
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
        plugins: { allow: ["browser", "memory-core"] },
      })
    );
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.plugins.allow).toContain("document-extract");
  });

  it("emits tools.fs = { workspaceOnly: true } for every agent so built-in pdf/image tools cannot escape the workspace", async () => {
    const agentsData = [
      {
        id: "ws-agent-1",
        name: "Smithers",
        model: "anthropic/claude-opus-4-7",
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({ from: mockFrom(agentsData) } as never);
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const agentEntry = rosterOf(config).find((a: { id: string }) => a.id === "ws-agent-1");
    expect(agentEntry.tools.fs).toEqual({ workspaceOnly: true });
  });

  // Locks the combined chat-attachment security contract (PR #316 review #3),
  // re-expressed for the fail-closed allowlist posture (#605) and corrected
  // after the 2026-07-14 prod incident:
  //
  //   1. The pinchy-files `pinchy_read` tool MUST be available to every agent —
  //      it is the tool the upload hint instructs the agent to call, and it
  //      reads the file straight from the workspace. If it is missing from
  //      `tools.allow`, the attachment feature silently breaks.
  //
  //   2. OpenClaw's built-in `pdf` / `image` media tools MUST stay OUT of the
  //      allowlist. They fail with "Local media file not found" on workspace
  //      upload paths, so they cannot serve attachments; keeping them reachable
  //      gave weaker models a wrongly-named trap they picked over `pinchy_read`
  //      (prod incident 2026-07-14). See tool-registry.ts § INTENDED_BUILTIN_TOOLS.
  //
  //   3. `image_generate` MUST stay out of the allowlist. It produces new
  //      content (token cost, output side-effects) and belongs behind explicit
  //      admin opt-in.
  //
  //   4. `tools.fs.workspaceOnly === true` MUST be set — the pinchy-files tools
  //      have unrestricted host-filesystem access without it, so an agent could
  //      otherwise read /etc/passwd.
  //
  // Together these guarantee: agents can read user uploads via `pinchy_read`,
  // confined to the workspace, cannot reach the broken/ambiguous media built-ins,
  // and cannot generate new content without admin permission. Regression in any
  // one of them silently changes the security posture for every Pinchy install.
  it("locks the chat-attachment security contract: pinchy_read allowed + pdf/image excluded + workspace-confined + image_generate excluded", async () => {
    const agentsData = [
      {
        id: "security-contract-agent",
        name: "Smithers",
        model: "anthropic/claude-opus-4-7",
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({ from: mockFrom(agentsData) } as never);
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const agentEntry = rosterOf(config).find(
      (a: { id: string }) => a.id === "security-contract-agent"
    );
    const allow = (agentEntry.tools?.allow ?? []) as string[];

    // (1) pinchy_read — the actual attachment reader — MUST be reachable.
    expect(allow).toContain("pinchy_read");

    // (2) the built-in pdf/image media tools MUST be excluded (prod incident 2026-07-14).
    expect(allow).not.toContain("pdf");
    expect(allow).not.toContain("image");

    // (3) image_generate MUST stay out of the allowlist (admin-only).
    expect(allow).not.toContain("image_generate");

    // (4) workspace confinement MUST be active.
    expect(agentEntry.tools.fs).toEqual({ workspaceOnly: true });
  });

  it("writes gateway.auth.token from getOrCreateGatewayToken() (DB wins over existing config)", async () => {
    const existingConfig = {
      gateway: {
        mode: "local",
        bind: "lan",
        auth: { token: "old-token-in-file" },
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));
    mockedGetOrCreateGatewayToken.mockResolvedValue("new-db-token-xyz");

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    // DB-sourced token must override whatever is in the existing config file
    expect(config.gateway.auth.token).toBe("new-db-token-xyz");
  });

  it("should preserve existing gateway mode/bind/token in openclaw.json", async () => {
    const existingConfig = {
      gateway: {
        mode: "local",
        bind: "lan",
        auth: {
          token: "test-gateway-token",
        },
      },
      meta: {
        version: "1.2.3",
        generatedAt: "2025-01-01T00:00:00Z",
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));
    // Default mock returns "test-gateway-token" — same as existing — so no diff

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // gateway.auth.token comes from getOrCreateGatewayToken() (DB)
    expect(config.gateway.auth).toEqual({
      mode: "token",
      token: "test-gateway-token",
    });
    // OpenClaw-enriched fields (meta, commands, agents.defaults.*) are preserved
    // to avoid unnecessary diffs that trigger hot-reloads breaking Telegram polling
    expect(config.meta).toEqual({
      version: "1.2.3",
      generatedAt: "2025-01-01T00:00:00Z",
      migrations: { skillWorkshopPlugin: true },
    });
    expect(config.gateway.mode).toBe("local");
    expect(config.gateway.bind).toBe("lan");
  });

  it("should include provider API keys as SecretRefs in models.providers.*", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-decrypted";
      if (key === "openai_api_key") return "sk-openai-decrypted";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // Provider API keys now use SecretRef in models.providers.* — not env-templates.
    // OpenClaw resolves the SecretRef live from secrets.json without a restart.
    expect(config?.models?.providers?.anthropic?.apiKey).toMatchObject({
      source: "file",
      provider: "pinchy",
      id: "/providers/anthropic/apiKey",
    });
    expect(config?.models?.providers?.openai?.apiKey).toMatchObject({
      source: "file",
      provider: "pinchy",
      id: "/providers/openai/apiKey",
    });
    // No env block for provider keys
    expect(config?.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(config?.env?.OPENAI_API_KEY).toBeUndefined();
    expect(config?.env?.GEMINI_API_KEY).toBeUndefined();
  });

  it("emits cost.cacheRead/cacheWrite on every provider model (OpenClaw catalog schema)", async () => {
    // Regression guard for the staging PDF-tool break: OpenClaw's per-agent
    // model-catalog schema requires cost.cacheRead and cost.cacheWrite on every
    // model. When openai's emitted models omitted them, OpenClaw rejected the
    // whole openai catalog ("Invalid models.json schema") and the built-in
    // `pdf`/vision tool (default openai/gpt-5.5) failed with "Unknown model".
    // This asserts the EMITTED config (not just the source catalog), so a future
    // build.ts change that strips the cache-cost fields is caught here too.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-decrypted";
      if (key === "openai_api_key") return "sk-openai-decrypted";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const providers = config?.models?.providers ?? {};

    for (const providerName of ["anthropic", "openai"]) {
      // Keys come from the literal list above, not from input.
      // eslint-disable-next-line security/detect-object-injection
      const models = providers[providerName]?.models ?? [];
      expect(models.length, `${providerName} has models`).toBeGreaterThan(0);
      for (const m of models) {
        expect(typeof m.cost?.cacheRead, `${providerName}/${m.id} cost.cacheRead`).toBe("number");
        expect(typeof m.cost?.cacheWrite, `${providerName}/${m.id} cost.cacheWrite`).toBe("number");
      }
    }
  });

  it("includes default baseUrl in anthropic provider config when ANTHROPIC_BASE_URL is unset", async () => {
    delete process.env.ANTHROPIC_BASE_URL;
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-key";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();
    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config?.models?.providers?.anthropic?.baseUrl).toBe("https://api.anthropic.com");
  });

  it("ANTHROPIC_BASE_URL env-var overrides the default", async () => {
    process.env.ANTHROPIC_BASE_URL = "https://custom-proxy.example.com:443";
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-key";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    try {
      await regenerateOpenClawConfig();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config?.models?.providers?.anthropic?.baseUrl).toBe(
        "https://custom-proxy.example.com:443"
      );
    } finally {
      delete process.env.ANTHROPIC_BASE_URL;
    }
  });

  it("should always include baseUrl in anthropic provider config (OC 5.x requires it)", async () => {
    // OC 5.x changed models.providers.* to require baseUrl for all providers.
    // When ANTHROPIC_BASE_URL is not set, Pinchy writes the OC default so
    // health-check gateway restarts don't fail with
    // "anthropic.baseUrl: Invalid input: expected string, received undefined".
    delete process.env.ANTHROPIC_BASE_URL;
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-key";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();
    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config?.models?.providers?.anthropic?.baseUrl).toBe("https://api.anthropic.com");
  });

  it("includes default baseUrl in openai provider config when OPENAI_BASE_URL is unset", async () => {
    delete process.env.OPENAI_BASE_URL;
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "openai_api_key") return "sk-openai-key";
      if (key === "default_provider") return "openai";
      return null;
    });

    await regenerateOpenClawConfig();
    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config?.models?.providers?.openai?.baseUrl).toBe("https://api.openai.com/v1");
  });

  it("OPENAI_BASE_URL env-var overrides the default", async () => {
    process.env.OPENAI_BASE_URL = "https://openai-proxy.example.com/v1";
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "openai_api_key") return "sk-openai-key";
      if (key === "default_provider") return "openai";
      return null;
    });

    try {
      await regenerateOpenClawConfig();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config?.models?.providers?.openai?.baseUrl).toBe(
        "https://openai-proxy.example.com/v1"
      );
    } finally {
      delete process.env.OPENAI_BASE_URL;
    }
  });

  it("includes default baseUrl in google provider config when GOOGLE_BASE_URL is unset", async () => {
    delete process.env.GOOGLE_BASE_URL;
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "google_api_key") return "AIza-test-key";
      if (key === "default_provider") return "google";
      return null;
    });

    await regenerateOpenClawConfig();
    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config?.models?.providers?.google?.baseUrl).toBe(
      "https://generativelanguage.googleapis.com/v1beta"
    );
  });

  it("emits an explicit transport api for every built-in provider", async () => {
    // OpenClaw 2026.5.28 changed default-api resolution: a provider with a
    // baseUrl and no explicit `api` falls back to "openai-completions"
    // (resolveConfiguredProviderDefaultApi in provider-policy). Earlier OC
    // inferred the transport from the provider name. That silently broke the
    // built-in google provider — OC POSTed `<baseUrl>/chat/completions`
    // instead of native `:generateContent`, so Smithers replies failed with
    // "provider returned an HTML error page" (FailoverError). anthropic/openai
    // only survived because their model ids still matched OC's catalog
    // discovery — the same latent landmine.
    //
    // Pinchy must emit each built-in provider's canonical transport `api`
    // explicitly so the emitted openclaw.json is self-describing and never
    // depends on OC's inference heuristics. Values mirror OpenClaw's own
    // static provider catalog.
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.GOOGLE_BASE_URL;
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-key";
      if (key === "openai_api_key") return "sk-openai-key";
      if (key === "google_api_key") return "AIza-test-key";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();
    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config?.models?.providers?.anthropic?.api).toBe("anthropic-messages");
    // Chat Completions, not the Responses API — maximally compatible with
    // OpenAI-compatible proxies behind OPENAI_BASE_URL (see BUILTIN_PROVIDER_API).
    expect(config?.models?.providers?.openai?.api).toBe("openai-completions");
    expect(config?.models?.providers?.google?.api).toBe("google-generative-ai");
  });

  describe("PINCHY_PROVIDER_BASEURL_* takes priority over SDK env vars", () => {
    // These env vars exist for E2E mock injection (Phase 1 of the setup-wizard
    // smoke tests). They override the *_BASE_URL SDK convention so the
    // emitted openclaw.json points OpenClaw at the LLM mock at chat time.
    // Priority: PINCHY_PROVIDER_BASEURL_* > *_BASE_URL > built-in default.
    afterEach(() => {
      delete process.env.PINCHY_PROVIDER_BASEURL_OPENAI;
      delete process.env.PINCHY_PROVIDER_BASEURL_ANTHROPIC;
      delete process.env.PINCHY_PROVIDER_BASEURL_GOOGLE;
      delete process.env.PINCHY_PROVIDER_BASEURL_OLLAMA_CLOUD;
      delete process.env.OPENAI_BASE_URL;
      delete process.env.ANTHROPIC_BASE_URL;
      delete process.env.GOOGLE_BASE_URL;
    });

    it("emits PINCHY_PROVIDER_BASEURL_OPENAI override into models.providers.openai.baseUrl", async () => {
      process.env.PINCHY_PROVIDER_BASEURL_OPENAI = "http://llm-mock:9100/openai";
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "openai_api_key") return "sk-openai-test";
        return null;
      });

      await regenerateOpenClawConfig();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      // OpenAI's baseUrl emitted into OC config includes the /v1 suffix
      // (pi-ai appends /chat/completions to it).
      expect(config?.models?.providers?.openai?.baseUrl).toBe("http://llm-mock:9100/openai/v1");
    });

    // Locks the "PINCHY > SDK > built-in default" priority chain for every
    // built-in provider that supports both env vars. Suffix correctness
    // mirrors BUILTIN_PROVIDER_PATH_SUFFIX in build.ts:
    //   openai    → "/v1"
    //   anthropic → ""        (Anthropic SDK URL has no path suffix)
    //   google    → "/v1beta"
    it.each([
      [
        "openai",
        "OPENAI_BASE_URL",
        "PINCHY_PROVIDER_BASEURL_OPENAI",
        "https://sdk-proxy.example.com/v1",
        "http://llm-mock:9100/openai",
        "openai_api_key",
        "sk-openai-test",
        "http://llm-mock:9100/openai/v1",
      ],
      [
        "anthropic",
        "ANTHROPIC_BASE_URL",
        "PINCHY_PROVIDER_BASEURL_ANTHROPIC",
        "https://sdk-anthropic.example.com",
        "http://llm-mock:9100/anthropic",
        "anthropic_api_key",
        "sk-ant-test",
        "http://llm-mock:9100/anthropic",
      ],
      [
        "google",
        "GOOGLE_BASE_URL",
        "PINCHY_PROVIDER_BASEURL_GOOGLE",
        "https://sdk-google.example.com/v1beta",
        "http://llm-mock:9100/google",
        "google_api_key",
        "AIza-test-key",
        "http://llm-mock:9100/google/v1beta",
      ],
    ])(
      "PINCHY override takes priority over SDK env var for %s",
      async (
        provider,
        sdkEnv,
        pinchyEnv,
        sdkValue,
        pinchyValue,
        settingKey,
        keyValue,
        expectedBaseUrl
      ) => {
        // Env keys come from the literal it.each table above, not from input.
        // eslint-disable-next-line security/detect-object-injection
        process.env[sdkEnv] = sdkValue;
        // eslint-disable-next-line security/detect-object-injection
        process.env[pinchyEnv] = pinchyValue;
        mockedGetSetting.mockImplementation(async (key: string) => {
          if (key === settingKey) return keyValue;
          return null;
        });

        await regenerateOpenClawConfig();
        const written = writtenOpenClawConfig(mockedWriteFileSync);
        const config = JSON.parse(written);
        // eslint-disable-next-line security/detect-object-injection
        expect(config?.models?.providers?.[provider]?.baseUrl).toBe(expectedBaseUrl);
      }
    );

    it("SDK env var still works when PINCHY env var is unset (backward compat)", async () => {
      process.env.OPENAI_BASE_URL = "https://sdk-proxy.example.com/v1";
      delete process.env.PINCHY_PROVIDER_BASEURL_OPENAI;
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "openai_api_key") return "sk-openai-test";
        return null;
      });

      await regenerateOpenClawConfig();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      // SDK env-var value comes through verbatim (no double-suffix).
      expect(config?.models?.providers?.openai?.baseUrl).toBe("https://sdk-proxy.example.com/v1");
    });

    it("emits PINCHY_PROVIDER_BASEURL_ANTHROPIC override with no suffix (Anthropic default has none)", async () => {
      process.env.PINCHY_PROVIDER_BASEURL_ANTHROPIC = "http://llm-mock:9100/anthropic";
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "anthropic_api_key") return "sk-ant-test";
        return null;
      });

      await regenerateOpenClawConfig();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      // Anthropic default is "https://api.anthropic.com" (no /v1); the
      // override stays bare too.
      expect(config?.models?.providers?.anthropic?.baseUrl).toBe("http://llm-mock:9100/anthropic");
    });

    it("emits PINCHY_PROVIDER_BASEURL_GOOGLE override with /v1beta suffix (Google default has it)", async () => {
      process.env.PINCHY_PROVIDER_BASEURL_GOOGLE = "http://llm-mock:9100/google";
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "google_api_key") return "AIza-test-key";
        return null;
      });

      await regenerateOpenClawConfig();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config?.models?.providers?.google?.baseUrl).toBe("http://llm-mock:9100/google/v1beta");
    });

    it("Ollama-Cloud PINCHY override emits into models.providers.ollama-cloud.baseUrl", async () => {
      process.env.PINCHY_PROVIDER_BASEURL_OLLAMA_CLOUD = "http://llm-mock:9100/ollama-cloud";
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "ollama_cloud_api_key") return "sk-ollama-test";
        return null;
      });

      await regenerateOpenClawConfig();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config?.models?.providers?.["ollama-cloud"]?.baseUrl).toBe(
        "http://llm-mock:9100/ollama-cloud/v1"
      );
    });
  });

  it("should set defaults.model from default provider", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "default_provider") return "openai";
      if (key === "openai_api_key") return "sk-openai-key";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.agents.defaults.model.primary).toBe("openai/gpt-5.4-mini");
  });

  it("should set defaults.model when default_provider is a custom OpenAI-compatible slug", async () => {
    // #894: a sole custom provider must emit a usable default model. The old
    // `PROVIDERS[defaultProvider]` guard skipped every custom slug (not a
    // built-in ProviderName), so `pinchyDefaults.model` was never emitted and a
    // custom-only stack booted with no default model. The guard now also accepts
    // a known custom slug, and getDefaultModel namespaces `<slug>/<firstModel>`.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "default_provider") return "acme-llm";
      return null;
    });
    // Regenerate reads custom providers once, keys included (see
    // listProvidersWithApiKeys); the default-model guard uses that same read.
    mockListProvidersWithApiKeys.mockResolvedValueOnce([
      {
        slug: "acme-llm",
        displayName: "Acme LLM",
        baseUrl: "https://acme.example.com/v1",
        models: [
          {
            id: "acme-large",
            name: "Acme Large",
            contextWindow: 8192,
            maxTokens: 4096,
            reasoning: false,
            vision: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
        apiKey: "acme-key",
        keyVersion: "0123456789abcdef",
      },
    ]);
    vi.mocked(getDefaultModel).mockResolvedValueOnce("acme-llm/acme-large");

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(getDefaultModel).toHaveBeenCalledWith("acme-llm");
    expect(config.agents.defaults.model.primary).toBe("acme-llm/acme-large");
  });

  it("should disable OpenClaw's native pre-compaction memory flush", async () => {
    // Pinchy owns memory persistence through the audited, path-scoped
    // `pinchy_write` tool. OpenClaw's built-in pre-compaction memory flush is a
    // second, ungoverned writer for the same capability: it hard-codes the
    // built-in `read`/`write` tools (MEMORY_FLUSH_ALLOWED_TOOL_NAMES), which
    // Pinchy denies via `group:fs` for every agent. The flush therefore runs
    // with zero tools, flails through "tool not found" attempts, and on
    // production silently dropped a user's inbound Telegram receipt. We disable
    // it; the agent journals via `pinchy_write` instead. The flag lives ONLY in
    // agents.defaults.compaction.memoryFlush (no per-agent override exists in
    // OpenClaw), so this is the single lever available.
    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.agents.defaults.compaction.memoryFlush.enabled).toBe(false);
  });

  // 30s timeout: loadOpenClawFlushResolver cold-imports OpenClaw's real dist
  // module graph (~95MB), which takes ~4.7s on an idle machine — over the 5s
  // default whenever the full suite contends for CPU.
  it(
    "emits a flush-disable that OpenClaw's own resolver actually honors",
    { timeout: 30_000 },
    async () => {
      // Behavior guard against the REAL dependency: feed Pinchy's emitted config to
      // OpenClaw's actual buildMemoryFlushPlan. A non-null plan is what spawned the
      // tool-less flush run that dropped the production Telegram receipt; null means
      // the flush never runs. Key-agnostic: if a future OpenClaw bump changes how the
      // flag is read, this goes red even though our unit assertion above stays green.
      const resolveFlushPlan = await loadOpenClawFlushResolver();

      await regenerateOpenClawConfig();
      const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

      // Pinchy's emitted config disables the flush.
      expect(resolveFlushPlan({ cfg: config })).toBeNull();

      // Baseline that prevents a false green: the SAME config with our flag removed
      // must still produce a plan, proving the null above is caused by our flag and
      // not by some unrelated reason the resolver bailed out.
      const withoutFlag = structuredClone(config);
      delete withoutFlag.agents.defaults.compaction;
      expect(resolveFlushPlan({ cfg: withoutFlag })).not.toBeNull();
    }
  );

  it(
    "turns off memory-core's default-on dreaming, as memory-core's own resolver reads it",
    { timeout: 30_000 },
    async () => {
      // OpenClaw 2026.8.1 turned "grounded dreaming" on by default: a nightly
      // memory-core cron that ingests interactive session transcripts and
      // rewrites MEMORY.md with the agent's default model. In Pinchy that is a
      // second, ungoverned writer of agent memory (pinchy_memory is the
      // governed one), it reads conversations of every user of a shared agent,
      // and it spends the customer's model budget outside any chat turn. It
      // stays off until Pinchy decides to offer it.
      const { resolvePluginConfig, resolveDreaming } = await loadOpenClawDreamingResolver();

      await regenerateOpenClawConfig();
      const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

      expect(
        resolveDreaming({ pluginConfig: resolvePluginConfig(config), cfg: config }).enabled
      ).toBe(false);

      // Baseline against a false green: without Pinchy's entry, OpenClaw's own
      // default is on.
      const withoutEntry = structuredClone(config);
      delete withoutEntry.plugins.entries["memory-core"];
      expect(
        resolveDreaming({ pluginConfig: resolvePluginConfig(withoutEntry), cfg: withoutEntry })
          .enabled
      ).toBe(true);
    }
  );

  it("keeps OpenClaw's own memory-core entry fields while forcing dreaming off", async () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
        plugins: {
          allow: ["memory-core"],
          entries: {
            "memory-core": {
              enabled: true,
              config: { dreaming: { enabled: true, frequency: "0 4 * * *" } },
            },
          },
        },
      })
    );

    await regenerateOpenClawConfig();
    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

    expect(config.plugins.entries["memory-core"]).toEqual({
      enabled: true,
      config: { dreaming: { enabled: false, frequency: "0 4 * * *" } },
    });
  });

  it(
    "turns off autonomous skill self-learning, as OpenClaw's own Skill Workshop config reads it",
    { timeout: 30_000 },
    async () => {
      // OpenClaw 2026.8.1 made Skill Workshop's autonomous mode `auto` by
      // default: after a substantial turn a background model run drafts a skill
      // and applies it without approval. Pinchy assigns each agent an explicit,
      // admin-chosen skill list; a skill the runtime writes for itself is a
      // change no admin approved and the audit trail never sees.
      const resolveWorkshop = (await loadOpenClawDistExport(
        /^config-.*\.mjs$/,
        "resolveSkillWorkshopConfig"
      )) as (cfg: unknown) => { autonomous: { mode: string } };

      await regenerateOpenClawConfig();
      const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

      // OpenClaw 2026.11.10 moved the Workshop into a bundled plugin: off the
      // allow-list it does not load at all, and its mode stays off besides.
      expect(config.plugins.allow).not.toContain("skill-workshop");
      expect(config).not.toHaveProperty("skills");
      expect(resolveWorkshop(config).autonomous.mode).toBe("off");

      const withoutEntry = structuredClone(config);
      delete withoutEntry.plugins.entries["skill-workshop"];
      expect(resolveWorkshop(withoutEntry).autonomous.mode).toBe("auto");
    }
  );

  // Without OpenClaw's migration marker, 2026.11.10+ treats a skill-workshop
  // entry as policy left over from the built-in Workshop: it ignores the entry
  // and refuses the next config write that touches plugins.
  it("marks the Skill Workshop policy as migrated, keeping the rest of meta", async () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        meta: { lastTouchedVersion: "2026.9.2", migrations: { other: true } },
      })
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.meta).toEqual({
      lastTouchedVersion: "2026.9.2",
      migrations: { other: true, skillWorkshopPlugin: true },
    });
  });

  it("takes skill-workshop off an allow-list that already carries it", async () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({ plugins: { allow: ["skill-workshop", "llama-cpp"] } })
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.plugins.allow).not.toContain("skill-workshop");
  });

  it("pins memory-search to the bundled local embedding provider (no API key, offline)", async () => {
    // memory_search / memory_get ride on memory-core's embedding index.
    // memory-core defaults to the `openai` embedding provider, for which Pinchy
    // provisions no key (only ollama-cloud) — so in production every index sync
    // failed ("No API key found for provider openai"), leaving 0 chunks and a
    // disabled tool. ollama-cloud and Anthropic offer NO embeddings, so the only
    // provider that works for every deployment is the bundled local GGUF
    // (llama-cpp provider + EmbeddingGemma). Pin it in `memory.search` (until
    // OpenClaw 2026.7: `agents.defaults.memorySearch`) so recall works offline,
    // with no key, on every install.
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.memory.search.provider).toBe("local");
    expect(config.memory.search.local.modelPath).toMatch(/\.gguf$/);
    expect(config.agents.defaults.memorySearch).toBeUndefined();
  });

  it("points the `local` embeddings at the llama-server the image ships", async () => {
    // Since OpenClaw 2026.9 the llama.cpp provider embeds through a managed
    // llama-server child process, configured under
    // models.providers.llama-cpp.localService. Without that block every embed
    // fails ("Local embeddings need the managed llama.cpp server config") and
    // memory_search finds nothing — so Pinchy emits it on every install, with
    // or without a chat provider, pointed at the binary Dockerfile.openclaw
    // bakes in (OpenClaw's own setup would download one, which an offline
    // install cannot). No chat models: the server only serves embeddings.
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.models.providers["llama-cpp"]).toEqual({
      baseUrl: "http://127.0.0.1:19432/v1",
      api: "openai-completions",
      models: [],
      localService: {
        command: LLAMA_SERVER_COMMAND,
        args: [
          "--host",
          "127.0.0.1",
          "--port",
          "19432",
          "--models-preset",
          LLAMA_SERVER_PRESET_PATH,
          "--models-max",
          "2",
          "--batch-size",
          "2048",
          "--ubatch-size",
          "2048",
          "--metrics",
          "--no-ui",
        ],
        healthUrl: "http://127.0.0.1:19432/health",
        readyTimeoutMs: 30000,
        idleStopMs: 600000,
      },
    });
    expect(LLAMA_SERVER_COMMAND).toBe("/opt/llama-server/llama-server");
  });

  it("sizes llama-server's physical batch for a whole memory chunk", async () => {
    // An embedding input must fit into ONE physical batch (ubatch): llama-server
    // rejects anything larger with HTTP 500 "input (N tokens) is too large to
    // process. increase the physical batch size (current batch size: 512)".
    // The provider raises ubatch to 2048 only in the preset section it writes
    // for its own default model (the `hf:` EmbeddingGemma); for Pinchy's baked
    // modelPath it writes none, so llama-server falls back to 512. memory-core
    // cuts ~1600-char chunks and caps a local-provider input at 2048 UTF-8
    // bytes, which tokenizes to well over 512 tokens for numbers, IBANs and
    // non-Latin text. So indexing failed, the provider was marked degraded, and
    // memory_search fell back to keyword-only (v0.11.0 RC).
    //
    // The router's global args are inherited by the per-model child, so setting
    // them here covers the embedding model whatever the preset says. 2048
    // tokens covers the 2048-byte input cap (a token is at least one byte) and
    // equals the model's context.
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const args: string[] = config.models.providers["llama-cpp"].localService.args;
    const valueOf = (flag: string) => Number(args[args.indexOf(flag) + 1]);
    expect(args).toContain("--ubatch-size");
    expect(args).toContain("--batch-size");
    expect(valueOf("--ubatch-size")).toBeGreaterThanOrEqual(2048);
    // n_batch below n_ubatch makes llama-server clamp ubatch down to it.
    expect(valueOf("--batch-size")).toBeGreaterThanOrEqual(valueOf("--ubatch-size"));
  });

  it("keeps the llama-server provider next to the chat providers", async () => {
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-decrypted" : null
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(Object.keys(config.models.providers).sort()).toEqual(["anthropic", "llama-cpp"]);
  });

  it("includes the OpenClaw `llama-cpp` embedding provider in plugins.allow", async () => {
    // The `local` memorySearch provider is registered by the external llama-cpp
    // provider plugin (manifest id `llama-cpp`). Without it in plugins.allow the
    // provider never loads and memory_search resolves to nothing.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
        plugins: { allow: ["browser", "memory-core"] },
      })
    );
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.plugins.allow).toContain("llama-cpp");
  });

  it("should handle empty agents list", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // No roster at all: OpenClaw's implicit `main` stands in until the first
    // agent exists, and an empty `entries` is what its schema rejects.
    expect(config.agents.entries).toBeUndefined();
    expect(config.agents.list).toBeUndefined();
  });

  it("should handle no configured providers", async () => {
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // No env block when no provider keys are configured
    expect(config.env).toBeUndefined();
    // No provider-derived defaults (no model). The memory-flush disable and
    // the local memory-search embedding provider are provider-independent and
    // always present (see dedicated tests above).
    expect(config.agents.defaults).toEqual({
      compaction: { memoryFlush: { enabled: false } },
    });
    expect(config.memory.search).toEqual({
      provider: "local",
      local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH },
    });
  });

  it(
    "leaves memory.search untouched across regenerates (restart-class since OpenClaw 2026.9)",
    { timeout: 30_000 },
    async () => {
      // As `agents.defaults.memorySearch` it hot-reloaded; as `memory.search`
      // any diff restarts the gateway. Pinchy writes a constant there, so a
      // regenerate that changes something else must not touch it — including
      // a field OpenClaw keeps under `memory.search` itself.
      await regenerateOpenClawConfig();
      const first = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
      first.memory.search.sync = { onSessionStart: true };
      mockedReadFileSync.mockReturnValue(JSON.stringify(first));
      mockedWriteFileSync.mockClear();
      mockedDb.select.mockReturnValue({
        from: mockFrom([
          {
            id: "new-agent-id",
            name: "Assistant",
            model: "anthropic/claude-haiku-4-5-20251001",
            templateId: "custom",
            pluginConfig: null,
            allowedTools: ["pinchy_memory"],
            createdAt: new Date(),
          },
        ]),
      } as never);

      await regenerateOpenClawConfig();
      const second = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

      const planner = await loadOpenClawReloadPlanner();
      const changedPaths = planner.diffGatewayReloadPaths(
        first,
        second,
        planner.listConfigReloadRefinementPrefixes()
      );
      // Baseline: the regenerate did change something, and a memory.search
      // diff would be caught as a restart.
      expect(changedPaths.some((path) => path.startsWith("agents"))).toBe(true);
      expect(planner.buildGatewayReloadPlan(["memory.search.provider"]).restartReasons).toEqual([
        "memory.search.provider",
      ]);
      expect(
        changedPaths.filter((path) => path === "memory" || path.startsWith("memory."))
      ).toEqual([]);
      expect(second.memory).toEqual(first.memory);
    }
  );

  it("emits a fail-closed allowlist (not a deny list) for agents with only safe tools", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "kb-agent-id",
          name: "HR Knowledge Base",
          model: "anthropic/claude-haiku-4-5-20251001",
          templateId: "knowledge-base",
          pluginConfig: {
            "pinchy-files": { allowed_paths: ["/data/hr-docs/", "/data/policies/"] },
          },
          allowedTools: ["pinchy_ls", "pinchy_read"],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const kbAgent = rosterOf(config).find((a: { id: string }) => a.id === "kb-agent-id");

    expect(kbAgent.tools).toBeDefined();
    // Allowlist posture: tools.allow is set, tools.deny is gone entirely.
    expect(kbAgent.tools.allow).toBeDefined();
    expect(kbAgent.tools.deny).toBeUndefined();
    // The agent's own filesystem tools are inside the allowlist.
    expect(kbAgent.tools.allow).toContain("pinchy_ls");
    expect(kbAgent.tools.allow).toContain("pinchy_read");
    // Fail-closed: raw runtime/fs/web/ui + automation built-ins stay out.
    for (const blocked of ["exec", "read", "write", "web_fetch", "browser", "cron", "gateway"]) {
      expect(kbAgent.tools.allow).not.toContain(blocked);
    }
  });

  it(
    "leaves an agent only Pinchy's built-ins, as OpenClaw's own tool policy filters the full core catalog",
    { timeout: 30_000 },
    async () => {
      // OpenClaw 2026.9 ships agent tools that are on by default and have no
      // config switch of their own: `ask_user` (questions that block the turn
      // until someone answers), `secrets` (an unencrypted, team-wide credential
      // store with no audit) and `skill_workshop` (skills the agent writes for
      // itself). 2026.9.1 also gave the allowlist globs and namespaces. The
      // per-agent `tools.allow` is the only thing keeping them, and every
      // future built-in, away from Pinchy agents, so this runs the emitted
      // config through the policy pipeline OpenClaw applies to a turn's tools.
      mockedDb.select.mockReturnValue({
        from: mockFrom([
          {
            id: "memory-agent-id",
            name: "Assistant",
            model: "anthropic/claude-haiku-4-5-20251001",
            templateId: "custom",
            pluginConfig: null,
            // pinchy_memory widens the allowlist by the most built-ins.
            allowedTools: ["pinchy_memory"],
            createdAt: new Date(),
          },
        ]),
      } as never);
      await regenerateOpenClawConfig();
      const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

      const resolveEffectiveToolPolicy = (await loadOpenClawDistExport(
        /^agent-tools\.policy-.*\.mjs$/,
        "resolveEffectiveToolPolicy"
      )) as (params: { config: unknown; agentId: string }) => unknown;
      const buildSteps = (await loadOpenClawDistExport(
        /^tool-policy-pipeline-.*\.mjs$/,
        "buildDefaultToolPolicyPipelineSteps"
      )) as (policy: unknown) => unknown[];
      const applyPipeline = (await loadOpenClawDistExport(
        /^tool-policy-pipeline-.*\.mjs$/,
        "applyToolPolicyPipeline"
      )) as (params: {
        tools: { name: string }[];
        toolMeta: (tool: { name: string }) => unknown;
        warn: (message: string) => void;
        steps: unknown[];
      }) => { name: string }[];
      const listCoreToolSections = (await loadOpenClawDistExport(
        /^tool-catalog-.*\.mjs$/,
        "listCoreToolSections"
      )) as () => { tools: { id: string }[] }[];

      const coreTools = listCoreToolSections().flatMap((section) => section.tools);
      const survivingCoreTools = (agentConfig: unknown) =>
        applyPipeline({
          tools: coreTools.map((tool) => ({ name: tool.id })),
          toolMeta: () => undefined,
          warn: () => {},
          steps: buildSteps(
            resolveEffectiveToolPolicy({ config: agentConfig, agentId: "memory-agent-id" })
          ),
        })
          .map((tool) => tool.name)
          .sort();

      expect(survivingCoreTools(config)).toEqual(["memory_get", "memory_search", "session_status"]);

      // Baseline against a false green: the catalog does hold the default-on
      // tools, and without Pinchy's allowlist OpenClaw hands them out.
      const withoutAllowlist = structuredClone(config);
      delete withoutAllowlist.agents.entries["memory-agent-id"].tools.allow;
      expect(survivingCoreTools(withoutAllowlist)).toEqual(
        expect.arrayContaining(["ask_user", "secrets", "skill_workshop", "exec", "sessions_list"])
      );
    }
  );

  it(
    "limits session tools to the agent's current session, as OpenClaw's own resolver reads it",
    { timeout: 30_000 },
    async () => {
      // Every Pinchy agent holds `session_status`. OpenClaw lets session tools
      // target any session on the Gateway by default ("all"), with cross-agent
      // access left on (`tools.agentToAgent`), so an agent could ask about
      // another agent's sessions, or another user's session of the same shared
      // agent. "self" keeps each session to itself.
      const resolveSessionToolsVisibility = (await loadOpenClawDistExport(
        /^session-visibility-.*\.mjs$/,
        "resolveSessionToolsVisibility"
      )) as (cfg: unknown) => string;

      await regenerateOpenClawConfig();
      const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

      expect(resolveSessionToolsVisibility(config)).toBe("self");

      // Baseline against a false green: OpenClaw's own default is "all".
      const withoutTools = structuredClone(config);
      delete withoutTools.tools;
      expect(resolveSessionToolsVisibility(withoutTools)).toBe("all");
    }
  );

  it("emits a fail-closed allowlist for agents with empty allowedTools", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "custom-agent-id",
          name: "Dev Assistant",
          model: "anthropic/claude-opus-4-7",
          templateId: "custom",
          pluginConfig: null,
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const customAgent = rosterOf(config).find((a: { id: string }) => a.id === "custom-agent-id");

    expect(customAgent.tools).toBeDefined();
    expect(customAgent.tools.allow).toBeDefined();
    expect(customAgent.tools.deny).toBeUndefined();
    // Even with no Pinchy tools granted, the agent never reaches powerful
    // built-ins — the allowlist is fail-closed against the whole built-in set.
    for (const blocked of ["exec", "read", "write", "web_fetch", "browser", "cron", "gateway"]) {
      expect(customAgent.tools.allow).not.toContain(blocked);
    }
  });

  it("should include pinchy-files plugin config for agents with safe tools", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "kb-agent-id",
          name: "HR Knowledge Base",
          model: "anthropic/claude-haiku-4-5-20251001",
          templateId: "knowledge-base",
          pluginConfig: {
            "pinchy-files": { allowed_paths: ["/data/hr-docs/", "/data/policies/"] },
          },
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-files"]).toBeDefined();
    expect(config.plugins.entries["pinchy-files"].enabled).toBe(true);
    expect(config.plugins.entries["pinchy-files"].config.agents["kb-agent-id"]).toEqual({
      allowed_paths: [
        "/data/hr-docs/",
        "/data/policies/",
        "/root/.openclaw/workspaces/kb-agent-id/uploads",
        "/root/.openclaw/workspaces/kb-agent-id/workbench",
      ],
    });
  });

  it("should include apiBaseUrl and gatewayToken in pinchy-files config so the plugin can report vision token usage", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-token-files" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "kb-agent-id",
          name: "HR Knowledge Base",
          model: "anthropic/claude-haiku-4-5-20251001",
          templateId: "knowledge-base",
          pluginConfig: { "pinchy-files": { allowed_paths: ["/data/hr-docs/"] } },
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // apiBaseUrl and gatewayToken live at the plugin-level config (alongside `agents`),
    // matching how pinchy-context and pinchy-audit expose them.
    expect(config.plugins.entries["pinchy-files"].config.apiBaseUrl).toBe("http://pinchy:7777");
    // OpenClaw 2026.4.26 does not resolve SecretRef in plugin configs — use plain string
    expect(typeof config.plugins.entries["pinchy-files"].config.gatewayToken).toBe("string");
    // Per-agent allowed_paths is still nested under .agents
    expect(config.plugins.entries["pinchy-files"].config.agents["kb-agent-id"]).toEqual({
      allowed_paths: [
        "/data/hr-docs/",
        "/root/.openclaw/workspaces/kb-agent-id/uploads",
        "/root/.openclaw/workspaces/kb-agent-id/workbench",
      ],
    });
  });

  it("emits a live-resolved visionModel into pinchy-files config (decoupled from the agent's chat model)", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-token-files" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));
    // ollama-cloud-only stack: the agent's chat model may be text-only, so the
    // vision model must come from the dedicated live-resolved pick, not the
    // agent model.
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "ollama_cloud_api_key" ? "test-key" : null
    );
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "kb-agent-id",
          name: "Invoice Reader",
          model: "ollama-cloud/glm-5.2", // text-only chat model
          templateId: "knowledge-base",
          pluginConfig: { "pinchy-files": { allowed_paths: ["/data/invoices/"] } },
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    // Setting a provider key triggers an extra (secrets/profiles) write, so
    // pick the openclaw config write by content (the one carrying `plugins`)
    // rather than assuming a call index.
    const config = mockedWriteFileSync.mock.calls
      .map((c) => {
        try {
          return JSON.parse(c[1] as string);
        } catch {
          return null;
        }
      })
      .find((c) => c && c.plugins);
    expect(config.plugins.entries["pinchy-files"].config.visionModel).toBe(
      "ollama-cloud/minimax-m3"
    );
  });

  it("injects workspace/uploads into pinchy-files.allowed_paths for every agent", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Test Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: [], // NO file tools in allowedTools — workspace inject must still happen
          pluginConfig: { "pinchy-files": { allowed_paths: ["/data/kb"] } },
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["agent-1"];

    expect(agentConfig).toBeDefined();
    expect(agentConfig.allowed_paths).toContain("/data/kb");
    expect(agentConfig.allowed_paths).toContain("/root/.openclaw/workspaces/agent-1/uploads");
  });

  it("drops a pre-lockdown allowed_paths entry outside /data from the emitted pinchy-files config (#1272)", async () => {
    // A row written before v0.9.0 confined allowed_paths to /data: a member
    // pointed their agent at the workspaces root, which would let pinchy_read
    // reach every other agent's uploads, workbench and MEMORY.md. The stored
    // row is old data; this build is new code. It must not emit the grant.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Pre-lockdown Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_read"],
          pluginConfig: {
            "pinchy-files": {
              allowed_paths: ["/data/kb", "/root/.openclaw/workspaces", "/", "/database"],
            },
          },
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["agent-1"];

    expect(agentConfig.allowed_paths).toEqual([
      "/data/kb",
      "/root/.openclaw/workspaces/agent-1/uploads",
      "/root/.openclaw/workspaces/agent-1/workbench",
    ]);
  });

  it("injects workspace/uploads even when agent has no pluginConfig", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-2",
          name: "Bare Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: [],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["agent-2"];

    expect(agentConfig).toBeDefined();
    expect(agentConfig.allowed_paths).toContain("/root/.openclaw/workspaces/agent-2/uploads");
  });

  it("injects write_paths when pinchy_write is in allowedTools", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "writer",
          name: "Writer Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_write"],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["writer"];

    // workbench/ is the agent's own drawer and its only file-write zone.
    // Memory is NOT here: it follows its own grant, so a file-writing agent
    // does not silently gain a memory.
    expect(agentConfig.write_paths).toEqual(["/root/.openclaw/workspaces/writer/workbench"]);
  });

  it("never puts the user's uploads directory in write_paths", async () => {
    // uploads/ is the USER's zone — it holds what they attached in chat. The
    // rest of the codebase already treats it that way: pinchy_generate_file
    // deliberately targets workbench only, and pinchy-email writes attachments
    // with flag "wx" under the comment "uploads/ is also the user's".
    // pinchy_write with overwrite:true was the one path in the system that
    // could replace a file the user uploaded.
    const grants: Record<string, string[]> = {
      w: ["pinchy_write"],
      m: ["pinchy_memory"],
      b: ["pinchy_write", "pinchy_memory"],
    };
    mockedDb.select.mockReturnValue({
      from: mockFrom(
        Object.entries(grants).map(([id, allowedTools]) => ({
          id,
          name: `Agent ${id}`,
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools,
          pluginConfig: null,
        }))
      ),
    } as never);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    for (const id of Object.keys(grants)) {
      const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.[id];
      expect(agentConfig.write_paths ?? []).not.toContain(
        `/root/.openclaw/workspaces/${id}/uploads`
      );
      // Still READABLE — the agent must see what the user attached.
      expect(agentConfig.allowed_paths).toContain(`/root/.openclaw/workspaces/${id}/uploads`);
    }
  });

  it("injects workspace/workbench into allowed_paths so pinchy_read can see agent-written files", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "writer",
          name: "Writer Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_write", "pinchy_read"],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["writer"];

    // Subset invariant in validate.ts requires write_paths ⊆ allowed_paths.
    expect(agentConfig.allowed_paths).toContain("/root/.openclaw/workspaces/writer/uploads");
    expect(agentConfig.allowed_paths).toContain("/root/.openclaw/workspaces/writer/workbench");
  });

  it("does not inject write_paths when pinchy_write is not in allowedTools", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "reader",
          name: "Reader Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: [],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["reader"];

    expect(agentConfig).toBeDefined();
    // The KEY must be absent, not an empty array: pinchy-files registers
    // pinchy_write off write_paths being present and non-empty, so an empty
    // array would be a behaviour change dressed as a no-op.
    expect(agentConfig.write_paths).toBeUndefined();
    // An agent with neither grant gets no memory paths at all.
    expect(agentConfig.allowed_paths).not.toContain("/root/.openclaw/workspaces/reader/MEMORY.md");
    expect(agentConfig.allowed_paths).not.toContain("/root/.openclaw/workspaces/reader/memory");
  });

  it("grants MEMORY.md + memory/ as writable memory when pinchy_memory is present", async () => {
    // Memory used to ride on pinchy_write, which made an agent's recall a side
    // effect of a checkbox about files — and since no template granted
    // pinchy_write, template-created agents had no memory at all (#755).
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "writer",
          name: "Writer Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_memory"],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["writer"];

    const memoryFile = "/root/.openclaw/workspaces/writer/MEMORY.md";
    const memoryDir = "/root/.openclaw/workspaces/writer/memory";

    // Writable.
    expect(agentConfig.write_paths).toContain(memoryFile);
    expect(agentConfig.write_paths).toContain(memoryDir);
    // And in allowed_paths to satisfy the subset invariant (write ⊆ allowed).
    expect(agentConfig.allowed_paths).toContain(memoryFile);
    expect(agentConfig.allowed_paths).toContain(memoryDir);

    // Crucial security property: MEMORY.md is granted as a FILE, so the sibling
    // instruction files are NOT writable — the agent can rewrite its memory but
    // never its identity/instructions (validate.ts trailing-slash boundary).
    expect(agentConfig.write_paths).not.toContain("/root/.openclaw/workspaces/writer/SOUL.md");
    expect(agentConfig.write_paths).not.toContain("/root/.openclaw/workspaces/writer/AGENTS.md");
    expect(agentConfig.write_paths).not.toContain("/root/.openclaw/workspaces/writer/IDENTITY.md");
    expect(agentConfig.write_paths).not.toContain("/root/.openclaw/workspaces/writer/USER.md");
  });

  it("tells pinchy-files which agents hold memory, so its hook can give them the memory block", async () => {
    // pinchy-files puts the `## Memory` block into every turn of a memory
    // agent from a before_prompt_build hook (pinchy-files/memory-prompt.ts) — the one place
    // that reaches web chat, Telegram, inbox runs and scheduled runs alike. The
    // flag is how the hook knows; write_paths cannot stand in for it, because
    // a file-writing agent has write_paths and no memory (#755).
    const grants: Record<string, string[]> = {
      none: [],
      w: ["pinchy_write"],
      m: ["pinchy_memory"],
      b: ["pinchy_write", "pinchy_memory"],
    };
    mockedDb.select.mockReturnValue({
      from: mockFrom(
        Object.entries(grants).map(([id, allowedTools]) => ({
          id,
          name: `Agent ${id}`,
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools,
          pluginConfig: null,
        }))
      ),
    } as never);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const agents = config.plugins.entries["pinchy-files"].config.agents;
    expect(agents.m.memory).toBe(true);
    expect(agents.b.memory).toBe(true);
    // Absent, not false: an agent without memory has nothing to say about it.
    expect(agents.none).not.toHaveProperty("memory");
    expect(agents.w).not.toHaveProperty("memory");
  });

  it("gives a memory-only agent a write path to its memory and nothing else", async () => {
    // This is what makes memory a permission rather than a second write tool:
    // pinchy-files registers pinchy_write off the PRESENCE of write_paths, so a
    // memory-only agent gets a write tool whose entire reach is its own memory.
    // The tool's description enumerates its paths, so the agent sees the truth.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "rememberer",
          name: "Memory Only",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_memory"],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["rememberer"];

    expect(agentConfig.write_paths).toEqual([
      "/root/.openclaw/workspaces/rememberer/MEMORY.md",
      "/root/.openclaw/workspaces/rememberer/memory",
    ]);
    expect(agentConfig.write_paths).not.toContain(
      "/root/.openclaw/workspaces/rememberer/workbench"
    );
    expect(agentConfig.write_paths).not.toContain("/root/.openclaw/workspaces/rememberer/uploads");
  });

  it("does not grant memory paths to a write-only agent", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "writer",
          name: "Writer Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_write"],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["writer"];

    for (const list of [agentConfig.write_paths, agentConfig.allowed_paths]) {
      expect(list).not.toContain("/root/.openclaw/workspaces/writer/MEMORY.md");
      expect(list).not.toContain("/root/.openclaw/workspaces/writer/memory");
    }
  });

  it("grants both zones to an agent holding both grants", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "both",
          name: "Both Grants",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_write", "pinchy_memory"],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["both"];

    expect(agentConfig.write_paths).toEqual([
      "/root/.openclaw/workspaces/both/workbench",
      "/root/.openclaw/workspaces/both/MEMORY.md",
      "/root/.openclaw/workspaces/both/memory",
    ]);
  });

  it("never lists the workspace root in allowed_paths or write_paths (hard-deny invariant)", async () => {
    // Regression guard: the workspace root holds Pinchy-managed system files
    // (SOUL.md, AGENTS.md, IDENTITY.md, USER.md). Granting the bare root would
    // let the agent overwrite its own identity. Memory is granted file-granular
    // (MEMORY.md) and dir-granular (memory/) — never the root — so the agent can
    // write its memory but not its instructions. Only uploads/, workbench/,
    // MEMORY.md and memory/ may appear. See #418 acceptance criteria.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "rooted",
          name: "Rooted Agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_write", "pinchy_read"],
          pluginConfig: {
            "pinchy-files": {
              // Even an admin trying to inject the workspace root via admin
              // pluginConfig.allowed_paths is rendered moot by the subset
              // invariant — but the runtime build should also keep things
              // tidy by not echoing the root itself.
              allowed_paths: ["/data/kb/"],
            },
          },
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const agentConfig = config.plugins.entries["pinchy-files"]?.config?.agents?.["rooted"];

    const workspaceRoot = "/root/.openclaw/workspaces/rooted";
    // Neither the bare root nor the root-with-slash may be in either list.
    expect(agentConfig.allowed_paths).not.toContain(workspaceRoot);
    expect(agentConfig.allowed_paths).not.toContain(`${workspaceRoot}/`);
    expect(agentConfig.write_paths).not.toContain(workspaceRoot);
    expect(agentConfig.write_paths).not.toContain(`${workspaceRoot}/`);
  });

  it("should not keep stale env vars from previous config", async () => {
    const existingConfig = {
      gateway: {
        mode: "local",
        bind: "lan",
        auth: { token: "existing-token" },
      },
      env: {
        ANTHROPIC_API_KEY: "old-key",
        OPENAI_API_KEY: "stale-key-should-be-removed",
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    // Only Anthropic is configured now
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-new";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // Provider keys now use SecretRef in models.providers.* — no env block
    expect(config?.models?.providers?.anthropic?.apiKey).toMatchObject({
      source: "file",
      provider: "pinchy",
    });
    expect(config.env).toBeUndefined();
    // gateway.auth.token comes from getOrCreateGatewayToken() (DB)
    expect(config.gateway.auth.token).toBe("test-gateway-token");
  });

  it("should include pinchy-context plugin config for agents with context tools", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-token-123" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "smithers-1",
          name: "Smithers",
          model: "anthropic/claude-sonnet-4-6",
          pluginConfig: null,
          allowedTools: ["pinchy_save_user_context"],
          ownerId: "user-1",
          isPersonal: true,
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-context"]).toBeDefined();
    expect(config.plugins.entries["pinchy-context"].enabled).toBe(true);
    expect(config.plugins.entries["pinchy-context"].config.apiBaseUrl).toBe("http://pinchy:7777");
    // OpenClaw 2026.4.26 does not resolve SecretRef in plugin configs — use plain string
    expect(typeof config.plugins.entries["pinchy-context"].config.gatewayToken).toBe("string");
    expect(config.plugins.entries["pinchy-context"].config.agents["smithers-1"]).toEqual({
      tools: ["save_user_context"],
      userId: "user-1",
    });
  });

  it("should include pinchy-audit plugin config", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-token-123" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-audit"]).toBeDefined();
    expect(config.plugins.entries["pinchy-audit"].enabled).toBe(true);
    // OpenClaw 2026.4.26 does not resolve SecretRef in plugin configs — use plain string
    expect(config.plugins.entries["pinchy-audit"].config.apiBaseUrl).toBe("http://pinchy:7777");
    expect(typeof config.plugins.entries["pinchy-audit"].config.gatewayToken).toBe("string");
  });

  it("grants conversation access to the plugins whose hooks need it, without which OpenClaw drops them", async () => {
    // before_agent_run (pinchy-audit's budget gate) and before_prompt_build
    // (pinchy-files' memory block) are conversation hooks: OpenClaw silently
    // skips them for a non-bundled plugin (one warn diagnostic, no error)
    // unless the entry opts in. Without it the blocking budgets stop nothing
    // outside the browser and no memory agent gets its memory instructions.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({ gateway: { mode: "local", bind: "lan", auth: { token: "gw-token-123" } } })
    );
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "m",
          name: "Memory agent",
          model: "anthropic/claude-opus-4-7",
          createdAt: new Date(),
          allowedTools: ["pinchy_memory"],
          pluginConfig: null,
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.plugins.entries["pinchy-audit"].hooks).toEqual({ allowConversationAccess: true });
    expect(config.plugins.entries["pinchy-files"].hooks).toEqual({ allowConversationAccess: true });
    // Only the plugins that need it: the grant hands over prompts and history.
    for (const [id, entry] of Object.entries(config.plugins.entries)) {
      const hooks = (entry as { hooks?: unknown }).hooks;
      if (CONVERSATION_HOOK_PLUGINS.includes(id)) {
        expect(hooks, id).toEqual({ allowConversationAccess: true });
      } else {
        expect(hooks, id).toBeUndefined();
      }
    }
  });

  it("should use PORT env var in plugin apiBaseUrl when set", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-token-123" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    // Simulate custom port
    const originalPort = process.env.PORT;
    process.env.PORT = "7778";

    try {
      mockedDb.select.mockReturnValue({
        from: mockFrom([
          {
            id: "smithers-1",
            name: "Smithers",
            model: "anthropic/claude-sonnet-4-6",
            pluginConfig: null,
            allowedTools: ["pinchy_save_user_context"],
            ownerId: "user-1",
            isPersonal: true,
            createdAt: new Date(),
          },
        ]),
      } as never);

      await regenerateOpenClawConfig();

      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);

      expect(config.plugins.entries["pinchy-audit"].config.apiBaseUrl).toBe("http://pinchy:7778");
      expect(config.plugins.entries["pinchy-context"].config.apiBaseUrl).toBe("http://pinchy:7778");
    } finally {
      if (originalPort === undefined) {
        delete process.env.PORT;
      } else {
        process.env.PORT = originalPort;
      }
    }
  });

  it("should include both pinchy-files and pinchy-context when agents use both", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "smithers-1",
          name: "Smithers",
          model: "anthropic/claude-sonnet-4-6",
          pluginConfig: null,
          allowedTools: ["pinchy_save_user_context"],
          ownerId: "user-1",
          isPersonal: true,
          createdAt: new Date(),
        },
        {
          id: "kb-agent",
          name: "KB Agent",
          model: "anthropic/claude-sonnet-4-6",
          pluginConfig: { "pinchy-files": { allowed_paths: ["/data/docs/"] } },
          allowedTools: [],
          ownerId: null,
          isPersonal: false,
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-files"]).toBeDefined();
    expect(config.plugins.entries["pinchy-context"]).toBeDefined();
  });

  it("should include both save tools for admin Smithers", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "admin-smithers",
          name: "Smithers",
          model: "anthropic/claude-sonnet-4-6",
          pluginConfig: null,
          allowedTools: ["pinchy_save_user_context", "pinchy_save_org_context"],
          ownerId: "admin-1",
          isPersonal: true,
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-context"].config.agents["admin-smithers"]).toEqual({
      tools: ["save_user_context", "save_org_context"],
      userId: "admin-1",
    });
  });

  it("should include ollama-cloud provider config when ollama_cloud_api_key is set", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models).toBeDefined();
    expect(config.models.providers["ollama-cloud"]).toBeDefined();
    expect(config.models.providers["ollama-cloud"].baseUrl).toBe("https://ollama.com/v1");
    expect(config.models.providers["ollama-cloud"].apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/ollama-cloud/apiKey",
    });
    expect(config.models.providers["ollama-cloud"].api).toBe("openai-completions");
    expect(Array.isArray(config.models.providers["ollama-cloud"].models)).toBe(true);
    expect(config.models.providers["ollama-cloud"].models.length).toBeGreaterThan(0);
  });

  it("writes every tool-capable Ollama Cloud model into the config", async () => {
    // OpenClaw reads this list to know which cloud models exist and how to
    // prune their context. A mismatch between what Pinchy's UI lets the
    // admin pick and what OpenClaw knows about means the agent would run
    // with default context hints (or refuse the model entirely). Keep the
    // lists locked.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const modelIds = (config.models.providers["ollama-cloud"].models as Array<{ id: string }>).map(
      (m) => m.id
    );

    expect(modelIds.sort()).toEqual(
      [
        "gemma4:31b",
        "glm-5.2",
        "gpt-oss:120b",
        "gpt-oss:20b",
        "kimi-k2.6",
        "kimi-k2.7-code",
        "minimax-m3",
        "nemotron-3-super",
        "nemotron-3-ultra",
      ].sort()
    );
  });

  it("writes the correct context window for each Ollama Cloud model", async () => {
    // Context windows are taken from each model's ollama.com/library/<name>
    // page. Pinchy must not exceed the real limit (Ollama would reject the
    // request) and shouldn't under-report either (unnecessary compaction).
    // Ollama's "NK" convention is N * 1024, which we preserve here.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const models = config.models.providers["ollama-cloud"].models as Array<{
      id: string;
      contextWindow: number;
    }>;
    const ctx = Object.fromEntries(models.map((m) => [m.id, m.contextWindow]));

    // 32K — smallest in the list, was previously over-reported as 128K
    // 128K
    expect(ctx["gpt-oss:20b"]).toBe(131072);
    expect(ctx["gpt-oss:120b"]).toBe(131072);
    // 160K
    // 976K (GLM-5.2 — "NK" = N×1024 → 999424)
    expect(ctx["glm-5.2"]).toBe(999424);
    // 256K — the most common class
    expect(ctx["gemma4:31b"]).toBe(262144);
    expect(ctx["kimi-k2.6"]).toBe(262144);
    expect(ctx["kimi-k2.7-code"]).toBe(262144);
    expect(ctx["nemotron-3-super"]).toBe(262144);
    expect(ctx["nemotron-3-ultra"]).toBe(262144);
    // 384K
    // 512K — minimax-m3's guaranteed minimum (library page: "up to 1M")
    expect(ctx["minimax-m3"]).toBe(524288);
  });

  it("emits an effective contextTokens for every model — the global compaction ceiling, or a lower per-model knee", async () => {
    // 2026-07-24 Piper incident: glm-5.2 (999,424 window, no per-model cap) ran a
    // session to ~633K tokens with compactionCount:0, because OpenClaw's
    // shouldCompact() budgets against (contextTokens ?? contextWindow) − 16384 and
    // that threshold never fires for an uncapped 1M-window model. The per-model
    // deepseek-v4-pro cap (2026-07-16) did not generalize. Pinchy now emits a
    // contextTokens on EVERY model = min(per-model cap ?? window, 262,144), so
    // native compaction fires below the incident's 633K regardless of the model's
    // advertised window. contextWindow stays the honest native size.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = mockedWriteFileSync.mock.calls[0][1] as string;
    const config = JSON.parse(written);
    const models = config.models.providers["ollama-cloud"].models as Array<{
      id: string;
      contextWindow: number;
      contextTokens?: number;
    }>;
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));

    // Large-window models with no researched knee are pulled down to the 256K
    // operational ceiling so compaction fires (before: never). Window stays honest.
    expect(byId["glm-5.2"].contextWindow).toBe(999424);
    expect(byId["glm-5.2"].contextTokens).toBe(262144);
    expect(byId["minimax-m3"].contextTokens).toBe(262144);

    // The only per-model knees (deepseek-v4-pro/flash, 131072) left the catalog
    // when Ollama stopped serving them (2026-11-16); the lower-knee-wins path of
    // the clamp is pinned in openclaw-config-effective-context.test.ts.

    // Models already at/below the ceiling are unchanged: contextTokens == window,
    // so their compaction behavior is identical to before (kimi compacts fine).
    expect(byId["kimi-k2.6"].contextTokens).toBe(262144);
    expect(byId["gemma4:31b"].contextTokens).toBe(262144);

    // No model may ever carry a contextTokens above its native window.
    for (const m of models) {
      expect(m.contextTokens).toBeLessThanOrEqual(m.contextWindow);
      expect(m.contextTokens).toBeLessThanOrEqual(262144);
    }
  });

  it("carries a catalog entry's per-model contextTokens knee into the written config", async () => {
    // No catalog entry sets contextTokens since the DeepSeek-V4 pair left
    // (2026-11-16), so nothing else would notice build.ts dropping the field.
    // A knee below the ceiling must win over the 256K clamp.
    const glm = TOOL_CAPABLE_OLLAMA_CLOUD_MODELS.find((m) => m.id === "glm-5.2");
    expect(glm).toBeDefined();
    const original = Reflect.getOwnPropertyDescriptor(glm!, "contextTokens");
    Reflect.set(glm!, "contextTokens", 131072);
    try {
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "ollama_cloud_api_key") return "sk-ollama-test";
        return null;
      });

      await regenerateOpenClawConfig();

      const written = mockedWriteFileSync.mock.calls[0][1] as string;
      const models = JSON.parse(written).models.providers["ollama-cloud"].models as Array<{
        id: string;
        contextTokens?: number;
      }>;
      expect(models.find((m) => m.id === "glm-5.2")?.contextTokens).toBe(131072);
    } finally {
      if (original) Reflect.defineProperty(glm!, "contextTokens", original);
      else Reflect.deleteProperty(glm!, "contextTokens");
    }
  });

  it("applies the compaction ceiling to EVERY provider, not just ollama-cloud", async () => {
    // The ceiling is enforced at a single choke point over the whole emitted
    // models.providers tree, because capping one provider at a time is the same
    // whack-a-mole that let the 2026-07-24 glm-5.2 incident happen after
    // deepseek-v4-pro had already been capped. Built-in Gemini carries a
    // 1,048,576 window — identical in shape to the incident model — so an
    // uncapped built-in provider would reproduce the bug on a different route:
    // shouldCompact() would only fire past 1,032,192, i.e. never.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "google_api_key") return "AIza-test-key";
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "openai_api_key") return "sk-openai-test";
      if (key === "ollama_cloud_api_key") return "sk-ollama-test";
      if (key === "default_provider") return "google";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const providers = config.models.providers as Record<
      string,
      { models?: Array<{ id: string; contextWindow: number; contextTokens?: number }> }
    >;

    // The 1M-window built-in models are the ones that actually change.
    const google = Object.fromEntries((providers.google?.models ?? []).map((m) => [m.id, m]));
    expect(google["gemini-2.5-pro"].contextWindow).toBe(1048576);
    expect(google["gemini-2.5-pro"].contextTokens).toBe(262144);
    expect(google["gemini-2.5-flash"].contextTokens).toBe(262144);

    // Models already under the ceiling keep an honest, unchanged budget —
    // Haiku 4.5's 200K window is the one built-in Anthropic model still below it.
    const anthropic = Object.fromEntries((providers.anthropic?.models ?? []).map((m) => [m.id, m]));
    expect(anthropic["claude-haiku-4-5-20251001"].contextTokens).toBe(200000);
    expect(anthropic["claude-sonnet-5"].contextTokens).toBe(262144);

    // The invariant that matters, across the ENTIRE emitted tree: no model
    // anywhere may budget compaction above the ceiling or above its own window.
    let checked = 0;
    for (const provider of Object.values(providers)) {
      for (const m of provider.models ?? []) {
        expect(m.contextTokens).toBeDefined();
        expect(m.contextTokens).toBeLessThanOrEqual(262144);
        expect(m.contextTokens).toBeLessThanOrEqual(m.contextWindow);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("also caps locally discovered Ollama models, whose window comes from /api/show", async () => {
    // The one emission path with no curated catalog behind it: `contextLength`
    // is whatever the local server reports, so a self-hosted model advertising a
    // 1M window would reproduce the incident on a route nobody reviews. The
    // ceiling lands here through the same choke point as every other provider —
    // and the small model is the control: it must keep its honest 8K budget, not
    // be raised to the ceiling.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/huge-window:70b",
        name: "huge-window:70b (70B)",
        parameterSize: "70B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
        contextLength: 1_048_576,
      },
      {
        id: "ollama/llama3:8b",
        name: "llama3:8b (8B)",
        parameterSize: "8B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
        contextLength: 8_192,
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const models = config.models.providers["ollama"].models;

    expect(models[0].contextWindow).toBe(1_048_576);
    expect(models[0].contextTokens).toBe(262_144);
    expect(models[1].contextTokens).toBe(8_192);
  });

  it("no longer emits agents.defaults.contextTokens, which OpenClaw 2026.8 retired", async () => {
    // Until OpenClaw 2026.7 this was layer two of the ceiling: a min() over
    // every model OpenClaw resolved, including ones from its own catalog that
    // Pinchy never emits. OpenClaw 2026.8 removed the key (and the per-agent
    // one); its loader rejects both, and the only place left for a budget is
    // the per-model `contextTokens` the clamp above emits for every model in
    // Pinchy's tree. An earlier Pinchy's value on disk has to go too.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({ agents: { defaults: { contextTokens: 262144 } } })
    );

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.agents.defaults.contextTokens).toBeUndefined();
  });

  it("writes reasoning, input (vision), and cost fields for every Ollama Cloud model", async () => {
    // OpenClaw's ModelDefinitionConfig requires `reasoning`, `input`, and
    // `cost` alongside contextWindow/maxTokens/compat. Without these the
    // runtime falls back to silent defaults — vision-capable models get
    // treated as text-only, reasoning models can't advertise thinking, and
    // estimatedCostUsd stays 0 for every session. Verified per model on
    // ollama.com/library/<name>.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const models = config.models.providers["ollama-cloud"].models as Array<{
      id: string;
      reasoning?: boolean;
      input?: string[];
      cost?: { input: number; output: number; cacheRead: number; cacheWrite: number };
    }>;
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));

    // Vision-capable cloud models, per live `/v1/chat/completions` probes.
    // devstral-small-2:24b is explicitly excluded — its library page claims
    // "Text, Image" but the runtime API rejects images with HTTP 400 (#416).
    //
    // The bar used to be "accepts an image_url payload with HTTP 200" (the #416
    // smoke test). It is not any more, and the difference is the whole reason
    // this list moved on 2026-07-30: qwen3.5:397b answered 200 for a month while
    // inventing what it saw. A model earns a place here by REPORTING the number
    // rendered in the probe fixture — see scripts/lib/ollama-cloud-vision-probe.mjs.
    const visionModels = [
      "gemma4:31b",
      "kimi-k2.6",
      // Promoted on 2026-07-30 after reading a 512x512 fixture correctly in 6/6
      // trials (it HTTP 500'd on every image before). qwen3.5:397b was promoted
      // the same day and has since left the catalog (2026-11-16). See
      // ollama-cloud-models.ts for the dated evidence.
      "kimi-k2.7-code",
      "minimax-m3",
    ];
    for (const id of visionModels) {
      // eslint-disable-next-line security/detect-object-injection
      expect(byId[id].input).toEqual(["text", "image"]);
    }
    // Spot-check that text-only models stay text-only (gemma4 was the
    // specific counter-example the user flagged during review). devstral-
    // small-2:24b joined this list after the #416 smoke test demoted it.
    // 2026-06 additions: both are text-only lines (no image input tag, and
    // vision is never assumed without an empirical probe).
    expect(byId["nemotron-3-ultra"].input).toEqual(["text"]);
    // glm-5.2: library lists Text-only; live API returns HTTP 400 "does not
    // support image input" (2026-06-17). Text-only like the rest of the GLM line.
    expect(byId["glm-5.2"].input).toEqual(["text"]);

    // Reasoning-capable cloud models per ollama.com/search?c=thinking&c=cloud
    const reasoningModels = [
      "gemma4:31b",
      "glm-5.2",
      "gpt-oss:20b",
      "gpt-oss:120b",
      "kimi-k2.6",
      "kimi-k2.7-code",
      "minimax-m3",
      "nemotron-3-super",
      "nemotron-3-ultra",
    ];
    for (const id of reasoningModels) {
      // eslint-disable-next-line security/detect-object-injection
      expect(byId[id].reasoning).toBe(true);
    }
    // The last non-reasoning model (mistral-large-3:675b) left the catalog on
    // 2026-11-16, so every curated model is reasoning-capable and this list is
    // exhaustive.
    expect(models).toHaveLength(reasoningModels.length);

    // Ollama Cloud uses subscription pricing, not per-token billing (see
    // ollama.com/pricing). Setting cost to zero is the honest value — a
    // fabricated per-token rate would make the Usage dashboard lie about
    // spend for users on the Free / Pro / Max plans.
    for (const model of models) {
      expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    }
  });

  it("opts every Ollama Cloud model into streaming usage reporting", async () => {
    // Ollama Cloud's /v1/chat/completions only emits a final `usage` chunk
    // when the request carries `stream_options: { include_usage: true }`.
    // OpenClaw adds that flag only when the model config opts in via
    // `compat.supportsUsageInStreaming: true` — its own auto-detection
    // treats configured non-OpenAI endpoints as "not supported" by default.
    // Without this opt-in, sessions have no inputTokens/outputTokens, the
    // poller records nothing, and Usage & Costs stays empty.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const models = config.models.providers["ollama-cloud"].models as Array<{
      id: string;
      compat?: { supportsUsageInStreaming?: boolean };
    }>;

    for (const model of models) {
      expect(model.compat?.supportsUsageInStreaming).toBe(true);
    }
  });

  it("emits no chat provider when neither ollama provider is configured", async () => {
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // Only the embedding server, which every install carries (see "points the
    // `local` embeddings at the llama-server the image ships").
    expect(Object.keys(config.models.providers)).toEqual(["llama-cpp"]);
  });

  it("should include local ollama provider config when ollama_local_url is set", async () => {
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b (7B)",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
      {
        id: "ollama/llama3.2-vision:11b",
        name: "llama3.2-vision:11b (11B)",
        parameterSize: "11B",
        compatible: true,
        capabilities: { tools: true, vision: true, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models.providers["ollama"]).toBeDefined();
    expect(config.models.providers["ollama"].api).toBe("openai-completions");
    expect(config.models.providers["ollama"].models).toHaveLength(2);
    expect(config.models.providers["ollama"].models[0]).toMatchObject({
      id: "qwen2.5:7b",
      // The bare id is used for both `id` and `name`. Switching `name` to
      // Pinchy's display label (m.name = "qwen2.5:7b (7B)") tripped a runtime
      // drift in OpenClaw 2026.4.27 — see build.ts comment for context.
      name: "qwen2.5:7b",
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    expect(config.models.providers["ollama"].models[1]).toMatchObject({
      id: "llama3.2-vision:11b",
      name: "llama3.2-vision:11b",
      input: ["text", "image"],
    });
    // contextWindow + maxTokens present and numeric
    expect(typeof config.models.providers["ollama"].models[0].contextWindow).toBe("number");
    expect(typeof config.models.providers["ollama"].models[0].maxTokens).toBe("number");
  });

  it("uses real contextLength from /api/show when present, with maxTokens capped to it", async () => {
    // qwen2.5:7b reports a 32k context, llama3:8b reports 8k. The emitted
    // OpenClaw config should reflect those real values, not a hardcoded
    // default — otherwise every model claims the same window in OpenClaw's UI
    // and small-context models hit ceiling errors below their advertised limit.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b (7B)",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
        contextLength: 32_768,
      },
      {
        id: "ollama/llama3:8b",
        name: "llama3:8b (8B)",
        parameterSize: "8B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
        contextLength: 8_192,
      },
      {
        id: "ollama/qwen3.5:9b",
        name: "qwen3.5:9b (9B)",
        parameterSize: "9B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
        contextLength: 262_144,
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    const models = config.models.providers["ollama"].models;
    // Real values flow through.
    expect(models[0].contextWindow).toBe(32_768);
    expect(models[1].contextWindow).toBe(8_192);
    expect(models[2].contextWindow).toBe(262_144);
    // maxTokens is capped to min(8192, contextLength) so output never exceeds context.
    expect(models[0].maxTokens).toBe(8_192);
    expect(models[1].maxTokens).toBe(8_192);
    expect(models[2].maxTokens).toBe(8_192);
  });

  it("falls back to default contextWindow when contextLength is missing (older Ollama versions)", async () => {
    // /api/show didn't always include model_info — older Ollama versions
    // omit it. Ensure we still emit a sane default so chat doesn't break.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b (7B)",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
        // contextLength intentionally absent
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    const models = config.models.providers["ollama"].models;
    expect(typeof models[0].contextWindow).toBe("number");
    expect(models[0].contextWindow).toBeGreaterThan(0);
    expect(typeof models[0].maxTokens).toBe("number");
    expect(models[0].maxTokens).toBeGreaterThan(0);
  });

  it("should include both ollama providers when both are configured", async () => {
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-cloud";
      if (key === "ollama_local_url") return "http://localhost:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models.providers["ollama-cloud"]).toBeDefined();
    expect(config.models.providers["ollama"]).toBeDefined();
  });

  it("should strip trailing slash from ollama local URL", async () => {
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434/";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models.providers["ollama"].baseUrl).toBe("http://ollama.local:11434/v1");
  });

  it("rewrites host.docker.internal to ollama.local in baseUrl (OpenClaw isLocalBaseUrl allowlist)", async () => {
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models.providers["ollama"].baseUrl).toBe("http://ollama.local:11434/v1");
  });

  it("rewrites all known container-host aliases to ollama.local", async () => {
    // The host is exposed under several aliases depending on the runtime:
    // gateway.docker.internal, docker.for.mac.* / docker.for.win.* (legacy
    // Docker Desktop), and docker.orb.internal / host.orb.internal (OrbStack).
    // All are normalized to ollama.local regardless of whether OpenClaw's
    // isLocalBaseUrl happens to accept a given alias today — that's the
    // deliberate decoupling from OpenClaw's host-alias allowlist churn.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);

    const aliases = [
      "http://gateway.docker.internal:11434",
      "http://docker.for.mac.host.internal:11434",
      "http://docker.for.win.host.internal:11434",
      "http://docker.orb.internal:11434",
      "http://host.orb.internal:11434",
    ];

    for (const url of aliases) {
      mockedWriteFileSync.mockClear();
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "ollama_local_url") return url;
        return null;
      });

      await regenerateOpenClawConfig();

      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config.models.providers["ollama"].baseUrl).toBe("http://ollama.local:11434/v1");
    }
  });

  it("passes through private IPv4 baseUrl unchanged (already in isLocalBaseUrl allowlist)", async () => {
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://192.168.1.50:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models.providers["ollama"].baseUrl).toBe("http://192.168.1.50:11434/v1");
  });

  it("passes through localhost / 127.0.0.1 / *.local hostnames unchanged (already on allowlist)", async () => {
    // These all pass OpenClaw's isLocalBaseUrl predicate. Rewriting to
    // ollama.local would be wrong because the user explicitly chose a
    // different host (e.g. mDNS name pointing at a LAN machine). We must
    // preserve their intent.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);

    const cases = [
      { input: "http://localhost:11434", expected: "http://localhost:11434/v1" },
      { input: "http://127.0.0.1:11434", expected: "http://127.0.0.1:11434/v1" },
      { input: "http://gpu-box.local:11434", expected: "http://gpu-box.local:11434/v1" },
    ];

    for (const { input, expected } of cases) {
      mockedWriteFileSync.mockClear();
      mockedGetSetting.mockImplementation(async (key: string) => {
        if (key === "ollama_local_url") return input;
        return null;
      });

      await regenerateOpenClawConfig();

      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config.models.providers["ollama"].baseUrl).toBe(expected);
    }
  });

  it("is idempotent when user-supplied URL already includes /v1 suffix", async () => {
    // pi-ai's openai-completions provider appends /chat/completions, so the
    // baseUrl must end in /v1 exactly once. If the user already typed /v1
    // (or we re-run regen on an already-rewritten value), we must not
    // double-suffix to /v1/v1.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434/v1";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models.providers["ollama"].baseUrl).toBe("http://ollama.local:11434/v1");
  });

  it("docs option B (Ollama as a sibling Docker service) URL pattern emits a baseUrl OpenClaw accepts (#280 follow-up)", async () => {
    // Mirrors docs/src/content/docs/guides/ollama-setup.mdx options B+C:
    // user adds `ollama.docker.local` as a Docker network alias on their
    // ollama service and sets the URL to `http://ollama.docker.local:11434`.
    // The chosen hostname must:
    //   1. End in `.local` so OpenClaw's isLocalBaseUrl predicate accepts it
    //      (model-auth-CsyLGY9m.js:115 — host.endsWith(".local")).
    //   2. NOT be `ollama.local`. That hostname is mapped to host-gateway in
    //      docker-compose.yml's openclaw `extra_hosts` (for option A), and
    //      `/etc/hosts` wins over Docker DNS aliases on every Linux libc
    //      resolver — so `ollama.local` from inside openclaw resolves to
    //      the host gateway, never to a sibling container.
    // build.ts leaves the URL untouched (it isn't in DOCKER_HOST_ALIASES) and
    // only appends `/v1`. If this assertion ever drifts from the docs, fix
    // the docs or the rewrite — don't weaken the test.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen3.5:9b",
        name: "qwen3.5:9b",
        parameterSize: "9B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://ollama.docker.local:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const baseUrl = config.models.providers["ollama"].baseUrl;

    expect(baseUrl).toBe("http://ollama.docker.local:11434/v1");
    // Asserts the round-trip property the docs rely on: the URL we tell
    // option-B users to set still passes OpenClaw's local-provider gate.
    expect(mirrorOpenClawIsLocalBaseUrl(baseUrl)).toBe(true);
  });

  it("bare service hostname (e.g. http://ollama:11434) is left untouched and would fail OpenClaw allowlist (#280 docs guard)", async () => {
    // Pre-#280 docs told option-B users to set `http://ollama:11434`. The
    // emitted baseUrl uses the raw service name, which fails OpenClaw's
    // allowlist (no `.local`, not RFC-1918, not loopback) — chats fail with
    // "No API key found for provider 'ollama'" at runtime.
    //
    // build.ts intentionally rewrites only known Docker host aliases
    // (DOCKER_HOST_ALIASES); rewriting bare hostnames would silently
    // misroute legitimate non-local URLs (e.g. http://my-server:11434
    // pointing at a real LAN box). The docs migration to ollama.docker.local
    // is the fix; this test pins the no-rewrite behavior so a future
    // "smarter" rewrite doesn't regress unrelated setups.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen3.5:9b",
        name: "qwen3.5:9b",
        parameterSize: "9B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://ollama:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const baseUrl = config.models.providers["ollama"].baseUrl;

    expect(baseUrl).toBe("http://ollama:11434/v1");
    // Documents the runtime failure mode bare hostnames would hit: this is
    // why ollama-setup.mdx tells users to alias the service as
    // `ollama.docker.local` (or any `*.local` hostname) instead.
    expect(mirrorOpenClawIsLocalBaseUrl(baseUrl)).toBe(false);
  });

  it("should not add env block for ollama-local provider (URL-based, no API key)", async () => {
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/qwen2.5:7b",
        name: "qwen2.5:7b",
        parameterSize: "7B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // ollama-local is URL-based — no env block and no models.providers.anthropic
    expect(config.env).toBeUndefined();
    expect(config?.models?.providers?.anthropic).toBeUndefined();
  });

  it("sets allowPrivateNetwork: true on the ollama-local provider so the OC SSRF guard accepts host.docker.internal / .local / RFC 1918", async () => {
    // OC 2026.5.x ships an SSRF filter that default-denies fetches to RFC
    // 1918 / loopback / .local addresses. The Email/Odoo/Web/Telegram E2E
    // suites — and any real self-hosted Ollama deployment — point the
    // provider at `http://ollama.local:11435` (or host.docker.internal,
    // or 192.168.x.x). Without explicit opt-in, OC blocks every model
    // fetch with `SsrFBlockedError: Blocked hostname or private/internal/
    // special-use IP address`, the run aborts with
    // "LLM request failed: network connection error", and no audit entry
    // is ever written. This assertion locks in the opt-in.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([
      {
        id: "ollama/llama3.2",
        name: "llama3.2",
        parameterSize: "3B",
        compatible: true,
        capabilities: { tools: true, vision: false, completion: true, thinking: false },
      },
    ]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://ollama.local:11435";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    // Pinchy emits the local Ollama provider under the OC-native key
    // `ollama` (not `ollama-local`) so pi-ai's built-in openai-completions
    // provider handles the stream; the Pinchy-side settings key is
    // `default_provider=ollama-local`.
    // OC's ConfiguredModelProviderRequest schema places allowPrivateNetwork
    // inside the provider's `request` block (sibling of headers/auth/proxy/
    // tls), not directly on the provider config — emitting it at the
    // outer level produces `Unrecognized key` and the gateway refuses to
    // start with "Invalid config at /root/.openclaw/openclaw.json".
    expect(config?.models?.providers?.ollama?.request?.allowPrivateNetwork).toBe(true);
  });

  it("does NOT set allowPrivateNetwork on the public LLM providers (anthropic/openai/google/ollama-cloud)", async () => {
    // The SSRF opt-in is scoped to `ollama-local` because that's the only
    // built-in provider that legitimately targets private / .local / RFC
    // 1918 addresses. Public providers all resolve to TLS-protected
    // public APIs and must stay on the default-deny so a misconfigured
    // URL can't accidentally hit an internal service.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "openai_api_key") return "sk-test";
      if (key === "google_api_key") return "gk-test";
      if (key === "ollama_cloud_api_key") return "ol-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    const providers = config?.models?.providers ?? {};
    for (const name of ["anthropic", "openai", "google", "ollama-cloud"] as const) {
      // The flag must be absent — not `false`, not present at all.
      // eslint-disable-next-line security/detect-object-injection
      expect(providers[name]?.request?.allowPrivateNetwork).toBeUndefined();
      // And no other shape leaks the flag at the outer level either.
      // eslint-disable-next-line security/detect-object-injection
      expect(providers[name]?.allowPrivateNetwork).toBeUndefined();
    }
  });

  it("preserves OC-enriched sibling channels sub-blocks (e.g. channels.defaults) on a real telegram change (#193 follow-up)", async () => {
    // build.ts:1182 spreads `...existingChannels` into the new config.channels
    // when the telegram block changed. Without that spread, OC-side enriched
    // sibling sub-blocks (`channels.defaults` for heartbeat/botLoopProtection,
    // `channels.modelByChannel`, other channels' configs) would get stripped
    // — and since OC 2026.5.x has no `channels` entry in BASE_RELOAD_RULES,
    // the resulting diff falls through to restart-class and re-triggers the
    // very cascade #193 / agent-create-no-restart is supposed to catch.
    // This pin guards against an accidental revert to `{ telegram: ... }`
    // only.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-id-with-bot") return "BOT123:secret";
      return null;
    });
    // Mock an agent in the DB with a telegram bot, plus an OC-enriched
    // `channels.defaults` block already on disk.
    mockedDb.select.mockReturnValueOnce({
      from: vi.fn().mockResolvedValue([
        {
          id: "agent-id-with-bot",
          name: "Bot Agent",
          isPersonal: false,
          ownerId: "user-1",
          createdAt: new Date(),
          deletedAt: null,
        },
      ]),
    } as unknown as ReturnType<typeof mockedDb.select>);
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan" },
        channels: {
          defaults: { heartbeat: { mode: "visible" } },
          telegram: { enabled: true, dmPolicy: "pairing", accounts: { "stale-agent": {} } },
        },
      })
    );

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(String(written![1]));
    // The OC-enriched sibling sub-block survives the regenerate even though
    // telegram itself changed (accounts swapped from "stale-agent" to the
    // current bot agent).
    expect(config.channels.defaults).toEqual({ heartbeat: { mode: "visible" } });
    expect(config.channels.telegram.accounts).toHaveProperty("agent-id-with-bot");
  });

  it("emits models: [] when fetchOllamaLocalModelsFromUrl returns empty (Ollama unreachable at config-regen time)", async () => {
    // The setup wizard validates that ≥1 tool-capable model exists before
    // saving the URL, so this state means Ollama went away after setup.
    // The empty array leaves the provider block in a known-bad state
    // (OpenClaw 2026.4.27 requires models.length > 0 for the synthetic
    // local key). This test documents the current behavior rather than
    // silently regressing if a future guard is added.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.models.providers["ollama"]).toBeDefined();
    expect(config.models.providers["ollama"].models).toEqual([]);
  });

  it("should omit pinchy-context but always include pinchy-files for workspace access", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "custom-agent-id",
          name: "Dev Assistant",
          model: "anthropic/claude-opus-4-7",
          templateId: "custom",
          pluginConfig: null,
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // pinchy-context and pinchy-docs are still omitted when no agents use them
    expect(config.plugins.entries["pinchy-context"]).toBeUndefined();
    expect(config.plugins.entries["pinchy-docs"]).toBeUndefined();
    expect(config.plugins.allow).not.toContain("pinchy-context");
    expect(config.plugins.allow).not.toContain("pinchy-docs");
    // pinchy-files is NOW always included (workspace access for every agent)
    expect(config.plugins.entries["pinchy-files"]).toBeDefined();
    expect(config.plugins.allow).toContain("pinchy-files");
    // pinchy-audit is always enabled to capture tool usage at source
    expect(config.plugins.entries["pinchy-audit"].enabled).toBe(true);
    expect(config.plugins.allow).toContain("pinchy-audit");
  });

  it("strips stale pinchy-* plugins from allow list when they have no entries", async () => {
    // Simulate a config that was written before some plugins were removed —
    // e.g. pinchy-files and pinchy-odoo are in allow but no agent uses them.
    // OpenClaw rejects plugins in allow without valid config, so we must clean up.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan", auth: { mode: "token", token: "tok" } },
        plugins: {
          allow: ["pinchy-files", "pinchy-context", "pinchy-audit", "pinchy-odoo", "telegram"],
          entries: {},
        },
      })
    );

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Dev",
          model: "anthropic/claude-opus-4-7",
          templateId: "custom",
          pluginConfig: null,
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // pinchy-files now always has entries (workspace inject) — it should stay in allow
    expect(config.plugins.allow).toContain("pinchy-files");
    // pinchy-odoo has no entries → must be removed from allow
    expect(config.plugins.allow).not.toContain("pinchy-odoo");
    // Non-pinchy plugins (OpenClaw-managed) must be preserved
    expect(config.plugins.allow).toContain("telegram");
    // pinchy-audit is always enabled
    expect(config.plugins.allow).toContain("pinchy-audit");
  });

  it("enables pinchy-docs plugin with personal agent ids when personal agents exist", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "smithers-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          isPersonal: true,
          ownerId: "user-1",
          allowedTools: ["pinchy_save_user_context"],
          createdAt: new Date(),
        },
        {
          id: "shared-1",
          name: "Shared",
          model: "anthropic/claude-haiku-4-5-20251001",
          isPersonal: false,
          ownerId: null,
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-docs"]).toBeDefined();
    expect(config.plugins.entries["pinchy-docs"].enabled).toBe(true);
    expect(config.plugins.entries["pinchy-docs"].config.docsPath).toBe("/pinchy-docs");
    expect(config.plugins.entries["pinchy-docs"].config.agents).toEqual({
      "smithers-1": {},
    });
    expect(config.plugins.allow).toContain("pinchy-docs");
  });

  it("exports a single DEFAULT_DOCS_PUBLIC_BASE_URL constant (single source of truth for the hosted-docs default)", () => {
    // Locks in the refactor that removed the duplicated literal between
    // build.ts and the test suite. If the hosted docs domain ever moves,
    // grep for the constant — there must be exactly one definition.
    expect(typeof DEFAULT_DOCS_PUBLIC_BASE_URL).toBe("string");
    expect(DEFAULT_DOCS_PUBLIC_BASE_URL).toMatch(/^https:\/\//);
    expect(DOCS_PUBLIC_BASE_URL_SETTING_KEY).toBe("docs_public_base_url");
  });

  it("defaults pinchy-docs publicBaseUrl to https://docs.heypinchy.com when the setting is unset", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "smithers-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          isPersonal: true,
          ownerId: "user-1",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-docs"].config.publicBaseUrl).toBe(
      DEFAULT_DOCS_PUBLIC_BASE_URL
    );
  });

  it("honours an admin-set docs_public_base_url setting for self-hosted docs", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === DOCS_PUBLIC_BASE_URL_SETTING_KEY) return "https://docs.example.com";
      return null;
    });
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "smithers-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          isPersonal: true,
          ownerId: "user-1",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-docs"].config.publicBaseUrl).toBe(
      "https://docs.example.com"
    );
  });

  it("omits publicBaseUrl when the admin explicitly clears the setting (air-gapped fork)", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === DOCS_PUBLIC_BASE_URL_SETTING_KEY) return "";
      return null;
    });
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "smithers-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          isPersonal: true,
          ownerId: "user-1",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect("publicBaseUrl" in config.plugins.entries["pinchy-docs"].config).toBe(false);
  });

  // OpenClaw 2026.9 retired auth-profiles.json: profiles live in its SQLite
  // store, and a legacy file next to an empty store makes every model call for
  // that agent fail with AuthProfileMigrationRequiredError ("run openclaw
  // doctor --fix"), which no Pinchy deployment runs. The key reaches the agent
  // through the provider entry's SecretRef instead, which OpenClaw resolves
  // when no auth profile exists.
  it("never writes auth-profiles.json; each provider key reaches OpenClaw as a SecretRef", async () => {
    const agentsData = [
      {
        id: "agent-alpha",
        name: "Smithers",
        model: "anthropic/claude-sonnet-4-6",
        allowedTools: [],
        pluginConfig: null,
        createdAt: new Date(),
      },
      {
        id: "agent-beta",
        name: "Jeeves",
        model: "openai/gpt-5.4",
        allowedTools: [],
        pluginConfig: null,
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "openai_api_key") return "sk-openai-test";
      return null;
    });

    await regenerateOpenClawConfig();

    const authProfileCalls = mockedWriteFileSync.mock.calls.filter((call) =>
      String(call[0]).includes("auth-profiles.json")
    );
    expect(authProfileCalls).toEqual([]);

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(String(written![1]));
    expect(config.models.providers.anthropic.apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/anthropic/apiKey",
    });
    expect(config.models.providers.openai.apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/openai/apiKey",
    });
  });

  it("does not write auth-profiles.json for ollama-local agents (URL-based, no API key)", async () => {
    const agentsData = [
      {
        id: "agent-llama",
        name: "Llama",
        model: "ollama/llama3.1:8b",
        allowedTools: [],
        pluginConfig: null,
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      return null;
    });

    await regenerateOpenClawConfig();

    // unlinkSync is called (not writeFileSync) because providers=[]; the mock
    // fs.unlinkSync is the real implementation (from actual fs mock) and will
    // throw ENOENT since the tmp dir doesn't exist — that error is swallowed.
    // What matters: no auth-profiles.json writeFileSync call for this agent.
    const authProfileCalls = mockedWriteFileSync.mock.calls.filter((call) =>
      String(call[0]).includes("auth-profiles.json")
    );
    expect(authProfileCalls.length).toBe(0);
  });

  it("can give ollama-local an E2E-only API key when Docker Desktop requires it", async () => {
    process.env.PINCHY_E2E_OLLAMA_LOCAL_API_KEY = "1";
    const agentsData = [
      {
        id: "agent-llama",
        name: "Llama",
        model: "ollama/llama3.1:8b",
        allowedTools: [],
        pluginConfig: null,
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({
      from: mockFrom(agentsData),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_local_url") return "http://host.docker.internal:11435";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(String(written![1]));
    expect(config.models.providers.ollama.apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/ollama-local/apiKey",
    });

    expect(mockWriteSecretsFile).toHaveBeenCalledWith(
      expect.objectContaining({
        providers: expect.objectContaining({
          "ollama-local": { apiKey: "dummy-integration-test-key" },
        }),
      })
    );

    // The SecretRef above is the whole of it: no auth-profiles.json, which
    // OpenClaw 2026.9 would refuse to run beside its empty SQLite store.
    expect(
      mockedWriteFileSync.mock.calls.some((call) => String(call[0]).includes("auth-profiles.json"))
    ).toBe(false);
  });

  it("retries readExistingConfig after 300 ms when it returns empty (EACCES/transient race)", async () => {
    // Scenario: OpenClaw's in-process SIGUSR1 restart rewrites openclaw.json
    // as root:0600 before start-openclaw.sh's permission watcher restores 0666.
    // Under CI load the chmod may not run within readExistingConfig()'s
    // 5×100ms budget → returns {} → meta absent → config.apply sends
    // meta-less payload → OpenClaw 4.27 "missing-meta-before-write" anomaly
    // → sentinel restoration broken → spurious full gateway restart (#193).
    // The fix is a single 300ms async retry: if the first read returns empty,
    // give the permission watcher its moment and try again.
    vi.useFakeTimers();
    try {
      let configReadCount = 0;
      const existingWithMeta = {
        gateway: { mode: "local", bind: "lan", auth: { token: "tok-eacces-retry" } },
        meta: { version: "4.27.0", generatedAt: "2025-01-01T00:00:00Z" },
      };
      mockedReadFileSync.mockImplementation((path) => {
        if (String(path).includes("openclaw.json")) {
          configReadCount++;
          if (configReadCount === 1) {
            // Simulate readExistingConfig() returning {} (ENOENT or exhausted EACCES retries)
            throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
          }
          // Retry (count 2) and later file-comparison read (count 3+): return valid config
          return JSON.stringify(existingWithMeta);
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      const promise = regenerateOpenClawConfig();
      await vi.advanceTimersByTimeAsync(300);
      await promise;

      const openclaw = findOpenClawConfigWrite(mockedWriteFileSync);
      expect(openclaw).toBeDefined();
      const config = JSON.parse(openclaw![1] as string);
      // meta must be preserved from the retry read, not absent due to empty first read
      expect(config.meta).toEqual({
        version: "4.27.0",
        generatedAt: "2025-01-01T00:00:00Z",
        migrations: { skillWorkshopPlugin: true },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the write when openclaw.json is persistently unreadable via EACCES (#314)", async () => {
    // Scenario from issue #314: OC's SIGUSR1 restart toggles openclaw.json to
    // root:0600 longer than `readExistingConfig`'s retry budget (5×100ms +
    // 300ms async retry + 5×100ms = 1.3s). With persistent EACCES the file
    // looks empty to `readExistingConfig`, the spread of every
    // `...existing.<field>` collapses to {}, and the regenerate emits a thin
    // payload that:
    //   - strips `meta` → OC's "missing-meta-before-write" anomaly
    //   - strips `gateway.controlUi.*` OC enrichments
    //   - strips non-pinchy `plugins.entries.*` (telegram, providers)
    //   - drops models.providers when settings reads also race
    //   - drops channels.telegram/bindings/session when DB-derived state
    //     races with the unreadable file
    // → inotify diff cascade (4874 → 2351 size-drop) → full gateway restart.
    //
    // The contract: when the existing file is provably unreadable (EACCES,
    // not ENOENT), regenerate must NOT write a thin payload. Skip the write
    // and rely on the next regenerate (or boot-inits) to heal once the
    // permission watcher restores 0666.
    //
    // We do NOT use fake timers here — `readExistingConfig`'s synchronous
    // busy-wait uses real Date.now() and would hang under fake clocks.
    // The total real-time budget is bounded: 5×100ms busy-wait + 300ms
    // async retry + 5×100ms busy-wait + any extra fix-side budget ≈ ≤ 2s.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedExistsSync.mockReturnValue(true);
      mockedReadFileSync.mockImplementation((path) => {
        if (typeof path === "string" && path.includes("openclaw.json")) {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        }
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      });

      await regenerateOpenClawConfig();

      // No write to openclaw.json — proceeding with `existing = {}` would
      // have produced the bad thin payload from #314.
      const openclawWrites = mockedWriteFileSync.mock.calls.filter(isOpenClawConfigWrite);
      expect(openclawWrites).toEqual([]);
      // The skip must be loud — silent skips hide the underlying race.
      expect(errorSpy).toHaveBeenCalled();
      const message = errorSpy.mock.calls.map((c) => c.join(" ")).join("\n");
      expect(message).toMatch(/EACCES|unreadable|#314/);
    } finally {
      errorSpy.mockRestore();
    }
  }, 10000);

  describe("config propagation to OpenClaw runtime (#200)", () => {
    // Pinchy must push config changes to OpenClaw's *runtime*, not just
    // disk. The original bug: writing openclaw.json relied on OpenClaw's
    // internal inotify watcher, which on production volumes had ~60 s of
    // pickup latency. Users sending messages right after creating an
    // agent saw `unknown agent id "<uuid>"` because the runtime didn't
    // yet know the agent.
    //
    // Strategy (openclaw#75534 / PR #279): when a WS client is available,
    // config.apply is used exclusively — no prior writeConfigAtomic. This
    // avoids the inotify race: writing the file before config.apply triggers
    // chokidar, which updates currentCompareConfig to the raw Pinchy payload.
    // config.apply then writes a slightly transformed file (OC's merge
    // applies startup-era defaults) → reload handler detects a diff in
    // gateway/discovery/update → restart → ConfigMutationConflictError.
    // When no WS client (or config.apply fails all retries), writeConfigAtomic
    // writes the file directly so inotify picks it up.

    it("writes the config file synchronously on cold start (no WS client)", async () => {
      // Default beforeEach has mockGetClient throwing — cold start path.
      // pushConfigInBackground falls through to writeConfigAtomic synchronously
      // (no await before the write), so the file is on disk before returning.
      await regenerateOpenClawConfig();
      expect(mockedWriteFileSync).toHaveBeenCalled();
    });

    it("uses config.apply (not writeConfigAtomic) when WS client is available", async () => {
      // When a WS client is available, the file write is delegated to config.apply's
      // inner writeConfigFile. Pinchy must NOT call writeConfigAtomic synchronously,
      // as that triggers the inotify race (openclaw#75534).
      mockConfigGet.mockResolvedValue({ hash: "abc123" });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });

      await regenerateOpenClawConfig();
      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();

      // config.apply was used for the write — writeFileSync must NOT have been
      // called with the openclaw.json path (only auth-profiles.json is written).
      const openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
      expect(openclawWrite).toBeUndefined();
    });

    it("triggers the background RPC push when the OpenClaw client is connected", async () => {
      mockConfigGet.mockResolvedValue({ hash: "abc123" });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });

      await regenerateOpenClawConfig();

      // The push is fire-and-forget — wait for the background coroutine
      // to reach config.apply rather than spinning on real time, then
      // drain the remaining continuation so it doesn't bleed into the
      // next test (see drainBackgroundCoroutine docs).
      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();

      expect(mockConfigApply).toHaveBeenCalledOnce();
      const applyArgs = mockConfigApply.mock.calls[0];
      expect(applyArgs[0]).toContain('"agents"'); // raw config JSON
      expect(applyArgs[1]).toBe("abc123"); // baseHash
    });

    it("does not throw when the client is connected but config.apply fails", async () => {
      // Background apply errors must not bubble up. POST /api/agents must
      // succeed even if the runtime push can't be delivered — writeConfigAtomic
      // fires as a fallback after all retries are exhausted.
      mockConfigGet.mockRejectedValue(new Error("Not connected to OpenClaw Gateway"));
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });

      await expect(regenerateOpenClawConfig()).resolves.not.toThrow();
      // Only verify no throw here. Note the coroutine deliberately OUTLIVES
      // this test: "Not connected" takes the extended WS-reconnect path, not
      // the ~3.5 s backoff ladder — it naps 2 s at a time for up to 60 s
      // before the writeConfigAtomic fallback, so it is still parked when the
      // next test starts. The top-level `beforeEach`'s
      // `_supersedePendingPushes()` is what cancels it; that hook understating
      // this leak as bounded is what let it flake the sibling tests below.
    });

    it("does not call config.apply at cold start before the OpenClaw client is initialised", async () => {
      // beforeEach sets mockGetClient to throw — exercises the no-client
      // path. The file IS written via writeConfigAtomic but no RPC is attempted.
      await regenerateOpenClawConfig();
      // Background coroutine bails immediately when client unavailable;
      // drain to confirm no microtask-deferred RPC slipped through.
      await drainBackgroundCoroutine();

      expect(mockConfigGet).not.toHaveBeenCalled();
      expect(mockConfigApply).not.toHaveBeenCalled();
    });

    it("supplements meta from file when OC in-memory config lacks it (post-restart race)", async () => {
      // Scenario: OC has just restarted and config.get() returns an in-memory
      // config that has not yet had meta stamped (missing-meta-before-write
      // anomaly). The file from the PREVIOUS run still has meta. The fallback
      // must pick it up so config.apply doesn't trigger a cascade restart.
      const ocConfigWithoutMeta = {
        gateway: { mode: "local" },
        plugins: { allow: ["anthropic"], entries: { anthropic: { enabled: true } } },
      };
      mockConfigGet.mockResolvedValue({ hash: "h1", config: ocConfigWithoutMeta });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      // File from previous run has meta
      const metaBlock = { version: "4.27.0", lastTouchedAt: "2025-01-01T00:00:00Z" };
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({
          meta: metaBlock,
          gateway: { mode: "local" },
        })
      );

      await regenerateOpenClawConfig();
      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();

      const appliedPayload = JSON.parse(String(mockConfigApply.mock.calls[0][0]));
      expect(appliedPayload.meta).toEqual({
        ...metaBlock,
        migrations: { skillWorkshopPlugin: true },
      });
    });

    it("cancels pending retries when a newer pushConfigInBackground call starts", async () => {
      // Scenario: two pushConfigInBackground calls start back-to-back.
      // Only the SECOND (newer) call's payload must reach OpenClaw —
      // the first call must be cancelled by the generation counter before
      // it can fire config.apply with a stale payload.
      //
      // This prevents the production race where a slow-retry loop carrying
      // env.ANTHROPIC_API_KEY (from an initial setup call) fires simultaneously
      // with a later agents-only call, triggering a spurious restart (#193).
      mockConfigGet.mockResolvedValue({ hash: "h1" });
      mockConfigApply.mockResolvedValue(undefined); // always succeeds
      mockGetClient.mockImplementation(() => ({
        config: { get: mockConfigGet, apply: mockConfigApply },
      }));

      // Start first push with "old" payload.
      pushConfigInBackground(JSON.stringify({ env: { OLD: "1" } }));
      // Immediately start second push with "new" payload — increments the
      // generation counter, cancelling the first call's retry loop.
      pushConfigInBackground(JSON.stringify({ env: { NEW: "2" } }));

      // With the static import (no await import()), the OLD IIFE exits
      // synchronously at the generation check (1 ≠ 2 → return). The NEW
      // IIFE runs synchronously to its first real await (config.get()).
      // One drain round is enough to let config.get + config.apply settle.
      await drainBackgroundCoroutine();

      // Exactly ONE config.apply call — the first call was cancelled before
      // it could reach apply.
      expect(mockConfigApply).toHaveBeenCalledTimes(1);

      // Exactly ONE config.apply call — the first call was cancelled before
      // it could reach apply.
      expect(mockConfigApply).toHaveBeenCalledTimes(1);
      const appliedPayload = String(mockConfigApply.mock.calls[0][0]);
      expect(appliedPayload).toContain('"NEW"');
      expect(appliedPayload).not.toContain('"OLD"');
    });

    it("tracks pending state across the push lifecycle (applied, superseded, no-client)", async () => {
      // Under OC 5.3's config.apply rate-limit a push coroutine can be parked
      // 33–53 s; nothing observable said "a config change is still in flight",
      // so E2E stability gates passed and dispatched into the gap (the email
      // dispatch-probe flake). Contract: every pushConfigInBackground call is
      // pending until its coroutine reaches ANY terminal state — applied,
      // superseded, or file-write fallback — and the counter returns to 0.
      _resetConfigPushState();

      // Case 1: applied via WS — pending while config.apply is in flight.
      let resolveApply!: () => void;
      mockConfigGet.mockResolvedValue({ hash: "h1" });
      mockConfigApply.mockImplementation(
        () => new Promise<void>((resolve) => (resolveApply = resolve))
      );
      mockGetClient.mockImplementation(() => ({
        config: { get: mockConfigGet, apply: mockConfigApply },
      }));

      pushConfigInBackground(JSON.stringify({ env: { A: "1" } }));
      expect(getPendingConfigPushCount()).toBe(1);
      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      // Still pending while the apply RPC is unresolved.
      expect(getPendingConfigPushCount()).toBe(1);
      resolveApply();
      await vi.waitFor(() => expect(getPendingConfigPushCount()).toBe(0));

      // Case 2: superseded — BOTH pushes settle (the older via the generation
      // check, the newer via its apply), never leaving a stuck pending count.
      mockConfigApply.mockResolvedValue(undefined);
      pushConfigInBackground(JSON.stringify({ env: { OLD: "1" } }));
      pushConfigInBackground(JSON.stringify({ env: { NEW: "2" } }));
      expect(getPendingConfigPushCount()).toBe(2);
      await vi.waitFor(() => expect(getPendingConfigPushCount()).toBe(0));

      // Case 3: no WS client — synchronous file-write fallback still settles.
      mockGetClient.mockImplementation(() => {
        throw new Error("OpenClaw client not initialized");
      });
      pushConfigInBackground(JSON.stringify({ env: { B: "1" } }));
      await vi.waitFor(() => expect(getPendingConfigPushCount()).toBe(0));
    });

    it("supplements channels.telegram fields absent from payload from OC in-memory config (OC 4.27+ channel diff prevention)", async () => {
      // OC 4.27 writes additional fields to channels.telegram in-memory
      // (e.g. pollingMode, or other new OC-managed fields). Pinchy's payload
      // omits these fields. Without supplement, config.apply sees a channels
      // diff → full gateway restart even for agents-only changes.
      //
      // To exercise this end-to-end through pushConfigInBackground we need
      // the payload to ALSO contain a real change beyond just the supplement
      // merge — otherwise the no-op-apply guard (added to avoid wasting
      // OC 5.3's ~3-per-45 s config.apply rate-limit) would correctly short-
      // circuit before the supplemented payload reaches config.apply. Here
      // the real change is `agents.list` (new); the supplement assertion
      // confirms `pollingMode` gets carried over from OC into the apply'd
      // payload alongside the agents change.
      const ocConfig = {
        meta: { version: "4.27.0", lastTouchedAt: "2025-01-01T00:00:00Z" },
        agents: { list: [] },
        channels: {
          telegram: {
            enabled: true,
            dmPolicy: "pairing",
            accounts: { a1: { botToken: "tok" } },
            pollingMode: "long_poll", // OC-managed field Pinchy doesn't emit
          },
        },
      };
      mockConfigGet.mockResolvedValue({ hash: "h1", config: ocConfig });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });

      // Pinchy's payload has channels.telegram WITHOUT pollingMode AND
      // a brand-new agent — the agent guarantees the supplemented payload
      // diverges from current.config so config.apply actually fires.
      const pinchyPayload = JSON.stringify({
        meta: { version: "4.27.0" },
        agents: { list: [{ id: "agent-new", name: "New" }] },
        channels: {
          telegram: {
            enabled: true,
            dmPolicy: "pairing",
            accounts: { a1: { botToken: "tok" } },
          },
        },
      });

      pushConfigInBackground(pinchyPayload);
      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());

      const applied = JSON.parse(String(mockConfigApply.mock.calls[0][0]));
      expect(applied.channels?.telegram?.pollingMode).toBe("long_poll");
    });

    it("skips config.apply when supplemented payload is semantically equivalent to OC's current config (rate-limit conservation)", async () => {
      // OC 5.3 rate-limits config.apply (~3 per 45 s window). With
      // regenerateOpenClawConfig() running unconditionally on boot AND on
      // every settings/agent mutation, several back-to-back regens can pile
      // up in the rate-limit window — the bootInits-alignment + setup-wizard
      // + connectBot + warmup chain in the Telegram E2E setup is exactly
      // that shape. Each wasted no-op apply consumes a slot and pushes the
      // next legitimate apply over the budget into "rate limit exceeded;
      // retry after Ns".
      //
      // The early-return guard in build.ts compares Pinchy's RAW payload to
      // the file. It can't see the SUPPLEMENTED payload — which is what
      // config.apply actually sends and which often equals OC's runtime even
      // when the raw payload differs (because Pinchy's payload omits OC-
      // managed fields the supplement then re-adds). This guard catches
      // those.
      const ocConfig = {
        meta: { version: "5.3.0", lastTouchedAt: "2026-01-01T00:00:00Z" },
        gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
        channels: {
          telegram: {
            enabled: true,
            accounts: { a1: { botToken: "tok" } },
            pollingMode: "long_poll",
          },
        },
      };
      mockConfigGet.mockResolvedValue({ hash: "h1", config: ocConfig });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });

      // Pinchy's payload omits pollingMode (OC-managed) and lastTouchedAt
      // (auto-stamped). After supplement, payload == ocConfig semantically.
      const pinchyPayload = JSON.stringify({
        meta: { version: "5.3.0" },
        gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
        channels: {
          telegram: {
            enabled: true,
            accounts: { a1: { botToken: "tok" } },
          },
        },
      });

      pushConfigInBackground(pinchyPayload);
      // Drain microtasks so the coroutine reaches and hits the guard.
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // No config.apply call — supplement made the payload equivalent to
      // OC's runtime, so we conserved the rate-limit slot.
      expect(mockConfigApply).not.toHaveBeenCalled();
    });

    describe("a payload openclaw.json already holds, behind a config.get that cannot show it", () => {
      // What OpenClaw 2026.9's config.get answers for a configured provider:
      // `config` is the materialized runtime (every model gains cost,
      // contextWindow, … defaults) with each SecretRef id redacted. Neither
      // can ever equal Pinchy's payload, so the comparison above never fires
      // once a provider is configured.
      const authored = {
        meta: { lastTouchedVersion: "2026.9.2", lastTouchedAt: "2026-11-12T01:00:00Z" },
        gateway: { mode: "local", bind: "lan" },
        models: {
          providers: {
            anthropic: {
              baseUrl: "https://api.anthropic.com",
              api: "anthropic-messages",
              apiKey: { source: "file", provider: "pinchy", id: "/providers/anthropic/apiKey" },
              models: [{ id: "claude-haiku-4-5", name: "Haiku" }],
            },
          },
        },
      };
      const materialized = {
        ...authored,
        models: {
          providers: {
            anthropic: {
              ...authored.models.providers.anthropic,
              apiKey: { source: "file", provider: "pinchy", id: "__OPENCLAW_REDACTED__" },
              models: [
                {
                  id: "claude-haiku-4-5",
                  name: "Haiku",
                  contextWindow: 200000,
                  maxTokens: 64000,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                },
              ],
            },
          },
        },
      };
      const { meta: _meta, ...payload } = authored;

      beforeEach(() => {
        mockGetClient.mockReturnValue({ config: { get: mockConfigGet, apply: mockConfigApply } });
        mockConfigGet.mockResolvedValue({ hash: "h1", config: materialized });
        mockedReadFileSync.mockReturnValue(JSON.stringify(authored, null, 2));
      });

      it("is not sent to config.apply", async () => {
        // OpenClaw 2026.9 never settles such an apply when a SecretRef is
        // configured: its unchanged-effective-config path throws "superseded"
        // and nothing reschedules it, so the call hangs ~30 s and fails
        // "config.apply persisted but was not applied to the active Gateway
        // (superseded)" — five attempts, two and a half minutes, per push.
        mockConfigApply.mockResolvedValue(undefined);

        pushConfigInBackground(JSON.stringify(payload));
        await drainBackgroundCoroutine();
        await drainBackgroundCoroutine();

        expect(mockConfigApply).not.toHaveBeenCalled();
      });

      it("is not sent to config.apply when openclaw.json differs from it only in OpenClaw's meta", async () => {
        // OpenClaw 2026.9 stamps meta.migrations into the file on its first
        // write. A payload built from the file before that stamp — the second
        // of two pushes racing on a fresh install — differs in meta alone,
        // which is no change to the effective config, so it hangs the same way.
        mockedReadFileSync.mockReturnValue(
          JSON.stringify(
            { ...authored, meta: { ...authored.meta, migrations: { modelPolicyAllowlist: true } } },
            null,
            2
          )
        );
        mockConfigGet.mockResolvedValue({
          hash: "h1",
          config: { ...materialized, meta: undefined },
        });
        mockConfigApply.mockResolvedValue(undefined);

        pushConfigInBackground(JSON.stringify(authored));
        await drainBackgroundCoroutine();
        await drainBackgroundCoroutine();

        expect(mockConfigApply).not.toHaveBeenCalled();
      });

      it("is still applied while openclaw.json may hold what the runtime never loaded", async () => {
        noteFileOnlyDelivery();
        mockConfigApply.mockResolvedValue(undefined);

        pushConfigInBackground(JSON.stringify(payload));
        await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledTimes(1));
        expect(fileOnlyDeliveryPending()).toBe(false);
      });

      it("is not applied again after OpenClaw persisted it and a newer reload took over", async () => {
        // "persisted but was not applied (superseded)" means a newer reload
        // took over, and that reload loads the file this apply wrote. CI run
        // 43137181823 shows it: a push got this answer at 01:59:49 for a change
        // OpenClaw had hot-reloaded at 01:59:45. Re-applying the same content
        // is then the no-op that hangs, and treating the file as ahead of the
        // runtime kept every later push from recognising it: each one hung
        // five times over, two and a half minutes per push.
        mockConfigApply
          .mockRejectedValueOnce(
            new Error(
              "config.apply persisted but was not applied to the active Gateway (superseded); run config.get, then use config.apply to reapply the saved config or restart the Gateway"
            )
          )
          .mockResolvedValue(undefined);
        const before = { gateway: { mode: "local", bind: "lan" } };
        mockedReadFileSync.mockImplementation(() =>
          JSON.stringify(mockConfigApply.mock.calls.length > 0 ? authored : before, null, 2)
        );
        mockConfigGet
          .mockResolvedValueOnce({ hash: "h0", config: before })
          .mockResolvedValue({ hash: "h1", config: materialized });
        vi.useFakeTimers();
        try {
          pushConfigInBackground(JSON.stringify(payload));
          for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
        } finally {
          vi.useRealTimers();
        }

        expect(mockConfigApply).toHaveBeenCalledTimes(1);
        expect(fileOnlyDeliveryPending()).toBe(false);
      });
    });

    it("a push parked since an earlier test can never reach config.apply, whatever generation the next push mints", async () => {
      // The generation counter is a MONOTONIC cancellation token: a coroutine
      // captures its own number and bails the moment `_pushGeneration` has
      // moved on. Monotonicity is the whole guarantee — a number that is minted
      // once can never be minted again, so a parked coroutine's `generation`
      // can never compare equal to a later push's.
      //
      // The per-test hook used to RESET the counter to 0, which recycles live
      // tokens: a coroutine parked at gen 1 in test N sails straight through
      // `generation !== _pushGeneration` the moment test N+1 mints gen 1 again,
      // and applies test N's payload against test N+1's mocks. That is exactly
      // how the "rate-limit conservation" test above flaked under suite load —
      // the coroutine of "does not throw when the client is connected but
      // config.apply fails" parks on the 2 s not-connected retry nap (that
      // path bypasses the ~3.5 s backoff ladder and extends to 60 s), and
      // whichever test happens to be running ~2 s later inherits its
      // `config.apply`. That landing point is pure scheduling luck, which is
      // why it reproduced only in the full run and never in isolation.
      //
      // Parking inside `config.get` rather than on a timer keeps this
      // deterministic: same defect, no wall clock.
      let releaseParkedGet!: (value: unknown) => void;
      mockConfigGet.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseParkedGet = resolve;
          })
      );
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });

      pushConfigInBackground(JSON.stringify({ env: { STALE: "1" } }));
      await new Promise((r) => setImmediate(r));
      expect(mockConfigApply).not.toHaveBeenCalled(); // parked, not yet applied

      // Everything below is what the NEXT test does: the hook runs, then the
      // test configures its own mocks and pushes its own payload.
      _supersedePendingPushes();
      mockConfigGet.mockResolvedValue({ hash: "h-fresh" });
      mockConfigApply.mockResolvedValue(undefined);
      pushConfigInBackground(JSON.stringify({ env: { FRESH: "2" } }));

      // The parked RPC finally answers — the load that stalled it clears.
      releaseParkedGet({ hash: "h-stale" });
      await drainBackgroundCoroutine();
      await drainBackgroundCoroutine();

      // Only the newer push reached OpenClaw. The parked one was superseded.
      expect(mockConfigApply).toHaveBeenCalledTimes(1);
      expect(String(mockConfigApply.mock.calls[0][0])).toContain('"FRESH"');
      expect(String(mockConfigApply.mock.calls[0][0])).not.toContain('"STALE"');
    });

    it("a push parked since an earlier test queues no follow-up in the next one", async () => {
      // The other half of that leak. The parked coroutine no longer applies, but
      // waking superseded it still owed its change a follow-up regenerate — in
      // the later test's world. With the count the hook had just zeroed, the
      // same wake took that test's push off it, so the follow-up ran at once and
      // superseded the push: "queues a follow-up when OpenClaw was not
      // connected" then never saw it fall back.
      let releaseParkedGet!: (value: unknown) => void;
      mockConfigGet
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseParkedGet = resolve;
            })
        )
        .mockImplementation(() => new Promise(() => {}));
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      const resumeStale = vi.fn();
      vi.useFakeTimers();

      pushConfigInBackground(JSON.stringify({ env: { STALE: "1" } }), {
        fullRegenerate: true,
        resumeStrandedShrink: resumeStale,
      });
      await vi.advanceTimersByTimeAsync(0);

      // The next test: the hooks run, then it pushes.
      _supersedePendingPushes();
      _resetConfigPushState();
      pushConfigInBackground(JSON.stringify({ env: { FRESH: "2" } }));

      releaseParkedGet({ hash: "h-stale" });
      // Past every re-check a queued follow-up would spend waiting for pushes.
      await vi.advanceTimersByTimeAsync(SHRINK_RESUME_DELAY_MS * 100);

      expect(getPendingConfigPushCount()).toBe(1);
      expect(resumeStale).not.toHaveBeenCalled();
      expect(undeliveredConfigChange()).toBe(false);
    });

    it("applies config via config.apply even when OC in-memory config and file both lack meta (no obsolete meta-guard)", async () => {
      // Scenario: first-install secrets-bootstrap window — OC's in-memory config
      // has no meta AND the fresh-install file seed has none either, so the
      // supplemented payload lacks meta.
      //
      // The OLD meta-guard returned early to a `writeConfigAtomic` file write
      // here, to dodge OpenClaw 4.27's "missing-meta-before-write" restart
      // cascade. That anomaly is GONE in the pinned OC 2026.5.28 — verified
      // empirically (a meta-less config.apply adding an agent is accepted and
      // hot-reloaded, no restart, agent lands in runtime). The guard was also
      // actively harmful: it shunted every agent-create push onto the file-write
      // path, whose atomic-rename OC's post-restart watcher does not reliably
      // reload, so the agent never reached runtime (#464). So config.apply MUST
      // be used even without meta.
      const ocConfigWithoutMeta = {
        gateway: { mode: "local" },
        plugins: { allow: ["anthropic"], entries: { anthropic: { enabled: true } } },
      };
      mockConfigGet.mockResolvedValue({ hash: "h1", config: ocConfigWithoutMeta });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      // File also has no meta (fresh-install seed / previous meta-less write).
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({
          gateway: { mode: "local" },
        })
      );

      await regenerateOpenClawConfig();
      await drainBackgroundCoroutine();

      // config.apply IS called — the meta-less payload applies in-process
      // (reliable) instead of falling back to the watcher-lagged file write.
      expect(mockConfigApply).toHaveBeenCalledTimes(1);
    });

    it("retries config.apply IMMEDIATELY (no backoff) when OC reports stale hash", async () => {
      // Scenario: OpenClaw's file-watcher reloaded `openclaw.json` between
      // our config.get and config.apply, so the hash we sent is stale.
      // OC rejects with `INVALID_REQUEST: config changed since last load;
      // re-run config.get and retry`. This is OC's explicit recovery hint —
      // not a transient network error. Pinchy must refetch the hash and
      // retry the apply WITHOUT waiting through the generic 100/250/500/...ms
      // backoff ladder, otherwise under CI load (slow event loop, blocking
      // sessions.list) the next backoff window can stack with another
      // pushConfigInBackground call and the retry never completes.
      //
      // Test guarantees: with the immediate-retry path, the second apply
      // call happens before any setTimeout fires — we drain microtasks only,
      // never advance fake timers, and still see two apply calls.
      vi.useFakeTimers();
      try {
        mockConfigGet
          .mockResolvedValueOnce({ hash: "h-stale" })
          .mockResolvedValueOnce({ hash: "h-fresh" });
        mockConfigApply
          .mockRejectedValueOnce(
            new Error("config changed since last load; re-run config.get and retry")
          )
          .mockResolvedValueOnce(undefined);
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));

        // Drain microtasks repeatedly without advancing timers. With the
        // immediate-retry fix, the chain config.get → config.apply (fail) →
        // refetch get → retry apply (success) settles entirely in microtasks.
        // Without the fix, the retry path hits `setTimeout(100ms)` and the
        // second apply never happens until we advance timers.
        for (let i = 0; i < 10; i++) {
          await vi.advanceTimersByTimeAsync(0);
        }

        expect(mockConfigApply).toHaveBeenCalledTimes(2);
        expect(mockConfigApply.mock.calls[1][1]).toBe("h-fresh");
      } finally {
        vi.useRealTimers();
      }
    });

    it("limits stale-hash immediate retries to a small budget (no infinite loop)", async () => {
      // If OpenClaw is genuinely stuck (every config.get → apply round-trip
      // races a file-watcher reload), Pinchy must NOT spin forever. Cap the
      // immediate-retry budget at 3 so the function returns within tens of
      // milliseconds and inotify takes over as the safety net.
      vi.useFakeTimers();
      try {
        mockConfigGet.mockResolvedValue({ hash: "h-stale" });
        mockConfigApply.mockRejectedValue(
          new Error("config changed since last load; re-run config.get and retry")
        );
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));

        // Drain microtasks without advancing timers (so generic backoff
        // does NOT contribute). All immediate retries should fire here.
        for (let i = 0; i < 20; i++) {
          await vi.advanceTimersByTimeAsync(0);
        }

        // Cap: at most 3 immediate retries on the stale-hash error before
        // bailing out (so 1 initial + 3 retries = 4 calls, max).
        expect(mockConfigApply.mock.calls.length).toBeLessThanOrEqual(4);
        expect(mockConfigApply.mock.calls.length).toBeGreaterThanOrEqual(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("waits past the WS-disconnected window before the inotify fallback", async () => {
      // Scenario: a successful config.apply triggered SIGUSR1 in OC; OC is now
      // restarting in-process and the WS is dropped. config.get() rejects
      // with "Not connected to OpenClaw Gateway" on each retry. The default
      // 3.85 s backoff is shorter than any plausible OC restart, and the
      // resulting writeConfigAtomic races OC's startup-time
      // `ensureGatewayStartupAuth → replaceConfigFile` (Telegram E2E
      // `agent-create-no-restart.spec.ts` cascade — file hash changes mid-
      // restart, OC fails startup with ConfigMutationConflictError).
      // The fix: extend the budget to 30 s for "Not connected" specifically,
      // so the WS reconnect during the restart lands the apply via the next
      // config.apply rather than via inotify-into-restart.
      // This test simulates the OC restart resolving partway through the
      // 30 s budget: config.get() rejects for the first ~6 s, then a
      // simulated reconnect makes config.apply succeed, and we assert that
      // no file write happened.
      vi.useFakeTimers();
      try {
        // Fail with "Not connected" 3 times (3 × 2 s = 6 s of restart),
        // then succeed (OC came back).
        mockConfigGet
          .mockRejectedValueOnce(new Error("Not connected to OpenClaw Gateway"))
          .mockRejectedValueOnce(new Error("Not connected to OpenClaw Gateway"))
          .mockRejectedValueOnce(new Error("Not connected to OpenClaw Gateway"))
          .mockResolvedValue({
            hash: "h-after-restart",
            config: {
              meta: { version: "5.3.0", lastTouchedAt: "2026-01-01T00:00:00Z" },
              gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
            },
          });
        mockConfigApply.mockResolvedValue(undefined);
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));

        // Each retry sleeps NOT_CONNECTED_RETRY_DELAY_MS = 2000 ms before
        // calling config.get() again. Advance through the 6 s restart.
        for (let i = 0; i < 4; i++) {
          await vi.advanceTimersByTimeAsync(2_100);
        }
        // Drain remaining microtasks for the successful apply.
        for (let i = 0; i < 10; i++) {
          await vi.advanceTimersByTimeAsync(0);
        }

        // config.apply succeeded after the 4th config.get() resolved —
        // delivered via WS, no inotify file write.
        expect(mockConfigApply).toHaveBeenCalledTimes(1);
        const openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
        expect(
          openclawWrite,
          "writeFileSync must NOT be called for openclaw.json when WS reconnects within the 30 s budget"
        ).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("cancels a WS-disconnect-waiting coroutine when a newer pushConfigInBackground call starts", async () => {
      // Coverage backfill for the layered-guardrails rule: the existing
      // `cancels pending retries when a newer pushConfigInBackground call starts`
      // test only exercises the apply-retry path. With the OC 5.3 cascade fix
      // we added a second sleep path — the WS-disconnect 30 s extended wait
      // (`NOT_CONNECTED_MAX_WAIT_MS` in write.ts). The generation check at the
      // top of the for-loop runs after each `continue` from that branch, so
      // cancellation should work the same way; this test pins that behavior
      // so a future refactor of the WS-disconnect wait (e.g. the `i--`
      // pattern flagged in code review) can't silently drop the cancellation.
      vi.useFakeTimers();
      try {
        // Both coroutines hit "Not connected" forever — keeps coroutine 2 in
        // the WS-disconnect retry loop long enough to exhaust its 30 s budget
        // and surface the file-write fallback. If coroutine 1 was NOT
        // cancelled, we would see TWO file writes (one OLD, one NEW); the
        // cancellation guarantee means we see exactly ONE, with the NEW
        // payload.
        mockConfigGet.mockRejectedValue(new Error("Not connected to OpenClaw Gateway"));
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });
        // readFileSync (used by supplementPayloadWithFileFields in the fallback
        // path) must return a parseable config so the file-write fallback
        // succeeds rather than throwing.
        mockedReadFileSync.mockReturnValue(
          JSON.stringify({
            meta: { version: "5.3.0", lastTouchedAt: "2026-01-01T00:00:00Z" },
            gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
          })
        );

        // Start coroutine 1 (OLD). Its first config.get() rejects on the next
        // microtask; it enters the 2 s WS-disconnect sleep.
        pushConfigInBackground(JSON.stringify({ env: { OLD: "1" } }));
        // Immediately start coroutine 2 (NEW). Synchronously increments
        // _pushGeneration from 1 to 2 BEFORE coroutine 1's sleep ends.
        pushConfigInBackground(JSON.stringify({ env: { NEW: "2" } }));

        // Advance past coroutine 2's 30 s budget plus the final retry slot.
        for (let i = 0; i < 35; i++) {
          await vi.advanceTimersByTimeAsync(2_100);
        }
        for (let i = 0; i < 10; i++) {
          await vi.advanceTimersByTimeAsync(0);
        }

        // Find every openclaw.json file write (the atomic rename target;
        // .tmp writes show up as separate calls).
        const openclawWrites = mockedWriteFileSync.mock.calls.filter(isOpenClawConfigWrite);

        // The .tmp + final path each show up — but only from ONE coroutine.
        // If the cancellation broke, we would see writes from both coroutines.
        // The decisive check is the payload content: it must be the NEW
        // payload, never the OLD.
        const oldWrites = openclawWrites.filter((c) => String(c[1]).includes('"OLD"'));
        const newWrites = openclawWrites.filter((c) => String(c[1]).includes('"NEW"'));
        expect(
          oldWrites.length,
          "OLD payload must NEVER be written — coroutine 1 was superseded before its WS-disconnect sleep ended"
        ).toBe(0);
        expect(
          newWrites.length,
          "NEW payload must be written via the WS-disconnect 30 s budget fallback"
        ).toBeGreaterThan(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to inotify after the 30 s WS-disconnected budget exhausts", async () => {
      // Scenario: OC is genuinely down (not just restarting). config.get()
      // keeps rejecting with "Not connected" past the 30 s extended budget.
      // We must eventually fall back to writeConfigAtomic so the change
      // reaches OC whenever it does come back — losing the update silently
      // is worse than the inotify race that originally motivated the
      // extended budget.
      vi.useFakeTimers();
      try {
        const existingOcConfig = {
          meta: { version: "5.3.0", lastTouchedAt: "2026-01-01T00:00:00Z" },
          gateway: { mode: "local", bind: "lan", auth: { token: "tok" } },
        };
        mockConfigGet.mockRejectedValue(new Error("Not connected to OpenClaw Gateway"));
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });
        mockedReadFileSync.mockReturnValue(JSON.stringify(existingOcConfig));

        pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));

        // Advance past 30 s budget + final backoff slot (2 s) + safety.
        for (let i = 0; i < 35; i++) {
          await vi.advanceTimersByTimeAsync(2_100);
        }
        for (let i = 0; i < 10; i++) {
          await vi.advanceTimersByTimeAsync(0);
        }

        // config.apply was never called — every config.get() rejected.
        expect(mockConfigApply).not.toHaveBeenCalled();
        // After the budget exhausted, the file fallback fired.
        const openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
        expect(
          openclawWrite,
          "writeFileSync MUST be called for openclaw.json once the 30 s budget is exhausted (OC is genuinely down)"
        ).toBeDefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("retries config.apply via WS after the rate-limit window instead of dropping the change", async () => {
      // Scenario: OC 5.3 rejects the apply with "rate limit exceeded for
      // config.apply; retry after Ns" (e.g. several back-to-back regens piled
      // into one window). The OLD behaviour returned immediately on rate-limit
      // ("OC already has the correct config in memory"), but that assumption is
      // false for a GENUINE pending change: the no-op guard above already
      // returns for semantically-equivalent configs, so a rate-limited apply
      // ALWAYS carries a real diff. Dropping it silently lost newly-created
      // agents — OC's runtime never learned about them and rejected chat
      // dispatch with `unknown agent id` indefinitely (the Odoo/email/web
      // dispatch-probe flake; CI run 26837712634).
      //
      // The fix: wait out the advertised window, then RETRY the same clean WS
      // config.apply path. No file write on this path → no inotify drift (the
      // original reason for skipping the write is preserved).
      vi.useFakeTimers();
      try {
        mockConfigGet.mockResolvedValue({ hash: "h1" });
        mockConfigApply
          .mockRejectedValueOnce(new Error("rate limit exceeded for config.apply; retry after 2s"))
          .mockResolvedValueOnce(undefined);
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));

        // First apply fires and is rate-limited.
        await vi.advanceTimersByTimeAsync(0);
        expect(mockConfigApply).toHaveBeenCalledTimes(1);

        // No file write yet — we wait out the window on the clean WS path,
        // we do NOT fall back to disk (which would cause inotify drift).
        let openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
        expect(
          openclawWrite,
          "must NOT file-write before the WS retry budget is exhausted"
        ).toBeUndefined();

        // Advance past the advertised 2 s window (plus the buffer). The retry
        // fires a fresh config.get + config.apply, which now succeeds.
        await vi.advanceTimersByTimeAsync(4_000);

        expect(mockConfigApply).toHaveBeenCalledTimes(2);
        // Still no file write — the change was delivered cleanly over WS.
        openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
        expect(
          openclawWrite,
          "writeFileSync must NOT be called when the WS retry succeeds"
        ).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("falls back to a file write only after the rate-limit retry budget is exhausted", async () => {
      // If OC keeps rate-limiting us across multiple windows, the pending
      // change must STILL reach OC's runtime — a late, slightly-drifted config
      // (inotify reload adds built-in plugin entries / reorders keys) is
      // strictly better than a permanently-lost agent. After the bounded WS
      // retry budget, fall back to writeConfigAtomic so OC's file-watcher picks
      // the change up. This is the safety net the old "drop and hope the next
      // apply delivers it" code lacked — there is no guaranteed next apply.
      vi.useFakeTimers();
      try {
        mockConfigGet.mockResolvedValue({ hash: "h1" });
        // Always rate-limited — exhaust the retry budget.
        mockConfigApply.mockRejectedValue(
          new Error("rate limit exceeded for config.apply; retry after 1s")
        );
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));

        // Drive through the initial apply + all bounded rate-limit retries.
        // Generous advance covers every window-wait plus buffer.
        for (let i = 0; i < 10; i++) {
          await vi.advanceTimersByTimeAsync(5_000);
        }

        // The change was NOT lost — it landed on disk for the file-watcher.
        const openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
        expect(
          openclawWrite,
          "writeConfigAtomic must run as the last-resort fallback so the change is not lost"
        ).toBeDefined();
        // The connected OpenClaw may not reload it: the next regenerate must
        // still push it rather than take the file for the runtime.
        expect(fileOnlyDeliveryPending()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("cancels a pending rate-limit retry when a newer push starts", async () => {
      // The retry sleeps out the rate-limit window. If a newer
      // pushConfigInBackground call starts during that sleep, the stale retry
      // must abort at the generation check rather than firing config.apply
      // with an outdated payload on top of the newer one.
      vi.useFakeTimers();
      try {
        mockConfigGet.mockResolvedValue({ hash: "h1" });
        mockConfigApply.mockRejectedValue(
          new Error("rate limit exceeded for config.apply; retry after 2s")
        );
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { OLD: "1" } }));
        // First apply fires and is rate-limited; the coroutine now sleeps.
        await vi.advanceTimersByTimeAsync(0);
        expect(mockConfigApply).toHaveBeenCalledTimes(1);

        // A newer push bumps the generation while the first is mid-sleep.
        mockConfigApply.mockReset();
        mockConfigApply.mockResolvedValue(undefined);
        pushConfigInBackground(JSON.stringify({ env: { NEW: "2" } }));

        // Advance past the first push's retry window. Its retry must NOT fire
        // — it returns at the generation check. Only the NEW push's apply runs.
        await vi.advanceTimersByTimeAsync(4_000);

        const oldPayloadApplied = mockConfigApply.mock.calls.some((c) =>
          String(c[0]).includes('"OLD"')
        );
        expect(oldPayloadApplied, "stale OLD payload must not be applied after a newer push").toBe(
          false
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not write a superseded push's stale payload when the rate-limit budget runs out", async () => {
      // The generation checks sit at the top of each retry iteration and right
      // after config.get(), so a superseded coroutine can never reach
      // config.apply. The two writeConfigAtomic fallbacks in the catch block
      // had no check at all: supersede a push while its LAST rate-limited
      // apply is still in flight, and the stale payload still lands on disk —
      // overwriting whatever the newer push just applied. That is precisely
      // the stale-payload-lands-anyway race the counter exists to prevent
      // (#193), arriving through the fallback instead of through apply.
      vi.useFakeTimers();
      try {
        _resetConfigPushState();
        const rateLimited = () => new Error("rate limit exceeded for config.apply; retry after 1s");
        let rejectInFlightApply: ((err: Error) => void) | undefined;
        mockConfigGet.mockResolvedValue({ hash: "h1" });
        mockConfigApply
          .mockRejectedValueOnce(rateLimited())
          .mockRejectedValueOnce(rateLimited())
          // The apply that exhausts the budget stays in flight until we reject
          // it by hand — that pending window is where the newer push starts.
          .mockImplementationOnce(
            () =>
              new Promise<void>((_resolve, reject) => {
                rejectInFlightApply = reject;
              })
          )
          // The newer push's own apply lands cleanly over WS.
          .mockResolvedValue(undefined);
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { OLD: "1" } }));
        // Burn both rate-limit window waits; the third apply is now pending.
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(mockConfigApply).toHaveBeenCalledTimes(3);
        expect(rejectInFlightApply).toBeDefined();

        // A newer push supersedes while that apply is still in flight.
        pushConfigInBackground(JSON.stringify({ env: { NEW: "2" } }));
        await vi.advanceTimersByTimeAsync(0);

        // Only now does the in-flight apply fail — budget exhausted, so the
        // old code took the file-write fallback.
        rejectInFlightApply?.(rateLimited());
        // Drain until both coroutines have actually terminated, not for a
        // fixed number of ticks. The assertion below is a NEGATIVE one, so a
        // tick budget that runs out one await before the fallback would fire
        // makes it pass for the wrong reason. The pending counter settles on
        // every terminal exit, which is the real signal.
        for (let tick = 0; tick < 50 && getPendingConfigPushCount() > 0; tick++) {
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(getPendingConfigPushCount(), "both push coroutines must have settled").toBe(0);

        const openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
        expect(
          openclawWrite,
          "a superseded push must not write its stale payload — the newer push owns the file"
        ).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not write a superseded push's stale payload when the retry budget runs out", async () => {
      // Same gap, the other fallback: the retries-exhausted branch on the last
      // backoff slot. A push superseded while its final apply is in flight
      // must leave the file to the newer push.
      vi.useFakeTimers();
      try {
        _resetConfigPushState();
        const applyFailed = () => new Error("INTERNAL_ERROR: config.apply failed");
        let rejectInFlightApply: ((err: Error) => void) | undefined;
        mockConfigGet.mockResolvedValue({ hash: "h1" });
        mockConfigApply
          .mockRejectedValueOnce(applyFailed())
          .mockRejectedValueOnce(applyFailed())
          .mockRejectedValueOnce(applyFailed())
          .mockRejectedValueOnce(applyFailed())
          // Fifth (last) backoff slot — held in flight until we reject it.
          .mockImplementationOnce(
            () =>
              new Promise<void>((_resolve, reject) => {
                rejectInFlightApply = reject;
              })
          )
          .mockResolvedValue(undefined);
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { OLD: "1" } }));
        // backoffsMs = [100, 250, 500, 1000, 2000]: 1850 ms of sleeps reaches
        // the fifth and final attempt.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(mockConfigApply).toHaveBeenCalledTimes(5);
        expect(rejectInFlightApply).toBeDefined();

        pushConfigInBackground(JSON.stringify({ env: { NEW: "2" } }));
        await vi.advanceTimersByTimeAsync(0);

        rejectInFlightApply?.(applyFailed());
        // Same as above: wait on the coroutines terminating, not on a tick count.
        for (let tick = 0; tick < 50 && getPendingConfigPushCount() > 0; tick++) {
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(getPendingConfigPushCount(), "both push coroutines must have settled").toBe(0);

        const openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
        expect(
          openclawWrite,
          "a superseded push must not write its stale payload after its retries are exhausted"
        ).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("uses generic backoff (not the stale-hash bypass) for unrelated config.apply errors", async () => {
      // Regression guard: only the OC-specific "config changed since last
      // load" message gets the immediate-refetch path. Any other error
      // (transient WS, INTERNAL_ERROR, generic network failure) must keep
      // going through the existing exponential-backoff loop, otherwise we
      // risk hammering OC during real outages.
      vi.useFakeTimers();
      try {
        mockConfigGet.mockResolvedValue({ hash: "h1" });
        mockConfigApply
          .mockRejectedValueOnce(new Error("WebSocket disconnected"))
          .mockResolvedValueOnce(undefined);
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));

        // Drain microtasks first — initial apply fires and rejects.
        for (let i = 0; i < 5; i++) {
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(mockConfigApply).toHaveBeenCalledTimes(1);

        // Without timer advance, the second apply MUST NOT fire — the
        // generic-error path waits backoffsMs[0] = 100ms.
        // Now advance past the first backoff and the retry happens.
        await vi.advanceTimersByTimeAsync(150);

        expect(mockConfigApply).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("still applies when the payload carries a plaintext key the on-disk config already had (#884)", async () => {
      // The WS path is where the inherited-secret abort hurt most: the guard
      // runs inside the fire-and-forget coroutine, so a throw did not surface
      // to the caller at all — the config change was simply lost. The
      // restart-class seed and updateTelegramChannelConfig both push through
      // here carrying the whole on-disk config, legacy `env` block included.
      const legacyKey = "d09762adf39c4d1cbdca5f5fc7ca13d5.JyGHlyB0m9yYcpIVkavQIBH7";
      const onDisk = {
        gateway: { mode: "local", bind: "lan" },
        env: { OLLAMA_CLOUD_API_KEY: legacyKey },
      };
      mockedReadFileSync.mockReturnValue(JSON.stringify(onDisk));
      mockConfigGet.mockResolvedValue({ hash: "h1", config: onDisk });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });

      pushConfigInBackground(JSON.stringify({ ...onDisk, update: { checkOnStart: false } }));

      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();

      const applied = JSON.parse(String(mockConfigApply.mock.calls[0][0]));
      expect(applied.update).toEqual({ checkOnStart: false });
    });

    it("refuses a newly introduced plaintext key without crashing the process (#884)", async () => {
      // The other half of the contract: a Pinchy regression that routes a
      // secret around SecretRef must still never reach OpenClaw. It must not
      // take the server down doing so either — the guard throws inside a
      // voided coroutine, and Node ≥15 turns an unhandled rejection into an
      // uncaught exception that terminates the process.
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        mockedReadFileSync.mockReturnValue(JSON.stringify({ gateway: { mode: "local" } }));
        mockConfigGet.mockResolvedValue({ hash: "h1", config: { gateway: { mode: "local" } } });
        mockConfigApply.mockResolvedValue(undefined);
        mockGetClient.mockReturnValue({
          config: { get: mockConfigGet, apply: mockConfigApply },
        });

        pushConfigInBackground(
          JSON.stringify({
            gateway: { mode: "local" },
            models: { providers: { anthropic: { apiKey: "sk-ant-regression1234567890" } } },
          })
        );
        await drainBackgroundCoroutine();
        await drainBackgroundCoroutine();

        expect(mockConfigApply).not.toHaveBeenCalled();
        expect(unhandled).toEqual([]);
        const logged = errorSpy.mock.calls.map((c) => c.join(" ")).join("\n");
        expect(logged).toMatch(/plaintext secret detected/);
        // Never the value itself, not even on the refusal path.
        expect(logged).not.toContain("sk-ant-regression1234567890");
      } finally {
        errorSpy.mockRestore();
        process.off("unhandledRejection", onUnhandled);
      }
    });
  });

  // A change a push gave up on is owed to OpenClaw's next connect
  // (noteUndeliveredConfigChange). Only a push used to settle it, so a
  // regenerate that found its target already in openclaw.json — and therefore
  // pushed nothing — left it owed, and every later reconnect ran a regenerate,
  // a secrets.json write and a reload request, until Pinchy restarted.
  describe("a config change owed to OpenClaw's next connect", () => {
    /** Regenerate once from no file, and return the openclaw.json that wrote. */
    async function settleOnDiskTarget(): Promise<string> {
      await regenerateOpenClawConfig();
      await drainBackgroundCoroutine();
      const onDisk = writtenOpenClawConfig(mockedWriteFileSync);
      mockedWriteFileSync.mockClear();
      mockedReadFileSync.mockReturnValue(onDisk);
      return onDisk;
    }

    it("is settled by a regenerate that finds its target already in openclaw.json", async () => {
      await settleOnDiskTarget();
      // A push that started before the next regenerate gave up on a change —
      // a provider deletion, which also queued its follow-up regenerate.
      const strandedSeq = nextRegenerateSequence();
      noteUndeliveredConfigChange(strandedSeq);
      scheduleShrinkResume(vi.fn(), strandedSeq);

      await regenerateOpenClawConfig();
      await drainBackgroundCoroutine();

      expect(findOpenClawConfigWrite(mockedWriteFileSync), "precondition: unchanged").toBe(
        undefined
      );
      expect(undeliveredConfigChange()).toBe(false);
      expect(globalThis.__pinchyConfigPushState?.shrinkResume, "follow-up cancelled").toBe(
        undefined
      );
    });

    it("stays owed while a push is still in flight, which may still land other content", async () => {
      await settleOnDiskTarget();
      noteUndeliveredConfigChange(nextRegenerateSequence());
      const inFlight = nextConfigPushGeneration();
      trackConfigPushStarted(inFlight);

      try {
        await regenerateOpenClawConfig();
        await drainBackgroundCoroutine();
      } finally {
        trackConfigPushSettled(inFlight);
      }

      expect(undeliveredConfigChange()).toBe(true);
    });
  });

  // CI run 41906476538: the setup wizard's push waited out OpenClaw's restart
  // ("Not connected"), gave up, and wrote openclaw.json instead. OpenClaw was
  // already running by then and never reloaded that file, so Smithers stayed
  // out of its runtime. The regenerate on the connect that followed 0.3 s later
  // found openclaw.json already equal to its target and pushed nothing — the
  // file says nothing about a running OpenClaw that never read it.
  describe("a config that reached openclaw.json only through a push's file fallback", () => {
    /**
     * What OpenClaw's config.get answers once Pinchy wrote the file: it reads
     * openclaw.json (see server/agent-readiness.ts), so it already names the
     * change its runtime never loaded.
     */
    let onDiskAfterFallback = "";
    const configGetReadingTheFile = () => ({
      hash: "h-file",
      config: JSON.parse(onDiskAfterFallback) as Record<string, unknown>,
    });

    /** Regenerate while OpenClaw is unreachable until the push falls back to the file. */
    async function regenerateIntoFileFallback(): Promise<void> {
      mockConfigGet.mockRejectedValue(new Error("Not connected to OpenClaw Gateway"));
      mockGetClient.mockReturnValue({ config: { get: mockConfigGet, apply: mockConfigApply } });
      vi.useFakeTimers();
      try {
        // Not awaited before the clock runs: regenerate itself waits on timers.
        const regenerated = regenerateOpenClawConfig();
        // 60 s "Not connected" budget, then the backoff slots.
        for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(2_100);
        for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0);
        await regenerated;
      } finally {
        vi.useRealTimers();
      }
      const onDisk = writtenOpenClawConfig(mockedWriteFileSync);
      onDiskAfterFallback = onDisk;
      mockedWriteFileSync.mockClear();
      mockedReadFileSync.mockReturnValue(onDisk);
      expect(mockConfigApply, "precondition: nothing reached config.apply").not.toHaveBeenCalled();
    }

    it("leaves the reconnect after it to regenerate (the push that wrote it has ended)", async () => {
      await regenerateIntoFileFallback();
      vi.spyOn(console, "log").mockImplementation(() => {});
      const regenerate = vi.fn(async () => {});

      regenerateOnConnect({ firstConnect: false }, regenerate);

      expect(regenerate).toHaveBeenCalledTimes(1);
    });

    it("is pushed by the next regenerate although openclaw.json already holds it", async () => {
      await regenerateIntoFileFallback();
      mockConfigGet.mockReset().mockImplementation(async () => configGetReadingTheFile());
      mockConfigApply.mockReset().mockResolvedValue(undefined);

      await regenerateOpenClawConfig();
      await drainBackgroundCoroutine();

      expect(mockConfigApply).toHaveBeenCalledTimes(1);
    });

    it("is applied by a push even when config.get already returns it", async () => {
      // config.get reads openclaw.json, so after a fallback it matches the
      // payload; the no-op guard must not take that for the runtime.
      const payload = { gateway: { mode: "local" }, agents: { list: [{ id: "a1" }] } };
      noteFileOnlyDelivery();
      mockGetClient.mockReturnValue({ config: { get: mockConfigGet, apply: mockConfigApply } });
      mockConfigGet.mockResolvedValue({ hash: "h", config: payload });
      mockConfigApply.mockResolvedValue(undefined);

      pushConfigInBackground(JSON.stringify(payload));
      await drainBackgroundCoroutine();

      expect(mockConfigApply).toHaveBeenCalledTimes(1);
      expect(fileOnlyDeliveryPending()).toBe(false);
    });

    // OpenClaw stays connected, so no reconnect regenerates: the follow-up
    // one rate-limit window later is what delivers it.
    it("is delivered by a follow-up when the rate limit outlasted the push", async () => {
      mockGetClient.mockReturnValue({ config: { get: mockConfigGet, apply: mockConfigApply } });
      // OpenClaw is up and connected, its file still without the change.
      mockConfigGet.mockResolvedValue({ hash: "h-file", config: { gateway: { mode: "local" } } });
      mockConfigApply.mockRejectedValue(
        new Error("rate limit exceeded for config.apply; retry after 1s")
      );
      vi.useFakeTimers();
      try {
        const regenerated = regenerateOpenClawConfig();
        for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(5_000);
        await regenerated;
        expect(fileOnlyDeliveryPending(), "precondition: the push fell back").toBe(true);
        mockedReadFileSync.mockReturnValue(writtenOpenClawConfig(mockedWriteFileSync));

        mockConfigApply.mockReset().mockResolvedValue(undefined);
        for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(2_000);
      } finally {
        vi.useRealTimers();
      }
      await drainBackgroundCoroutine();

      expect(mockConfigApply).toHaveBeenCalledTimes(1);
      expect(fileOnlyDeliveryPending()).toBe(false);
    });

    /** Drive a push whose every config.get/apply fails with `error` into its fallback. */
    async function pushIntoFallback(error: string, failOn: "get" | "apply"): Promise<void> {
      mockGetClient.mockReturnValue({ config: { get: mockConfigGet, apply: mockConfigApply } });
      if (failOn === "get") mockConfigGet.mockRejectedValue(new Error(error));
      else {
        mockConfigGet.mockResolvedValue({ hash: "h" });
        mockConfigApply.mockRejectedValue(new Error(error));
      }
      pushConfigInBackground(JSON.stringify({ gateway: { mode: "local" } }));
      // Only until the fallback: further, and a follow-up would already fire
      // against mocks that still fail.
      for (let i = 0; i < 40 && !fileOnlyDeliveryPending(); i++) {
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(fileOnlyDeliveryPending(), "precondition: it fell back").toBe(true);
    }
    /** OpenClaw accepts again; how many applies land over the next `minutes`. */
    async function appliesOver(minutes: number): Promise<number> {
      mockConfigGet.mockReset().mockResolvedValue({ hash: "h" });
      mockConfigApply.mockReset().mockResolvedValue(undefined);
      for (let i = 0; i < minutes; i++) await vi.advanceTimersByTimeAsync(60_000);
      return mockConfigApply.mock.calls.length;
    }

    it.each([
      ["OpenClaw was not connected", "Not connected to OpenClaw Gateway", "get"],
      ["config.apply timed out", "Request config.apply timed out", "apply"],
    ] as const)("queues a follow-up when %s", async (_why, error, failOn) => {
      vi.useFakeTimers();
      try {
        await pushIntoFallback(error, failOn);
        expect(await appliesOver(2)).toBe(1);
        expect(fileOnlyDeliveryPending()).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    // OpenClaw 2026.7.1 refuses these for good (config-*.js / io-*.js /
    // redact-snapshot-*.js): retrying would only repeat the refusal.
    it.each([
      ["a schema issue", "invalid config: agents.list.0.model"],
      [
        "a refused write",
        "Config write rejected: /root/.openclaw/openclaw.json (gateway-mode-removed)",
      ],
      [
        "a redaction sentinel",
        'Sentinel value "__OPENCLAW_REDACTED__" in key models.x.apiKey is not valid as real data',
      ],
    ])("queues no follow-up for %s", async (_what, error) => {
      vi.useFakeTimers();
      try {
        await pushIntoFallback(error, "apply");
        expect(await appliesOver(30)).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ends a running follow-up chain when OpenClaw refuses the config itself", async () => {
      vi.useFakeTimers();
      try {
        await pushIntoFallback("rate limit exceeded for config.apply; retry after 1s", "apply");
        // The follow-up's push is refused as invalid: retrying it would be
        // refused the same way, so the chain stops instead of re-arming.
        mockConfigApply.mockReset().mockRejectedValue(new Error("invalid config: models.x"));
        for (let i = 0; i < 3; i++) await vi.advanceTimersByTimeAsync(60_000);
        const refused = mockConfigApply.mock.calls.length;
        expect(refused, "precondition: the follow-up ran").toBeGreaterThan(0);

        for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(60_000);
        expect(mockConfigApply.mock.calls.length).toBe(refused);
      } finally {
        vi.useRealTimers();
      }
    });

    // A refusal that is not transient (a validation error) would be refused
    // again: the file stays unconfirmed, but nothing is retried on a timer.
    it("queues no follow-up when the apply failed for a reason that would not pass", async () => {
      mockGetClient.mockReturnValue({ config: { get: mockConfigGet, apply: mockConfigApply } });
      mockConfigGet.mockResolvedValue({ hash: "h" });
      mockConfigApply.mockRejectedValue(new Error("invalid config: agents.list.0.model"));
      vi.useFakeTimers();
      try {
        pushConfigInBackground(JSON.stringify({ gateway: { mode: "local" } }));
        for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(2_000);
        expect(fileOnlyDeliveryPending(), "precondition: it fell back").toBe(true);
        const attempts = mockConfigApply.mock.calls.length;

        for (let i = 0; i < 30; i++) await vi.advanceTimersByTimeAsync(60_000);

        expect(mockConfigApply.mock.calls.length).toBe(attempts);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stays pending when the push that applied was superseded before it answered", async () => {
      noteFileOnlyDelivery();
      mockGetClient.mockReturnValue({ config: { get: mockConfigGet, apply: mockConfigApply } });
      mockConfigGet.mockResolvedValue({ hash: "h" });
      let answerOlder: () => void = () => {};
      let answerNewer: () => void = () => {};
      mockConfigApply
        .mockImplementationOnce(() => new Promise<void>((r) => (answerOlder = r)))
        .mockImplementationOnce(() => new Promise<void>((r) => (answerNewer = r)));

      pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));
      await drainBackgroundCoroutine();
      pushConfigInBackground(JSON.stringify({ env: { X: "2" } }));
      await drainBackgroundCoroutine();
      // The newer push waits for the older one's apply (trackConfigWrite).
      expect(mockConfigApply, "precondition: the older push is applying").toHaveBeenCalledTimes(1);

      answerOlder();
      await drainBackgroundCoroutine();
      expect(fileOnlyDeliveryPending(), "the older push no longer speaks for the file").toBe(true);
      expect(mockConfigApply, "precondition: the newer push is applying").toHaveBeenCalledTimes(2);

      answerNewer();
      await drainBackgroundCoroutine();
      expect(fileOnlyDeliveryPending()).toBe(false);
    });

    it("is trusted to openclaw.json again once a push reached OpenClaw's runtime", async () => {
      await regenerateIntoFileFallback();
      mockConfigGet.mockReset().mockImplementation(async () => configGetReadingTheFile());
      mockConfigApply.mockReset().mockResolvedValue(undefined);
      await regenerateOpenClawConfig();
      await drainBackgroundCoroutine();
      expect(mockConfigApply, "precondition: the change was pushed").toHaveBeenCalledTimes(1);

      // An unchanged regenerate is back on the fast path: no config.get, no
      // config.apply slot spent on a config OpenClaw already runs.
      mockConfigGet.mockClear();
      mockConfigApply.mockClear();
      await regenerateOpenClawConfig();
      await drainBackgroundCoroutine();

      expect(mockConfigGet).not.toHaveBeenCalled();
      expect(mockConfigApply).not.toHaveBeenCalled();
    });
  });
});

describe("sanitizeOpenClawConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
  });

  it("removes stale pinchy-* plugins from allow that have no entries", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local" },
        plugins: {
          allow: ["pinchy-files", "pinchy-audit", "pinchy-odoo", "telegram"],
          entries: {
            "pinchy-audit": { enabled: true, config: {} },
          },
        },
      })
    );

    const changed = sanitizeOpenClawConfig();

    expect(changed).toBe(true);
    const written = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(written.plugins.allow).toContain("pinchy-audit");
    expect(written.plugins.allow).toContain("telegram");
    expect(written.plugins.allow).not.toContain("pinchy-files");
    expect(written.plugins.allow).not.toContain("pinchy-odoo");
  });

  it("returns false and does not write when allow list is already clean", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local" },
        plugins: {
          allow: ["pinchy-audit", "telegram"],
          entries: {
            "pinchy-audit": { enabled: true, config: {} },
          },
        },
      })
    );

    const changed = sanitizeOpenClawConfig();

    expect(changed).toBe(false);
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it("returns false when config file does not exist", () => {
    mockedExistsSync.mockReturnValue(false);

    const changed = sanitizeOpenClawConfig();

    expect(changed).toBe(false);
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });
});

describe("seedRestartClassOverridesIfMissing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
  });

  it("writes every override when the file is empty / missing", () => {
    // Bind-mount-empty scenario: e.g. Pinchy on the host writing into
    // /tmp/pinchy-integration-openclaw before OC's first start, where the
    // bind-mount target doesn't carry the image's baked-in config.
    mockedReadFileSync.mockImplementation(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const changed = seedRestartClassOverridesIfMissing();

    expect(changed).toBe(true);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenAtomic).toBeDefined();
    const written = JSON.parse(String(writtenAtomic![1]));
    expect(written.gateway?.controlUi?.enabled).toBe(false);
    // allowedOrigins must be seeded too: OpenClaw enriches it in memory only,
    // so leaving it absent makes every later regenerate drop it and trigger a
    // restart-class diff.
    expect(written.gateway?.controlUi?.allowedOrigins).toEqual([
      "http://localhost:18789",
      "http://127.0.0.1:18789",
    ]);
    expect(written.discovery?.mdns?.mode).toBe("off");
    expect(written.update?.checkOnStart).toBe(false);
    // The canvas host lives in the bundled `canvas` plugin since OpenClaw 2026.8.
    expect(written.plugins?.entries?.canvas?.config?.host?.enabled).toBe(false);
    expect(written.canvasHost).toBeUndefined();
    // Workspace terminals (OpenClaw 2026.7.1+) are a restart-class gateway field;
    // seed them off up front so the first regenerate isn't a missing-then-added
    // diff that triggers a SIGUSR1 restart.
    expect(written.gateway?.terminal?.enabled).toBe(false);
    // Part of the restart-class `gateway` block too.
    expect(written.gateway?.cliAgents?.enabled).toBe(false);
    // OpenClaw has no reload rule for `attachments` (root `media` until
    // 2026.7), so the first regenerate adding ttlHours would restart the
    // gateway — seed it up front too.
    expect(written.attachments?.ttlHours).toBe(48);
    expect(written.media).toBeUndefined();
    // OpenClaw refuses to start on a config without gateway.mode, and adding
    // mode/bind in the first regenerate is a restart-class `gateway` diff.
    expect(written.gateway?.mode).toBe("local");
    expect(written.gateway?.bind).toBe("lan");
    // Keeps the globally installed pinchy-* plugins off until the wizard's
    // regenerate writes them with their config.
    expect(written.plugins?.allow).toEqual(["document-extract", "llama-cpp", "memory-core"]);
  });

  // OpenClaw starts on this file before any regenerate. Without the marker it
  // treats the built-in Workshop as not yet migrated: it ignores the entry that
  // switches self-learning off and refuses later writes that touch `plugins`.
  it("switches Skill Workshop off and marks its policy as migrated", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({ meta: { lastTouchedVersion: "2026.9.2" } })
    );

    expect(seedRestartClassOverridesIfMissing()).toBe(true);

    const written = JSON.parse(String(findOpenClawConfigWrite(mockedWriteFileSync)![1]));
    expect(written.plugins.entries["skill-workshop"].config.autonomous.mode).toBe("off");
    expect(written.meta).toEqual({
      lastTouchedVersion: "2026.9.2",
      migrations: { skillWorkshopPlugin: true },
    });
  });

  it("seeds attachments.ttlHours when it is missing and keeps OpenClaw's attachments siblings", () => {
    // The seed must add ttlHours without dropping fields OpenClaw may have
    // enriched under `attachments`.
    const existing = {
      gateway: {
        mode: "local",
        bind: "lan",
        controlUi: {
          enabled: false,
          allowedOrigins: ["http://localhost:18789", "http://127.0.0.1:18789"],
        },
        terminal: { enabled: false },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      plugins: { entries: { canvas: { config: { host: { enabled: false } } } } },
      memory: { search: { provider: "local", local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH } } },
      attachments: { maxBytes: 1024 },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    const changed = seedRestartClassOverridesIfMissing();

    expect(changed).toBe(true);
    const written = JSON.parse(String(findOpenClawConfigWrite(mockedWriteFileSync)![1]));
    expect(written.attachments).toEqual({ maxBytes: 1024, ttlHours: 48 });
  });

  it("seeds the chat retention and keeps the rest of session and its maintenance", () => {
    const existing = {
      ...allOverridesCorrect(),
      session: { notifyOnCreate: false, maintenance: { maxDiskBytes: "20gb" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    expect(seedRestartClassOverridesIfMissing()).toBe(true);

    const written = JSON.parse(String(findOpenClawConfigWrite(mockedWriteFileSync)![1]));
    expect(written.session).toEqual({
      notifyOnCreate: false,
      maintenance: { maxDiskBytes: "20gb", preserveRecent: "36500d" },
    });
  });

  // One fixture per guard condition: every override correct except one. Each row
  // fails if its condition is dropped from the seed's skip check — a fixture
  // that misses two fields would stay green with either condition gone.
  const allOverridesCorrect = () => ({
    meta: { migrations: { skillWorkshopPlugin: true } },
    gateway: {
      mode: "local",
      bind: "lan",
      controlUi: {
        enabled: false,
        allowedOrigins: ["http://localhost:18789", "http://127.0.0.1:18789"],
      },
      terminal: { enabled: false },
      cliAgents: { enabled: false },
    },
    discovery: { mdns: { mode: "off" } },
    update: { checkOnStart: false },
    plugins: {
      allow: ["document-extract", "llama-cpp", "memory-core"],
      entries: {
        canvas: { config: { host: { enabled: false } } },
        "skill-workshop": { config: { autonomous: { mode: "off" } } },
      },
    },
    attachments: { ttlHours: 48 },
    memory: { search: { provider: "local", local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH } } },
    session: { maintenance: { preserveRecent: "36500d" } },
  });
  type Fixture = ReturnType<typeof allOverridesCorrect>;
  const onlyOneOverrideOff: Array<{
    field: string;
    breakIt: (cfg: Fixture) => void;
    expectFixed: (written: Fixture) => void;
  }> = [
    {
      field: "gateway.mode (missing)",
      breakIt: (c) => delete (c.gateway as Partial<Fixture["gateway"]>).mode,
      expectFixed: (w) => expect(w.gateway.mode).toBe("local"),
    },
    {
      field: "gateway.bind",
      breakIt: (c) => (c.gateway.bind = "loopback"),
      expectFixed: (w) => expect(w.gateway.bind).toBe("lan"),
    },
    {
      field: "gateway.controlUi.enabled",
      breakIt: (c) => (c.gateway.controlUi.enabled = true),
      expectFixed: (w) => expect(w.gateway.controlUi.enabled).toBe(false),
    },
    {
      field: "gateway.cliAgents.enabled",
      breakIt: (c) => (c.gateway.cliAgents.enabled = true),
      expectFixed: (w) => expect(w.gateway.cliAgents.enabled).toBe(false),
    },
    {
      field: "discovery.mdns.mode",
      breakIt: (c) => (c.discovery.mdns.mode = "auto"),
      expectFixed: (w) => expect(w.discovery.mdns.mode).toBe("off"),
    },
    {
      field: "update.checkOnStart",
      breakIt: (c) => (c.update.checkOnStart = true),
      expectFixed: (w) => expect(w.update.checkOnStart).toBe(false),
    },
    {
      field: "the canvas plugin's host.enabled",
      breakIt: (c) => (c.plugins.entries.canvas.config.host.enabled = true),
      expectFixed: (w) => expect(w.plugins.entries.canvas.config.host.enabled).toBe(false),
    },
    {
      // OpenClaw 2026.9 enables every globally installed plugin when there is
      // no allow-list, and validates its config — `{}` before the setup wizard,
      // which fails each Pinchy plugin's required fields. The gateway then
      // refuses to start, so the wizard is never reached.
      field: "plugins.allow (missing)",
      breakIt: (c) => delete (c.plugins as Partial<Fixture["plugins"]>).allow,
      expectFixed: (w) =>
        expect(w.plugins.allow).toEqual(["document-extract", "llama-cpp", "memory-core"]),
    },
    {
      field: "attachments.ttlHours",
      breakIt: (c) => (c.attachments.ttlHours = 12),
      expectFixed: (w) => expect(w.attachments.ttlHours).toBe(48),
    },
    {
      // OpenClaw's session maintenance runs on the gateway's own writes. On an
      // upgrade it can start on the old file and drop or archive a chat that
      // idled 30 days before Pinchy regenerates the config.
      field: "session.maintenance.preserveRecent",
      breakIt: (c) => (c.session.maintenance.preserveRecent = "7d"),
      expectFixed: (w) => expect(w.session.maintenance.preserveRecent).toBe("36500d"),
    },
    {
      field: "memory.search.local.modelPath",
      breakIt: (c) => (c.memory.search.local.modelPath = "/models/other.gguf"),
      expectFixed: (w) => expect(w.memory.search.local.modelPath).toBe(MEMORY_EMBEDDING_MODEL_PATH),
    },
  ];
  for (const row of onlyOneOverrideOff) {
    it(`writes when only ${row.field} is off`, () => {
      const existing = allOverridesCorrect();
      row.breakIt(existing);
      mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

      expect(seedRestartClassOverridesIfMissing()).toBe(true);
      row.expectFixed(JSON.parse(String(findOpenClawConfigWrite(mockedWriteFileSync)![1])));
    });
  }

  it("moves the keys OpenClaw 2026.8/9 retired before OpenClaw starts (upgrade from an earlier Pinchy)", () => {
    // OpenClaw 2026.9's loader rejects these, and its gateway refuses to start
    // on a file that carries them; only `openclaw doctor` migrates them. Pinchy
    // boots first (the OpenClaw container waits for it), so the boot seed is
    // the one place an upgraded install's file can be fixed before OpenClaw
    // reads it — the first regenerate runs only once OpenClaw is up.
    const { attachments: _attachments, plugins: _plugins, ...overrides } = allOverridesCorrect();
    const existing = {
      ...overrides,
      plugins: { allow: ["pinchy-audit"], entries: { "pinchy-audit": { enabled: true } } },
      canvasHost: { enabled: false },
      media: { ttlHours: 48 },
      agents: {
        defaults: {
          contextTokens: 262144,
          memorySearch: { provider: "local", local: { modelPath: "/models/x.gguf" } },
          compaction: { memoryFlush: { enabled: false } },
        },
        list: [
          { id: "smithers", name: "Smithers", contextTokens: 1000 },
          { id: "kb", name: "KB" },
        ],
      },
      memory: { backend: "builtin" },
      bindings: [
        { agentId: "smithers", match: { channel: "telegram", peer: { kind: "dm", id: "1" } } },
        { agentId: "kb", match: { channel: "telegram", accountId: "kb" } },
      ],
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    expect(seedRestartClassOverridesIfMissing()).toBe(true);
    const written = JSON.parse(String(findOpenClawConfigWrite(mockedWriteFileSync)![1]));

    expect(written.canvasHost).toBeUndefined();
    expect(written.media).toBeUndefined();
    expect(written.plugins.entries.canvas.config.host.enabled).toBe(false);
    expect(written.plugins.entries["pinchy-audit"]).toEqual({ enabled: true });
    // An allow-list the file already has is the regenerate's to change: it
    // orders it, and a reorder is a restart-class diff.
    expect(written.plugins.allow).toEqual(["pinchy-audit"]);
    expect(written.attachments.ttlHours).toBe(48);
    // Moved, then pinned to the bundled model as every regenerate does.
    expect(written.memory).toEqual({
      backend: "builtin",
      search: { provider: "local", local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH } },
    });
    expect(written.agents.list).toBeUndefined();
    expect(written.agents.ownership).toBe("explicit");
    expect(written.agents.entries).toEqual({ smithers: { name: "Smithers" }, kb: { name: "KB" } });
    expect(written.agents.defaults).toEqual({ compaction: { memoryFlush: { enabled: false } } });
    expect(written.bindings[0].match.peer).toEqual({ kind: "direct", id: "1" });
    expect(written.bindings[1]).toEqual(existing.bindings[1]);
  });

  it("removes the heartbeat and skills.workshop keys OpenClaw 2026.11 retired (upgrade from Pinchy on 2026.9)", () => {
    // Both make the file invalid for the 2026.12 gateway, and an install coming
    // from 2026.9 carries them in the keyed `agents.entries` layout.
    const existing = {
      ...allOverridesCorrect(),
      agents: {
        ownership: "explicit",
        defaults: { heartbeat: { agentId: "a" }, thinkingDefault: "low" },
        entries: {
          a: { name: "A", heartbeat: { every: "0m" } },
          b: { name: "B", heartbeat: { every: "0m" } },
        },
      },
      skills: { workshop: { autonomous: { mode: "off" } }, load: { extraDirs: ["/x"] } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    expect(seedRestartClassOverridesIfMissing()).toBe(true);
    const written = JSON.parse(String(findOpenClawConfigWrite(mockedWriteFileSync)![1]));

    expect(written.agents.entries).toEqual({ a: { name: "A" }, b: { name: "B" } });
    expect(written.agents.ownership).toBe("explicit");
    expect(written.agents.defaults).toEqual({ thinkingDefault: "low" });
    expect(written.skills).toEqual({ load: { extraDirs: ["/x"] } });
  });

  it("does not rewrite a file already in OpenClaw 2026.9's layout", () => {
    // The migration must be a no-op on a current file, or every boot writes.
    const existing = {
      ...allOverridesCorrect(),
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
      bindings: [
        { agentId: "a", match: { channel: "telegram", peer: { kind: "direct", id: "1" } } },
      ],
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    expect(seedRestartClassOverridesIfMissing()).toBe(false);
    expect(findOpenClawConfigWrite(mockedWriteFileSync)).toBeUndefined();
  });

  it("refuses to seed (no write) when openclaw.json is EACCES", () => {
    // readExistingConfig throws on a persistent EACCES (OpenClaw's 0600
    // restart-write window) precisely so callers don't treat the file as empty:
    // writing the overrides onto `{}` would replace agents, models, plugins,
    // secrets and the gateway token with just the overrides.
    mockedReadFileSync.mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });

    expect(seedRestartClassOverridesIfMissing()).toBe(false);
    expect(findOpenClawConfigWrite(mockedWriteFileSync)).toBeUndefined();
  });

  it("returns false (no write) when file already has all overrides — production case", () => {
    // Production case: Docker-managed named volume populated from the image's
    // baked-in `config/openclaw.json` already carries these. No write needed.
    const existing = {
      meta: { migrations: { skillWorkshopPlugin: true } },
      gateway: {
        mode: "local",
        bind: "lan",
        controlUi: {
          enabled: false,
          allowedOrigins: ["http://localhost:18789", "http://127.0.0.1:18789"],
        },
        terminal: { enabled: false },
        cliAgents: { enabled: false },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      plugins: {
        allow: ["document-extract", "llama-cpp", "memory-core"],
        entries: {
          canvas: { config: { host: { enabled: false } } },
          "skill-workshop": { config: { autonomous: { mode: "off" } } },
        },
      },
      attachments: { ttlHours: 48 },
      memory: { search: { provider: "local", local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH } } },
      session: { maintenance: { preserveRecent: "36500d" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    const changed = seedRestartClassOverridesIfMissing();

    expect(changed).toBe(false);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenAtomic).toBeUndefined();
  });

  it("seeds controlUi.allowedOrigins when the file disables controlUi but omits it (upgrade case)", () => {
    // Pre-2026.5.28 Pinchy wrote controlUi.enabled=false WITHOUT allowedOrigins.
    // On upgrade, OpenClaw seeds allowedOrigins in memory only; if Pinchy never
    // persists it, the next regenerate drops the field and OC restarts. The seed
    // must add it even when every other override is already correct.
    const existing = {
      gateway: {
        mode: "local",
        bind: "lan",
        controlUi: { enabled: false },
        terminal: { enabled: false },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      plugins: { entries: { canvas: { config: { host: { enabled: false } } } } },
      attachments: { ttlHours: 48 },
      memory: { search: { provider: "local", local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH } } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    const changed = seedRestartClassOverridesIfMissing();

    expect(changed).toBe(true);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    const written = JSON.parse(String(writtenAtomic![1]));
    expect(written.gateway.controlUi.enabled).toBe(false);
    expect(written.gateway.controlUi.allowedOrigins).toEqual([
      "http://localhost:18789",
      "http://127.0.0.1:18789",
    ]);
  });

  it("seeds gateway.terminal.enabled:false when the file omits it (2026.7.1 upgrade case)", () => {
    // Pre-2026.7.1 configs have no gateway.terminal block. On upgrade, Pinchy's
    // next regenerate adds gateway.terminal.enabled — a missing-then-added change
    // on the restart-class `gateway` path that triggers a SIGUSR1 restart cascade.
    // The seed must add it up front even when every other override is correct.
    const existing = {
      gateway: {
        mode: "local",
        bind: "lan",
        controlUi: {
          enabled: false,
          allowedOrigins: ["http://localhost:18789", "http://127.0.0.1:18789"],
        },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      plugins: { entries: { canvas: { config: { host: { enabled: false } } } } },
      attachments: { ttlHours: 48 },
      memory: { search: { provider: "local", local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH } } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    const changed = seedRestartClassOverridesIfMissing();

    expect(changed).toBe(true);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    const written = JSON.parse(String(writtenAtomic![1]));
    expect(written.gateway.terminal.enabled).toBe(false);
  });

  it("pins gateway.mode/bind when they differ and every other override is correct", () => {
    // OpenClaw refuses to start on a config without gateway.mode, and a
    // regenerate that changes mode/bind is a restart-class `gateway` diff.
    // buildGatewayBlock always writes local/lan, so the seed must too.
    const existing = {
      gateway: {
        mode: "local",
        bind: "loopback",
        controlUi: {
          enabled: false,
          allowedOrigins: ["http://localhost:18789", "http://127.0.0.1:18789"],
        },
        terminal: { enabled: false },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      plugins: { entries: { canvas: { config: { host: { enabled: false } } } } },
      attachments: { ttlHours: 48 },
      memory: { search: { provider: "local", local: { modelPath: MEMORY_EMBEDDING_MODEL_PATH } } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    const changed = seedRestartClassOverridesIfMissing();

    expect(changed).toBe(true);
    const written = JSON.parse(String(findOpenClawConfigWrite(mockedWriteFileSync)![1]));
    expect(written.gateway.mode).toBe("local");
    expect(written.gateway.bind).toBe("lan");
  });

  it("matches entrypoint.sh's minimal seed to the gateway constants the regenerate writes", async () => {
    // The production image's entrypoint writes a minimal openclaw.json when the
    // volume has none (pinchy mounts the volume first, so the OpenClaw image's
    // baked config never lands). If its mode/bind drift from what
    // buildGatewayBlock writes, the first regenerate is a gateway restart.
    expect(await readEntrypointSeed()).toEqual({
      gateway: { mode: OPENCLAW_GATEWAY_MODE, bind: OPENCLAW_GATEWAY_BIND },
    });
  });

  it("preserves existing fields outside the restart-class paths", () => {
    // Don't clobber other Pinchy/OC state — only flip the restart-class
    // overrides. The agents/plugins/secrets/models blocks must round-trip
    // unchanged.
    const existing = {
      meta: { version: "5.3.0", lastTouchedAt: "T1" },
      gateway: {
        mode: "local",
        bind: "loopback", // needs flip
        auth: { mode: "token", token: "preserved-token" },
        controlUi: { enabled: true, allowedOrigins: ["http://localhost:18789"] },
      },
      discovery: { mdns: { mode: "auto" } }, // OC default — needs flip
      // update + canvas host + attachments missing entirely
      agents: { entries: { "preserved-agent": { name: "Preserved" } } },
      plugins: { allow: ["pinchy-audit"], entries: { "pinchy-audit": { enabled: true } } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    seedRestartClassOverridesIfMissing();

    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    const written = JSON.parse(String(writtenAtomic![1]));

    // Restart-class overrides flipped to Pinchy values:
    expect(written.gateway.mode).toBe("local");
    expect(written.gateway.bind).toBe("lan");
    expect(written.gateway.controlUi.enabled).toBe(false);
    expect(written.discovery.mdns.mode).toBe("off");
    expect(written.update.checkOnStart).toBe(false);
    expect(written.plugins.entries.canvas.config.host.enabled).toBe(false);
    expect(written.attachments.ttlHours).toBe(48);

    // Non-restart-class fields preserved byte-for-byte; meta gains the marker:
    expect(written.meta).toEqual({ ...existing.meta, migrations: { skillWorkshopPlugin: true } });
    expect(written.gateway.auth).toEqual(existing.gateway.auth);
    expect(written.gateway.controlUi.allowedOrigins).toEqual(["http://localhost:18789"]);
    expect(written.agents).toEqual(existing.agents);
    expect(written.plugins.allow).toEqual(existing.plugins.allow);
    expect(written.plugins.entries["pinchy-audit"]).toEqual(
      existing.plugins.entries["pinchy-audit"]
    );
  });

  it("still seeds when the on-disk config carries a legacy plaintext provider key (#884)", () => {
    // Installs upgraded from a pre-SecretRef Pinchy (which wrote a top-level
    // `env` block holding raw provider keys) still carry that block, and keep
    // a plaintext models.providers.*.apiKey whenever the healing regenerate
    // never completes — e.g. the apsa box, whose regenerate died on an
    // unmounted secrets volume (#878).
    //
    // The seed spreads the whole on-disk config through verbatim, so the
    // absolute plaintext guard rejected the entire write:
    //   [pinchy] Failed to seed restart-class overrides: plaintext secret
    //   detected in config: env.OLLAMA_CLOUD_API_KEY matches ollama-cloud
    // Rejecting it never removed the secret — it only meant the four
    // restart-class overrides were silently never applied, on every boot.
    // The guard judges what a write INTRODUCES, not what it inherits.
    const legacyKey = "d09762adf39c4d1cbdca5f5fc7ca13d5.JyGHlyB0m9yYcpIVkavQIBH7";
    const existing = {
      gateway: { mode: "local", bind: "lan" },
      env: { OLLAMA_CLOUD_API_KEY: legacyKey },
      models: { providers: { "ollama-cloud": { apiKey: legacyKey } } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    const changed = seedRestartClassOverridesIfMissing();

    expect(changed).toBe(true);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenAtomic).toBeDefined();
    const written = JSON.parse(String(writtenAtomic![1]));
    expect(written.gateway.controlUi.enabled).toBe(false);
    expect(written.gateway.terminal.enabled).toBe(false);
    expect(written.discovery.mdns.mode).toBe("off");
    expect(written.update.checkOnStart).toBe(false);
    expect(written.plugins.entries.canvas.config.host.enabled).toBe(false);

    // The pre-existing blocks ride through untouched — the seed heals the
    // restart-class fields, it does not silently drop provider config.
    expect(written.env).toEqual(existing.env);
    expect(written.models).toEqual(existing.models);
  });

  // The seed exists so the first real regenerate is a HOT reload. Every field it
  // misses becomes a restart-class diff on a fresh install — and an in-process
  // gateway restart aborts whatever run is in flight ("Agent run belongs to a
  // stale gateway lifecycle"). `media.ttlHours` was exactly such a miss: build.ts
  // has written it since the media-TTL change, the seed and the baked config never
  // did, and OpenClaw has no reload rule for `media`, so it restarts. The
  // integration suite lost a user's message to it (CI run 41569393728).
  //
  // A list of "the restart-class fields" is the hand-maintained mirror that
  // missed it, so these tests ask OpenClaw instead: the installed binary's own
  // reload planner, plus the reload rules of its default-enabled bundled plugins,
  // judge the diff between the booted baseline and the first post-wizard
  // regenerate.
  describe("first post-wizard regenerate is not restart-class (OpenClaw's own reload planner)", () => {
    const readBaked = async (): Promise<Record<string, unknown>> => {
      const fsActual = await vi.importActual<typeof import("fs")>("fs");
      const pathMod = await import("path");
      return JSON.parse(
        fsActual.readFileSync(
          pathMod.resolve(__dirname, "../../../../../config/openclaw.json"),
          "utf-8"
        )
      ) as Record<string, unknown>;
    };

    // What is on the volume before Pinchy's boot seeds run. OpenClaw's own
    // startup writes nothing to it (2026.7.1: `loadGatewayStartupConfigSnapshot`
    // never persists, and an empty file stops it with "existing config is missing
    // gateway.mode"), so the seeded file IS the baseline its first reload diffs.
    //
    // All four converge on the same seeded baseline — that convergence is the
    // point. Each case still guards something different: the one without the
    // attachments TTL is the only case that fails if `needsAttachmentsTtl` is
    // dropped from the skip check
    // (in the others another override already forces the write), and the baked
    // one pins config/openclaw.json to the seed.
    const startingFiles: Array<{
      name: string;
      file: () => Promise<Record<string, unknown> | null>;
      expectNoSeedWrite?: boolean;
    }> = [
      // A production-image fresh install: pinchy mounts the shared volume first,
      // so the OpenClaw image's baked file never reaches it, and entrypoint.sh
      // writes its minimal seed. CI run 41569393728 started from this.
      { name: "entrypoint.sh's minimal seed (production image)", file: readEntrypointSeed },
      {
        name: "the baked config/openclaw.json (image copy-up)",
        file: readBaked,
        expectNoSeedWrite: true,
      },
      // The dev image and a host-run Pinchy have no entrypoint seed.
      { name: "no openclaw.json (dev image / host-run Pinchy)", file: async () => null },
      {
        // The seed baseline without the attachments TTL: every other override
        // present, no `attachments`. The seed is the only thing that adds it
        // here — this case fails if the seed stops doing so, which the
        // baked-config case cannot see.
        name: "a seed baseline without the attachments TTL",
        file: async () => {
          const { attachments: _attachments, ...rest } = await readBaked();
          return rest;
        },
      },
      // An upgraded install: the baked file as Pinchy on OpenClaw 2026.7 wrote
      // it (root `canvasHost` and `media`). The seed moves both before
      // OpenClaw starts; whatever it moves them to must already be what the
      // regenerate writes.
      {
        name: "the baked file as an earlier Pinchy wrote it (OpenClaw 2026.7 keys)",
        file: async () => {
          const { attachments: _attachments, plugins: _plugins, ...rest } = await readBaked();
          return { ...rest, canvasHost: { enabled: false }, media: { ttlHours: 48 } };
        },
      },
    ];

    const wizardProviders: Array<{ name: string; model: string; setting: Record<string, string> }> =
      [
        {
          name: "local Ollama",
          model: "ollama/llama3.2",
          setting: { ollama_local_url: "http://host.docker.internal:11434" },
        },
        {
          name: "Anthropic with an API key",
          model: "anthropic/claude-haiku-4-5-20251001",
          setting: { anthropic_api_key: "sk-ant-decrypted" },
        },
      ];

    for (const start of startingFiles) {
      for (const provider of wizardProviders) {
        it(`starting from ${start.name}, wizard on ${provider.name}`, async () => {
          // Boot, in bootInits order: restart-class seed, then the gateway token.
          const initial = await start.file();
          let onDisk: string | null = initial === null ? null : JSON.stringify(initial);
          mockedReadFileSync.mockImplementation(() => {
            if (onDisk === null) {
              throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
            }
            return onDisk;
          });
          const persistSeedWrite = () => {
            const write = findOpenClawConfigWrite(mockedWriteFileSync);
            if (write) onDisk = String(write[1]);
            mockedWriteFileSync.mockClear();
          };
          const seedWrote = seedRestartClassOverridesIfMissing();
          persistSeedWrite();
          // The baked file must already be what the seed would produce, or the
          // two have drifted apart.
          if (start.expectNoSeedWrite) expect(seedWrote).toBe(false);
          await seedGatewayTokenIfMissing();
          persistSeedWrite();
          const baseline = JSON.parse(onDisk ?? "{}") as Record<string, unknown>;

          // The setup wizard's regenerate: Smithers on the chosen provider.
          mockedDb.select.mockReturnValue({
            from: mockFrom([
              { id: "smithers", name: "Smithers", model: provider.model, createdAt: new Date() },
            ]),
          } as never);
          mockedGetSetting.mockImplementation(async (key: string) => provider.setting[key] ?? null);
          await regenerateOpenClawConfig();
          const next = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync)) as Record<
            string,
            unknown
          >;

          const planner = await loadOpenClawReloadPlanner();
          const changedPaths = planner.diffGatewayReloadPaths(
            baseline,
            next,
            planner.listConfigReloadRefinementPrefixes()
          );

          // The scenario must be real: a regenerate that rebuilt the baseline
          // unchanged would make the restart assertions pass on an empty diff.
          // 2026.9.2's watcher diffs with every reload-policy prefix as a
          // refinement boundary, so `agents` arrives as leaf paths while
          // `models` (not a policy prefix) stays whole.
          expect(changedPaths.some((path) => path === "agents" || path.startsWith("agents."))).toBe(
            true
          );
          expect(changedPaths).toEqual(expect.arrayContaining(["models"]));
          expect(
            planner.buildGatewayReloadPlan(changedPaths, {
              previousConfig: baseline,
              candidateConfig: next,
            }).restartReasons
          ).toEqual([]);
          expect(changedPaths.filter(planner.restartsViaPluginRule)).toEqual([]);
        });
      }
    }
  });
});

/**
 * The minimal openclaw.json that entrypoint.sh writes when the shared volume has
 * none — read from the script itself, so a change there is tested here. Throws if
 * the seed line can no longer be found.
 */
async function readEntrypointSeed(): Promise<Record<string, unknown>> {
  const fsActual = await vi.importActual<typeof import("fs")>("fs");
  const pathMod = await import("path");
  const script = fsActual.readFileSync(
    pathMod.resolve(__dirname, "../../../../../entrypoint.sh"),
    "utf-8"
  );
  const match = /printf '(\{.*\})\\n' > \/openclaw-config\/openclaw\.json/.exec(script);
  if (!match) {
    throw new Error("entrypoint.sh no longer seeds openclaw.json with a printf'd JSON literal.");
  }
  return JSON.parse(match[1]) as Record<string, unknown>;
}

/**
 * Load OpenClaw's REAL config-reload planner from the installed `openclaw`
 * package: `diffGatewayReloadPaths` + `listConfigReloadRefinementPrefixes` +
 * `buildGatewayReloadPlan`, the functions its config watcher runs to decide hot
 * reload vs gateway restart. They are not part of the public exports, so this
 * finds the bundled chunks and reads the export aliases from their
 * `export { … }` lines. As of 2026.9.2 the path diff lives in `config-diff-*`
 * and the plan in `config-reload-plan-*`. If a bump renames or restructures
 * them, this throws — the signal to re-verify the contract, never a silent
 * pass.
 *
 * The chunk's planner sees no plugin registry, but a running gateway merges the
 * `reload` rules of the plugins it loads, sorted with the base rules by prefix
 * length. `restartsViaPluginRule` covers that: it imports every bundled plugin
 * OpenClaw enables by default (`enabledByDefault: true`) and reports a path
 * whose longest-matching plugin rule is a restart. As of 2026.9.2 that is
 * browser only (`browser`, whose rules live in a sibling chunk — hence importing
 * the entry rather than reading its source); canvas declared
 * `plugins.enabled/allow/deny` restart rules through 2026.7.1 and declares none
 * in 2026.9.2, where the base catalog's `plugins` hot rule governs them. The
 * loader throws if a plugin that should declare static rules stops doing so, so
 * a rename or a move to runtime `registerReload()` is a red test rather than a
 * quietly smaller check. Third-party plugins Pinchy loads declare no reload
 * rules.
 *
 * This is a deliberate over-approximation: it assumes every default-enabled
 * plugin is loaded, while Pinchy's own `plugins.allow` keeps canvas out of a
 * configured gateway (CI shows `plugins.allow` changes hot-reloading there). It
 * matters only before Pinchy's first regenerate, when OpenClaw runs its
 * defaults. Today that diff touches `plugins` as a whole (the seeded file has
 * no `plugins` block), which no plugin rule matches. If a `plugins` block ever
 * reaches the seeded baseline, a red here means "check this against a real
 * gateway", not necessarily a proven restart.
 */
async function loadOpenClawReloadPlanner(): Promise<{
  diffGatewayReloadPaths: (prev: unknown, next: unknown, refinementPrefixes: string[]) => string[];
  listConfigReloadRefinementPrefixes: () => string[];
  buildGatewayReloadPlan: (
    paths: string[],
    options?: { previousConfig?: unknown; candidateConfig?: unknown }
  ) => { restartReasons: string[] };
  restartsViaPluginRule: (path: string) => boolean;
}> {
  const { createRequire } = await import("module");
  const { pathToFileURL } = await import("url");
  const pathMod = await import("path");
  const fsActual = await vi.importActual<typeof import("fs")>("fs");
  const require = createRequire(import.meta.url);
  const dist = pathMod.dirname(require.resolve("openclaw"));
  // The watcher's two halves live in different chunks as of 2026.9.2: the path
  // diff and the plan. Each loader below refuses an ambiguous or renamed
  // export rather than silently checking less.
  const loadChunkExport = async (chunkPattern: RegExp, name: string): Promise<unknown> => {
    const chunks = fsActual.readdirSync(dist).filter((n) => chunkPattern.test(n));
    if (chunks.length !== 1) {
      throw new Error(
        `Expected one ${chunkPattern.source} chunk in ${dist}, found ${String(chunks.length)} — re-verify the reload contract against the installed openclaw version.`
      );
    }
    const file = pathMod.join(dist, chunks[0]);
    const source = fsActual.readFileSync(file, "utf-8");
    const match = new RegExp(`\\b${name} as (\\w+)`).exec(source);
    if (!match) {
      throw new Error(`${chunks[0]} no longer exports ${name} — re-verify the reload contract.`);
    }
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const fn = mod[match[1]];
    if (typeof fn !== "function") {
      throw new Error(
        `${chunks[0]} exports ${name} as a non-function — re-verify the reload contract.`
      );
    }
    return fn;
  };
  const diffGatewayReloadPaths = await loadChunkExport(
    /^config-reload-plan-.*\.mjs$/,
    "diffGatewayReloadPaths"
  );
  const listConfigReloadRefinementPrefixes = await loadChunkExport(
    /^config-reload-plan-.*\.mjs$/,
    "listConfigReloadRefinementPrefixes"
  );
  const buildGatewayReloadPlan = await loadChunkExport(
    /^config-reload-plan-.*\.mjs$/,
    "buildGatewayReloadPlan"
  );

  type PluginRule = { prefix: string; restart: boolean };
  const pluginRules: PluginRule[] = [];
  const pluginsWithRules = new Set<string>();
  const extensions = pathMod.join(dist, "extensions");
  for (const dir of fsActual.readdirSync(extensions)) {
    const manifestPath = pathMod.join(extensions, dir, "openclaw.plugin.json");
    const indexPath = pathMod.join(extensions, dir, "index.js");
    if (!fsActual.existsSync(manifestPath) || !fsActual.existsSync(indexPath)) continue;
    const manifest = JSON.parse(fsActual.readFileSync(manifestPath, "utf-8")) as {
      enabledByDefault?: boolean;
    };
    if (manifest.enabledByDefault !== true) continue;
    const entry = (await import(pathToFileURL(indexPath).href)) as {
      default?: { reload?: Record<string, unknown> };
    };
    const reload = entry.default?.reload;
    if (reload === undefined) continue;
    for (const [key, restart] of [
      ["restartPrefixes", true],
      ["hotPrefixes", false],
      ["noopPrefixes", false],
    ] as const) {
      const prefixes = reload[key] ?? [];
      if (!Array.isArray(prefixes) || prefixes.some((p) => typeof p !== "string")) {
        throw new Error(
          `extensions/${dir} reload.${key} is not a string[] — re-verify the reload contract.`
        );
      }
      for (const prefix of prefixes as string[]) pluginRules.push({ prefix, restart });
      if ((prefixes as string[]).length > 0) pluginsWithRules.add(dir);
    }
  }
  // The plugins known to declare static reload rules in 2026.9.2. One of them
  // renaming its entry, dropping `reload`, or moving its rules into a runtime
  // `registerReload()` would otherwise shrink this check without failing it.
  // canvas declared plugins.* restart rules through 2026.7.1 and declares none
  // as of 2026.9.2; the base catalog's `plugins` hot rule now governs those.
  for (const expected of ["browser"]) {
    if (!pluginsWithRules.has(expected)) {
      throw new Error(
        `extensions/${expected} no longer declares static reload rules — re-verify the reload contract.`
      );
    }
  }
  if (!pluginRules.some((rule) => rule.restart)) {
    throw new Error(
      `No default-enabled bundled plugin in ${extensions} declares reload.restartPrefixes — re-verify the reload contract.`
    );
  }
  const restartsViaPluginRule = (path: string): boolean => {
    const matching = pluginRules
      .filter((rule) => path === rule.prefix || path.startsWith(`${rule.prefix}.`))
      .sort((a, b) => b.prefix.length - a.prefix.length);
    return matching[0]?.restart === true;
  };
  // The matcher must flag at least one rule it was handed, or the assertion
  // that uses it could never fail.
  if (!pluginRules.some((rule) => rule.restart && restartsViaPluginRule(rule.prefix))) {
    throw new Error("restartsViaPluginRule flags none of the plugin restart rules it loaded.");
  }

  return {
    diffGatewayReloadPaths: diffGatewayReloadPaths as (
      prev: unknown,
      next: unknown,
      refinementPrefixes: string[]
    ) => string[],
    listConfigReloadRefinementPrefixes: listConfigReloadRefinementPrefixes as () => string[],
    buildGatewayReloadPlan: buildGatewayReloadPlan as (
      paths: string[],
      options?: { previousConfig?: unknown; candidateConfig?: unknown }
    ) => { restartReasons: string[] },
    restartsViaPluginRule,
  };
}

describe("seedGatewayTokenIfMissing", () => {
  // Background: OC 2026.5.12+ strictly requires gateway.auth.token in
  // openclaw.json before it will bind on a non-loopback interface (log line:
  // "Refusing to bind gateway to lan without auth"). Earlier OC versions
  // self-bootstrapped a random token at first start when the field was
  // missing. With the new strict check, the OC container fails to start on
  // a fresh install (no setup wizard run yet) because no upstream writer
  // ever lands a token in the config — Pinchy gates regenerateOpenClawConfig()
  // behind isSetupComplete() and the wizard hasn't run.
  //
  // seedGatewayTokenIfMissing() closes this gap: it runs unconditionally in
  // bootInits() and lands gateway.auth.token = (DB token or freshly generated)
  // before markOpenClawConfigReady() unblocks the OC compose dependency.
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedGetSetting.mockResolvedValue(null);
  });

  it("writes gateway.auth.token AND auth.mode='token' when the file is empty / missing", async () => {
    // Fresh-install scenario: bind-mount target is empty (no baked-in config
    // got through), so the file doesn't exist yet. OC would refuse to start
    // until the wizard runs — except we seed the token here.
    //
    // Critically, we must seed `mode: "token"` together with the token.
    // Without it, the post-wizard regenerateOpenClawConfig() (which always
    // writes `auth: { mode: "token", token }`) produces a restart-class diff
    // at `gateway.auth.mode`, which forces an OC gateway restart that drops
    // all lazy pinchy-* plugins from the runtime (only `onStartup: true`
    // plugins survive). Matching the wizard's auth shape byte-for-byte at
    // seed time keeps the eventual post-wizard write a no-op restart-wise.
    mockedReadFileSync.mockImplementation(() => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });

    const changed = await seedGatewayTokenIfMissing();

    expect(changed).toBe(true);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenAtomic).toBeDefined();
    const written = JSON.parse(String(writtenAtomic![1]));
    expect(typeof written.gateway?.auth?.token).toBe("string");
    expect(written.gateway.auth.token.length).toBeGreaterThan(0);
    expect(written.gateway.auth.mode).toBe("token");
  });

  it("returns false (no write) when the token is already present", async () => {
    // Existing-install scenario: regenerateOpenClawConfig() has already
    // landed a token (post-wizard), or a previous bootInits() call already
    // seeded one. Don't churn the file.
    const existing = {
      gateway: { mode: "local", bind: "lan", auth: { token: "already-seeded-xyz" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    const changed = await seedGatewayTokenIfMissing();

    expect(changed).toBe(false);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenAtomic).toBeUndefined();
  });

  it("preserves existing fields outside gateway.auth.token", async () => {
    // Don't clobber other Pinchy/OC state — only land gateway.auth.token.
    // The file may already carry restart-class overrides written by
    // seedRestartClassOverridesIfMissing() in the same boot pass.
    const existing = {
      gateway: {
        mode: "local",
        bind: "lan",
        controlUi: { enabled: false },
      },
      discovery: { mdns: { mode: "off" } },
      update: { checkOnStart: false },
      plugins: { entries: { canvas: { config: { host: { enabled: false } } } } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existing));

    await seedGatewayTokenIfMissing();

    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    const written = JSON.parse(String(writtenAtomic![1]));

    // Token landed with full auth shape (mode + token) to avoid the
    // gateway.auth.mode restart-class diff from the eventual post-wizard
    // regenerateOpenClawConfig() write:
    expect(typeof written.gateway.auth?.token).toBe("string");
    expect(written.gateway.auth.token.length).toBeGreaterThan(0);
    expect(written.gateway.auth.mode).toBe("token");

    // Other restart-class fields and gateway settings preserved:
    expect(written.gateway.mode).toBe("local");
    expect(written.gateway.bind).toBe("lan");
    expect(written.gateway.controlUi.enabled).toBe(false);
    expect(written.discovery.mdns.mode).toBe("off");
    expect(written.update.checkOnStart).toBe(false);
    expect(written.plugins.entries.canvas.config.host.enabled).toBe(false);
  });

  it("refuses to write when readExistingConfig throws EACCES (avoids clobbering enriched OC state during chmod race, #314)", async () => {
    // OC's SIGUSR1 restart pipeline rewrites openclaw.json as root 0600;
    // start-openclaw.sh's permission watcher reopens it to 0666 within
    // milliseconds, but Pinchy (uid 999) can hit a window where read fails with
    // EACCES even though the file holds a fully-populated post-wizard
    // config. Catching that and seeding `{gateway: {auth: {token}}}` over
    // an empty `existing` would erase every OC-enriched block on disk —
    // exactly the regression integration test #00 ("PATCH agent with no
    // DB change must not modify openclaw.json") guards against. Skip
    // the seed in that case; the next bootInits run or the post-wizard
    // regenerate heals once chmod catches up.
    mockedReadFileSync.mockImplementation(() => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });

    const changed = await seedGatewayTokenIfMissing();

    expect(changed).toBe(false);
    const writtenAtomic = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenAtomic).toBeUndefined();
  });
});

describe("pinchy-web config", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedGetSetting.mockResolvedValue(null);
  });

  it("should include pinchy-web entry when web-search connection exists and agent has web tools", async () => {
    const agentsData = [
      {
        id: "web-agent",
        name: "Web Agent",
        model: "anthropic/claude-sonnet-4-6",
        allowedTools: ["pinchy_web_search", "pinchy_web_fetch"],
        pluginConfig: {
          "pinchy-web": {
            allowedDomains: ["docs.example.com"],
            language: "de",
            country: "at",
            freshness: "month",
          },
        },
        createdAt: new Date(),
      },
    ];

    const webSearchConnections = [
      {
        id: "ws-conn-1",
        type: "web-search",
        name: "Brave Search",
        description: "",
        credentials: JSON.stringify({ apiKey: "BSA-test-key" }),
        data: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // agents table
          return Object.assign(Promise.resolve(agentsData), {
            innerJoin: mockInnerJoin([]),
          });
        }
        // callCount 2 = agentConnectionPermissions (bare, no where/innerJoin)
        // callCount 3 = integrationConnections for active-connection dedup (where)
        // callCount 4 = integrationConnections for web-search (where)
        if (callCount === 4) {
          return Object.assign(Promise.resolve(webSearchConnections), {
            innerJoin: mockInnerJoin([]),
            where: vi.fn().mockResolvedValue(webSearchConnections),
          });
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-web"]).toBeDefined();
    expect(config.plugins.entries["pinchy-web"].enabled).toBe(true);
    // braveApiKey is fetched on demand via the credentials API — not in config (#209)
    expect(config.plugins.entries["pinchy-web"].config.braveApiKey).toBeUndefined();
    expect(config.plugins.entries["pinchy-web"].config.connectionId).toBe("ws-conn-1");
    expect(typeof config.plugins.entries["pinchy-web"].config.apiBaseUrl).toBe("string");
    expect(typeof config.plugins.entries["pinchy-web"].config.gatewayToken).toBe("string");
    expect(config.plugins.entries["pinchy-web"].config.agents["web-agent"]).toEqual({
      tools: ["pinchy_web_search", "pinchy_web_fetch"],
      allowedDomains: ["docs.example.com"],
      language: "de",
      country: "at",
      freshness: "month",
    });
    expect(config.plugins.allow).toContain("pinchy-web");
  });

  // #1297: page fetch needs no provider, so the plugin loads without one.
  it("includes pinchy-web without a connectionId when no web-search connection exists", async () => {
    const agentsData = [
      {
        id: "web-agent",
        name: "Web Agent",
        model: "anthropic/claude-sonnet-4-6",
        allowedTools: ["pinchy_web_search"],
        pluginConfig: null,
        createdAt: new Date(),
      },
    ];

    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(Promise.resolve(agentsData), {
            innerJoin: mockInnerJoin([]),
          });
        }
        // No web-search connections returned
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-web"]).toBeDefined();
    expect(config.plugins.entries["pinchy-web"].config).not.toHaveProperty("connectionId");
    expect(config.plugins.allow).toContain("pinchy-web");
  });

  it("should not include pinchy-web when connection exists but no agent has web tools", async () => {
    const agentsData = [
      {
        id: "plain-agent",
        name: "Plain Agent",
        model: "anthropic/claude-sonnet-4-6",
        allowedTools: ["pinchy_ls", "pinchy_read"],
        pluginConfig: { "pinchy-files": { allowed_paths: ["/data/docs/"] } },
        createdAt: new Date(),
      },
    ];

    const webSearchConnections = [
      {
        id: "ws-conn-1",
        type: "web-search",
        name: "Brave Search",
        description: "",
        credentials: JSON.stringify({ apiKey: "BSA-key" }),
        data: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(Promise.resolve(agentsData), {
            innerJoin: mockInnerJoin([]),
          });
        }
        if (callCount === 4) {
          return Object.assign(Promise.resolve(webSearchConnections), {
            innerJoin: mockInnerJoin([]),
            where: vi.fn().mockResolvedValue(webSearchConnections),
          });
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-web"]).toBeUndefined();
  });

  it("should only list pinchy_web_search when agent does not have pinchy_web_fetch", async () => {
    const agentsData = [
      {
        id: "search-only-agent",
        name: "Search Only",
        model: "anthropic/claude-sonnet-4-6",
        allowedTools: ["pinchy_web_search"],
        pluginConfig: null,
        createdAt: new Date(),
      },
    ];

    const webSearchConnections = [
      {
        id: "ws-conn-1",
        type: "web-search",
        name: "Brave Search",
        description: "",
        credentials: JSON.stringify({ apiKey: "BSA-key" }),
        data: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(Promise.resolve(agentsData), {
            innerJoin: mockInnerJoin([]),
          });
        }
        if (callCount === 4) {
          return Object.assign(Promise.resolve(webSearchConnections), {
            innerJoin: mockInnerJoin([]),
            where: vi.fn().mockResolvedValue(webSearchConnections),
          });
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.plugins.entries["pinchy-web"]).toBeDefined();
    expect(config.plugins.entries["pinchy-web"].config.agents["search-only-agent"].tools).toEqual([
      "pinchy_web_search",
    ]);
  });

  it("should pass through pluginConfig filter settings alongside tools", async () => {
    const agentsData = [
      {
        id: "filtered-agent",
        name: "Filtered Agent",
        model: "anthropic/claude-sonnet-4-6",
        allowedTools: ["pinchy_web_search", "pinchy_web_fetch"],
        pluginConfig: {
          "pinchy-web": {
            allowedDomains: ["example.com", "docs.example.com"],
            excludedDomains: ["evil.com"],
            language: "en",
            country: "us",
            freshness: "week",
          },
        },
        createdAt: new Date(),
      },
    ];

    const webSearchConnections = [
      {
        id: "ws-conn-1",
        type: "web-search",
        name: "Brave Search",
        description: "",
        credentials: JSON.stringify({ apiKey: "BSA-filter-key" }),
        data: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(Promise.resolve(agentsData), {
            innerJoin: mockInnerJoin([]),
          });
        }
        if (callCount === 4) {
          return Object.assign(Promise.resolve(webSearchConnections), {
            innerJoin: mockInnerJoin([]),
            where: vi.fn().mockResolvedValue(webSearchConnections),
          });
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    const agentConfig = config.plugins.entries["pinchy-web"].config.agents["filtered-agent"];
    expect(agentConfig).toEqual({
      tools: ["pinchy_web_search", "pinchy_web_fetch"],
      allowedDomains: ["example.com", "docs.example.com"],
      excludedDomains: ["evil.com"],
      language: "en",
      country: "us",
      freshness: "week",
    });
  });
});

describe("pinchy-web: credentials fetched on demand via Pinchy API (#209)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedGetSetting.mockResolvedValue(null);
  });

  it("writes only connectionId + apiBaseUrl + gatewayToken — no braveApiKey in openclaw.json", async () => {
    const agentsData = [
      {
        id: "web-agent",
        name: "Web Agent",
        model: "anthropic/claude-sonnet-4-6",
        allowedTools: ["pinchy_web_search"],
        pluginConfig: null,
        createdAt: new Date(),
      },
    ];

    const webSearchConnections = [
      {
        id: "ws-conn-42",
        type: "web-search",
        name: "Brave Search",
        description: "",
        credentials: JSON.stringify({ apiKey: "BSA-secret-key" }),
        data: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(Promise.resolve(agentsData), {
            innerJoin: mockInnerJoin([]),
          });
        }
        if (callCount === 4) {
          return Object.assign(Promise.resolve(webSearchConnections), {
            innerJoin: mockInnerJoin([]),
            where: vi.fn().mockResolvedValue(webSearchConnections),
          });
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    await regenerateOpenClawConfig();

    // openclaw.json must NOT contain the apiKey at all (#209): the plugin
    // fetches it on demand from /api/internal/integrations/<id>/credentials.
    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    const webPlugin = config.plugins.entries["pinchy-web"].config;
    expect(webPlugin.connectionId).toBe("ws-conn-42");
    expect(typeof webPlugin.apiBaseUrl).toBe("string");
    expect(typeof webPlugin.gatewayToken).toBe("string");
    // No braveApiKey, no SecretRef pointer.
    expect(webPlugin.braveApiKey).toBeUndefined();
    expect(written![1]).not.toContain("BSA-secret-key");
  });
});

describe("pinchy-odoo config size", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedGetSetting.mockResolvedValue(null);
  });

  it("should include only modelNames, not full schema with fields", async () => {
    const agentsData = [
      {
        id: "odoo-agent",
        name: "Odoo Agent",
        model: "anthropic/claude-haiku-4-5-20251001",
        allowedTools: ["odoo_read"],
        createdAt: new Date(),
      },
    ];

    const permissionsData = [
      {
        agent_connection_permissions: {
          agentId: "odoo-agent",
          connectionId: "conn-1",
          model: "sale.order",
          operation: "read",
        },
        integration_connections: {
          id: "conn-1",
          type: "odoo",
          name: "Test Odoo",
          description: "",
          credentials: JSON.stringify({
            url: "https://odoo.test",
            db: "test",
            uid: 2,
            apiKey: "key",
          }),
          data: {
            models: [
              {
                model: "sale.order",
                name: "Sales Orders",
                fields: [
                  { name: "id", string: "ID", type: "integer", required: true, readonly: true },
                ],
                access: { read: true, create: false, write: false, delete: false },
              },
              {
                model: "res.partner",
                name: "Contacts",
                fields: [
                  { name: "id", string: "ID", type: "integer", required: true, readonly: true },
                ],
                access: { read: true, create: true, write: true, delete: false },
              },
            ],
            lastSyncAt: "2026-04-01T00:00:00Z",
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    ];

    mockedDb.select.mockReturnValue(mockJoinedPermissionsDb(agentsData, permissionsData) as never);

    await regenerateOpenClawConfig();

    const writtenCall = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenCall).toBeDefined();
    const config = JSON.parse(writtenCall![1] as string);

    const odooConfig = config.plugins?.entries?.["pinchy-odoo"]?.config?.agents?.["odoo-agent"];
    expect(odooConfig).toBeDefined();

    // Should have modelNames (lightweight)
    expect(odooConfig.modelNames).toEqual({ "sale.order": "Sales Orders" });

    // Should NOT have full schema with fields
    expect(odooConfig.schema).toBeUndefined();

    // The odoo entry should be small (no field definitions bloating it).
    // Measured on the entry rather than the whole file, so blocks the file
    // carries for other reasons (the llama-server provider, say) don't eat
    // this budget.
    const odooEntrySize = JSON.stringify(config.plugins.entries["pinchy-odoo"]).length;
    expect(odooEntrySize).toBeLessThan(5000); // Without schema: well under 1KB. With schema it would be 100KB+
  });

  it("does not decrypt Odoo connection credentials at config-write time", async () => {
    // Since #209: credential decryption happens lazily in the
    // /api/internal/integrations/:id/credentials endpoint when the plugin
    // asks for credentials — never in regenerateOpenClawConfig itself.
    // This means ENCRYPTION_KEY rotation does NOT brick the openclaw.json
    // generation: the config still gets the connectionId, and only the
    // first plugin tool call surfaces the decryption error to the user.
    const agentsData = [
      {
        id: "odoo-agent",
        name: "Odoo Agent",
        model: "anthropic/claude-haiku-4-5-20251001",
        allowedTools: ["odoo_read"],
        createdAt: new Date(),
      },
    ];

    const permissionsData = [
      {
        agent_connection_permissions: {
          agentId: "odoo-agent",
          connectionId: "conn-odoo",
          model: "sale.order",
          operation: "read",
        },
        integration_connections: {
          id: "conn-odoo",
          type: "odoo",
          name: "Some Odoo",
          description: "",
          credentials: "POISONED_BY_KEY_ROTATION",
          data: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    ];

    mockedDb.select.mockReturnValue(mockJoinedPermissionsDb(agentsData, permissionsData) as never);

    // Make decrypt throw to verify it is NOT called during config write.
    mockDecrypt.mockImplementation(() => {
      throw new Error("decrypt should never be called from openclaw-config for Odoo connections");
    });

    await expect(regenerateOpenClawConfig()).resolves.toBeUndefined();

    const writtenCall = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(writtenCall).toBeDefined();
    const config = JSON.parse(writtenCall![1] as string);
    const odooAgents = config.plugins?.entries?.["pinchy-odoo"]?.config?.agents ?? {};

    expect(odooAgents["odoo-agent"]).toBeDefined();
    expect(odooAgents["odoo-agent"].connectionId).toBe("conn-odoo");

    // Reset for subsequent tests
    mockDecrypt.mockImplementation((val: string) => val);
  });
});

describe("pinchy-odoo: credentials fetched on demand via Pinchy API (#209)", () => {
  // The previous design wrote `apiKey` as a SecretRef pointer
  // (`{ source: "file", provider: "pinchy", id: "..." }`) into
  // openclaw.json, intending OpenClaw to resolve it. OpenClaw 2026.4.x
  // does NOT resolve SecretRefs in arbitrary plugin config paths, so
  // the unresolved dict reached the Odoo plugin and was forwarded to
  // Odoo as the password — which crashed the Odoo Python server with
  // `unhashable type: 'dict'`.
  //
  // The new design follows pinchy-email: the plugin gets only an
  // opaque `connectionId` plus the gateway token, and fetches
  // credentials on demand from
  // `/api/internal/integrations/<id>/credentials`. openclaw.json no
  // longer carries any per-integration credential — secrets stay in
  // the encrypted DB, owned by Pinchy, with a single rotation/audit
  // surface.

  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedGetSetting.mockResolvedValue(null);
  });

  it("writes only connectionId + apiBaseUrl + gatewayToken — no credentials in openclaw.json", async () => {
    const agentsData = [
      {
        id: "odoo-agent",
        name: "Odoo Agent",
        model: "anthropic/claude-haiku-4-5-20251001",
        allowedTools: ["odoo_read"],
        createdAt: new Date(),
      },
    ];

    const permissionsData = [
      {
        agent_connection_permissions: {
          agentId: "odoo-agent",
          connectionId: "conn-odoo-1",
          model: "sale.order",
          operation: "read",
        },
        integration_connections: {
          id: "conn-odoo-1",
          type: "odoo",
          name: "My Odoo",
          description: "Production Odoo",
          credentials: JSON.stringify({
            url: "https://odoo.example.com",
            db: "mydb",
            uid: 2,
            apiKey: "secret-odoo-key",
          }),
          data: { models: [], lastSyncAt: "2026-04-01T00:00:00Z" },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    ];

    mockedDb.select.mockReturnValue(mockJoinedPermissionsDb(agentsData, permissionsData) as never);

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    const odooPlugin = config.plugins?.entries?.["pinchy-odoo"]?.config;
    expect(odooPlugin).toBeDefined();
    // Plugin-level: apiBaseUrl + gatewayToken are present so the plugin
    // can reach Pinchy.
    expect(typeof odooPlugin.apiBaseUrl).toBe("string");
    expect(odooPlugin.apiBaseUrl).toContain("/");
    expect(typeof odooPlugin.gatewayToken).toBe("string");

    const odooAgent = odooPlugin.agents?.["odoo-agent"];
    expect(odooAgent).toBeDefined();
    expect(odooAgent.connectionId).toBe("conn-odoo-1");
    // Critical: no credentials at all in the agent config. No `connection`
    // object, no `apiKey`, no SecretRef pointer. The plugin will fetch
    // credentials from Pinchy on first tool call.
    expect(odooAgent.connection).toBeUndefined();
    expect(JSON.stringify(odooAgent)).not.toContain("secret-odoo-key");

    // The whole openclaw.json must not leak the apiKey under any path.
    expect(written![1]).not.toContain("secret-odoo-key");
  });
});

describe("restart-state integration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);
  });

  it("regenerateOpenClawConfig does not call restartState.notifyRestart (OpenClaw detects file changes)", async () => {
    const { restartState } = await import("@/server/restart-state");

    await regenerateOpenClawConfig();

    expect(restartState.notifyRestart).not.toHaveBeenCalled();
  });

  it("should skip writing and not restart when config content is unchanged", async () => {
    const { restartState } = await import("@/server/restart-state");

    // First call writes the config
    await regenerateOpenClawConfig();
    const firstWrite = writtenOpenClawConfig(mockedWriteFileSync);

    vi.clearAllMocks();
    // Mock readFileSync to return what was just written
    mockedReadFileSync.mockReturnValue(firstWrite);
    mockedExistsSync.mockReturnValue(true);
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);

    // Second call should skip writing
    await regenerateOpenClawConfig();

    expect(mockedWriteFileSync).not.toHaveBeenCalled();
    expect(restartState.notifyRestart).not.toHaveBeenCalled();
  });

  it("updateTelegramChannelConfig calls restartState.notifyRestart when channels.telegram changes", async () => {
    // channels.telegram mutations always trigger a full OC restart (inotify),
    // unlike regenerateOpenClawConfig where most blocks hot-reload. The notify
    // must fire so /api/health/openclaw returns "restarting" and the client
    // overlay stays visible until OC's Telegram polling is actually back up.
    const { restartState } = await import("@/server/restart-state");
    mockedReadFileSync.mockReturnValue(JSON.stringify({ gateway: { mode: "local", bind: "lan" } }));

    updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

    expect(mockedWriteFileSync).toHaveBeenCalled();
    expect(restartState.notifyRestart).toHaveBeenCalledOnce();
  });

  it("updateTelegramChannelConfig does NOT call restartState.notifyRestart when content is unchanged (dedup)", async () => {
    // No actual config write = no inotify event = no OC restart. Spurious
    // notifyRestart would block the UI behind the overlay for 30 s for nothing.
    const { restartState } = await import("@/server/restart-state");

    // First write produces canonical content
    mockedReadFileSync.mockReturnValue(JSON.stringify({ gateway: { mode: "local", bind: "lan" } }));
    updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });
    const firstWrite = writtenOpenClawConfig(mockedWriteFileSync);

    vi.clearAllMocks();
    // Second call with identical resulting content — dedup should kick in
    mockedReadFileSync.mockReturnValue(firstWrite);

    updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

    expect(mockedWriteFileSync).not.toHaveBeenCalled();
    expect(restartState.notifyRestart).not.toHaveBeenCalled();
  });

  describe("updateTelegramChannelConfig push-path routing (#476 Gap 1)", () => {
    // Background: updateTelegramChannelConfig previously called
    // writeConfigAtomic() directly and relied ENTIRELY on OpenClaw's inotify
    // watcher to notice the change — even when a live WS client was
    // available. That left a latency gap where a disconnected/removed bot's
    // poller could keep hitting Telegram's getUpdates for however long
    // inotify took to notice, which is the root cause of the cross-instance
    // getUpdates 409 flap #476 was filed for. Routing through
    // pushConfigInBackground (already used by regenerateOpenClawConfig) gets
    // the diff to OpenClaw via the synchronous WS config.apply RPC the
    // instant a client is connected, while preserving the exact same
    // file+inotify fallback when no client is available (cold start, WS
    // down) — the file-write behavior asserted by the tests above must be
    // unaffected in that fallback case.

    it("uses config.apply (not a synchronous writeConfigAtomic) when a WS client is connected", async () => {
      mockConfigGet.mockResolvedValue({ hash: "abc123" });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({ gateway: { mode: "local", bind: "lan" } })
      );

      updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

      // Unlike the no-client path, the write must NOT be synchronous —
      // control returns to the caller before config.apply has been awaited.
      expect(mockedWriteFileSync).not.toHaveBeenCalled();

      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();

      expect(mockConfigApply).toHaveBeenCalledOnce();
      const appliedPayload = JSON.parse(String(mockConfigApply.mock.calls[0][0])) as {
        channels?: { telegram?: { accounts?: Record<string, { botToken: string }> } };
      };
      expect(appliedPayload.channels?.telegram?.accounts?.["agent-99"]?.botToken).toBe(
        "tg-secret-token"
      );
      // No direct openclaw.json file write — config.apply's inner
      // writeConfigFile is responsible for persisting to disk.
      const openclawWrite = findOpenClawConfigWrite(mockedWriteFileSync);
      expect(openclawWrite).toBeUndefined();
    });

    it("still calls restartState.notifyRestart when routed through config.apply", async () => {
      // The UI overlay contract (poll /api/health/openclaw until "restarting"
      // clears) must hold regardless of which transport delivered the change.
      // notifyRestart is now driven by the push's onChangeApplied callback, so
      // on the WS path it fires when config.apply actually lands — after the
      // background coroutine settles, not synchronously with the call.
      const { restartState } = await import("@/server/restart-state");
      mockConfigGet.mockResolvedValue({ hash: "abc123" });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({ gateway: { mode: "local", bind: "lan" } })
      );

      updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();
      expect(restartState.notifyRestart).toHaveBeenCalledOnce();
    });

    it("does NOT call restartState.notifyRestart on a no-op repeat via config.apply", async () => {
      // The plain file-content dedup in updateTelegramChannelConfig cannot catch
      // this: config.apply persists an OC-enriched file, so the on-disk bytes
      // never match the raw payload and a repeated identical call slips past the
      // dedup. The push's own no-op guard (supplemented payload ≡ OC runtime) is
      // what must suppress the spurious notifyRestart — otherwise the UI overlay
      // strands on a restart that never happens (#476 Gap 1).
      const { restartState } = await import("@/server/restart-state");

      // Phase 1: first apply lands the account; capture exactly what OC's
      // runtime now holds (the payload we sent to config.apply).
      mockConfigGet.mockResolvedValue({
        hash: "h1",
        config: { gateway: { mode: "local", bind: "lan" } },
      });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({ gateway: { mode: "local", bind: "lan" } })
      );

      updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });
      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();
      expect(restartState.notifyRestart).toHaveBeenCalledOnce();
      const ocRuntime = JSON.parse(String(mockConfigApply.mock.calls[0][0])) as Record<
        string,
        unknown
      >;

      // Phase 2: OC's runtime now equals what we applied. Keep the on-disk file
      // byte-different (just the gateway block) so the caller's file dedup does
      // NOT fire and the request reaches the push — whose no-op guard must skip
      // the apply AND therefore never invoke onChangeApplied/notifyRestart.
      vi.clearAllMocks();
      mockConfigGet.mockResolvedValue({ hash: "h2", config: ocRuntime });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({ gateway: { mode: "local", bind: "lan" } })
      );

      updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });
      await drainBackgroundCoroutine();

      expect(mockConfigApply).not.toHaveBeenCalled();
      expect(restartState.notifyRestart).not.toHaveBeenCalled();
    });

    it("falls back to the synchronous file write (writeConfigAtomic) when no WS client is available", async () => {
      // beforeEach's top-level guard resets mockGetClient to throw ("no WS
      // client") — this is the cold-start / WS-down case. Must remain fully
      // synchronous and unchanged: the file must be on disk before
      // updateTelegramChannelConfig returns, so a caller that immediately
      // reads openclaw.json (or a route that returns success right after)
      // sees the write.
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({ gateway: { mode: "local", bind: "lan" } })
      );

      updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

      expect(mockedWriteFileSync).toHaveBeenCalled();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written) as {
        channels?: { telegram?: { accounts?: Record<string, { botToken: string }> } };
      };
      expect(config.channels?.telegram?.accounts?.["agent-99"]?.botToken).toBe("tg-secret-token");
      expect(mockConfigApply).not.toHaveBeenCalled();
    });

    it("falls back to file write on removal (accountId, null) too, preserving the disconnect path", async () => {
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({
          gateway: { mode: "local", bind: "lan" },
          channels: {
            telegram: {
              enabled: true,
              dmPolicy: "pairing",
              accounts: { "agent-99": { botToken: "tg-secret-token" } },
            },
          },
          bindings: [
            { agentId: "agent-99", match: { channel: "telegram", accountId: "agent-99" } },
          ],
        })
      );

      updateTelegramChannelConfig("agent-99", null);

      expect(mockedWriteFileSync).toHaveBeenCalled();
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written) as { channels?: unknown };
      // Last account removed — entire telegram channel block goes away.
      expect(config.channels).toBeUndefined();
    });

    it("uses config.apply on removal (accountId, null) when a WS client is connected", async () => {
      mockConfigGet.mockResolvedValue({ hash: "abc123" });
      mockConfigApply.mockResolvedValue(undefined);
      mockGetClient.mockReturnValue({
        config: { get: mockConfigGet, apply: mockConfigApply },
      });
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({
          gateway: { mode: "local", bind: "lan" },
          channels: {
            telegram: {
              enabled: true,
              dmPolicy: "pairing",
              accounts: { "agent-99": { botToken: "tg-secret-token" } },
            },
          },
          bindings: [
            { agentId: "agent-99", match: { channel: "telegram", accountId: "agent-99" } },
          ],
        })
      );

      updateTelegramChannelConfig("agent-99", null);

      await vi.waitFor(() => expect(mockConfigApply).toHaveBeenCalledOnce());
      await drainBackgroundCoroutine();

      const appliedPayload = JSON.parse(String(mockConfigApply.mock.calls[0][0])) as {
        channels?: unknown;
      };
      expect(appliedPayload.channels).toBeUndefined();
    });
  });

  describe("updateTelegramChannelConfig roster consistency (OpenClaw bindings validation)", () => {
    // OpenClaw 2026.7.1 cross-validates the whole config: every
    // bindings[].agentId must exist in agents.list (skipped only when
    // agents.list is empty/absent). A targeted bot-connect that patches a
    // binding into an on-disk config whose agents.list predates the agent
    // (the agent-create full regen is fire-and-forget and can still be in
    // flight) was tolerated by OpenClaw ≤2026.6.11 — 2026.7.1 rejects the
    // config.apply RPC with INVALID_REQUEST AND skips the file-watcher
    // reload of the same file ("config reload skipped (invalid config)"),
    // so the new account never reaches OpenClaw and its polling never
    // starts. The targeted writer must detect the stale roster and hand the
    // update to the caller for a full regeneration instead of writing a
    // config OpenClaw refuses to load. Since OpenClaw 2026.9 the roster is
    // the keyed `agents.entries`; the boot seed migrates an older file's
    // `agents.list` before OpenClaw starts.

    it("returns 'agent-not-in-config' and writes nothing when the roster lacks the agent", async () => {
      const { restartState } = await import("@/server/restart-state");
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({
          gateway: { mode: "local", bind: "lan" },
          agents: { entries: { "some-other-agent": {} } },
        })
      );

      const result = updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

      expect(result).toBe("agent-not-in-config");
      expect(mockedWriteFileSync).not.toHaveBeenCalled();
      expect(restartState.notifyRestart).not.toHaveBeenCalled();
    });

    it("returns 'applied' and writes when the roster contains the agent", () => {
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({
          gateway: { mode: "local", bind: "lan" },
          agents: { entries: { "agent-99": {} } },
        })
      );

      const result = updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

      expect(result).toBe("applied");
      expect(mockedWriteFileSync).toHaveBeenCalled();
    });

    it("returns 'applied' when the config has no roster yet (bootstrap) — OpenClaw skips the cross-check for an empty one", () => {
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({ gateway: { mode: "local", bind: "lan" } })
      );

      const result = updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

      expect(result).toBe("applied");
      expect(mockedWriteFileSync).toHaveBeenCalled();
    });

    it("removal (accountId, null) is unaffected by a stale roster", () => {
      // Removing a binding can never introduce an unknown agentId.
      mockedReadFileSync.mockReturnValue(
        JSON.stringify({
          gateway: { mode: "local", bind: "lan" },
          agents: { entries: { "some-other-agent": {} } },
          channels: {
            telegram: {
              enabled: true,
              dmPolicy: "pairing",
              accounts: { "agent-99": { botToken: "tg-secret-token" } },
            },
          },
          bindings: [
            { agentId: "agent-99", match: { channel: "telegram", accountId: "agent-99" } },
          ],
        })
      );

      const result = updateTelegramChannelConfig("agent-99", null);

      expect(result).toBe("applied");
      expect(mockedWriteFileSync).toHaveBeenCalled();
    });
  });

  it("should include Telegram channel config with accounts format when bot token is configured", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      if (key === "telegram_bot_username:agent-1") return "acme_smithers_bot";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.channels.telegram).toEqual({
      dmPolicy: "pairing",
      enabled: true,
      accounts: {
        "agent-1": {
          botToken: "123456:ABC-token",
        },
      },
    });
    expect(config.bindings).toEqual([
      { agentId: "agent-1", match: { channel: "telegram", accountId: "agent-1" } },
    ]);
    expect(config.session.dmScope).toBe("per-peer");
  });

  // OpenClaw SSRF-guards Telegram media downloads against private-network
  // targets by default. The Telegram E2E stack DNS-overrides api.telegram.org
  // to the mock's private Docker IP (docker-compose.test.yml), so without
  // this env-gated override every inbound media download is silently
  // SSRF-rejected. See build.ts's `desiredTelegram` comment.
  it("omits channels.telegram.network when PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA is unset (production default)", async () => {
    delete process.env.PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA;
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config.channels.telegram.network).toBeUndefined();
  });

  it('sets channels.telegram.network.dangerouslyAllowPrivateNetwork when PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA="1"', async () => {
    process.env.PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA = "1";
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    try {
      await regenerateOpenClawConfig();

      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config.channels.telegram.network).toEqual({ dangerouslyAllowPrivateNetwork: true });
    } finally {
      delete process.env.PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA;
    }
  });

  it("clears a stale channels.telegram.network on a later regen once PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA is unset again", async () => {
    // "network" must be in PINCHY_OWNED_TELEGRAM_FIELDS (build.ts) so the
    // preserved-fields passthrough doesn't keep a stale value around after
    // the flag is turned off — a regression here would silently leave a
    // production deployment with dangerouslyAllowPrivateNetwork stuck on.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    process.env.PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA = "1";
    try {
      await regenerateOpenClawConfig();
      const firstWritten = writtenOpenClawConfig(mockedWriteFileSync);
      const firstConfig = JSON.parse(firstWritten);
      expect(firstConfig.channels.telegram.network).toEqual({
        dangerouslyAllowPrivateNetwork: true,
      });

      mockedReadFileSync.mockReturnValue(firstWritten);
      delete process.env.PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA;
      await regenerateOpenClawConfig();
      const secondWritten = mockedWriteFileSync.mock.calls.at(-1)![1] as string;
      const secondConfig = JSON.parse(secondWritten);
      expect(secondConfig.channels.telegram.network).toBeUndefined();
    } finally {
      delete process.env.PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA;
    }
  });

  it("should include multiple accounts when multiple agents have bots", async () => {
    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(
            Promise.resolve([
              { id: "agent-1", name: "Smithers", model: "m", allowedTools: [] },
              { id: "agent-2", name: "Support", model: "m", allowedTools: [] },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "token-1";
      if (key === "telegram_bot_token:agent-2") return "token-2";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.channels.telegram.accounts).toEqual({
      "agent-1": { botToken: "token-1" },
      "agent-2": { botToken: "token-2" },
    });
    expect(config.bindings).toEqual([
      { agentId: "agent-1", match: { channel: "telegram", accountId: "agent-1" } },
      { agentId: "agent-2", match: { channel: "telegram", accountId: "agent-2" } },
    ]);
  });

  // #477 layer 2: config regeneration must skip an auto-disabled account even
  // though its bot token still exists in settings — this is what makes the
  // disable survive a Pinchy restart / full config regen (not just the
  // targeted config write at disable time). "Test Migrations Against
  // Pre-Existing Data": simulates the pre-existing state (token + disabled
  // marker both present) that a real restart would encounter.
  it("should skip a telegram account whose telegram_conflict_disabled marker is set, even though its bot token still exists", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      if (key === "telegram_bot_username:agent-1") return "acme_smithers_bot";
      if (key === "telegram_conflict_disabled:agent-1")
        return JSON.stringify({
          reason: "polling_conflict",
          lastError: "Conflict: terminated by other getUpdates request",
          disabledAt: new Date().toISOString(),
        });
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.channels?.telegram?.accounts?.["agent-1"]).toBeUndefined();
    expect(
      (config.bindings ?? []).some(
        (b: { match?: { accountId?: string } }) => b.match?.accountId === "agent-1"
      )
    ).toBe(false);
  });

  it("should include the telegram account when the token exists and no disabled marker is set (inverse of the auto-disable skip)", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      if (key === "telegram_bot_username:agent-1") return "acme_smithers_bot";
      if (key === "telegram_conflict_disabled:agent-1") return null;
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.channels.telegram.accounts).toEqual({
      "agent-1": { botToken: "123456:ABC-token" },
    });
  });

  it("resolves telegram bot tokens via a single batched prefix query, not one getSetting per liveAgent (#261)", async () => {
    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(
            Promise.resolve([
              { id: "agent-1", name: "Smithers", model: "m", allowedTools: [] },
              { id: "agent-2", name: "Support", model: "m", allowedTools: [] },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "token-1";
      if (key === "telegram_bot_token:agent-2") return "token-2";
      return null;
    });

    await regenerateOpenClawConfig();

    // Batched: exactly one getSettingsByPrefix("telegram_bot_token:") call
    // resolves both liveAgents' bot tokens, instead of production code calling
    // getSetting once per agent. (getSettingsByPrefix's own mock implementation
    // internally probes candidate keys via getSetting — that's test plumbing,
    // not the production call path under test here.)
    const telegramPrefixCalls = mockGetSettingsByPrefix.mock.calls.filter(
      ([prefix]) => prefix === "telegram_bot_token:"
    );
    expect(telegramPrefixCalls).toHaveLength(1);

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config.channels.telegram.accounts).toEqual({
      "agent-1": { botToken: "token-1" },
      "agent-2": { botToken: "token-2" },
    });
  });

  it("resolves telegram_conflict_disabled markers via a single batched prefix query, not one getSetting per liveAgent", async () => {
    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(
            Promise.resolve([
              { id: "agent-1", name: "Smithers", model: "m", allowedTools: [] },
              { id: "agent-2", name: "Support", model: "m", allowedTools: [] },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "token-1";
      if (key === "telegram_bot_token:agent-2") return "token-2";
      // agent-2 is auto-disabled; agent-1 is not.
      if (key === "telegram_conflict_disabled:agent-2") return JSON.stringify({ reason: "x" });
      return null;
    });

    await regenerateOpenClawConfig();

    // Batched: exactly one getSettingsByPrefix("telegram_conflict_disabled:")
    // call resolves both liveAgents' markers, instead of production code
    // calling getSetting once per agent.
    const conflictDisabledPrefixCalls = mockGetSettingsByPrefix.mock.calls.filter(
      ([prefix]) => prefix === "telegram_conflict_disabled:"
    );
    expect(conflictDisabledPrefixCalls).toHaveLength(1);

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    // agent-2 stays excluded (conflict-disabled); agent-1 is included.
    expect(config.channels.telegram.accounts).toEqual({
      "agent-1": { botToken: "token-1" },
    });
  });

  it("should generate per-user peer bindings for personal agents (Smithers)", async () => {
    // Personal agent (Smithers) with bot token: each linked user should get
    // a peer-specific binding routing to their OWN personal Smithers agent.
    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // agents table: admin's Smithers has the bot, plus user-b's Smithers
          return Object.assign(
            Promise.resolve([
              {
                id: "admin-smithers",
                name: "Smithers",
                model: "m",
                allowedTools: [],
                isPersonal: true,
                ownerId: "user-a",
              },
              {
                id: "user-b-smithers",
                name: "Smithers",
                model: "m",
                allowedTools: [],
                isPersonal: true,
                ownerId: "user-b",
              },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        // callCount 2 = agentConnectionPermissions (bare, no where/innerJoin)
        // callCount 3 = integrationConnections for active-connection dedup (where)
        // callCount 4 = integrationConnections for web-search (where)
        // callCount 5 = channel_links table: both users linked
        if (callCount === 5) {
          return Object.assign(
            Promise.resolve([
              { userId: "user-a", channel: "telegram", channelUserId: "111222333" },
              { userId: "user-b", channel: "telegram", channelUserId: "444555666" },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:admin-smithers") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // One account for the bot
    expect(config.channels.telegram.accounts).toEqual({
      "admin-smithers": { botToken: "123456:ABC-token" },
    });

    // Per-user peer bindings: user-a → admin-smithers, user-b → user-b-smithers
    expect(config.bindings).toEqual(
      expect.arrayContaining([
        {
          agentId: "admin-smithers",
          match: {
            channel: "telegram",
            accountId: "admin-smithers",
            peer: { kind: "direct", id: "111222333" },
          },
        },
        {
          agentId: "user-b-smithers",
          match: {
            channel: "telegram",
            accountId: "admin-smithers",
            peer: { kind: "direct", id: "444555666" },
          },
        },
      ])
    );
    // The bot also needs one account-wide owner, its own agent: OpenClaw
    // 2026.9 throws for an unowned account once there is more than one agent,
    // and the Telegram channel resolves that route without a peer on start.
    // Peer bindings outrank it, so linked users still reach their own agent.
    const accountWide = config.bindings.filter(
      (b: Record<string, unknown>) => (b.match as Record<string, unknown>).peer === undefined
    );
    expect(accountWide).toEqual([
      { agentId: "admin-smithers", match: { channel: "telegram", accountId: "admin-smithers" } },
    ]);
  });

  it("binds no linked user without a personal agent to a personal-agent bot", async () => {
    // user-c has no personal agent of their own. The bot's agent is user-a's
    // private Smithers, so a binding to it would hand user-c someone else's.
    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(
            Promise.resolve([
              {
                id: "admin-smithers",
                name: "Smithers",
                model: "m",
                allowedTools: [],
                isPersonal: true,
                ownerId: "user-a",
              },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        if (callCount === 5) {
          return Object.assign(
            Promise.resolve([
              { userId: "user-a", channel: "telegram", channelUserId: "111222333" },
              { userId: "user-c", channel: "telegram", channelUserId: "777888999" },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:admin-smithers") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const peerIds = config.bindings.map(
      (b: { match: { peer?: { id: string } } }) => b.match.peer?.id
    );
    expect(peerIds).toContain("111222333");
    expect(peerIds).not.toContain("777888999");
  });

  it("binds no member to a personal-agent bot while members may not use a personal agent", async () => {
    // Settings → Organization → Member access. user-a is the admin who owns
    // the bot's Smithers; user-b is a member. Skipping only user-b's OWN
    // binding is not enough: the routing falls back to the bot owner's agent,
    // which would hand a member the admin's private Smithers.
    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Object.assign(
            Promise.resolve([
              {
                id: "admin-smithers",
                name: "Smithers",
                model: "m",
                allowedTools: [],
                isPersonal: true,
                ownerId: "user-a",
              },
              {
                id: "user-b-smithers",
                name: "Smithers",
                model: "m",
                allowedTools: [],
                isPersonal: true,
                ownerId: "user-b",
              },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        if (callCount === 5) {
          return Object.assign(
            Promise.resolve([
              { userId: "user-a", channel: "telegram", channelUserId: "111222333" },
              { userId: "user-b", channel: "telegram", channelUserId: "444555666" },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        if (callCount === 6) {
          // users: who is an admin (read only because the switch is off)
          return Object.assign(
            Promise.resolve([
              { id: "user-a", role: "admin" },
              { id: "user-b", role: "member" },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:admin-smithers") return "123456:ABC-token";
      return null;
    });
    mockGetSettingsByKeys.mockResolvedValueOnce(
      new Map([["policy.member_personal_agents", "false"]])
    );

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const peerIds = config.bindings.map(
      (b: { match: { peer?: { id: string } } }) => b.match.peer?.id
    );
    expect(peerIds).toContain("111222333");
    expect(peerIds).not.toContain("444555666");
  });

  it("should not include Telegram config when no bot token is configured", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    expect(config.channels).toBeUndefined();
    expect(config.bindings).toBeUndefined();
  });

  it("should NOT emit session.identityLinks even when channel_links exist (#508 per-task sessions)", async () => {
    // #508: We moved to a PER-TASK session model — web and Telegram are now
    // SEPARATE OpenClaw sessions. Emitting `session.identityLinks` made
    // OpenClaw fold a linked Telegram peer's DMs into the SAME session as the
    // user's web chat (`agent:<id>:direct:<userId>`), which is what let a
    // Telegram `/new` wipe the web history and prevented Telegram from showing
    // as its own chat. Removing the identityLinks emission gives each Telegram
    // peer its own per-peer session (`agent:<id>:direct:<peerId>`), surfaced as
    // a read-only "Telegram" chat by the Chats list (attributed via
    // channel_links). This is a DELIBERATE behaviour change: the unification
    // was the bug. `dmScope: "per-peer"`, the reset override, and the per-user
    // peer bindings (which route DMs to the right personal agent) must stay.
    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // First call: agents table — personal agent so a per-user peer
          // binding is generated for the linked user.
          return Object.assign(
            Promise.resolve([
              {
                id: "agent-1",
                name: "Smithers",
                model: "m",
                allowedTools: [],
                isPersonal: true,
                ownerId: "user-1",
              },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        // callCount 2 = agentConnectionPermissions (bare, no where/innerJoin)
        // callCount 3 = integrationConnections for active-connection dedup (where)
        // callCount 4 = integrationConnections for web-search (where)
        // callCount 5 = channel_links table
        if (callCount === 5) {
          return Object.assign(
            Promise.resolve([{ userId: "user-1", channel: "telegram", channelUserId: "999888" }]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "token";
      if (key === "telegram_bot_username:agent-1") return "bot";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // identityLinks must NOT be emitted (#508).
    expect(config.session.identityLinks).toBeUndefined();
    // dmScope and the daily-reset override are still Pinchy-owned and stay.
    expect(config.session.dmScope).toBe("per-peer");
    expect(config.session.reset).toEqual({ mode: "idle", idleMinutes: 525600 });
    // Per-user peer binding still routes the linked user's DMs to their agent.
    expect(config.bindings).toEqual(
      expect.arrayContaining([
        {
          agentId: "agent-1",
          match: {
            channel: "telegram",
            accountId: "agent-1",
            peer: { kind: "direct", id: "999888" },
          },
        },
      ])
    );
  });

  it("PURGES a stale session.identityLinks already on disk on regenerate (#508 upgrade path)", async () => {
    // THE UPGRADE SCENARIO. The cold-start test above only proves we no longer
    // EMIT identityLinks from scratch. But prod/demo installs that ran a
    // pre-per-task version already have `session.identityLinks` baked into
    // openclaw.json (it was written for every linked Telegram user). Commit
    // 2517a0fb stopped writing it but does NOT remove a pre-existing one:
    // regenerate spreads the on-disk `session` block, so a stale identityLinks
    // rides along forever → OpenClaw keeps unifying Telegram with the web
    // session → the #508 footgun stays UNFIXED on exactly the deployments that
    // have it. The fix must actively PURGE the key, not just stop writing it.
    //
    // We purge ONLY identityLinks — any other foreign session key OpenClaw may
    // have stamped is preserved (same denylist philosophy as the channels
    // block above).
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
      session: {
        // Stale Pinchy-written unification link from before the per-task model.
        identityLinks: { "user-1": ["telegram:999"] },
        // Pinchy-owned reset override that must survive.
        reset: { mode: "idle", idleMinutes: 525600 },
        // A foreign OC-enriched session key that must NOT be purged.
        ocEnrichedSessionField: "keep-me",
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    let callCount = 0;
    mockedDb.select.mockReturnValue({
      from: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          // agents table — personal agent so a per-user peer binding is made.
          return Object.assign(
            Promise.resolve([
              {
                id: "agent-1",
                name: "Smithers",
                model: "m",
                allowedTools: [],
                isPersonal: true,
                ownerId: "user-1",
              },
            ]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        if (callCount === 5) {
          // channel_links table — a linked Telegram user exists.
          return Object.assign(
            Promise.resolve([{ userId: "user-1", channel: "telegram", channelUserId: "999888" }]),
            { innerJoin: mockInnerJoin([]), where: vi.fn().mockResolvedValue([]) }
          );
        }
        return Object.assign(Promise.resolve([]), {
          innerJoin: mockInnerJoin([]),
          where: vi.fn().mockResolvedValue([]),
        });
      }),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "token";
      if (key === "telegram_bot_username:agent-1") return "bot";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);

    // The stale identityLinks must be GONE — this is the upgrade fix.
    expect(config.session.identityLinks).toBeUndefined();
    // Everything else stays: dmScope, the reset override, AND the foreign key.
    expect(config.session.dmScope).toBe("per-peer");
    expect(config.session.reset).toEqual({ mode: "idle", idleMinutes: 525600 });
    expect(config.session.ocEnrichedSessionField).toBe("keep-me");
    // Per-user peer binding still routes the linked user's DMs to their agent.
    expect(config.bindings).toEqual(
      expect.arrayContaining([
        {
          agentId: "agent-1",
          match: {
            channel: "telegram",
            accountId: "agent-1",
            peer: { kind: "direct", id: "999888" },
          },
        },
      ])
    );
  });

  it("preserves all non-Pinchy-owned fields from existingTelegram on regenerate", async () => {
    // OC 4.27 writes new fields to channels.telegram that Pinchy doesn't know
    // about (e.g. pollingMode). Using an allowlist (like the old ENRICHED_TELEGRAM_FIELDS)
    // caused those fields to be stripped → channels diff on every config.apply →
    // spurious full gateway restart even for agents-only changes.
    // Using a denylist (preserve everything except Pinchy-owned fields) is
    // robust to future OC additions.
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
      channels: {
        telegram: {
          dmPolicy: "pairing",
          groupPolicy: "allow",
          pollingMode: "long_poll", // OC 4.27-managed field
          accounts: {},
        },
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    // All non-Pinchy-owned fields from the existing file are preserved
    expect(config.channels.telegram.groupPolicy).toBe("allow");
    expect(config.channels.telegram.pollingMode).toBe("long_poll");
    // Pinchy-owned fields are written fresh (not taken from existing)
    expect(config.channels.telegram.enabled).toBe(true);
    expect(config.channels.telegram.dmPolicy).toBe("pairing");
  });

  it("preserves channels.telegram.enabled when OpenClaw set it on auto-enable (#193)", async () => {
    // OpenClaw writes back `"enabled": true` whenever Telegram is auto-enabled
    // ("[gateway] auto-enabled plugins: Telegram configured, enabled
    // automatically"). If Pinchy strips this field on the next regenerate,
    // OpenClaw sees a config diff, fires another full gateway restart, the
    // restart auto-enables Telegram again and re-adds the field — endless
    // ping-pong loop where every settings save costs 15-30s of "Agent runtime
    // is not available" downtime.
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
      channels: {
        telegram: {
          dmPolicy: "pairing",
          enabled: true,
          accounts: { "agent-1": { botToken: "123456:ABC-token" } },
        },
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    expect(config.channels.telegram.enabled).toBe(true);
  });

  it("writes channels.telegram.enabled=true on first generate when no existing config (#193)", async () => {
    // Defense in depth for the auto-enable ping-pong: don't depend on
    // OpenClaw's auto-enable side-effect to put `enabled: true` in the
    // file. Pinchy writes it actively whenever it emits a telegram block,
    // so the very first generate matches what OpenClaw expects after its
    // auto-enable step. Otherwise the cycle starts:
    //   write1 (no enabled) → restart → OpenClaw adds enabled → write2 strips
    //   it → restart → ... — exactly the staging cascade observed on
    //   2026-05-01.
    // mockedReadFileSync stays at default (throws ENOENT) — fresh config.

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    expect(config.channels.telegram.enabled).toBe(true);
  });

  it("preserves plugins.entries.<provider> auto-enabled by OpenClaw (#193)", async () => {
    // Same class of bug as channels.telegram.enabled: OpenClaw auto-enables
    // each configured provider and writes `plugins.entries.<provider> = { enabled: true }`
    // back to openclaw.json. If Pinchy strips this on the next regenerate,
    // OpenClaw sees a `plugins.entries.<provider>` diff and restarts the
    // gateway. Verified on local E2E stack 2026-05-01: a fresh `POST
    // /api/agents` restarted the gateway because of `plugins.entries.anthropic`.
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
      plugins: {
        allow: ["anthropic", "pinchy-audit"],
        entries: {
          anthropic: { enabled: true },
          "pinchy-audit": { enabled: true, config: {} },
        },
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-fake-key";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    // The OpenClaw-managed entry must survive the regenerate.
    expect(config.plugins.entries.anthropic).toEqual({ enabled: true });
  });

  it("preserves the order of plugins.allow from the existing config (#193 follow-up)", async () => {
    // OpenClaw's reload subsystem treats `plugins.allow` as a no-hot-reload
    // path: any diff there triggers a full gateway restart. The naive
    // "openClawPlugins ++ ourPlugins" composition produces a different order
    // than what OpenClaw writes back after auto-enable (typically
    // alphabetical or insertion-order from OpenClaw's perspective), so a
    // round-trip changes the array even though the *set* is identical.
    //
    // Concrete failure observed in CI run 25222971253:
    //   existing:  ["pinchy-audit", "pinchy-context", "pinchy-docs", "telegram"]
    //   produced:  ["telegram", "pinchy-audit", "pinchy-context", "pinchy-docs"]
    //   -> OpenClaw: "[reload] config change requires gateway restart (plugins.allow)"
    //
    // Fix: walk existingAllow in order, keep entries that still apply,
    // append only genuinely new pinchy plugins at the end.
    //
    // No-client mode: regenerate must produce stable order via the
    // file-write path alone. Avoiding config.apply here also stops async
    // RPC promises from leaking into the next test (mocks are cleared but
    // implementations persist across tests in this describe block).
    mockGetClient.mockImplementation(() => {
      throw new Error("OpenClaw client not initialized");
    });

    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
      plugins: {
        allow: ["pinchy-audit", "telegram"],
        entries: {
          telegram: { enabled: true },
          "pinchy-audit": { enabled: true, config: {} },
        },
      },
      channels: {
        telegram: {
          dmPolicy: "pairing",
          enabled: true,
          accounts: { "agent-1": { botToken: "123456:ABC-token" } },
        },
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    // Order must match the existing file exactly. Anything else - even with
    // identical contents - triggers a full gateway restart.
    // pinchy-files is now always emitted (workspace inject); document-extract and
    // llama-cpp are required bundled plugins appended at the tail.
    expect(config.plugins.allow).toEqual([
      "pinchy-audit",
      "telegram",
      "pinchy-files",
      "pinchy-transcript",
      "pinchy-approvals",
      "document-extract",
      "llama-cpp",
      "memory-core",
    ]);
  });

  it("appends new pinchy plugins at the end of plugins.allow (#193 follow-up)", async () => {
    // Order-preservation must not break the "newly-needed plugin gets
    // enabled" path. New pinchy plugins (i.e. ones with entries that the
    // existing config didn't list) should still end up in allow, just at
    // the tail - so the existing prefix stays byte-identical and only the
    // new entry shows up as a diff.
    mockGetClient.mockImplementation(() => {
      throw new Error("OpenClaw client not initialized");
    });

    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "secret" } },
      plugins: {
        allow: ["telegram"],
        entries: { telegram: { enabled: true } },
      },
      channels: {
        telegram: {
          dmPolicy: "pairing",
          enabled: true,
          accounts: { "agent-1": { botToken: "123456:ABC-token" } },
        },
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    // Existing entry stays first; the newly-needed pinchy-audit lands at the
    // end, not interleaved.
    expect(config.plugins.allow[0]).toBe("telegram");
    expect(config.plugins.allow).toContain("pinchy-audit");
  });

  it("plugins.allow is byte-stable across an OpenClaw mid-flight reorder (#193 follow-up)", async () => {
    // The production cascade isn't just "Pinchy round-trips its own
    // output" - it's "Pinchy writes, OpenClaw boots and rewrites with a
    // different order on auto-enable, Pinchy regenerates against the
    // rewritten file." Order-preservation must survive that handoff:
    // whatever OpenClaw wrote becomes the new baseline, and the next
    // Pinchy regenerate must NOT churn it back.
    //
    // Without this property, the cascade is: Pinchy write A -> OpenClaw
    // rewrites as B -> Pinchy regenerate produces A -> diff -> restart
    // -> OpenClaw rewrites as B -> ... ad infinitum.
    mockGetClient.mockImplementation(() => {
      throw new Error("OpenClaw client not initialized");
    });

    // Step 1: Pinchy's first generate (cold start, no existing file).
    // Use a personal agent with context tools so the cold-start config
    // emits 3+ plugins (pinchy-audit + pinchy-docs + pinchy-context),
    // making the order-reversal in step 2 actually meaningful.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          isPersonal: true,
          ownerId: "user-1",
          allowedTools: ["pinchy_save_user_context"],
          createdAt: new Date(),
        },
      ]),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    await regenerateOpenClawConfig();
    const firstWrite = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(firstWrite).toBeDefined();
    const firstContent = firstWrite![1] as string;
    const firstConfig = JSON.parse(firstContent);

    // Step 2: simulate OpenClaw boot rewriting plugins.allow with a
    // different (but set-equivalent) order. This is the canonical bug
    // trigger - OpenClaw's auto-enable doesn't preserve Pinchy's order.
    const reorderedAllow = [...firstConfig.plugins.allow].reverse();
    expect(reorderedAllow).not.toEqual(firstConfig.plugins.allow);

    const openClawRewritten = {
      ...firstConfig,
      plugins: {
        ...firstConfig.plugins,
        allow: reorderedAllow,
      },
    };

    // Step 3: Pinchy regenerates against OpenClaw's reordered file.
    mockedWriteFileSync.mockClear();
    mockedReadFileSync.mockReturnValue(JSON.stringify(openClawRewritten, null, 2));

    await regenerateOpenClawConfig();
    const secondWrite = findOpenClawConfigWrite(mockedWriteFileSync);

    // Two acceptable outcomes: (a) early-return because content is byte-
    // identical (best case, no restart trigger at all), or (b) a write
    // whose plugins.allow matches OpenClaw's reordered version exactly.
    // The bad outcome - which my fix prevents - would be a write that
    // restored Pinchy's original order, restarting the cascade.
    if (secondWrite) {
      const secondConfig = JSON.parse(secondWrite[1] as string);
      expect(secondConfig.plugins.allow).toEqual(reorderedAllow);
    }
    // If no second write, the early-return path has already proven byte
    // stability - no further assertion needed.
  });

  it("skips file write and config.apply RPC when only meta.lastTouchedAt differs (#193, openclaw#75534)", async () => {
    // OpenClaw stamps `meta.lastTouchedAt = now()` on every write it
    // performs (config.apply RPC, internal restart-bookkeeping). Pinchy
    // preserves `meta` from the existing config when regenerating, so
    // back-to-back regenerates with no DB changes produce content that
    // differs ONLY in that field. A byte-equal early return doesn't catch
    // this, so without normalize-compare Pinchy would still send a
    // config.apply RPC, OpenClaw's diff would (spuriously, see
    // openclaw#75534) flag env.* paths as changed against its
    // runtime-resolved snapshot, and trigger a full gateway restart.
    //
    // Asserts: when only meta.lastTouchedAt differs, regenerateOpenClawConfig
    // makes NO write to the openclaw.json path AND NO config.apply RPC call.
    mockGetClient.mockReturnValue({
      config: {
        get: mockConfigGet,
        apply: mockConfigApply,
      },
    });
    mockConfigGet.mockResolvedValue({ hash: "h1" });
    mockConfigApply.mockResolvedValue(undefined);

    mockedDb.select.mockReturnValue({
      from: mockFrom([]),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-fake";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    // First generate with no existing file — with a WS client, config.apply is
    // used instead of a direct file write (Fix D: avoids the inotify race that
    // causes ConfigMutationConflictError on OC restarts, openclaw#75534).
    await regenerateOpenClawConfig();

    // Drain the first generate's background coroutine to let config.apply complete.
    await drainBackgroundCoroutine();
    const applyCallsBeforeSecondGenerate = mockConfigApply.mock.calls.length;
    // firstContent: payload sent to config.apply (file not written directly with WS client)
    const firstContent = mockConfigApply.mock.calls[0][0] as string;

    // Now simulate OpenClaw having stamped a NEW lastTouchedAt onto the file
    // (the only difference; everything else byte-identical).
    const stampedExisting = JSON.parse(firstContent);
    if (!stampedExisting.meta) stampedExisting.meta = {};
    stampedExisting.meta.lastTouchedAt = "2026-05-01T10:05:00.000Z";
    const stampedExistingStr = JSON.stringify(stampedExisting, null, 2);

    mockedWriteFileSync.mockClear();
    mockedReadFileSync.mockReturnValue(stampedExistingStr);

    await regenerateOpenClawConfig();
    // Drain any background work the second generate might have scheduled.
    await drainBackgroundCoroutine();

    // No openclaw.json write (the only diff was OpenClaw-managed metadata).
    const secondConfigWrite = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(secondConfigWrite).toBeUndefined();

    // No NEW config.apply RPC. Without the workaround, sending the RPC would
    // trigger OpenClaw's snapshot-vs-parsed env-resolution diff and a full
    // restart. Compare against the count after the first generate, not zero,
    // because the first generate legitimately pushes once.
    expect(mockConfigApply.mock.calls.length).toBe(applyCallsBeforeSecondGenerate);
  });

  it("config.apply payload has no env block after SecretRef migration (env-templates gone)", async () => {
    // After Phase 2, provider API keys use SecretRef in models.providers.* — no
    // env-templates in openclaw.json.
    mockGetClient.mockReturnValue({
      config: { get: mockConfigGet, apply: mockConfigApply },
    });
    mockConfigGet.mockResolvedValue({ hash: "h-existing" });
    mockConfigApply.mockResolvedValue(undefined);

    // Existing on disk may have an env block from before the migration.
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "t" } },
      env: { ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}" },
      agents: {
        list: [{ id: "a1", name: "Smithers", model: "anthropic/claude-haiku-4-5-20251001" }],
      },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig, null, 2));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "a1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
        {
          id: "a2",
          name: "NewAgent",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-fake";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();
    await drainBackgroundCoroutine();

    expect(mockConfigApply).toHaveBeenCalledTimes(1);
    const [payload] = mockConfigApply.mock.calls[0];
    const sent = JSON.parse(payload as string) as Record<string, unknown>;

    // No env block — provider API keys are in models.providers.* now.
    expect(sent.env).toBeUndefined();
    // API key is a SecretRef in models.providers.anthropic
    expect((sent as Record<string, unknown>)?.models).toBeDefined();
  });

  it("new provider config sends SecretRef (not env-template) in config.apply payload", async () => {
    // After Phase 2, adding a new provider (e.g. user adds OpenAI key for the
    // first time) emits a SecretRef in models.providers.openai — no env-template.
    // No env diff → no spurious restart for env.* paths.
    mockGetClient.mockReturnValue({
      config: { get: mockConfigGet, apply: mockConfigApply },
    });
    mockConfigGet.mockResolvedValue({ hash: "h-existing" });
    mockConfigApply.mockResolvedValue(undefined);

    // Existing has only Anthropic (from before the migration).
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "t" } },
      env: { ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}" },
      agents: { list: [] },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig, null, 2));

    mockedDb.select.mockReturnValue({ from: mockFrom([]) } as never);
    // Pinchy now has BOTH anthropic and openai configured.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-fake";
      if (key === "openai_api_key") return "sk-openai-fake";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();
    await drainBackgroundCoroutine();

    expect(mockConfigApply).toHaveBeenCalledTimes(1);
    const [payload] = mockConfigApply.mock.calls[0];
    const sent = JSON.parse(payload as string) as Record<string, unknown>;

    // No env block — both providers use SecretRef in models.providers.*
    expect(sent.env).toBeUndefined();
    const models = sent.models as Record<string, unknown> | undefined;
    const providers = (models?.providers as Record<string, unknown>) ?? {};
    expect(providers.anthropic).toBeDefined();
    expect(providers.openai).toBeDefined();
  });

  it("regenerateOpenClawConfig is byte-idempotent against its own previous output (#193)", async () => {
    // Hardest assertion: two consecutive generates with identical DB state
    // must produce identical openclaw.json content. If they don't, OpenClaw
    // sees a config diff on every settings save and may restart the gateway
    // depending on which paths differ. This test specifically catches the
    // class of bug where Pinchy's regenerate strips fields it doesn't know
    // about that OpenClaw legitimately wrote back.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      return null;
    });

    // First generate: no existing file (cold start).
    await regenerateOpenClawConfig();
    const firstWrite = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(firstWrite).toBeDefined();
    const firstContent = firstWrite![1] as string;

    // Reset call log; seed the existing-file read with what we just wrote.
    mockedWriteFileSync.mockClear();
    mockedReadFileSync.mockReturnValue(firstContent);

    // Second generate against the file Pinchy itself just wrote.
    await regenerateOpenClawConfig();

    // Two outcomes are acceptable: (a) early-return because content is
    // identical (no second write at all — best case), or (b) a write whose
    // content equals the first. Either proves idempotency.
    const secondWrite = findOpenClawConfigWrite(mockedWriteFileSync);
    if (secondWrite) {
      expect(secondWrite[1]).toBe(firstContent);
    }
  });

  it("preserves plugins.allow order when an OpenClaw-managed plugin (telegram) is appended after Pinchy's pinchy-* plugins (#237 cascade)", async () => {
    // Real-world failure mode driving the agent-create-no-restart flake:
    //   1. Pinchy first-write: allow = ["pinchy-audit", "pinchy-context", "pinchy-docs"]
    //   2. connectBot → OpenClaw auto-enables telegram and APPENDS it to the
    //      list, producing allow = ["pinchy-audit", "pinchy-context",
    //      "pinchy-docs", "telegram"] on disk after restart.
    //   3. Next regenerate (POST /api/agents) reads that file, then rebuilds
    //      allow as `[...openClawPlugins, ...ourPlugins-in-insertion-order]`,
    //      producing ["telegram", "pinchy-docs", "pinchy-context", "pinchy-audit"].
    //   4. OpenClaw's file-watcher diffs the new file against its in-memory
    //      currentCompareConfig, sees `plugins.allow` reordered, and triggers
    //      a full gateway restart (plugins.allow is restart-required).
    //
    // The fix is to preserve the existing order: keep wanted entries at their
    // original positions, append truly new plugins at the end. With no
    // additions/removals, the array must be byte-identical to existing.
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-1",
          name: "Smithers",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: ["pinchy_save_user_context"],
          isPersonal: true,
          ownerId: "user-1",
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-1") return "123456:ABC-token";
      if (key === "default_provider") return "anthropic";
      if (key === "anthropic_api_key") return "sk-ant-fake";
      return null;
    });

    // Existing config models the post-connectBot, post-restart state.
    // OpenClaw appended `telegram` AFTER Pinchy's pinchy-* plugins.
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "t" } },
      env: { ANTHROPIC_API_KEY: "${ANTHROPIC_API_KEY}" },
      agents: {
        defaults: { model: { primary: "anthropic/claude-haiku-4-5-20251001" } },
        list: [
          {
            id: "agent-1",
            name: "Smithers",
            model: "anthropic/claude-haiku-4-5-20251001",
            workspace: "/agents/agent-1",
            heartbeat: { every: "0m" },
          },
        ],
      },
      plugins: {
        allow: ["pinchy-audit", "pinchy-context", "pinchy-docs", "telegram"],
        entries: {
          "pinchy-audit": { enabled: true, config: {} },
          "pinchy-context": { enabled: true, config: {} },
          "pinchy-docs": { enabled: true, config: {} },
          telegram: { enabled: true },
        },
      },
      channels: { telegram: { enabled: true } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig, null, 2).trimEnd() + "\n");

    await regenerateOpenClawConfig();

    const write = findOpenClawConfigWrite(mockedWriteFileSync);
    if (write) {
      const written = JSON.parse(write[1] as string);
      // Same set, same order. Without the fix, telegram migrates to position 0
      // and the pinchy-* entries get re-shuffled by entries-insertion order.
      // pinchy-files is always emitted (workspace inject); document-extract and
      // llama-cpp are required bundled plugins appended at the tail.
      expect(written.plugins.allow).toEqual([
        "pinchy-audit",
        "pinchy-context",
        "pinchy-docs",
        "telegram",
        "pinchy-files",
        "pinchy-transcript",
        "pinchy-approvals",
        "document-extract",
        "llama-cpp",
        "memory-core",
      ]);
    }
    // Acceptable alternative: byte-equal early return (no write).
    // Either proves the regenerate did not reorder allow.
  });
});

describe("writeConfigAtomic plaintext secret guard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);
  });

  it("does NOT throw when provider keys are configured — written as SecretRef, never plaintext", async () => {
    // Provider API keys use SecretRef in models.providers.* — no plaintext in openclaw.json.
    // OpenClaw resolves the SecretRef from secrets.json at runtime.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-leaked-plaintext-key-abc123";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await expect(regenerateOpenClawConfig()).resolves.toBeUndefined();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);
    // SecretRef (not plaintext, not env-template) written to openclaw.json
    expect(config?.models?.providers?.anthropic?.apiKey).toMatchObject({
      source: "file",
      provider: "pinchy",
      id: "/providers/anthropic/apiKey",
    });
    // Actual key is in secrets.json via writeSecretsFile, never in openclaw.json
    expect(mockWriteSecretsFile).toHaveBeenCalled();
    expect(mockWriteSecretsFile.mock.calls[0][0].providers?.anthropic?.apiKey).toBe(
      "sk-ant-leaked-plaintext-key-abc123"
    );
  });
});

describe("regenerateOpenClawConfig — env secrets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);
    process.env.OPENCLAW_SECRETS_PATH = "/tmp/test-secrets.json";
  });

  afterEach(() => {
    delete process.env.OPENCLAW_SECRETS_PATH;
  });

  it("writes anthropic apiKey as SecretRef in models.providers.anthropic, not as env-template", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    // Provider API keys use SecretRef — OpenClaw resolves from secrets.json live.
    expect(config?.models?.providers?.anthropic?.apiKey).toMatchObject({
      source: "file",
      provider: "pinchy",
      id: "/providers/anthropic/apiKey",
    });
    expect(config?.env?.ANTHROPIC_API_KEY).toBeUndefined();
  });

  // OpenClaw resolves an agent's model from this inline list first. The
  // Anthropic balanced default must be declared here, or the runtime falls back
  // to guessing its limits and Pinchy's capability table has no row for it.
  it("declares the Anthropic balanced default, Claude Sonnet 5, in models.providers.anthropic.models", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(written![1] as string);
    const models =
      (config.models.providers.anthropic.models as Array<Record<string, unknown>>) ?? [];
    expect(models.find((m) => m.id === "claude-sonnet-5")).toMatchObject({
      contextWindow: 1000000,
      input: ["text", "image"],
      cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    });
  });

  // `reasoning: false` is the whole point of this entry. OpenClaw 2026.7.1 does
  // not know Haiku 5.5; told it reasons, the runtime defaults it to thinking
  // level "medium" and sends a `budget_tokens` budget the model rejects with
  // HTTP 400. Told it does not, the Anthropic transport sends no `thinking`
  // field at all. The cost is what Usage & Costs and budgets price it with —
  // without an entry the model had no price and every turn read as free.
  it("declares Claude Haiku 5.5 without reasoning and with its price", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(written![1] as string);
    const models =
      (config.models.providers.anthropic.models as Array<Record<string, unknown>>) ?? [];
    expect(models.find((m) => m.id === "claude-haiku-5-5")).toMatchObject({
      reasoning: false,
      contextWindow: 1000000,
      input: ["text", "image"],
      cost: {
        input: 0.1,
        output: 0.5,
        cacheRead: 0.01,
        cacheWrite: 0.125,
        tieredPricing: [
          { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, range: [0, 100001] },
          { input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625, range: [100001] },
        ],
      },
    });
  });

  // Upgrade path: v0.9.x had no block, so an agent may already sit on Haiku 5.5
  // with tools. Its row must come through regeneration untouched — same model,
  // tools still allowed — and now resolve against a declared definition.
  it("keeps an agent pinned to Claude Haiku 5.5 on that model after an upgrade", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });
    const agentsData = [
      {
        id: "kb1",
        name: "Knowledge",
        model: "anthropic/claude-haiku-5-5",
        allowedTools: ["pinchy_web_search", "pinchy_web_fetch"],
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({ from: mockFrom(agentsData) } as never);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const agent = rosterOf(config).find((a: { id: string }) => a.id === "kb1");
    const primary = typeof agent.model === "string" ? agent.model : agent.model.primary;
    expect(primary).toBe("anthropic/claude-haiku-5-5");
    expect(agent.tools.allow).toEqual(
      expect.arrayContaining(["pinchy_web_search", "pinchy_web_fetch"])
    );
    const declared = (config.models.providers.anthropic.models as Array<{ id: string }>).map(
      (m) => m.id
    );
    expect(declared).toContain("claude-haiku-5-5");
  });

  // Anthropic answers any non-default temperature / top_p / top_k on Haiku
  // 5.5 with HTTP 400, and OpenClaw 2026.7.1 forwards a configured temperature
  // whenever thinking is off — its default-sampling guard does not know the
  // model. Pinchy never sets a sampling parameter; this pins that for an agent
  // on Haiku 5.5, wherever in the emitted tree one could be added (model
  // definition, agents.defaults.models params, the agent entry).
  it("emits no sampling parameter for an agent on Claude Haiku 5.5", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });
    const agentsData = [
      {
        id: "kb1",
        name: "Knowledge",
        model: "anthropic/claude-haiku-5-5",
        allowedTools: ["pinchy_web_search", "pinchy_web_fetch"],
        createdAt: new Date(),
      },
    ];
    mockedDb.select.mockReturnValue({ from: mockFrom(agentsData) } as never);

    await regenerateOpenClawConfig();

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    expect(written).not.toMatch(/"(temperature|top_p|topP|top_k|topK)"\s*:/);
  });

  it("writes the actual plaintext key to secrets.json under /providers/anthropic/apiKey", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });

    await regenerateOpenClawConfig();

    expect(mockWriteSecretsFile).toHaveBeenCalled();
    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    expect(secretsArg.providers?.anthropic?.apiKey).toBe("sk-ant-the-real-key");
  });

  it("does NOT write secrets.env (env-export bash loop removed in Phase 2.4)", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      if (key === "openai_api_key") return "sk-openai-real-key";
      return null;
    });

    await regenerateOpenClawConfig();

    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    // Provider keys are now resolved live from secrets.providers.* via SecretRef.
    // start-openclaw.sh no longer exports process env vars — secrets.env is gone.
    expect(secretsArg.env).toBeUndefined();
  });

  it("writes secrets.json BEFORE openclaw.json", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });

    const order: string[] = [];
    mockWriteSecretsFile.mockImplementation(() => {
      order.push("secrets.json");
    });
    mockedWriteFileSync.mockImplementation((path: unknown) => {
      if (typeof path === "string" && path.includes("openclaw.json")) {
        order.push("openclaw.json");
      }
    });

    await regenerateOpenClawConfig();

    const secretsIdx = order.indexOf("secrets.json");
    const configIdx = order.indexOf("openclaw.json");
    expect(secretsIdx).toBeGreaterThanOrEqual(0);
    expect(configIdx).toBeGreaterThanOrEqual(0);
    expect(secretsIdx).toBeLessThan(configIdx);
  });

  it("writes secrets.json even when openclaw.json content is unchanged (early-return path)", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });

    // First call writes the config — capture what was written
    await regenerateOpenClawConfig();
    const firstWrite = findOpenClawConfigWrite(mockedWriteFileSync)![1] as string;

    vi.clearAllMocks();
    // Simulate openclaw.json already containing the same content — triggers early return
    mockedReadFileSync.mockReturnValue(firstWrite);
    mockedExistsSync.mockReturnValue(true);
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-the-real-key";
      return null;
    });

    // Act: second call with same settings → early return fires
    await regenerateOpenClawConfig();

    // secrets.json MUST still be written (tmpfs is wiped on container restart)
    expect(mockWriteSecretsFile).toHaveBeenCalledOnce();

    // openclaw.json must NOT be written (early return)
    const configWrite = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(configWrite).toBeUndefined();
  });

  it("writes models.providers.ollama-cloud.apiKey as SecretRef and stores value in secrets.json", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "ollama_cloud_api_key") return "sk-ollama-cloud-secret";
      return null;
    });

    await regenerateOpenClawConfig();

    // openclaw.json must contain a SecretRef, not the plaintext key
    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);
    expect(config.models.providers["ollama-cloud"].apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/ollama-cloud/apiKey",
    });

    // secrets.json must contain the actual key
    expect(mockWriteSecretsFile).toHaveBeenCalled();
    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    expect(secretsArg.providers?.["ollama-cloud"]?.apiKey).toBe("sk-ollama-cloud-secret");
  });
});

describe("pinchy-* plugin gatewayToken as SecretRef", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetOrCreateGatewayToken.mockResolvedValue("gw-secret-token");
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockReadSecretsFile.mockReturnValue({});
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);
  });

  it("preserves gateway.auth.token as plain string, keeps mode and bind", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-secret-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(written![1] as string);

    // gateway.auth.token comes from getOrCreateGatewayToken() (DB) as a plain string
    // — OpenClaw requires a literal string, not a SecretRef object
    expect(config.gateway.auth).toEqual({ mode: "token", token: "gw-secret-token" });
    // mode and bind are always set
    expect(config.gateway.mode).toBe("local");
    expect(config.gateway.bind).toBe("lan");
  });

  it("reads gateway token from secrets.json when DB is unavailable (fallback path)", async () => {
    // Fallback scenario: DB throws (pre-setup) and secrets.json has the token
    mockedGetOrCreateGatewayToken.mockRejectedValue(new Error("DB unavailable"));
    mockReadSecretsFile.mockReturnValue({ gateway: { token: "gw-token-from-secrets" } });

    await regenerateOpenClawConfig();

    expect(mockWriteSecretsFile).toHaveBeenCalled();
    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    expect(secretsArg.gateway?.token).toBe("gw-token-from-secrets");
  });

  it("writes pinchy-files.config.gatewayToken as plain string (OpenClaw 2026.4.26 plugin config)", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-secret-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "kb-agent-id",
          name: "HR KB",
          model: "anthropic/claude-haiku-4-5-20251001",
          pluginConfig: { "pinchy-files": { allowed_paths: ["/data/"] } },
          allowedTools: ["pinchy_ls", "pinchy_read"],
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(written![1] as string);
    expect(config.plugins.entries["pinchy-files"].config.gatewayToken).toBe("gw-secret-token");
  });

  it("writes pinchy-context.config.gatewayToken as plain string (OpenClaw 2026.4.26 plugin config)", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-secret-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "smithers-1",
          name: "Smithers",
          model: "anthropic/claude-sonnet-4-6",
          pluginConfig: null,
          allowedTools: ["pinchy_save_user_context"],
          ownerId: "user-1",
          isPersonal: true,
          createdAt: new Date(),
        },
      ]),
    } as never);

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(written![1] as string);
    expect(config.plugins.entries["pinchy-context"].config.gatewayToken).toBe("gw-secret-token");
  });

  it("writes pinchy-audit.config.gatewayToken as plain string (OpenClaw 2026.4.26 plugin config)", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-secret-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(written![1] as string);
    expect(config.plugins.entries["pinchy-audit"].config.gatewayToken).toBe("gw-secret-token");
  });

  it("writes pinchy-email.config.gatewayToken as plain string (OpenClaw 2026.4.26 plugin config)", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-secret-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    const emailPermissionsData = [
      {
        agent_connection_permissions: {
          agentId: "email-agent",
          connectionId: "email-conn-1",
          model: "email",
          operation: "read",
        },
        integration_connections: {
          id: "email-conn-1",
          type: "google",
          name: "Gmail",
          description: "",
          credentials: "{}",
          data: null,
          status: "active",
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    ];

    mockedDb.select.mockReturnValue(
      mockJoinedPermissionsDb(
        [
          {
            id: "email-agent",
            name: "Email Agent",
            model: "anthropic/claude-haiku-4-5-20251001",
            allowedTools: ["pinchy_email_read"],
            createdAt: new Date(),
          },
        ],
        emailPermissionsData
      ) as never
    );

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    const config = JSON.parse(written![1] as string);
    expect(config.plugins.entries["pinchy-email"].config.gatewayToken).toBe("gw-secret-token");
  });

  it("stores gateway token under secrets.gateway.token", async () => {
    const existingConfig = {
      gateway: { mode: "local", bind: "lan", auth: { token: "gw-secret-token" } },
    };
    mockedReadFileSync.mockReturnValue(JSON.stringify(existingConfig));

    await regenerateOpenClawConfig();

    expect(mockWriteSecretsFile).toHaveBeenCalled();
    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    expect(secretsArg.gateway?.token).toBe("gw-secret-token");
  });

  it("does not include gateway in secrets when DB is unavailable and no fallback token exists", async () => {
    // DB throws and no secrets.json fallback → no token anywhere → gateway absent from secrets
    mockedGetOrCreateGatewayToken.mockRejectedValue(new Error("DB unavailable"));
    // mockReadSecretsFile already returns {} from beforeEach

    await regenerateOpenClawConfig();

    expect(mockWriteSecretsFile).toHaveBeenCalled();
    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    expect(secretsArg.gateway).toBeUndefined();
  });
});

describe("secrets provider config block", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);
  });

  it("writes secrets.providers.pinchy pointing at /openclaw-secrets/secrets.json", async () => {
    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    expect(config.secrets.providers.pinchy).toEqual({
      source: "file",
      path: "/openclaw-secrets/secrets.json",
      mode: "json",
    });
  });
});

// NOTE (#508): the `describe("updateIdentityLinks", ...)` block was removed
// here together with the `updateIdentityLinks` helper it covered. We moved to
// a per-task session model and stopped emitting `session.identityLinks`, so
// the targeted-write helper has no remaining caller. The EACCES clobber-guard
// it exercised is still covered for the surviving targeted writers by the
// `updateTelegramChannelConfig` EACCES test below. Deletion authorized via the
// `Allow-test-deletion: #508` commit trailer.

describe("telegram botToken plain string (OpenClaw 2026.4.26 does not support SecretRef in channel configs)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedDb.select.mockReturnValue({
      from: mockFrom(),
    } as never);
    mockedGetSetting.mockResolvedValue(null);
  });

  it("writes telegram botToken as plain string in openclaw.json", async () => {
    mockedDb.select.mockReturnValue({
      from: mockFrom([
        {
          id: "agent-42",
          name: "Bot Agent",
          model: "anthropic/claude-haiku-4-5-20251001",
          allowedTools: [],
          isPersonal: false,
          ownerId: null,
          createdAt: new Date(),
        },
      ]),
    } as never);

    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "telegram_bot_token:agent-42") return "bot-secret-token";
      return null;
    });

    await regenerateOpenClawConfig();

    const written = findOpenClawConfigWrite(mockedWriteFileSync);
    expect(written).toBeDefined();
    const config = JSON.parse(written![1] as string);

    expect(config.channels.telegram.accounts["agent-42"].botToken).toBe("bot-secret-token");
  });

  it("updateTelegramChannelConfig writes botToken as plain string", () => {
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan" },
      })
    );

    updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config.channels.telegram.accounts["agent-99"].botToken).toBe("tg-secret-token");
  });

  it("updateTelegramChannelConfig writes enabled: true so the targeted write matches the full regenerate shape (#193 channels-diff fix)", () => {
    // build.ts:regenerateOpenClawConfig emits `channels.telegram` with
    // `{enabled: true, dmPolicy, accounts}`. If the targeted write
    // from connectBot omits `enabled`, the next regenerate's add-`enabled`
    // shows up as a channels-block diff. OC 2026.5.12's BASE_RELOAD_RULES
    // doesn't list `channels`, so the default-deny classifies the diff
    // as restart-class — every agent CRUD after bot connect cascade-
    // restarts the gateway. Match the shape here so the diff is empty.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan" },
      })
    );

    updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    expect(config.channels.telegram.enabled).toBe(true);
  });

  it("updateTelegramChannelConfig PURGES a stale session.identityLinks on the targeted write path (#508 upgrade path)", () => {
    // The targeted write (bot connect/disconnect, no full regenerate) spreads
    // the on-disk `session` block independently of build.ts. On a prod/demo
    // install that already has a stale `session.identityLinks` baked in from a
    // pre-per-task version, a bot connect/disconnect would otherwise preserve
    // it forever → OpenClaw keeps unifying Telegram with the web session. The
    // targeted writer must ALSO purge it unconditionally. Only identityLinks
    // is purged; other session fields are preserved.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        gateway: { mode: "local", bind: "lan" },
        session: {
          identityLinks: { "user-1": ["telegram:999"] },
          reset: { mode: "idle", idleMinutes: 525600 },
          ocEnrichedSessionField: "keep-me",
        },
      })
    );

    updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" });

    const written = writtenOpenClawConfig(mockedWriteFileSync);
    const config = JSON.parse(written);
    // Stale identityLinks gone.
    expect(config.session.identityLinks).toBeUndefined();
    // dmScope set, other session fields preserved.
    expect(config.session.dmScope).toBe("per-peer");
    expect(config.session.reset).toEqual({ mode: "idle", idleMinutes: 525600 });
    expect(config.session.ocEnrichedSessionField).toBe("keep-me");
  });

  it("updateTelegramChannelConfig throws if existing config is unreadable (avoids clobber from EACCES, #314)", () => {
    // Parallel to the updateIdentityLinks EACCES regression test. The
    // original telegram-e2e cascade hit this exact path: bot connect →
    // updateTelegramChannelConfig → readExistingConfig EACCES → previously
    // returned {} → channels/bindings written without gateway → OC refuses
    // to start. Two layers of defence apply (same as updateIdentityLinks):
    //   1. readExistingConfig propagates persistent EACCES (#314).
    //   2. updateTelegramChannelConfig independently guards on missing
    //      gateway.mode (covers ENOENT / parse-error empty objects).
    // Throwing surfaces a 5xx so the bot-connect API route lets the user
    // retry rather than silently dropping the channel update.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      const err = new Error("EACCES: permission denied") as Error & { code: string };
      err.code = "EACCES";
      throw err;
    });

    expect(() => updateTelegramChannelConfig("agent-99", { botToken: "tg-secret-token" })).toThrow(
      /EACCES|gateway\.mode/
    );
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});

describe("regenerateOpenClawConfig validation guard", () => {
  beforeEach(() => {
    mockValidateBuiltConfig.mockReturnValue({ ok: true });
    mockedReadFileSync.mockReturnValue("");
  });

  it("throws when validateBuiltConfig reports an invalid plugin config", async () => {
    mockValidateBuiltConfig.mockReturnValueOnce({
      ok: false,
      errors: ["pinchy-odoo: agents: injected test error"],
    });
    await expect(regenerateOpenClawConfig()).rejects.toThrow(
      /Refusing to write invalid plugin config/
    );
  });
});

describe("regenerateOpenClawConfig size-drop guard (#311)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetOrCreateGatewayToken.mockResolvedValue("test-gateway-token");
    mockedExistsSync.mockReturnValue(true);
    mockReadSecretsFile.mockReturnValue({});
    mockValidateBuiltConfig.mockReturnValue({ ok: true });
    mockGetClient.mockImplementation(() => {
      throw new Error("OpenClaw client not initialized");
    });
  });

  it("refuses to write a config that would shrink the file by more than 50%", async () => {
    // Simulates the #311 cascade fingerprint: OpenClaw has a healthy config
    // on disk (gateway + agents + channels.telegram + bindings + session),
    // but a regenerate runs through a window where DB-derived telegram
    // state isn't reachable (race observed in the agent-create-no-restart
    // flake) and would produce a tiny payload. Without this guard, Pinchy
    // would writeConfigAtomic the tiny payload — OpenClaw's inotify watcher
    // diffs it against the in-memory baseline, sees channels/bindings/
    // session vanish, classifies the diff as restart-required, triggers a
    // full gateway restart cascade, and the apply RPC is rejected with
    // size-drop:OLD->NEW. We mirror OpenClaw's own 50% threshold here so
    // the bad payload never reaches disk in the first place.
    //
    // Padding lives under `secrets` — a top-level OC-managed field that's
    // neither read into the regenerated payload (build.ts) nor supplemented
    // into it (normalize.ts:supplementFromSource). That keeps the size
    // delta between existing (with padding) and new (without) representative
    // of the real failure: existing has substantial OC-managed state, new
    // is a pure Pinchy regenerate.
    const padding = "x".repeat(8000);
    const largeExisting =
      JSON.stringify(
        {
          gateway: {
            mode: "local",
            bind: "lan",
            auth: { mode: "token", token: "test-gateway-token" },
            controlUi: { enabled: false },
          },
          secrets: { padding }, // ~8kB of OC-side state that Pinchy doesn't reproduce
          agents: {
            list: [
              {
                id: "smithers",
                name: "Smithers",
                model: "anthropic/claude-haiku-4-5-20251001",
              },
            ],
          },
          plugins: { allow: ["pinchy-files"], entries: {} },
          channels: {
            telegram: {
              enabled: true,
              dmPolicy: "pairing",
              accounts: { smithers: { botToken: "123:ABC" } },
            },
          },
          bindings: [
            { agentId: "smithers", match: { channel: "telegram", accountId: "smithers" } },
          ],
          session: { dmScope: "per-peer" },
          meta: { lastTouchedAt: 1700000000 },
        },
        null,
        2
      ).trimEnd() + "\n";
    expect(largeExisting.length).toBeGreaterThan(8000); // sanity
    mockedReadFileSync.mockReturnValue(largeExisting);

    // No agents and no telegram tokens in DB — the regenerate produces a
    // payload missing the entire agents list, channels.telegram block, and
    // bindings. That's substantially smaller than `largeExisting`.
    mockedDb.select.mockReturnValue({ from: mockFrom([]) } as never);
    mockedGetSetting.mockResolvedValue(null);

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await regenerateOpenClawConfig();
    } finally {
      // (capture any error logs first; restore at end)
    }

    // openclaw.json must NOT have been written — preserving OpenClaw's
    // healthy config is the whole point of this guard. Filter on the
    // canonical .tmp suffix that writeConfigAtomic uses so we don't
    // accidentally count the postmortem `.regenerate-rejected.<ts>` dump
    // (which legitimately writes the rejected payload for debugging).
    const canonicalWrites = mockedWriteFileSync.mock.calls.filter(isOpenClawConfigWrite);
    expect(
      canonicalWrites,
      `expected 0 canonical openclaw.json writes, got ${canonicalWrites.length}: ` +
        canonicalWrites.map((c) => `len=${(c[1] as string).length}`).join(", ")
    ).toHaveLength(0);

    // The postmortem dump SHOULD be written so the underlying race is
    // debuggable from disk after the fact.
    const postmortemWrites = mockedWriteFileSync.mock.calls.filter(
      (c) => typeof c[0] === "string" && (c[0] as string).includes(".regenerate-rejected.")
    );
    expect(postmortemWrites).toHaveLength(1);
    // ...but it holds a full openclaw.json, so: owner-only, and no tokens.
    expect(postmortemWrites[0][2]).toMatchObject({ mode: 0o600 });
    expect(String(postmortemWrites[0][1])).not.toContain("test-gateway-token");

    // The guard must log loudly so the underlying race is observable in
    // production — silent skip would hide the bug forever.
    const errorMessages = errorSpy.mock.calls.flat().join(" ");
    expect(errorMessages).toMatch(/size-drop|refus|shrink|small/i);

    errorSpy.mockRestore();
  });

  it("does NOT trigger when new content is at the threshold (>= 50%) of existing", async () => {
    // Boundary check: legitimate moderate reductions must pass through.
    // Constructing a payload that's exactly between 50% and 100% of the
    // existing file is brittle, so instead we exercise the threshold
    // arithmetic directly and confirm the guard does not fire.
    //
    // Mock readFileSync to return content exactly 1.99x the new payload
    // size (just below the 2x threshold). The guard's predicate
    //   `newContent.length < existing.length * 0.5`
    // must evaluate to false in this case — proving the threshold is
    // strict-less-than, not less-than-or-equal.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Use a stable, predictable payload by mocking the new content path
    // through the existing-equality check. We construct an existing that
    // is *larger* than the new content but not by 2x. The new content
    // emerges from the empty-DB regenerate (~881 bytes in this fixture);
    // we need existing < 1762 bytes to keep the ratio above 0.5.
    const justUnderTwoX =
      JSON.stringify(
        {
          gateway: {
            mode: "local",
            bind: "lan",
            auth: { mode: "token", token: "test-gateway-token" },
            controlUi: { enabled: false },
          },
          secrets: { padding: "x".repeat(700) },
          agents: { list: [] },
          plugins: { allow: ["pinchy-files"], entries: {} },
        },
        null,
        2
      ).trimEnd() + "\n";
    expect(justUnderTwoX.length).toBeGreaterThan(900); // > new content
    expect(justUnderTwoX.length).toBeLessThan(1800); // < 2x new content
    mockedReadFileSync.mockReturnValue(justUnderTwoX);

    mockedDb.select.mockReturnValue({ from: mockFrom([]) } as never);
    mockedGetSetting.mockResolvedValue(null);

    await regenerateOpenClawConfig();

    // Guard must NOT have logged — this is the no-false-positive proof.
    const errorMessages = errorSpy.mock.calls.flat().join(" ");
    expect(errorMessages).not.toMatch(/size-drop|suspiciously small/i);

    // No `.regenerate-rejected.` postmortem dump must have been written.
    const postmortemWrites = mockedWriteFileSync.mock.calls.filter(
      (c) => typeof c[0] === "string" && (c[0] as string).includes(".regenerate-rejected.")
    );
    expect(postmortemWrites).toHaveLength(0);

    errorSpy.mockRestore();
  });

  it("sweeps stale rejected dumps on the first regenerate after boot only", async () => {
    const { _resetRejectedPayloadSweep } = await import("@/lib/openclaw-config/rejected-payload");
    const { CONFIG_PATH } = await import("@/lib/openclaw-config/paths");
    const { readdirSync } = await import("fs");
    const listingsOfConfigDir = () =>
      vi.mocked(readdirSync).mock.calls.filter((c) => c[0] === dirname(CONFIG_PATH)).length;
    _resetRejectedPayloadSweep();
    vi.mocked(readdirSync).mockClear();
    mockedReadFileSync.mockReturnValue("{}");

    await regenerateOpenClawConfig();
    expect(listingsOfConfigDir()).toBe(1);
    await regenerateOpenClawConfig();
    expect(listingsOfConfigDir()).toBe(1);
  });

  it("delivers the config to OpenClaw after most agents were deleted — the #311 guard discounts deleted agents", async () => {
    // 1 provider, 4 agents, 3 deleted: the payload is under half of the
    // on-disk file, and every later regenerate was refused against the same
    // file — the deleted agents (and their grants) stayed live in OpenClaw.
    const big = (id: string) => ({
      id,
      name: `${id}-${"x".repeat(3000)}`,
      model: "anthropic/claude-opus-4-7",
      createdAt: new Date(),
    });
    const keeper = {
      id: "a1",
      name: "Smithers",
      model: "anthropic/claude-opus-4-7",
      createdAt: new Date(),
    };
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-test" : null
    );
    mockedDb.select.mockReturnValue({
      from: mockFrom([keeper, big("a2"), big("a3"), big("a4")]),
    } as never);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    await regenerateOpenClawConfig();
    const existing = writtenOpenClawConfig(mockedWriteFileSync);

    mockedWriteFileSync.mockClear();
    mockedReadFileSync.mockReturnValue(existing);
    // A connected OpenClaw (pushes go over config.apply, never a file write).
    const applied: string[] = [];
    mockGetClient.mockReturnValue({
      config: {
        get: vi.fn(async () => ({
          hash: "h",
          config: JSON.parse(existing),
          parsed: JSON.parse(existing),
        })),
        apply: vi.fn(async (raw: string) => {
          applied.push(raw);
        }),
      },
    });
    mockedDb.select.mockReturnValue({ from: mockFrom([keeper]) } as never);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await regenerateOpenClawConfig();
      for (let i = 0; i < 500 && getPendingConfigPushCount() > 0; i++) {
        await new Promise((r) => setImmediate(r));
      }
      expect(errorSpy.mock.calls.flat().join(" ")).not.toMatch(/suspiciously small/);
      expect(
        mockedWriteFileSync.mock.calls.filter(
          (c) => typeof c[0] === "string" && c[0].includes(".regenerate-rejected.")
        )
      ).toHaveLength(0);
      expect(applied.length).toBeGreaterThan(0);
      // Precondition that makes this a real repro: under half of the file.
      expect(applied[0].length).toBeLessThan(existing.length * 0.5);
      expect(rosterOf(JSON.parse(applied[0])).map((a: { id: string }) => a.id)).toEqual(["a1"]);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("auto-sets agents.defaults.pdfModel when Anthropic is configured (preferred native PDF provider)", async () => {
    // Anthropic has a configured API key → should be preferred for native PDF
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-test" : null
    );
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.pdfModel).toEqual({
      primary: "anthropic/claude-haiku-4-5-20251001",
    });
  });

  it("falls back to a vision-capable non-native model when Anthropic/Google are not configured", async () => {
    // Only ollama-cloud configured; gemini-3-flash-preview is vision-capable
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "ollama_cloud_api_key" ? "test-key" : null
    );
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.pdfModel).toBeDefined();
    expect(config.agents.defaults.pdfModel.primary).toBe("ollama-cloud/minimax-m3");
  });

  it("does not set agents.defaults.pdfModel when no provider is configured", async () => {
    // Default: getSetting always returns null
    mockedGetSetting.mockResolvedValue(null);
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents?.defaults?.pdfModel).toBeUndefined();
  });

  // Originally `resolveDefaultPdfModel` iterated `Object.entries(PROVIDERS)`
  // and returned the first vision-capable non-native model found, which means
  // the preference was implicit (JS insertion order in PROVIDERS) and would
  // silently shift if a new provider were inserted higher in the object.
  // These tests pin the order EXPLICITLY: native PDF (anthropic > google)
  // wins over vision fallback (openai > ollama-cloud > ollama-local). Any
  // future provider must be wired into the explicit list in build.ts to
  // appear at all.
  it("prefers openai over ollama-cloud in the vision-capable fallback (explicit order)", async () => {
    // Both non-native vision providers configured. Without explicit ordering
    // this test passes only by coincidence of PROVIDERS insertion order.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "openai_api_key") return "sk-openai-test";
      if (key === "ollama_cloud_api_key") return "ollama-test";
      return null;
    });
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.pdfModel.primary).toBe("openai/gpt-5.4-mini");
  });

  it("prefers anthropic over google when both native PDF providers are configured", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "google_api_key") return "AIza-test";
      return null;
    });
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.pdfModel.primary).toBe("anthropic/claude-haiku-4-5-20251001");
  });

  it("native PDF providers (anthropic, google) win over vision fallback (openai, ollama-cloud)", async () => {
    // Native PDF mode sends raw bytes — higher fidelity than the
    // image-extract fallback. Order: anthropic/google > openai/ollama-cloud.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "google_api_key") return "AIza-test";
      if (key === "openai_api_key") return "sk-openai-test";
      return null;
    });
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.pdfModel.primary).toBe("google/gemini-2.5-flash");
  });
});

// A deliberate removal must not look like the #311 race to the size guard.
//
// A large OpenAI-compatible provider is most of an install's openclaw.json: 40
// discovered models at ~450 bytes each dwarf everything else Pinchy emits.
// Deleting it legitimately shrinks the file by far more than half, and the #311
// guard used to read that as "regenerate ran through a DB-loading race" — so the
// write was refused, nothing was pushed, and OpenClaw kept serving the deleted
// provider (and its key reference). Worse, every LATER regenerate computed the
// same small payload against the same large file and was refused too: the
// config froze until someone hand-edited openclaw.json.
//
// The guard now measures against the existing file with the DELETED providers'
// bytes discounted — but only while the new payload still carries at least one
// provider. A DB read that came back empty (no providers at all), a kept
// provider whose discovered catalogue shrank or collapsed, and any shrink
// OUTSIDE models.providers still trip it exactly as before.
describe("regenerateOpenClawConfig size-drop guard vs deliberate provider removal", () => {
  function makeLargeCustomProvider() {
    return {
      id: "prov-big",
      slug: "acme-llm",
      displayName: "Acme LLM",
      baseUrl: "https://acme.example/v1",
      models: Array.from({ length: 40 }, (_, i) => ({
        id: `acme-model-${i}-with-a-realistically-long-identifier`,
        name: `Acme Model ${i} (realistic display name)`,
        contextWindow: 128000,
        maxTokens: 8192,
        reasoning: false,
        vision: false,
        input: ["text"],
        cost: { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0.5 },
      })),
      keyHint: "cret",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    };
  }

  const ACME_KEY_VERSION = "00000000000000ac";
  const ACME_SLOT = `acme-llm@${ACME_KEY_VERSION}`;

  /** The one row regenerate reads for a custom provider (listProvidersWithApiKeys). */
  function keyedRow(provider: ReturnType<typeof makeLargeCustomProvider>) {
    const { slug, displayName, baseUrl, models } = provider;
    return { slug, displayName, baseUrl, models, apiKey: "acme-key", keyVersion: ACME_KEY_VERSION };
  }

  /** Regenerate with the given DB state and return the openclaw.json it wrote. */
  async function regenerateAndCapture(): Promise<string> {
    mockedWriteFileSync.mockClear();
    await regenerateOpenClawConfig();
    return writtenOpenClawConfig(mockedWriteFileSync);
  }

  function rejectedDumps() {
    return mockedWriteFileSync.mock.calls.filter(
      (c) => typeof c[0] === "string" && (c[0] as string).includes(".regenerate-rejected.")
    );
  }

  /**
   * Every openclaw.json Pinchy itself wrote, each checked to be the key-less
   * bridge (keyless-bridge.ts): the on-disk file with the deleted provider as
   * a stub that keeps its models and names no key. Never the shrink itself —
   * that only ever reaches OpenClaw through config.apply.
   */
  function keylessBridgesWritten(existing: string): string[] {
    const deleted = JSON.parse(existing).models.providers["acme-llm"];
    const writes = mockedWriteFileSync.mock.calls
      .filter(isOpenClawConfigWrite)
      .map((c) => String(c[1]));
    for (const written of writes) {
      expect(Buffer.byteLength(written), "Pinchy never file-writes the shrink").toBeGreaterThan(
        Buffer.byteLength(existing) * 0.5
      );
      const stub = JSON.parse(written).models.providers["acme-llm"];
      expect(stub, "the deleted provider stays, as a key-less stub").not.toHaveProperty("apiKey");
      expect(stub.models).toEqual(deleted.models);
    }
    return writes;
  }

  /** The provider apiKey SecretRef ids in `file` that `secrets` cannot resolve to a string. */
  function unresolvable(file: string, secrets: Record<string, unknown>): string[] {
    const providers = (JSON.parse(file).models?.providers ?? {}) as Record<
      string,
      { apiKey?: { id?: string } }
    >;
    return Object.values(providers)
      .map((p) => p.apiKey?.id)
      .filter((id): id is string => typeof id === "string")
      .filter((id) => {
        const value = id
          .split("/")
          .slice(1)
          .reduce<unknown>(
            (node, seg) =>
              node && typeof node === "object" ? (node as Record<string, unknown>)[seg] : undefined,
            secrets
          );
        return typeof value !== "string";
      });
  }

  /**
   * secrets.json as production has it: Pinchy (uid 999) cannot read it —
   * fix-config-permissions.sh chowns it to root:root 0600 on every write. Here
   * the mocked `fs.readFileSync` throws EACCES for its path, and that is the
   * one call both of Pinchy's reads of it go through: `readSecretsFile`, and
   * `writeSecretsFile`'s read of the previous file (for its reload flag and
   * the identical-write skip). Both run unmocked on top of it — the real
   * `writeSecretsFile` writes through the mocked fs, so nothing reaches disk —
   * and `onWrite` sees each bundle just before it is written. Every other
   * read answers `readOpenClawJson()`.
   */
  function secretsUnreadableToPinchy(
    readOpenClawJson: () => string,
    onWrite: (bundle: Record<string, unknown>) => void
  ) {
    const secretsPath = process.env.OPENCLAW_SECRETS_PATH || "/openclaw-secrets/secrets.json";
    mockedReadFileSync.mockImplementation((path) => {
      if (String(path) === secretsPath) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${secretsPath}'`), {
          code: "EACCES",
        });
      }
      return readOpenClawJson();
    });
    mockReadSecretsFile.mockImplementation(() => actualSecrets.readSecretsFile());
    mockWriteSecretsFile.mockImplementation((bundle: Record<string, unknown>) => {
      onWrite(bundle);
      return actualSecrets.writeSecretsFile(bundle);
    });
    expect(
      () => actualSecrets.readSecretsFile(),
      "precondition: Pinchy cannot read secrets.json"
    ).toThrow(/EACCES/);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetOrCreateGatewayToken.mockResolvedValue("test-gateway-token");
    mockedExistsSync.mockReturnValue(true);
    mockReadSecretsFile.mockReturnValue({});
    mockValidateBuiltConfig.mockReturnValue({ ok: true });
    mockedDb.select.mockReturnValue({ from: mockFrom([]) } as never);
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    mockResolveCustomProviderModels.mockImplementation(async (p: { models: unknown }) => p.models);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
  });

  // vi.clearAllMocks() keeps implementations, and the describes below this one
  // do not reset all of them: leave no large on-disk config or custom provider
  // behind for them to regenerate against.
  afterEach(() => {
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockedGetSetting.mockResolvedValue(null);
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
  });

  /**
   * The on-disk config of an install with Anthropic AND a 40-model custom
   * provider — produced by Pinchy's own regenerate, so the sizes are real.
   */
  async function installWithLargeCustomProvider(): Promise<string> {
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-test" : null
    );
    mockListOpenAiCompatibleProviders.mockResolvedValue([makeLargeCustomProvider()]);
    mockListProvidersWithApiKeys.mockResolvedValue([keyedRow(makeLargeCustomProvider())]);
    const existing = await regenerateAndCapture();
    expect(JSON.parse(existing).models.providers).toHaveProperty("acme-llm");
    return existing;
  }

  it("delivers the config to OpenClaw when a large custom provider is deleted and another provider remains", async () => {
    const existing = await installWithLargeCustomProvider();
    mockedReadFileSync.mockReturnValue(existing);
    // A connected OpenClaw that enforces its own 50% rule. (Pinchy never
    // file-writes a provider-deletion shrink — not even without a client, see
    // push-size-drop.test.ts — so the deletion reaching OpenClaw is the proof
    // the #311 guard let it through.)
    let ocFile = existing;
    mockedReadFileSync.mockImplementation(() => ocFile);
    const applied: string[] = [];
    mockGetClient.mockReturnValue({
      config: {
        get: vi.fn(async () => ({
          hash: `h${applied.length}`,
          config: JSON.parse(ocFile),
          parsed: JSON.parse(ocFile),
        })),
        apply: vi.fn(async (raw: string) => {
          applied.push(raw);
          const base = Buffer.byteLength(ocFile);
          const next = Buffer.byteLength(raw);
          if (next < Math.floor(base * 0.5)) {
            throw new Error(OPENCLAW_SAFETY_REJECTION);
          }
          ocFile = raw;
        }),
      },
    });

    // The admin deletes the custom provider; Anthropic is still configured.
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();
      for (let i = 0; i < 500 && getPendingConfigPushCount() > 0; i++) {
        await new Promise((r) => setImmediate(r));
      }

      expect(
        applied.length,
        `deleting the provider must reach OpenClaw; guard said: ${errorSpy.mock.calls.flat().join(" ")}`
      ).toBeGreaterThan(0);
      // Precondition that makes this a real repro: the deletion more than
      // halves the file, i.e. exactly what the #311 guard used to refuse.
      expect(applied[0].length).toBeLessThan(existing.length * 0.5);
      const config = JSON.parse(ocFile);
      expect(config.models.providers).not.toHaveProperty("acme-llm");
      expect(config.models.providers).toHaveProperty("anthropic");
      expect(rejectedDumps()).toHaveLength(0);
      expect(keylessBridgesWritten(existing)).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("still refuses when the provider read comes back empty (#311: no provider survives)", async () => {
    const existing = await installWithLargeCustomProvider();
    mockedReadFileSync.mockReturnValue(existing);

    // Every provider read is empty — the shape of a DB-loading race, not of a
    // deletion: Pinchy refuses to delete the last provider (`countConfiguredProviders`),
    // so an install never legitimately reaches zero.
    mockedGetSetting.mockResolvedValue(null);
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      mockWriteSecretsFile.mockClear();
      await regenerateOpenClawConfig();

      expect(findOpenClawConfigWrite(mockedWriteFileSync)).toBeUndefined();
      expect(rejectedDumps()).toHaveLength(1);
      expect(errorSpy.mock.calls.flat().join(" ")).toMatch(/suspiciously small/);
      // secrets.json comes from the same empty read. Written, it would leave the
      // file OpenClaw keeps naming keys secrets.json no longer has — OpenClaw
      // could neither restart nor accept a copy of its own file.
      expect(mockWriteSecretsFile).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("still refuses when Ollama discovery comes back empty — a failed read, not a deletion", async () => {
    // Ollama unreachable at boot: fetchOllamaLocalModelsFromUrl returns []
    // (uncached) and `ollama` is emitted with `models: []`. The provider is
    // still in the payload, so this is no deletion, and discounting its bytes
    // would let an empty catalogue through to OpenClaw's last-known-good — on
    // an offline install every agent then fails with "Unknown model".
    const ollamaModels = Array.from({ length: 80 }, (_, i) => ({
      id: `ollama/qwen2.5-coder-instruct-variant-${i}:32b-q4_K_M`,
      name: `qwen2.5-coder-instruct-variant-${i}:32b-q4_K_M (32B)`,
      parameterSize: "32B",
      compatible: true,
      capabilities: { tools: true, vision: false, completion: true, thinking: false },
    }));
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue(ollamaModels);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });
    const existing = await regenerateAndCapture();
    expect(JSON.parse(existing).models.providers.ollama.models).toHaveLength(80);
    mockedReadFileSync.mockReturnValue(existing);

    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();

      expect(findOpenClawConfigWrite(mockedWriteFileSync)).toBeUndefined();
      expect(rejectedDumps()).toHaveLength(1);
      const rejected = JSON.parse(rejectedDumps()[0][1] as string);
      // Precondition: the collapse alone more than halves the file.
      expect((rejectedDumps()[0][1] as string).length).toBeLessThan(existing.length * 0.5);
      expect(rejected.models.providers.ollama.models).toEqual([]);
      expect(errorSpy.mock.calls.flat().join(" ")).toMatch(/suspiciously small/);
    } finally {
      errorSpy.mockRestore();
      vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([]);
    }
  });

  // The refusal above must not leave OpenClaw without secrets.json. The keys
  // come from settings and provider rows, not from discovery, and the secrets
  // volume is a tmpfs: after a host reboot it is empty. An offline install
  // whose Ollama is not up yet when Pinchy boots trips the guard on every
  // regenerate — and if that skipped secrets.json, OpenClaw would start on the
  // old openclaw.json naming `/providers/anthropic/apiKey` with nothing to
  // resolve it against ("required secrets are unavailable"), and stay down.
  it("still writes secrets.json when it refuses an Ollama collapse, because the bundle resolves every key the file names", async () => {
    const ollamaModels = Array.from({ length: 80 }, (_, i) => ({
      id: `ollama/qwen2.5-coder-instruct-variant-${i}:32b-q4_K_M`,
      name: `qwen2.5-coder-instruct-variant-${i}:32b-q4_K_M (32B)`,
      parameterSize: "32B",
      compatible: true,
      capabilities: { tools: true, vision: false, completion: true, thinking: false },
    }));
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue(ollamaModels);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });
    const existing = await regenerateAndCapture();
    expect(JSON.parse(existing).models.providers.anthropic.apiKey.id).toBe(
      "/providers/anthropic/apiKey"
    );
    mockedReadFileSync.mockReturnValue(existing);

    // Boot after a host reboot: secrets.json is gone, Ollama is not up yet.
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      mockWriteSecretsFile.mockClear();
      await regenerateOpenClawConfig();

      // Precondition: the guard refused the collapse.
      expect(rejectedDumps()).toHaveLength(1);
      expect(findOpenClawConfigWrite(mockedWriteFileSync)).toBeUndefined();
      // …and secrets.json is written all the same, with every key the file names.
      expect(mockWriteSecretsFile).toHaveBeenCalledTimes(1);
      const written = mockWriteSecretsFile.mock.calls[0][0] as Record<string, unknown>;
      expect(unresolvable(existing, written)).toEqual([]);
      expect(written).toMatchObject({ providers: { anthropic: { apiKey: "sk-ant-test" } } });
    } finally {
      errorSpy.mockRestore();
      vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([]);
    }
  });

  // The same refusal while a deletion is still pending: the file names the
  // deleted provider's key, the bundle no longer has it. secrets.json without
  // the key next to that file would leave OpenClaw a file it cannot start on —
  // and skipping secrets.json leaves it none at all after a host reboot (the
  // secrets volume is a tmpfs). OpenClaw only starts once Pinchy is healthy,
  // and while it is down nothing but an admin's next change or Pinchy's next
  // restart regenerates: no first-connect regenerate, no self-heal. And with
  // Ollama still down, that regenerate is refused the same way. So the refusal
  // still writes the key-less bridge — built from the on-disk file, never from
  // the refused payload, so the Ollama catalogue stays — and then secrets.json.
  it("still writes the key-less bridge and secrets.json when it refuses an Ollama collapse while a deletion is pending", async () => {
    const ollamaModels = Array.from({ length: 80 }, (_, i) => ({
      id: `ollama/qwen2.5-coder-instruct-variant-${i}:32b-q4_K_M`,
      name: `qwen2.5-coder-instruct-variant-${i}:32b-q4_K_M (32B)`,
      parameterSize: "32B",
      compatible: true,
      capabilities: { tools: true, vision: false, completion: true, thinking: false },
    }));
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue(ollamaModels);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "ollama_local_url") return "http://host.docker.internal:11434";
      return null;
    });
    mockListOpenAiCompatibleProviders.mockResolvedValue([makeLargeCustomProvider()]);
    mockListProvidersWithApiKeys.mockResolvedValue([keyedRow(makeLargeCustomProvider())]);
    const existing = await regenerateAndCapture();
    expect(JSON.parse(existing).models.providers.ollama.models).toHaveLength(80);
    mockGetClient.mockReturnValue(undefined);

    // Boot after a host reboot: the admin had deleted the custom provider and
    // the hand-over had not finished; Ollama is not up yet.
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([]);
    const order: string[] = [];
    let secrets: Record<string, unknown> = {};
    secretsUnreadableToPinchy(
      () => existing,
      (bundle) => {
        secrets = bundle;
        order.push("secrets.json");
      }
    );
    mockedWriteFileSync.mockImplementation((path: unknown) => {
      if (typeof path === "string" && path.endsWith("openclaw.json.tmp")) {
        order.push("openclaw.json");
      }
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();

      // Precondition: the guard refused the collapse.
      expect(rejectedDumps()).toHaveLength(1);
      expect(errorSpy.mock.calls.flat().join(" ")).toMatch(/suspiciously small/);
      // The bridge first, then secrets.json — and nothing else.
      expect(order).toEqual(["openclaw.json", "secrets.json"]);
      // Precondition: the file names a key the new bundle lacks.
      expect(unresolvable(existing, secrets)).toEqual([`/providers/${ACME_SLOT}/apiKey`]);
      const [bridge] = keylessBridgesWritten(existing);
      expect(unresolvable(bridge, secrets)).toEqual([]);
      expect(secrets).toMatchObject({ providers: { anthropic: { apiKey: "sk-ant-test" } } });
      // Built from the file, not from the refused payload.
      expect(JSON.parse(bridge).models.providers.ollama.models).toHaveLength(80);
    } finally {
      vi.restoreAllMocks();
      vi.mocked(fetchOllamaLocalModelsFromUrl).mockResolvedValue([]);
      mockedWriteFileSync.mockReset();
      mockWriteSecretsFile.mockReset();
      mockReadSecretsFile.mockReset();
      mockReadSecretsFile.mockReturnValue({});
    }
  });

  // OpenClaw rewrites openclaw.json as root 0600 on every internal restart, and
  // fix-config-permissions.sh reopens it on the write's event. If the read just
  // before the write lands in that window, the file is unreadable — not
  // missing. Taken for missing, the guard, the key-less bridge and the shrink
  // expectation all saw nothing, and secrets.json was written without a
  // deleted provider's key that the file still names.
  it("skips the regenerate when openclaw.json turns unreadable just before the write — never mistaking it for no file", async () => {
    const existing = await installWithLargeCustomProvider();
    let unreadable = false;
    mockedReadFileSync.mockImplementation(() => {
      if (unreadable) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return existing;
    });
    // The last thing regenerate does before it re-reads the file.
    mockValidateBuiltConfig.mockImplementation(() => {
      unreadable = true;
      return { ok: true };
    });
    mockGetClient.mockReturnValue(undefined);
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      mockWriteSecretsFile.mockClear();
      await regenerateOpenClawConfig();

      expect(mockValidateBuiltConfig, "precondition: regenerate got that far").toHaveBeenCalled();
      expect(mockWriteSecretsFile).not.toHaveBeenCalled();
      expect(findOpenClawConfigWrite(mockedWriteFileSync)).toBeUndefined();
      expect(errorSpy.mock.calls.flat().join(" ")).toMatch(/EACCES/);
    } finally {
      vi.restoreAllMocks();
      mockValidateBuiltConfig.mockReset();
      mockValidateBuiltConfig.mockReturnValue({ ok: true });
    }
  });

  it("finishes a stranded deletion with exactly one follow-up regenerate, which queues none", async () => {
    // After each size-drop refusal OpenClaw accepts exactly one deletion step
    // and then rate-limits every apply past Pinchy's retry budget: each push
    // stops on an intermediate config that still carries the deleted provider
    // as a stub. One follow-up regenerate must pick it up — and when that one
    // strands the same way, it must not queue another (no regenerate loop).
    const existing = await installWithLargeCustomProvider();
    mockedReadFileSync.mockReturnValue(existing);
    let ocFile = existing;
    mockedReadFileSync.mockImplementation(() => ocFile);
    let accepted = 0;
    let stepAllowed = false;
    mockGetClient.mockReturnValue({
      config: {
        get: vi.fn(async () => ({
          hash: `h${accepted}`,
          config: JSON.parse(ocFile),
          parsed: JSON.parse(ocFile),
        })),
        apply: vi.fn(async (raw: string) => {
          const base = Buffer.byteLength(ocFile);
          const next = Buffer.byteLength(raw);
          if (next < Math.floor(base * 0.5)) {
            stepAllowed = true;
            throw new Error(OPENCLAW_SAFETY_REJECTION);
          }
          if (!stepAllowed) {
            throw new Error("rate limit exceeded for config.apply; retry after 1s");
          }
          stepAllowed = false;
          ocFile = raw;
          accepted++;
        }),
      },
    });
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    const logs: string[] = [];
    const capture = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.useFakeTimers();
    try {
      await regenerateOpenClawConfig();
      for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(5_000);

      // Precondition: both pushes stranded after progress (one step each), and
      // the deleted provider is still in OpenClaw as a stub.
      expect(accepted).toBe(2);
      expect(JSON.parse(ocFile).models.providers).toHaveProperty("acme-llm");
      const generations = new Set(
        logs.flatMap((line) => [...line.matchAll(/push gen=(\d+)/g)].map((m) => m[1]))
      );
      // The original regenerate's push, and one follow-up — never a third.
      expect(generations.size).toBe(2);
      expect(logs.filter((l) => l.includes("queueing a follow-up regenerate"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  }, 60_000);

  it("never writes a deletion's shrunken file when OpenClaw rate-limits it before its first size-drop refusal", async () => {
    // OpenClaw checks its rate limit before its size check, so a push that is
    // rate-limited throughout never hears the refusal. The regenerate already
    // knows the payload is a provider deletion that more than halves the file,
    // and must tell the push — otherwise its rate-limit fallback writes the
    // file past OpenClaw's guard. One follow-up regenerate, which queues none.
    const existing = await installWithLargeCustomProvider();
    mockedReadFileSync.mockReturnValue(existing);
    const apply = vi.fn(async () => {
      throw new Error("rate limit exceeded for config.apply; retry after 1s");
    });
    mockGetClient.mockReturnValue({
      config: {
        get: vi.fn(async () => ({
          hash: "h",
          config: JSON.parse(existing),
          parsed: JSON.parse(existing),
        })),
        apply,
      },
    });
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    const logs: string[] = [];
    const capture = (...args: unknown[]) => void logs.push(args.map(String).join(" "));
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.useFakeTimers();
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();
      for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(5_000);

      expect(apply, "precondition: the push did try").toHaveBeenCalled();
      expect(keylessBridgesWritten(existing).length).toBeGreaterThan(0);
      const generations = new Set(
        logs.flatMap((line) => [...line.matchAll(/push gen=(\d+)/g)].map((m) => m[1]))
      );
      expect(generations.size).toBe(2);
      expect(logs.filter((l) => l.includes("queueing a follow-up regenerate"))).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  }, 60_000);

  it("keeps every SecretRef in openclaw.json resolvable while a deletion is handed over, without reading secrets.json", async () => {
    // regenerate writes secrets.json from the database, so the deleted key is
    // gone from it before the push even starts — and the push of a large
    // deletion is a stepped hand-over that a targeted writer can supersede.
    // Every reader of openclaw.json in that window needs its SecretRefs to
    // resolve: OpenClaw restarting, and a targeted Telegram write of the file
    // (refused otherwise, after which its fallback used to write that file).
    // Pinchy cannot read secrets.json in production (root:root 0600), so here
    // no read of it succeeds either (secretsUnreadableToPinchy).
    const existing = await installWithLargeCustomProvider();
    let ocFile = existing;
    mockedReadFileSync.mockImplementation(() => ocFile);
    let secretsOnDisk: Record<string, unknown> = {
      providers: { anthropic: { apiKey: "sk-ant-test" }, [ACME_SLOT]: { apiKey: "acme-key" } },
    };
    // The invariant, after every write of either file: openclaw.json never
    // names a key secrets.json lacks — a file OpenClaw can neither start on
    // nor accept a copy of.
    const violations: string[] = [];
    const check = (after: string) =>
      violations.push(...unresolvable(ocFile, secretsOnDisk).map((id) => `${after} left ${id}`));
    const order: string[] = [];
    secretsUnreadableToPinchy(
      () => ocFile,
      (bundle) => {
        secretsOnDisk = bundle;
        order.push("secrets.json");
        check("secrets write");
      }
    );
    // Pinchy's own write (writeConfigAtomic: tmp, then rename) lands in OpenClaw's file.
    mockedWriteFileSync.mockImplementation((path: unknown, content: unknown) => {
      if (typeof path === "string" && path.endsWith("openclaw.json.tmp")) {
        ocFile = String(content);
        order.push("openclaw.json");
        check("Pinchy's config write");
      }
    });
    let accepted = 0;
    const acceptedFiles: string[] = [];
    const apply = vi.fn(async (raw: string) => {
      const missing = unresolvable(raw, secretsOnDisk);
      if (missing.length > 0) {
        throw new Error(
          `invalid config: active SecretRef resolution failed (JSON pointer ${missing[0]} does not exist.)`
        );
      }
      const base = Buffer.byteLength(ocFile);
      const next = Buffer.byteLength(raw);
      if (next < Math.floor(base * 0.5)) {
        throw new Error(OPENCLAW_SAFETY_REJECTION);
      }
      ocFile = raw;
      acceptedFiles.push(raw);
      accepted++;
      check("config.apply");
    });
    mockGetClient.mockReturnValue({
      config: {
        get: vi.fn(async () => ({
          hash: `h${accepted}`,
          config: JSON.parse(ocFile),
          parsed: JSON.parse(ocFile),
        })),
        apply,
      },
    });
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();
      // The file stops naming the key first; then the key leaves secrets.json —
      // at once, and for good: nothing keeps it.
      expect(order).toEqual(["openclaw.json", "secrets.json"]);
      expect(secretsOnDisk.providers).toEqual({ anthropic: { apiKey: "sk-ant-test" } });

      // A targeted writer reads the file and changes one block.
      expect(updateTelegramChannelConfig("bot-1", { botToken: "tg-token" })).toBe("applied");
      for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(5_000);

      expect(violations).toEqual([]);
      // OpenClaw accepted the targeted write (a later full regenerate rebuilds
      // channels from the DB, which this test does not seed).
      expect(
        acceptedFiles.some((f) => JSON.parse(f).channels?.telegram?.accounts?.["bot-1"]),
        "the targeted write was accepted"
      ).toBe(true);
      const final = JSON.parse(ocFile);
      expect(final.models.providers, "the deletion completed").not.toHaveProperty("acme-llm");
      expect(keylessBridgesWritten(existing)).toHaveLength(1);
      expect(errorSpy.mock.calls.flat().join(" ")).not.toMatch(/SecretRef/);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
      mockedWriteFileSync.mockReset();
      mockWriteSecretsFile.mockReset();
      mockReadSecretsFile.mockReset();
      mockReadSecretsFile.mockReturnValue({});
    }
  }, 60_000);

  it("repairs, at boot with no OpenClaw client, a file that names a key secrets.json no longer has", async () => {
    // Before this fix, regenerate dropped a deleted provider's key from
    // secrets.json while openclaw.json still named it, and OpenClaw then failed
    // every start with "required secrets are unavailable". A full-stack restart
    // while a deletion is pending ends the same way: the secrets volume is
    // tmpfs, and Pinchy rebuilds it from the database, without the key.
    // OpenClaw only starts once Pinchy is healthy, so Pinchy's boot regenerate
    // runs with no client — and must leave OpenClaw a file it can start on
    // (that OpenClaw does start on this shape is proven against its real
    // startup code in integration/openclaw-config-size-drop-against-oc.test.ts).
    const existing = await installWithLargeCustomProvider();
    mockGetClient.mockReturnValue(undefined);
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    const order: string[] = [];
    let secrets: Record<string, unknown> = {};
    secretsUnreadableToPinchy(
      () => existing,
      (bundle) => {
        secrets = bundle;
        order.push("secrets.json");
      }
    );
    mockedWriteFileSync.mockImplementation((path: unknown) => {
      if (typeof path === "string" && path.endsWith("openclaw.json.tmp")) {
        order.push("openclaw.json");
      }
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();

      // Precondition: the file named a key the new bundle lacks.
      expect(unresolvable(existing, secrets)).toEqual([`/providers/${ACME_SLOT}/apiKey`]);
      // One write — the bridge, never the shrink — and before secrets.json.
      const [bridge] = keylessBridgesWritten(existing);
      expect(order).toEqual(["openclaw.json", "secrets.json"]);
      expect(unresolvable(bridge, secrets)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      mockedWriteFileSync.mockReset();
      mockWriteSecretsFile.mockReset();
      mockReadSecretsFile.mockReset();
      mockReadSecretsFile.mockReturnValue({});
    }
  });

  it("knows a deletion of a provider with non-ASCII model names is a size drop (OpenClaw counts bytes)", async () => {
    // OpenClaw's rule is floor(OLD * 0.5) in UTF-8 bytes. A provider whose
    // model names are CJK is three bytes per character, so the payload can be
    // more than half the file by `length` and less than half by bytes. In that
    // band OpenClaw refuses the write while Pinchy did not expect it, and a
    // rate-limited push then took the file fallback for the shrink.
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-test" : null
    );
    const anthropicOnly = await regenerateAndCapture();
    // Size the deleted provider into the band: under half by characters,
    // over half by bytes.
    const n = 4;
    const perModel = Math.ceil((anthropicOnly.length * 0.4) / n);
    const cjk = {
      ...makeLargeCustomProvider(),
      models: Array.from({ length: n }, (_, i) => ({
        ...makeLargeCustomProvider().models[i],
        name: "模型".repeat(Math.ceil(perModel / 2)),
      })),
    };
    mockListOpenAiCompatibleProviders.mockResolvedValue([cjk]);
    mockListProvidersWithApiKeys.mockResolvedValue([keyedRow(cjk)]);
    const existing = await regenerateAndCapture();
    mockedReadFileSync.mockReturnValue(existing);
    const apply = vi.fn(async (raw: string): Promise<void> => {
      throw new Error(
        `rate limit exceeded for config.apply; retry after 1s (${String(raw.length)})`
      );
    });
    mockGetClient.mockReturnValue({
      config: {
        get: vi.fn(async () => ({
          hash: "h",
          config: JSON.parse(existing),
          parsed: JSON.parse(existing),
        })),
        apply,
      },
    });
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();
      for (let i = 0; i < 400; i++) await vi.advanceTimersByTimeAsync(5_000);

      expect(apply, "precondition: the push did try").toHaveBeenCalled();
      const target = JSON.parse(String(apply.mock.calls.at(0)?.[0] ?? "{}"));
      expect(target.models?.providers, "precondition: the deletion was pushed").not.toHaveProperty(
        "acme-llm"
      );
      const sent = JSON.stringify(target, null, 2) + "\n";
      // Precondition: inside the band.
      expect(sent.length).toBeGreaterThanOrEqual(existing.length * 0.5);
      expect(Buffer.byteLength(sent)).toBeLessThan(Math.floor(Buffer.byteLength(existing) * 0.5));
      expect(keylessBridgesWritten(existing).length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  }, 60_000);

  it("still refuses when the rest of the config collapses alongside a provider deletion (#311)", async () => {
    // A deletion discounts exactly the provider bytes it explains — nothing
    // else. Here the rest of the on-disk config (gateway, agents, channels,
    // bindings…) also lost more than half of itself, which no provider
    // deletion accounts for. The `secrets.padding` stands in for that state:
    // Pinchy's regenerate never reproduces it (same device as the #311 block).
    const healthy = JSON.parse(await installWithLargeCustomProvider());
    healthy.secrets = { ...healthy.secrets, padding: "x".repeat(8000) };
    const existing = JSON.stringify(healthy, null, 2).trimEnd() + "\n";
    mockedReadFileSync.mockReturnValue(existing);

    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      mockedWriteFileSync.mockClear();
      await regenerateOpenClawConfig();

      expect(rejectedDumps()).toHaveLength(1);
      // The refused payload is never written. The file still names the
      // deleted provider's key, so its key-less bridge is — the on-disk file,
      // collapsed state and all, with the provider stubbed.
      const [bridge, ...more] = keylessBridgesWritten(existing);
      expect(more).toEqual([]);
      expect(JSON.parse(bridge).secrets.padding).toBe(healthy.secrets.padding);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

// `agents.defaults.imageModel.primary` mirrors `pdfModel` but for the
// built-in `image` tool. Without it, OpenClaw scans providers in their
// declared order and picks the first vision-flagged model — which on an
// ollama-cloud-only stack used to land on `devstral-small-2:24b`
// alphabetically, even though the live API rejects images for that model
// with HTTP 400 (#416). Pinning the choice via `imageModel.primary`
// removes that fragility.
//
// These tests rely on the same mock shape as the size-drop guard block
// above — minimal `existsSync`/secrets/validation stubs plus `getSetting`
// indirection — so the `beforeEach` is duplicated verbatim. Kept in a
// separate `describe` so a future bisect on #311 isn't misled by hits in
// imageModel tests, and vice versa.
describe("regenerateOpenClawConfig imageModel.primary (#416)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetOrCreateGatewayToken.mockResolvedValue("test-gateway-token");
    mockedExistsSync.mockReturnValue(true);
    mockReadSecretsFile.mockReturnValue({});
    mockValidateBuiltConfig.mockReturnValue({ ok: true });
    mockGetClient.mockImplementation(() => {
      throw new Error("OpenClaw client not initialized");
    });
  });

  it("auto-sets agents.defaults.imageModel.primary when Anthropic is configured", async () => {
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "anthropic_api_key" ? "sk-ant-test" : null
    );
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.imageModel).toEqual({
      primary: "anthropic/claude-haiku-4-5-20251001",
    });
  });

  it("does not set agents.defaults.imageModel when no provider is configured", async () => {
    mockedGetSetting.mockResolvedValue(null);
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents?.defaults?.imageModel).toBeUndefined();
  });

  it("prefers anthropic over google when both native vision providers are configured (image)", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-test";
      if (key === "google_api_key") return "AIza-test";
      return null;
    });
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.imageModel.primary).toBe("anthropic/claude-haiku-4-5-20251001");
  });

  it("prefers openai over ollama-cloud in the vision-capable fallback (image)", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "openai_api_key") return "sk-openai-test";
      if (key === "ollama_cloud_api_key") return "ollama-test";
      return null;
    });
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.imageModel.primary).toBe("openai/gpt-5.4-mini");
  });

  it("picks the canonical-vision ollama-cloud model when only ollama-cloud is configured", async () => {
    // The image-default picker (`resolveDefaultImageModel` /
    // `pickOllamaCloudImageModel`) never consults the provider's general
    // balanced default (`kimi-k2.6` as of #669) for ollama-cloud — it always
    // routes through the curated `OLLAMA_CLOUD_IMAGE_PREFERENCE` list.
    // Several ollama-cloud models are weaker on images regardless: mistral-
    // large-3 and kimi-k2.5/k2.6 accept image input but occasionally misread
    // digits (the first two have since been retired, 2026-11-16). The
    // image-default picker explicitly prefers the best empirically
    // vision-verified models — gemini-3-flash > minimax-m3 > gemma4 (qwen3-vl
    // led this list until Ollama dropped it upstream) — over those weaker
    // models.
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "ollama_cloud_api_key" ? "test-key" : null
    );
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.imageModel.primary).toBe("ollama-cloud/minimax-m3");
  });

  it("native vision providers (anthropic, google) beat ollama-cloud for imageModel", async () => {
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "google_api_key") return "AIza-test";
      if (key === "ollama_cloud_api_key") return "ollama-test";
      return null;
    });
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.imageModel.primary).toBe("google/gemini-2.5-flash");
  });

  it("skips a preferred ollama-cloud image model that is no longer in the live catalog", async () => {
    // The v0.5.8 incident: `gemini-3-flash-preview` would normally win, but if
    // Ollama retires it upstream it drops out of /v1/models. The resolver must
    // NOT pin the dead model — it falls through to the next LIVE preference.
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "ollama_cloud_api_key" ? "test-key" : null
    );
    mockedFetchProviderModels.mockResolvedValueOnce([
      {
        id: "ollama-cloud",
        name: "Ollama Cloud",
        // gemini-3-flash-preview retired upstream → absent here.
        models: [
          { id: "ollama-cloud/minimax-m3", name: "minimax-m3" },
          { id: "ollama-cloud/gemma4:31b", name: "gemma4:31b" },
        ],
      },
    ]);
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents.defaults.imageModel.primary).toBe("ollama-cloud/minimax-m3");
  });

  it("emits no imageModel when no preferred ollama-cloud model is live", async () => {
    // Every vision-verified preference has been retired upstream. Better to
    // emit no imageModel (built-in image tool simply doesn't register) than to
    // pin a dead model that 410s on every call.
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "ollama_cloud_api_key" ? "test-key" : null
    );
    mockedFetchProviderModels.mockResolvedValueOnce([
      { id: "ollama-cloud", name: "Ollama Cloud", models: [] },
    ]);
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents?.defaults?.imageModel).toBeUndefined();
  });

  it("emits no imageModel when the live catalog has no ollama-cloud provider at all", async () => {
    // Defensive: if /v1/models fetch yields no ollama-cloud entry (and the
    // FALLBACK didn't kick in), the live id set is empty → no pick, no pin.
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "ollama_cloud_api_key" ? "test-key" : null
    );
    mockedFetchProviderModels.mockResolvedValueOnce([]);
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.agents?.defaults?.imageModel).toBeUndefined();
  });

  it("emits pdfModel AND imageModel with a { primary, fallbacks } chain across vision providers (#2)", async () => {
    // Regression guard for the staging PDF break: a single pdfModel had NO
    // fallback, so an unreachable primary (invalid OpenAI key → 401) silently
    // killed PDF/vision even though the stack had an ollama-cloud vision model.
    // With openai + ollama-cloud both configured, the emitted selector must
    // carry the ollama-cloud model as a fallback so OpenClaw retries it — and
    // pdf + image share one resolution (identical primary/fallbacks).
    mockedGetSetting.mockImplementation(async (key: string) =>
      key === "openai_api_key" || key === "ollama_cloud_api_key" ? "test-key" : null
    );
    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const expected = {
      primary: "openai/gpt-5.4-mini",
      fallbacks: ["ollama-cloud/minimax-m3"],
    };
    expect(config.agents.defaults.pdfModel).toEqual(expected);
    expect(config.agents.defaults.imageModel).toEqual(expected);
  });
});

describe("OpenAI-compatible custom providers (#894)", () => {
  // A stored model row is an OpenClawModelDefinition — it carries `vision` AND
  // `input`, exactly like a built-in catalog entry. Emission must MIRROR the
  // built-in provider mapping (strip `vision`, keep `input`) and add
  // ollama-cloud's `compat.supportsUsageInStreaming` flag.
  function makeModel(overrides: Record<string, unknown> = {}) {
    return {
      id: "swiss-model",
      name: "Swiss Model",
      contextWindow: 32000,
      maxTokens: 4096,
      reasoning: true,
      vision: true,
      input: ["text", "image"],
      cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
      ...overrides,
    };
  }

  function makeProvider(overrides: Record<string, unknown> = {}) {
    return {
      id: "prov-1",
      slug: "swisscom-ai",
      displayName: "Swisscom AI",
      baseUrl: "https://api.swisscom.example/v1",
      models: [makeModel()],
      keyHint: "cret",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      ...overrides,
    };
  }

  // One row of the single read regenerate takes per custom provider: identity,
  // base URL, models AND the decrypted key + its version, all from the same
  // SELECT (see listProvidersWithApiKeys). A base URL and a key can only ever
  // be emitted together if they came from the same row read.
  function keyed(
    provider: ReturnType<typeof makeProvider>,
    apiKey: string,
    keyVersion = "0123456789abcdef"
  ) {
    const { slug, displayName, baseUrl, models } = provider;
    return { slug, displayName, baseUrl, models, apiKey, keyVersion };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetOrCreateGatewayToken.mockResolvedValue("test-gateway-token");
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });
    mockReadSecretsFile.mockReturnValue({});
    mockedDb.select.mockReturnValue({ from: mockFrom() } as never);
    mockedGetSetting.mockResolvedValue(null);
    // Reset custom-provider mocks to their empty defaults (clearAllMocks clears
    // call history but not implementations set by earlier tests in this block).
    // Regenerate reads `listProvidersWithApiKeys` once for everything; the
    // key-free `listOpenAiCompatibleProviders` must stay unconsulted.
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    // Identity pass-through by default — see the mock's doc-comment above.
    mockResolveCustomProviderModels.mockImplementation(async (p: { models: unknown }) => p.models);
  });

  it("emits a models.providers entry mirroring the ollama-cloud shape (SecretRef, api, compat)", async () => {
    mockListProvidersWithApiKeys.mockResolvedValue([keyed(makeProvider(), "swiss-plaintext-key")]);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.models.providers["swisscom-ai"]).toEqual({
      // baseUrl is verbatim — the user entered the full base incl. /v1.
      baseUrl: "https://api.swisscom.example/v1",
      api: "openai-completions",
      apiKey: {
        source: "file",
        provider: "pinchy",
        id: "/providers/swisscom-ai@0123456789abcdef/apiKey",
      },
      models: [
        {
          // vision is stripped; input carries the vision signal (mirrors both
          // the built-in strip and ollama-cloud's input-derived vision).
          id: "swiss-model",
          name: "Swiss Model",
          contextWindow: 32000,
          // Custom providers ride the same compaction ceiling as every other
          // provider (applyEffectiveContextCeiling). This window is far under
          // it, so the budget equals the window — explicit rather than relying
          // on OpenClaw's `contextTokens ?? contextWindow` fallback, so an
          // absent field always means "escaped the clamp", never "fine".
          contextTokens: 32000,
          maxTokens: 4096,
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
          compat: { supportsUsageInStreaming: true },
        },
      ],
    });
  });

  it("emits two coexisting provider keys when two instances are seeded", async () => {
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), "some-key"),
      keyed(
        makeProvider({
          id: "prov-2",
          slug: "acme-llm",
          displayName: "Acme LLM",
          baseUrl: "https://acme.example/v1",
          models: [makeModel({ id: "acme-1", name: "Acme 1", vision: false, input: ["text"] })],
        }),
        "some-key",
        "fedcba9876543210"
      ),
    ]);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(Object.keys(config.models.providers)).toEqual(
      expect.arrayContaining(["swisscom-ai", "acme-llm"])
    );
    expect(config.models.providers["swisscom-ai"].baseUrl).toBe("https://api.swisscom.example/v1");
    expect(config.models.providers["acme-llm"].baseUrl).toBe("https://acme.example/v1");
    // The vision-less model encodes input as ["text"] only.
    expect(config.models.providers["acme-llm"].models[0].input).toEqual(["text"]);
    expect(config.models.providers["acme-llm"].models[0]).not.toHaveProperty("vision");
  });

  it("points a provider whose saved base URL the SSRF guard now refuses at a reserved address, without its key", async () => {
    // Saved under older rules (the metadata address used to be accepted when
    // it sat inside a "private" range). OpenClaw would carry chat traffic and
    // the key to whatever baseUrl it is given, so the refusal has to happen
    // here, not only in Pinchy's own fetch.
    //
    // The entry stays (corrected expectation: it used to be dropped). Dropping
    // a provider's whole block can shrink openclaw.json by more than half,
    // which both Pinchy's size-drop guard and OpenClaw's own config.apply
    // refuse — the refused URL then stayed live. See the size test below.
    mockListProvidersWithApiKeys.mockResolvedValue(
      [
        makeProvider(),
        makeProvider({
          id: "prov-2",
          slug: "imds",
          displayName: "Rebound",
          baseUrl: "http://100.100.100.200/v1",
          models: [makeModel({ id: "rebound-large", name: "Rebound Large" })],
        }),
      ].map((p) => keyed(p, "stored-key"))
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await regenerateOpenClawConfig();

      const written = writtenOpenClawConfig(mockedWriteFileSync);
      const config = JSON.parse(written);
      expect(config.models.providers["swisscom-ai"].baseUrl).toBe(
        "https://api.swisscom.example/v1"
      );
      const refused = config.models.providers.imds;
      expect(refused.baseUrl).toBe(REFUSED_BASE_URL);
      expect(refused.api).toBe("openai-completions");
      // No key reference: OpenClaw fails on the missing key before it opens
      // a connection, and the stored key is never attached to a request.
      expect(refused).not.toHaveProperty("apiKey");
      // The saved snapshot, so agents pinned to these models stay valid
      // config — they fail at the runtime, not on "Unknown model".
      expect(refused.models.map((m: { id: string }) => m.id)).toEqual(["rebound-large"]);
      expect(refused.models[0]).not.toHaveProperty("vision");
      // Never fetched: discovery would send the key to the refused address.
      expect(mockResolveCustomProviderModels).not.toHaveBeenCalledWith(
        expect.objectContaining({ slug: "imds" })
      );
      expect(written).not.toContain("100.100.100.200");
      expect(warn.mock.calls.map((c) => String(c[0]))).toContainEqual(
        expect.stringContaining("Rebound (imds)")
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("writes the config when the refused provider dominates the existing file (no size-drop refusal)", async () => {
    // The upgrade case that made dropping the block unsafe: an endpoint with a
    // large catalog was saved under older rules, so most of openclaw.json is
    // its models. Leaving the block out shrank the file by more than half,
    // the #311 size-drop guard refused the write, and the refused baseUrl
    // stayed live — along with every later config change.
    const manyModels = Array.from({ length: 40 }, (_, i) =>
      makeModel({ id: `rebound-model-${i}`, name: `Rebound Model ${i}` })
    );
    const imds = makeProvider({
      id: "prov-2",
      slug: "imds",
      displayName: "Rebound",
      baseUrl: "http://100.100.100.200/v1",
      models: manyModels,
    });
    mockedReadFileSync.mockReturnValue(
      JSON.stringify(
        {
          gateway: { mode: "local", bind: "lan", auth: { mode: "token", token: "t" } },
          models: {
            providers: {
              imds: {
                baseUrl: "http://100.100.100.200/v1",
                api: "openai-completions",
                apiKey: { source: "file", provider: "pinchy", id: "/providers/imds/apiKey" },
                models: manyModels.map(({ vision: _vision, ...m }) => ({
                  ...m,
                  contextTokens: 32000,
                  compat: { supportsUsageInStreaming: true },
                })),
              },
            },
          },
        },
        null,
        2
      ) + "\n"
    );
    mockListProvidersWithApiKeys.mockResolvedValue([imds].map((p) => keyed(p, "stored-key")));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await regenerateOpenClawConfig();

      expect(error.mock.calls.flat().join(" ")).not.toMatch(/suspiciously small/i);
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      expect(written).not.toContain("100.100.100.200");
      expect(JSON.parse(written).models.providers.imds.models).toHaveLength(40);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("keeps a refused provider's on-disk model list when its saved snapshot is much smaller", async () => {
    // While a provider is allowed, its block holds the LIVE /models list, not
    // the snapshot saved with the provider — one manual model id, or a
    // catalogue that has grown since. Emitting the snapshot once the URL is
    // refused shrank the file by more than half: the size-drop guard refused
    // the write, so the refused baseUrl and key stayed live, and so did every
    // later config change.
    const manyModels = Array.from({ length: 40 }, (_, i) =>
      makeModel({ id: `rebound-model-${i}`, name: `Rebound Model ${i}` })
    );
    const imds = makeProvider({
      id: "prov-2",
      slug: "imds",
      displayName: "Rebound",
      baseUrl: "http://100.100.100.200/v1",
      models: [manyModels[0]],
    });
    mockedReadFileSync.mockReturnValue(
      JSON.stringify(
        {
          gateway: { mode: "local", bind: "lan", auth: { mode: "token", token: "t" } },
          models: {
            providers: {
              imds: {
                baseUrl: "http://100.100.100.200/v1",
                api: "openai-completions",
                apiKey: { source: "file", provider: "pinchy", id: "/providers/imds/apiKey" },
                models: manyModels.map(({ vision: _vision, ...m }) => ({
                  ...m,
                  contextTokens: 32000,
                  compat: { supportsUsageInStreaming: true },
                })),
              },
            },
          },
        },
        null,
        2
      ) + "\n"
    );
    mockListProvidersWithApiKeys.mockResolvedValue([imds].map((p) => keyed(p, "stored-key")));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await regenerateOpenClawConfig();

      expect(error.mock.calls.flat().join(" ")).not.toMatch(/suspiciously small/i);
      const written = writtenOpenClawConfig(mockedWriteFileSync);
      expect(written).not.toContain("100.100.100.200");
      const refused = JSON.parse(written).models.providers.imds;
      expect(refused.baseUrl).toBe(REFUSED_BASE_URL);
      expect(refused).not.toHaveProperty("apiKey");
      expect(refused.models.map((m: { id: string }) => m.id)).toEqual(manyModels.map((m) => m.id));
      // Never fetched to find the list: discovery would send the key.
      expect(mockResolveCustomProviderModels).not.toHaveBeenCalledWith(
        expect.objectContaining({ slug: "imds" })
      );
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("does not emit a refused provider as the default model", async () => {
    // The default-model guard must share the emission loop's verdict. A
    // refused provider's entry points at a reserved address, so as the
    // runtime default it would only make every agent without a model of its
    // own fail.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "default_provider") return "imds";
      return null;
    });
    mockListProvidersWithApiKeys.mockResolvedValue(
      [
        makeProvider(),
        makeProvider({
          id: "prov-2",
          slug: "imds",
          displayName: "Rebound",
          baseUrl: "http://100.100.100.200/v1",
        }),
      ].map((p) => keyed(p, "stored-key"))
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await regenerateOpenClawConfig();

      const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
      expect(getDefaultModel).not.toHaveBeenCalledWith("imds");
      expect(config.agents.defaults).not.toHaveProperty("model");
      // One check per regenerate, shared by both decisions: one log line.
      expect(warn.mock.calls.filter((c) => String(c[0]).includes("Rebound (imds)"))).toHaveLength(
        1
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("clears a default model an earlier regenerate wrote for a provider that is now refused", async () => {
    // The upgrade case: the provider was the default under the old rules, so
    // openclaw.json already carries `agents.defaults.model`. agents.defaults is
    // deep-merged over the file on every regenerate, so merely not emitting
    // the key would keep the stale default alive.
    mockedReadFileSync.mockReturnValue(
      JSON.stringify({
        agents: {
          defaults: { model: { primary: "imds/rebound-large" }, thinkingDefault: "low" },
        },
      })
    );
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "default_provider") return "imds";
      return null;
    });
    mockListProvidersWithApiKeys.mockResolvedValue(
      [
        makeProvider({
          id: "prov-2",
          slug: "imds",
          displayName: "Rebound",
          baseUrl: "http://100.100.100.200/v1",
        }),
      ].map((p) => keyed(p, "stored-key"))
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await regenerateOpenClawConfig();

      const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
      expect(config.agents.defaults).not.toHaveProperty("model");
      // Only the stale default goes; what OpenClaw stamped beside it stays.
      expect(config.agents.defaults.thinkingDefault).toBe("low");
    } finally {
      warn.mockRestore();
    }
  });

  it("resolves each provider's emitted models via resolveCustomProviderModels, passing slug/baseUrl/apiKey/keyVersion/snapshot", async () => {
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), "swiss-plaintext-key", "0123456789abcdef"),
    ]);

    await regenerateOpenClawConfig();

    // keyVersion is part of the live-model cache key (with the base URL), so a
    // re-pointed or re-keyed provider never reuses a list cached for another
    // destination or key.
    expect(mockResolveCustomProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: "swisscom-ai",
        baseUrl: "https://api.swisscom.example/v1",
        apiKey: "swiss-plaintext-key",
        keyVersion: "0123456789abcdef",
        models: [makeModel()],
      })
    );
  });

  it("emits the LIVE model list from resolveCustomProviderModels, not the DB snapshot, when they differ", async () => {
    // The snapshot (makeProvider().models) and the live result are
    // deliberately different models, proving the emission reads the live
    // result rather than `p.models` directly.
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), "swiss-plaintext-key", "0123456789abcdef"),
    ]);
    mockResolveCustomProviderModels.mockResolvedValueOnce([
      makeModel({
        id: "swiss-live-model",
        name: "Swiss Live Model",
        vision: false,
        input: ["text"],
      }),
    ]);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.models.providers["swisscom-ai"].models).toEqual([
      {
        id: "swiss-live-model",
        name: "Swiss Live Model",
        contextWindow: 32000,
        // Ceiling clamp applies to live-discovered models too (window ≪ ceiling
        // here, so the budget equals the window). See applyEffectiveContextCeiling.
        contextTokens: 32000,
        maxTokens: 4096,
        reasoning: true,
        input: ["text"],
        cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.5 },
        compat: { supportsUsageInStreaming: true },
      },
    ]);
  });

  it("carries each instance's decrypted key into the secrets bundle (never the config)", async () => {
    // The secrets bundle sources keys from the single-query accessor.
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), "swiss-plaintext-key", "0123456789abcdef"),
    ]);

    await regenerateOpenClawConfig();

    expect(mockWriteSecretsFile).toHaveBeenCalled();
    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    expect(secretsArg.providers?.["swisscom-ai@0123456789abcdef"]).toEqual({
      apiKey: "swiss-plaintext-key",
    });
    expect(mockListProvidersWithApiKeys).toHaveBeenCalled();
  });

  // Snapshot pairing (second review finding on #1238). The key + version and
  // the base URL used to come from two separate reads, so an update committing
  // between them paired the NEW base URL with the OLD key version — and
  // resolveCustomProviderModels sent the old key to the new host. Regenerate
  // now derives the slot, the config entry and the discovery call from one
  // read; a second, divergent read is never consulted.
  it("pairs each provider's base URL with the key from the same read, never a second one", async () => {
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(
        makeProvider({ baseUrl: "https://moved.swisscom.example/v1" }),
        "new-key",
        "2222222222222222"
      ),
    ]);
    // What a second read would see had the row changed again in between.
    mockListOpenAiCompatibleProviders.mockResolvedValue([
      makeProvider({ baseUrl: "https://elsewhere.example/v1" }),
    ]);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(config.models.providers["swisscom-ai"]).toMatchObject({
      baseUrl: "https://moved.swisscom.example/v1",
      apiKey: { id: "/providers/swisscom-ai@2222222222222222/apiKey" },
    });
    expect(mockResolveCustomProviderModels).toHaveBeenCalledTimes(1);
    expect(mockResolveCustomProviderModels).toHaveBeenCalledWith(
      expect.objectContaining({ baseUrl: "https://moved.swisscom.example/v1", apiKey: "new-key" })
    );
    expect(mockListOpenAiCompatibleProviders).not.toHaveBeenCalled();
    expect(JSON.stringify(config)).not.toContain("elsewhere.example");
  });

  // Runtime pairing (review finding on #1238). OpenClaw learns a new baseUrl by
  // config apply, and the key by re-resolving SecretRefs. If the pointer stayed
  // `/providers/<slug>/apiKey` while both changed, a `secrets.reload` against
  // the still-running config could put the NEW key on the OLD address, and a
  // failed reload could leave the address and key from different saves. With
  // the slot versioned by the key, the config that carries the new baseUrl is
  // the only one whose pointer resolves the new key, and the previous slot is
  // gone — a config still pointing at it fails closed.
  it("re-points the SecretRef whenever the key changes, so a new baseUrl only ever resolves its own key", async () => {
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), "old-key", "1111111111111111"),
    ]);
    await regenerateOpenClawConfig();
    const before = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));

    mockedWriteFileSync.mockClear();
    mockWriteSecretsFile.mockClear();
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(
        makeProvider({ baseUrl: "https://moved.swisscom.example/v1" }),
        "new-key",
        "2222222222222222"
      ),
    ]);
    await regenerateOpenClawConfig();
    const after = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const secretsAfter = mockWriteSecretsFile.mock.calls[0][0];

    expect(before.models.providers["swisscom-ai"].apiKey.id).toBe(
      "/providers/swisscom-ai@1111111111111111/apiKey"
    );
    expect(after.models.providers["swisscom-ai"]).toMatchObject({
      baseUrl: "https://moved.swisscom.example/v1",
      apiKey: { id: "/providers/swisscom-ai@2222222222222222/apiKey" },
    });
    expect(secretsAfter.providers["swisscom-ai@2222222222222222"]).toEqual({ apiKey: "new-key" });
    // The old pointer resolves nothing any more: a runtime still on the old
    // config cannot pick up the new key, and the new config cannot resolve the old.
    expect(secretsAfter.providers).not.toHaveProperty("swisscom-ai@1111111111111111");
    expect(secretsAfter.providers).not.toHaveProperty("swisscom-ai");
  });

  // Regenerates are serialized (third review finding on #1238). Two run
  // concurrently, a slow one that read the OLD row could finish after a newer
  // one and write last — stale base URL live, and with versioned slots
  // openclaw.json and secrets.json on different key versions. Now a call made
  // during a run waits for a run that starts after it, so the newer state is
  // always what lands last. The queue's own rules are unit-tested in
  // openclaw-config-regenerate-queue.test.ts.
  describe("overlapping regenerates", () => {
    function configWrites() {
      return mockedWriteFileSync.mock.calls
        .filter(isOpenClawConfigWrite)
        .map((c) => JSON.parse(c[1] as string));
    }

    // The held run reaches discovery only after the real 300 ms cold-start
    // retry sleep, so vi.waitFor's 1 s default leaves little slack on a loaded
    // machine. Generous, and still well inside the 20 s test timeout.
    const HELD_RUN_WAIT = { timeout: 10_000 };

    /** Hold the first run inside its discovery call until released. Release it in a `finally`. */
    function holdFirstDiscovery() {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      mockResolveCustomProviderModels.mockImplementationOnce(async (p: { models: unknown }) => {
        await gate;
        return p.models;
      });
      return release;
    }

    const oldState = () => [keyed(makeProvider(), "old-key", "1111111111111111")];
    const newState = () => [
      keyed(
        makeProvider({ baseUrl: "https://moved.swisscom.example/v1" }),
        "new-key",
        "2222222222222222"
      ),
    ];

    it("writes the second caller's state last, from a run that started after its call", async () => {
      mockListProvidersWithApiKeys.mockResolvedValue(oldState());
      const release = holdFirstDiscovery();

      try {
        const first = regenerateOpenClawConfig();
        await vi.waitFor(
          () => expect(mockResolveCustomProviderModels).toHaveBeenCalledTimes(1),
          HELD_RUN_WAIT
        );

        // A save commits while the first regenerate is still in flight…
        mockListProvidersWithApiKeys.mockResolvedValue(newState());
        const second = regenerateOpenClawConfig();
        // …and its regenerate does not start alongside the stale one. A bounded
        // negative window: past the 300 ms cold-start retry every regenerate in
        // this block takes (no openclaw.json on disk), a concurrent run would
        // have read the table AND written its config by now — and the held
        // first run would then overwrite it with the stale row.
        await new Promise((r) => setTimeout(r, 450));
        expect(mockListProvidersWithApiKeys).toHaveBeenCalledTimes(1);
        expect(configWrites()).toHaveLength(0);

        release();
        await Promise.all([first, second]);
      } finally {
        release();
      }

      expect(mockListProvidersWithApiKeys).toHaveBeenCalledTimes(2);
      const writes = configWrites();
      expect(writes.at(-1).models.providers["swisscom-ai"]).toMatchObject({
        baseUrl: "https://moved.swisscom.example/v1",
        apiKey: { id: "/providers/swisscom-ai@2222222222222222/apiKey" },
      });
      // secrets.json ends on the same version openclaw.json points at.
      const lastSecrets = mockWriteSecretsFile.mock.calls.at(-1)![0];
      expect(lastSecrets.providers).toEqual(
        expect.objectContaining({ "swisscom-ai@2222222222222222": { apiKey: "new-key" } })
      );
      expect(lastSecrets.providers).not.toHaveProperty("swisscom-ai@1111111111111111");
    });

    it("runs exactly one more regenerate for any number of calls made during a run", async () => {
      mockListProvidersWithApiKeys.mockResolvedValue(oldState());
      const release = holdFirstDiscovery();

      try {
        const first = regenerateOpenClawConfig();
        await vi.waitFor(
          () => expect(mockResolveCustomProviderModels).toHaveBeenCalledTimes(1),
          HELD_RUN_WAIT
        );
        mockListProvidersWithApiKeys.mockResolvedValue(newState());
        const during = [
          regenerateOpenClawConfig(),
          regenerateOpenClawConfig(),
          regenerateOpenClawConfig(),
        ];

        release();
        await Promise.all([first, ...during]);
        await drainBackgroundCoroutine();
      } finally {
        release();
      }

      expect(mockListProvidersWithApiKeys).toHaveBeenCalledTimes(2);
    });

    it("rejects the caller whose run failed, and still applies the next caller's change", async () => {
      mockListProvidersWithApiKeys.mockResolvedValue(oldState());
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      mockResolveCustomProviderModels.mockImplementationOnce(async () => {
        await gate;
        throw new Error("first regenerate failed");
      });

      try {
        const first = regenerateOpenClawConfig();
        await vi.waitFor(
          () => expect(mockResolveCustomProviderModels).toHaveBeenCalledTimes(1),
          HELD_RUN_WAIT
        );
        mockListProvidersWithApiKeys.mockResolvedValue(newState());
        const second = regenerateOpenClawConfig();

        release();
        await expect(first).rejects.toThrow("first regenerate failed");
        await expect(second).resolves.toBeUndefined();
      } finally {
        release();
      }

      expect(configWrites().at(-1).models.providers["swisscom-ai"].baseUrl).toBe(
        "https://moved.swisscom.example/v1"
      );
    });
  });

  it("never writes the raw key into the emitted config tree (assertNoPlaintextSecrets passes)", async () => {
    const { assertNoPlaintextSecrets } = await import("@/lib/openclaw-plaintext-scanner");
    // Use an OpenAI-shaped key so the scanner's `openai-generic` pattern would
    // catch a leak if the raw key ever reached the config tree. The key flows
    // through the secrets bundle (listProvidersWithApiKeys), never the config.
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), "sk-proj-abcdef0123456789abcdef"),
    ]);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    expect(() => assertNoPlaintextSecrets(config)).not.toThrow();
    // Only the SecretRef is present — never the plaintext.
    expect(config.models.providers["swisscom-ai"].apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/swisscom-ai@0123456789abcdef/apiKey",
    });
  });

  it("is a no-op with no custom instances — built-in emission is unchanged", async () => {
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-decrypted";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    // Built-in provider still emitted normally.
    expect(config.models.providers.anthropic?.apiKey).toMatchObject({
      source: "file",
      provider: "pinchy",
      id: "/providers/anthropic/apiKey",
    });
    // No custom keys leaked in — neither the config tree nor the secrets bundle.
    expect(config.models.providers).not.toHaveProperty("swisscom-ai");
    const secretsArg = mockWriteSecretsFile.mock.calls[0][0];
    expect(secretsArg.providers).not.toHaveProperty("swisscom-ai");
  });

  // Plaintext-scanner confirmation (#894 Task 12). Custom OpenAI-compatible
  // keys are arbitrary strings with no recognizable prefix, so no new scanner
  // pattern is added. These tests prove the property that makes that safe: the
  // emission path writes a SecretRef, so even a key SHAPED like a recognizable
  // secret never reaches the config tree. A future regression that emitted the
  // raw key would flip these red.
  it("keeps even scanner-recognizable custom keys (sk-proj / JWT-shaped) out of the emitted config tree", async () => {
    const { assertNoPlaintextSecrets } = await import("@/lib/openclaw-plaintext-scanner");
    // Two realistic arbitrary keys chosen to look like recognizable secrets:
    //  - an sk-proj-… value the scanner's `openai-generic` pattern WOULD flag
    //    if it leaked into the tree, and
    //  - a JWT-shaped `eyJhbGciOi…` bearer token.
    // Both flow only through the secrets bundle (listProvidersWithApiKeys); the
    // config carries a SecretRef, so neither can surface in the config tree.
    const skKey = "sk-proj-Zx9Qm2Kd7Lp4Rt8Wv1Nb6Yc3Hj5Fg0Aa";
    const jwtKey = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzd2lzc2NvbSJ9.7bQe2mVnKpA0";
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), skKey, "0123456789abcdef"),
      keyed(
        makeProvider({
          id: "prov-2",
          slug: "acme-llm",
          displayName: "Acme LLM",
          baseUrl: "https://acme.example/v1",
          models: [makeModel({ id: "acme-1", name: "Acme 1", vision: false, input: ["text"] })],
        }),
        jwtKey,
        "fedcba9876543210"
      ),
    ]);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    // Scanner is clean even though the sk-proj key would match `openai-generic`
    // if it were present.
    expect(() => assertNoPlaintextSecrets(config)).not.toThrow();
    // Neither raw key appears anywhere in the serialized config tree.
    const serialized = JSON.stringify(config);
    expect(serialized).not.toContain(skKey);
    expect(serialized).not.toContain(jwtKey);
    // Both slots carry only a SecretRef.
    expect(config.models.providers["swisscom-ai"].apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/swisscom-ai@0123456789abcdef/apiKey",
    });
    expect(config.models.providers["acme-llm"].apiKey).toEqual({
      source: "file",
      provider: "pinchy",
      id: "/providers/acme-llm@fedcba9876543210/apiKey",
    });
  });

  it("emits a scanner-clean SecretRef-only config for a key with no recognizable prefix (no false positive)", async () => {
    const { findPlaintextSecrets } = await import("@/lib/openclaw-plaintext-scanner");
    // A provider row always carries a key (it comes from the same read as the
    // base URL), here one with no known prefix: the config tree is what the
    // scanner reads, and it must be clean with only the SecretRef.
    mockListProvidersWithApiKeys.mockResolvedValue([keyed(makeProvider(), "plain-arbitrary-key")]);

    await regenerateOpenClawConfig();

    const config = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    // A tree carrying only the SecretRef trips nothing — the scanner fires on
    // embedded known-prefix strings, not on a compatible key that never enters
    // the tree.
    expect(findPlaintextSecrets(config)).toEqual([]);
    expect(config.models.providers["swisscom-ai"].apiKey).toMatchObject({ source: "file" });
  });

  // Upgrade invariance (agent-rules/testing.md "Test Migrations Against Pre-Existing Data").
  // Config emission now ALSO walks the new `openai_compatible_providers` table.
  // On a real upgrade the deployment has ONLY built-in providers and that table
  // is EMPTY, so regenerating config in that state must be inert: the SAME
  // built-in emission as before this feature, no `models.providers.<slug>` block,
  // and no custom secret. This test goes RED if a future change makes the
  // empty-table path emit a stray key or perturb built-in emission.
  it("upgrade invariance: empty openai_compatible_providers table ⇒ built-in emission unchanged, no custom block", async () => {
    // Configure ONLY a built-in provider — the pre-feature deployment shape.
    mockedGetSetting.mockImplementation(async (key: string) => {
      if (key === "anthropic_api_key") return "sk-ant-decrypted";
      if (key === "default_provider") return "anthropic";
      return null;
    });

    // Fresh upgrade: the new table is EMPTY (both accessors return []).
    mockListOpenAiCompatibleProviders.mockResolvedValue([]);
    mockListProvidersWithApiKeys.mockResolvedValue([]);

    await regenerateOpenClawConfig();

    const upgradeConfig = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const upgradeSecrets = mockWriteSecretsFile.mock.calls.at(-1)![0];

    // ONLY the built-in provider key (beside the embedding server every
    // install carries) — no custom slug leaked into the tree.
    expect(Object.keys(upgradeConfig.models.providers)).toEqual(["anthropic", "llama-cpp"]);
    // The built-in entry is emitted the same way the rest of this file asserts
    // built-in providers (SecretRef apiKey + OC-required baseUrl + a catalog).
    expect(upgradeConfig.models.providers.anthropic.apiKey).toMatchObject({
      source: "file",
      provider: "pinchy",
      id: "/providers/anthropic/apiKey",
    });
    expect(upgradeConfig.models.providers.anthropic.baseUrl).toBe("https://api.anthropic.com");
    expect(upgradeConfig.models.providers.anthropic.models.length).toBeGreaterThan(0);
    // The secrets bundle carries only the built-in provider secret — no custom slug.
    expect(Object.keys(upgradeSecrets.providers ?? {})).toEqual(["anthropic"]);

    // Byte-identity proof WITHOUT hand-fabricating the (large) catalog shape:
    // the built-in block must be identical to a run WHERE a custom provider IS
    // present, once that custom slug is stripped. That captures a real baseline
    // (never a fabricated one) and proves the custom-provider machinery never
    // perturbs built-in emission — the empty-table path is inert by comparison.
    mockedWriteFileSync.mockClear();
    mockWriteSecretsFile.mockClear();
    mockListProvidersWithApiKeys.mockResolvedValue([
      keyed(makeProvider(), "swiss-plaintext-key", "0123456789abcdef"),
    ]);

    await regenerateOpenClawConfig();

    const withCustom = JSON.parse(writtenOpenClawConfig(mockedWriteFileSync));
    const builtInsFromCustomRun = { ...withCustom.models.providers };
    delete builtInsFromCustomRun["swisscom-ai"];
    // Empty-table built-in emission is byte-identical to the built-in portion of
    // a populated run — the custom key is purely additive.
    expect(builtInsFromCustomRun).toEqual(upgradeConfig.models.providers);
  });
});

// A regenerate that rotates a secret and changes the config (connecting a
// Telegram bot: a new botToken and a channels change) asks for a reload and
// starts a push in one synchronous turn. OpenClaw 2026.9 restarts the gateway
// when the reload lands under the apply's hot reload, so the push must see the
// reload as the write in flight (secrets-reload.ts).
describe("secrets.reload and a push requested in the same turn", () => {
  it("sends the apply only after the reload settled", async () => {
    let answerReload: (v: unknown) => void = () => {};
    const request = vi.fn(() => new Promise((r) => (answerReload = r)));
    mockGetClient.mockReturnValue({
      request,
      config: { get: mockConfigGet, apply: mockConfigApply },
    });
    mockConfigGet.mockResolvedValue({ hash: "h" });
    mockConfigApply.mockResolvedValue(undefined);
    _resetSecretsReloadQueue();

    reloadSecretsInBackground();
    pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));
    await drainBackgroundCoroutine();
    expect(request, "precondition: the reload went out").toHaveBeenCalledWith("secrets.reload");
    expect(mockConfigApply).not.toHaveBeenCalled();

    answerReload({ type: "res", id: "1", ok: true, payload: {} });
    await drainBackgroundCoroutine();
    await drainBackgroundCoroutine();
    expect(mockConfigApply).toHaveBeenCalledTimes(1);
  });

  it("does not send both when they waited behind the same apply", async () => {
    // Both wake when the earlier apply answers; whichever claims the slot
    // first, the other must wait for it.
    let answerReload: (v: unknown) => void = () => {};
    const request = vi.fn(() => new Promise((r) => (answerReload = r)));
    mockGetClient.mockReturnValue({
      request,
      config: { get: mockConfigGet, apply: mockConfigApply },
    });
    mockConfigGet.mockResolvedValue({ hash: "h" });
    let answerFirstApply: () => void = () => {};
    let answerSecondApply: () => void = () => {};
    mockConfigApply
      .mockImplementationOnce(() => new Promise<void>((r) => (answerFirstApply = r)))
      .mockImplementationOnce(() => new Promise<void>((r) => (answerSecondApply = r)));
    _resetSecretsReloadQueue();

    pushConfigInBackground(JSON.stringify({ env: { X: "1" } }));
    await drainBackgroundCoroutine();
    expect(mockConfigApply, "precondition: the first apply is in flight").toHaveBeenCalledTimes(1);
    reloadSecretsInBackground();
    pushConfigInBackground(JSON.stringify({ env: { X: "2" } }));
    await drainBackgroundCoroutine();
    expect(request).not.toHaveBeenCalled();

    answerFirstApply();
    await drainBackgroundCoroutine();
    await drainBackgroundCoroutine();
    const reloadSent = request.mock.calls.length === 1;
    const secondApplySent = mockConfigApply.mock.calls.length === 2;
    expect(reloadSent !== secondApplySent, "exactly one of them went out").toBe(true);

    // A reload waiting on a pending push looks again every 250 ms.
    if (reloadSent) answerReload({ type: "res", id: "1", ok: true, payload: {} });
    else answerSecondApply();
    await vi.waitFor(() => {
      expect(request).toHaveBeenCalledTimes(1);
      expect(mockConfigApply).toHaveBeenCalledTimes(2);
    });
    answerSecondApply();
    answerReload({ type: "res", id: "1", ok: true, payload: {} });
    await drainBackgroundCoroutine();
  });
});
