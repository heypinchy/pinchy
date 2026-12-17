// Single source of truth for the openclaw.json file path. Lives in its own
// module so both `write.ts` and `normalize.ts` can import it without a cycle.
export const CONFIG_PATH = process.env.OPENCLAW_CONFIG_PATH || "/openclaw-config/openclaw.json";

// Origins OpenClaw seeds into `gateway.controlUi.allowedOrigins` for a
// non-loopback (`bind: "lan"`) gateway on its fixed port 18789. OpenClaw seeds
// these in memory only (never persisted), so Pinchy emits them explicitly in
// every config write, and the field does not appear and disappear between OC's
// in-memory config and Pinchy's on-disk regenerate. Through 2026.7.1 that
// flip-flop was a restart-class `gateway.controlUi` diff and a SIGUSR1 restart
// cascade; as of 2026.9 `allowedOrigins` itself hot-reloads, but the rest of
// `gateway.controlUi` (`basePath`) is still restart-class, so the controlUi
// supplement in normalize.ts stays. Lives here (alongside CONFIG_PATH) so
// build.ts and targeted.ts can both import it without a module cycle.
export const OPENCLAW_CONTROL_UI_ALLOWED_ORIGINS = [
  "http://localhost:18789",
  "http://127.0.0.1:18789",
];

// How long OpenClaw keeps inbound channel media under ~/.openclaw/media (see
// the `attachments` block in build.ts for why Pinchy sets it at all). Written
// as `attachments.ttlHours`, which hot-reloads as of 2026.9 (the retired
// `media.ttlHours` key was restart-class). Shared with the boot-time seed in
// targeted.ts so the first regenerate does not diff it at all.
export const OPENCLAW_MEDIA_TTL_HOURS = 48;

// The gateway's run mode and bind interface. Pinchy always runs OpenClaw as a
// local gateway reached over the Docker network. Shared with the boot-time seed
// in targeted.ts: OpenClaw refuses to start on a config without gateway.mode,
// and adding mode/bind later is a restart-class `gateway` diff. entrypoint.sh
// writes the same pair as a shell literal; a test in openclaw-config.test.ts
// holds the two together.
export const OPENCLAW_GATEWAY_MODE = "local";
export const OPENCLAW_GATEWAY_BIND = "lan";

/**
 * Absolute path (inside the OpenClaw container) to the bundled EmbeddingGemma
 * GGUF used by memory-core's `local` embedding provider. Baked into the openclaw
 * image at build time so memory search works offline with no API key — see
 * Dockerfile.openclaw. Overridable via `MEMORY_EMBEDDING_MODEL_PATH` for
 * air-gapped forks that ship a different local model.
 */
export const MEMORY_EMBEDDING_MODEL_PATH =
  process.env.MEMORY_EMBEDDING_MODEL_PATH?.trim() ||
  "/opt/embedding-models/embeddinggemma-300m-qat-Q8_0.gguf";

/** `models.providers` key of the managed llama-server (the provider plugin's id). */
export const LLAMA_CPP_PROVIDER_ID = "llama-cpp";

/**
 * Absolute path (inside the OpenClaw container) to the llama-server binary the
 * llama.cpp provider runs for `local` embeddings since OpenClaw 2026.9. Baked
 * into the openclaw image (Dockerfile.openclaw, `llama-server` stage) — the
 * provider's own setup would download it, which an offline install cannot.
 * OpenClaw requires an absolute path here.
 */
export const LLAMA_SERVER_COMMAND = "/opt/llama-server/llama-server";

/**
 * The llama-server models preset. The provider writes it itself before it
 * starts the server — the embedding model from `memory.search.local.modelPath`
 * — at the path the server's `--models-preset` argument names. This is the
 * provider's own default location in OpenClaw's state dir.
 */
export const LLAMA_SERVER_PRESET_PATH = "/root/.openclaw/tools/llama.cpp/models.ini";

/** Loopback port of the managed llama-server — the provider's own default. */
export const LLAMA_SERVER_PORT = 19432;

/**
 * llama-server's logical and physical batch size, in tokens.
 *
 * An embedding input has to fit into ONE physical batch (ubatch); a longer one
 * fails with HTTP 500 "input (N tokens) is too large to process. increase the
 * physical batch size". The provider sets `ubatch-size = 2048` only in the
 * preset section of its own default model (the `hf:` EmbeddingGemma download);
 * for the baked model at `MEMORY_EMBEDDING_MODEL_PATH` it sets none, and
 * llama-server's default is 512. memory-core cuts ~1600-character chunks and
 * caps a local-provider input at 2048 UTF-8 bytes — up to 2048 tokens, and far
 * more than 512 for numbers, IBANs or non-Latin text. At 512 those chunks never
 * embedded, the provider was marked degraded, and memory_search fell back to
 * keyword-only.
 *
 * 2048 is as far as raising it helps: it equals the model's context, so a
 * larger batch would only move the failure from the batch to the context. A
 * token is at least one byte, so a capped input is at most 2048 tokens of text
 * — but the tokenizer adds BOS/EOS on top, so an input that spends a whole
 * token on nearly every byte can still end up a token or two over. Real memory
 * text is far from that ratio. Router-mode global args are inherited by the
 * model child.
 */
export const LLAMA_SERVER_EMBEDDING_BATCH_TOKENS = 2048;

/**
 * Command-line args of the managed llama-server. Shared by build.ts and the
 * offline CI smoke test (config/verify-memory-search.sh, pinned by
 * memory-embedding-pin-drift.test.ts), so the smoke test starts the server
 * exactly as production does.
 */
export const LLAMA_SERVER_ARGS: readonly string[] = [
  "--host",
  "127.0.0.1",
  "--port",
  String(LLAMA_SERVER_PORT),
  "--models-preset",
  LLAMA_SERVER_PRESET_PATH,
  "--models-max",
  "2",
  "--batch-size",
  String(LLAMA_SERVER_EMBEDDING_BATCH_TOKENS),
  "--ubatch-size",
  String(LLAMA_SERVER_EMBEDDING_BATCH_TOKENS),
  "--metrics",
  "--no-ui",
];

/**
 * Bundled OpenClaw plugins Pinchy needs in `plugins.allow` on every install
 * (why each one: build.ts, where the full allow-list is assembled). The boot
 * seed writes exactly these before the setup wizard: an allow-list keeps
 * OpenClaw 2026.9 from enabling the globally installed pinchy-* plugins before
 * Pinchy has written their config.
 */
export const REQUIRED_BUNDLED_PLUGINS = [
  "document-extract",
  LLAMA_CPP_PROVIDER_ID,
  // The memory slot's owner loads without it, but OpenClaw 2026.12 refuses its
  // `openclaw memory` CLI (heal-memory-indexes.sh, operators).
  "memory-core",
] as const;

// How long OpenClaw's session maintenance leaves an interactive session alone
// (`session.maintenance.preserveRecent`). 100 years: a user's chat goes when
// they delete it, never because it idled. See the `session` block in build.ts.
// config/openclaw.json carries the same value for a fresh volume.
export const OPENCLAW_CHAT_RETENTION = "36500d";
