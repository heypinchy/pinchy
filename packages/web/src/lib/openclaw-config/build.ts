import { sweepRejectedPayloadsOnce, writeRejectedPayload } from "./rejected-payload";
import { isDeepStrictEqual } from "util";
import {
  writeSecretsFile,
  secretRef,
  secretsFileExists,
  type SecretsBundle,
} from "@/lib/openclaw-secrets";
import { PROVIDERS, resolveProviderBaseUrl } from "@/lib/providers";
import { getDefaultModel, fetchOllamaLocalModelsFromUrl } from "@/lib/provider-models";
import { eq, ne } from "drizzle-orm";
import { db } from "@/db";
import {
  agents,
  agentConnectionPermissions,
  integrationConnections,
  channelLinks,
  users,
} from "@/db/schema";
import { getSetting, getSettingsByPrefix } from "@/lib/settings";
import { getInstancePolicy, isPausedPersonalAgent } from "@/lib/instance-policy";
import { computeAllowedTools, EMAIL_OPERATION_DISPLAY_ORDER } from "@/lib/tool-registry";
import type { AgentPluginConfig } from "@/db/schema";
import { grantedDataPaths } from "@/lib/agent-granted-paths";
import {
  TOOL_CAPABLE_OLLAMA_CLOUD_MODELS,
  OLLAMA_CLOUD_COST,
  type OllamaCloudModel,
} from "@/lib/ollama-cloud-models";
import { applyEffectiveContextCeiling } from "./effective-context";
import {
  getModelCatalogForProvider,
  type OpenClawModelDefinition,
} from "@/lib/openclaw-builtin-models";
import { resolveCustomProviderModels } from "@/lib/openai-compatible-discovery";
import {
  REFUSED_BASE_URL,
  refusedBaseUrlsForEmission,
  refusedProviderModels,
} from "@/lib/openai-compatible-stored-url";
import {
  getOpenClawWorkspacePath,
  getAgentBootstrapSizes,
  writeWorkspaceSkill,
  writeMailboxContext,
  ensureWorkspace,
  listWorkspaceSkillIds,
  removeWorkspaceSkill,
} from "@/lib/workspace";
import { getSkillBody, isKnownSkill, parseSkillFrontmatter, type SkillId } from "@/lib/skills";
import { mcpSkillId, buildMcpSkillBody } from "@/lib/skills/mcp-skill";
import { resolveBootstrapCaps } from "./bootstrap-caps";
import { writeAgentSettings } from "./agent-settings";
import {
  CONFIG_PATH,
  LLAMA_CPP_PROVIDER_ID,
  LLAMA_SERVER_ARGS,
  LLAMA_SERVER_COMMAND,
  LLAMA_SERVER_PORT,
  MEMORY_EMBEDDING_MODEL_PATH,
  OPENCLAW_CHAT_RETENTION,
  OPENCLAW_MEDIA_TTL_HOURS,
  REQUIRED_BUNDLED_PLUGINS,
} from "./paths";
import { configsAreEquivalentUpToOpenClawMetadata } from "./normalize";
import {
  readConfigContent,
  readExistingConfig,
  pushConfigInBackground,
  writeConfigAtomic,
  type PushConfigOptions,
} from "./write";
import {
  sizeGuardBaseline,
  expectsSizeDropRefusal,
  keepsAProvider,
  deletesAProvider,
} from "./size-drop";
import {
  fileOnlyDeliveryPending,
  getPendingConfigPushCount,
  nextConfigPushGeneration,
  nextRegenerateSequence,
  noteFullRegenerateDelivered,
  noteRegenerateCall,
  recordWrittenSecrets,
  takeRegenerateRunIsFollowUpOnly,
} from "./push-state";
import {
  keylessBridge,
  rekeyedBridge,
  rekeyedProviders,
  unresolvedSecretRefs,
  withRemovedKeyPlaceholders,
} from "./keyless-bridge";
import { readSideBaselineBytes, UnderReadSideLineError } from "./last-good-bound";
import { reloadSecretsInBackground } from "./secrets-reload";
import { serializeRegenerates } from "./regenerate-queue";
import {
  buildSecretsBundle,
  collectPluginSecrets,
  collectProviderSecrets,
  readGatewayTokenFromConfig,
} from "./secrets-bundle";
// Docker host aliases live in @/lib/openclaw-local-url so they can be shared
// with `validateProviderUrl`'s save-time allowlist check (#296).
import { DOCKER_HOST_ALIASES } from "@/lib/openclaw-local-url";
import { validateBuiltConfig } from "./validate-built-config";
import {
  BUILTIN_PROVIDER_DEFAULT_BASE_URLS,
  BUILTIN_PROVIDER_PATH_SUFFIX,
  BUILTIN_PROVIDER_BASE_URL_ENV_VARS,
  BUILTIN_PROVIDER_API,
} from "./provider-defaults";
import { resolveDefaultVisionModelChain } from "./default-media-models";
import { resolveChatModelFallbackChain } from "./chat-model-fallback";
import { buildAgentsBlock, preserveTalkBlock } from "./agent-roster";
import { buildGatewayBlock } from "./gateway";
import { aggregateEmailPermissionsByAgent, buildEmailAgentConfigs } from "./email-agent-config";
import { personalAgentsByOwner, telegramDirectTarget } from "@/lib/telegram-routing";
import { isMcpEnabled } from "@/lib/feature-flags";
import { ambiguousMcpToolNames, buildNativeMcp, type NativeMcpConnectionInput } from "./native-mcp";
import {
  LEGACY_SSE_UNSUPPORTED_MESSAGE,
  type McpIntegrationData,
  type McpTool,
} from "@/lib/integrations/types";

/**
 * Plugins that register a conversation hook, and so get
 * `hooks.allowConversationAccess` on their entry. Pinchy's plugins load from
 * ~/.openclaw/extensions, which OpenClaw treats as non-bundled: it drops a
 * conversation hook from such a plugin at registration unless the entry opts
 * in, with nothing but a warn diagnostic — the plugin's tools keep working, the
 * hook never runs. The opt-in hands the hook prompts and history, so it is
 * given to these and no others; conversation-hook-access.test.ts keeps the
 * list equal to what the plugins actually register.
 *
 * - pinchy-audit: before_agent_run, the cost-budget gate. Reads only the agent
 *   and channel and sends Pinchy nothing of the conversation.
 * - pinchy-files: before_prompt_build, the `## Memory` and `## Skills` blocks.
 * - pinchy-knowledge: before_prompt_build, the question-language note (#1299).
 */
export const CONVERSATION_HOOK_PLUGINS: readonly string[] = [
  "pinchy-audit",
  "pinchy-files",
  "pinchy-knowledge",
];

/**
 * Public docs URL configuration for the bundled `pinchy-docs` plugin.
 *
 * `DOCS_PUBLIC_BASE_URL_SETTING_KEY` is the operator-facing settings row that
 * overrides the default. Three-state semantics:
 *   - `null` (unset)       → fall back to {@link DEFAULT_DOCS_PUBLIC_BASE_URL}
 *   - `""` (empty string)  → opt-out, plugin emits path-only output for
 *                            air-gapped forks without published docs
 *   - any other string     → use as the public base URL
 *
 * Keep this as the single source of truth — tests import these constants
 * rather than the literal so a domain move only touches one line.
 */

export const DOCS_PUBLIC_BASE_URL_SETTING_KEY = "docs_public_base_url";
export const DEFAULT_DOCS_PUBLIC_BASE_URL = "https://docs.heypinchy.com";

export { MEMORY_EMBEDDING_MODEL_PATH } from "./paths";

/**
 * `models.providers.llama-cpp`: the llama-server memory-core's `local`
 * embeddings go through. Until OpenClaw 2026.9 the llama.cpp provider embedded
 * in-process (node-llama-cpp); 2026.9 retired that runtime, and the provider
 * now starts a llama-server child process on demand from `localService`
 * (stopping it again after `idleStopMs` idle) and embeds over its
 * OpenAI-compatible API. Without this block every embed fails with "Local
 * embeddings need the managed llama.cpp server config" and memory_search finds
 * nothing.
 *
 * The shape is the one the provider's own `openclaw configure` writes for an
 * embedding-only install (buildLlamaCppProviderConfig, plan "embedding-only"),
 * with two differences: the command is the binary the openclaw image bakes in
 * rather than one the setup downloads, and there is no `apiKey` — the
 * provider supplies synthetic auth for a managed server itself. Before
 * starting the server the provider writes the preset that `--models-preset`
 * names, with the model from `memory.search.local.modelPath`. No chat models:
 * this server only embeds.
 */
function buildManagedLlamaCppProvider(): Record<string, unknown> {
  const root = `http://127.0.0.1:${LLAMA_SERVER_PORT}`;
  return {
    baseUrl: `${root}/v1`,
    api: "openai-completions",
    models: [],
    localService: {
      command: LLAMA_SERVER_COMMAND,
      // Includes the batch sizing — see LLAMA_SERVER_EMBEDDING_BATCH_TOKENS.
      args: [...LLAMA_SERVER_ARGS],
      healthUrl: `${root}/health`,
      readyTimeoutMs: 30_000,
      idleStopMs: 600_000,
    },
  };
}

/**
 * The base URL OpenClaw uses to call back into Pinchy: every `pinchy-*` plugin
 * entry's `apiBaseUrl` (credentials fetch, usage reporting, audit, transcript)
 * and the `mcp.servers.<key>.url` proxy target all resolve through here.
 *
 * `PINCHY_INTERNAL_URL` is the operator override (used when Pinchy isn't
 * reachable at the compose service name, e.g. split hosts or the E2E stacks);
 * otherwise we address the `pinchy` compose service on `PORT`, defaulting to
 * 7777.
 *
 * Single source of truth ON PURPOSE: this exact fallback chain was previously
 * inlined verbatim at 8 separate emission sites in this file. Changing the
 * default port or the env-var name meant editing all 8, and a missed one would
 * only surface at runtime as a plugin that can't reach Pinchy. Exported for
 * unit testing, same rationale as `rewriteOllamaHostForOpenClaw` below.
 */
export function internalApiBaseUrl(): string {
  return process.env.PINCHY_INTERNAL_URL || `http://pinchy:${process.env.PORT || "7777"}`;
}

/**
 * Rewrites the user-supplied Ollama URL so OpenClaw's `isLocalBaseUrl` check
 * passes. Container-host aliases (see `DOCKER_HOST_ALIASES`) get normalized to
 * `ollama.local` — which clears the check via the rock-stable `.local` rule and
 * decouples us from OpenClaw's host-alias allowlist churn (see the
 * `DOCKER_HOST_ALIASES` doc for the full rationale — this is load-bearing, not a
 * version workaround). Private IPv4, `*.local`, `localhost`, etc. are stable
 * allowlist entries and pass through unchanged.
 *
 * Also appends `/v1` so pi-ai's openai-completions provider hits Ollama's
 * OpenAI-compatible endpoint at `/v1/chat/completions` (pi-ai appends
 * `/chat/completions` to the configured baseUrl). Idempotent: a URL that
 * already ends in `/v1` is left untouched.
 *
 * Exported for unit testing — the rewrite logic is pure and benefits from
 * direct test coverage independent of the larger config-emission pipeline.
 */
export function rewriteOllamaHostForOpenClaw(rawUrl: string): string {
  const trimmed = rawUrl.replace(/\/$/, "");
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (DOCKER_HOST_ALIASES.has(host)) {
      parsed.hostname = "ollama.local";
    }
    // Ollama's OpenAI-compatible API lives at /v1. pi-ai's openai-completions
    // provider appends /chat/completions to the baseUrl, so we include /v1
    // here so requests land at /v1/chat/completions (not /chat/completions).
    const withV1 = parsed.toString().replace(/\/$/, "");
    return withV1.endsWith("/v1") ? withV1 : `${withV1}/v1`;
  } catch {
    // Not a parseable URL — return as-is (validateProviderUrl already rejected garbage).
    return trimmed;
  }
}

// Legacy sse connections already warned about, so a regenerate that revisits
// one per grant row (and every later regenerate) logs it once per process.
const warnedLegacySseConnections = new Set<string>();

/**
 * Picks the per-model contextWindow we ship to OpenClaw. Real values come
 * from Ollama's `/api/show` response (see fetchOllamaLocalModelsFromUrl);
 * older Ollama versions omit `model_info` entirely, so we fall back to a
 * safe 32k that the most common Ollama models (qwen2.5:7b, llama3:8b, ...)
 * comfortably support.
 */
const OLLAMA_LOCAL_DEFAULT_CONTEXT_WINDOW = 32_768;

/**
 * pi-ai's openai-completions provider doesn't have a sensible default for
 * max_tokens, so we cap it ourselves. 8k is enough for any tool-calling
 * exchange we've seen in production while staying safely under every
 * supported model's context window — including small-context models like
 * `phi3:mini` (which has a 4k context but isn't tool-capable, so it never
 * reaches OpenClaw anyway).
 */
const OLLAMA_LOCAL_MAX_TOKENS_CAP = 8_192;

/**
 * Loads every non-pending agent-connection permission joined with its
 * integration connection, WITHOUT fanning the connection row out per
 * permission row.
 *
 * The naive query (`.select().from(agentConnectionPermissions)
 * .innerJoin(integrationConnections, ...)`) returns all columns of BOTH
 * tables — including the potentially large `integrationConnections.data`
 * jsonb blob (e.g. a cached Odoo model catalog) — ONE ROW PER PERMISSION.
 * On staging, one Odoo connection carried an 837 kB `data` blob and 426
 * permission rows pointed at it: the join transferred and materialized
 * ~426 * 837 kB ~= 348 MB in the resulting array on every config
 * regeneration, OOM-crashing the boot under a 1 GB container memory limit.
 *
 * This loads permissions and (active) connections as two separate queries
 * and reconstructs the joined shape in memory, so each connection — and its
 * blob — is fetched exactly once and shared BY REFERENCE across every
 * permission row that references it.
 *
 * Preserves the original inner-join semantics: a permission row is included
 * only if its connection exists and is not `"pending"`.
 */
export async function loadAgentConnectionPermissions(dbClient: typeof db): Promise<
  Array<{
    agent_connection_permissions: typeof agentConnectionPermissions.$inferSelect;
    integration_connections: typeof integrationConnections.$inferSelect;
  }>
> {
  const permRows = await dbClient.select().from(agentConnectionPermissions);
  const activeConns = await dbClient
    .select()
    .from(integrationConnections)
    .where(ne(integrationConnections.status, "pending"));
  const connById = new Map(activeConns.map((c) => [c.id, c]));
  return permRows.flatMap((perm) => {
    const conn = connById.get(perm.connectionId);
    return conn ? [{ agent_connection_permissions: perm, integration_connections: conn }] : [];
  });
}

/**
 * Options for {@link regenerateOpenClawConfig}. `shrinkFollowUp` marks the one
 * follow-up regenerate a stranded provider deletion queues (see write.ts,
 * MAX_SHRINK_STEPS): its own push queues none, so the hand-off cannot recurse.
 */
export interface RegenerateOptions {
  shrinkFollowUp?: boolean;
}

const runSerializedRegenerate = serializeRegenerates(() =>
  regenerateOpenClawConfigOnce({ shrinkFollowUp: takeRegenerateRunIsFollowUpOnly() })
);

/**
 * Rebuild openclaw.json + secrets.json from the DB and push them to OpenClaw.
 *
 * Serialized (see regenerate-queue.ts): at most one regenerate runs at a time,
 * and a call made while one runs resolves only after a regenerate that started
 * AFTER the call has completed — so the state a caller changed before calling
 * is what that caller's await has applied, and an older run can never write
 * after a newer one. It rejects with the error of the run the caller waited for.
 *
 * Calls made during one run share the next one, so a run counts as a shrink
 * follow-up only when every call it serves is one (noteRegenerateCall): a real
 * change coalesced with a follow-up keeps its own right to a follow-up.
 */
export function regenerateOpenClawConfig(options: RegenerateOptions = {}): Promise<void> {
  noteRegenerateCall({ shrinkFollowUp: options.shrinkFollowUp === true });
  return runSerializedRegenerate();
}

async function regenerateOpenClawConfigOnce(options: RegenerateOptions): Promise<void> {
  // Claimed before any state is read: orders this regenerate against others by
  // what it can have seen, not by when its push lands (see cancelShrinkResume).
  const regenerateSeq = nextRegenerateSequence();
  // `readExistingConfig` distinguishes two recoverable failure modes:
  //   - ENOENT / parse error → returns {} (cold start; we build the first config from scratch).
  //   - Persistent EACCES → throws (file exists but unreadable; race with OC's
  //     SIGUSR1-driven 0600 rewrite and the permission watcher handing it back to Pinchy). We MUST NOT proceed with an
  //     empty `existing` in that case: every `...existing.<field>` spread
  //     collapses, OC enrichments (meta, gateway.controlUi.*, non-pinchy
  //     plugins.entries, channels.telegram OC fields) get stripped, and the
  //     resulting thin payload triggers the inotify cascade documented in #314.
  //   On EACCES, give the permission watcher 300 ms and try once more; if still
  //   unreadable, skip the regenerate entirely — the next API-triggered
  //   regenerate (or boot-inits) will heal once Pinchy can read the file again.
  let existing: Record<string, unknown>;
  try {
    existing = readExistingConfig();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EACCES") throw err;
    await new Promise((r) => setTimeout(r, 300));
    try {
      existing = readExistingConfig();
    } catch (err2) {
      if ((err2 as NodeJS.ErrnoException)?.code !== "EACCES") throw err2;
      console.error(
        "[openclaw-config] regenerate skipped: openclaw.json is persistently " +
          "unreadable (EACCES) after one retry. This is the " +
          "OC-restart race documented in #314 — the next regenerate (or " +
          "boot-inits) will heal once Pinchy can read the file again. No write performed."
      );
      // Silent return: callers (POST /api/agents, POST /api/settings/*) treat this
      // as success because the file on disk is intentionally left untouched and
      // still represents the previous good state. This assumes another regenerate
      // *will* run later — true for change-on-change flows (subsequent setting
      // edits, channel pair/unpair, agent CRUD), and boot-inits re-regenerate
      // unconditionally. One-shot actions with no follow-up mutation are the
      // only blind spot; targeted writes (updateTelegramChannelConfig)
      // still throw under EACCES so those callers surface 5xx and the user
      // can retry.
      return;
    }
  }

  // If readExistingConfig returned empty (ENOENT / parse failure, NOT EACCES —
  // EACCES is handled above) it may be a transient cold-start hit. 300ms
  // covers a parse-during-write race with room to spare.
  if (Object.keys(existing).length === 0) {
    await new Promise((r) => setTimeout(r, 300));
    try {
      existing = readExistingConfig();
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EACCES") throw err;
      // File appeared during the wait and is now locked — same recovery path
      // as the first-read EACCES branch above.
      console.error(
        "[openclaw-config] regenerate skipped: openclaw.json became " +
          "unreadable (EACCES) during the cold-start retry. See #314."
      );
      return;
    }
  }

  // Build the gateway block (see buildGatewayBlock for the mode/bind/auth and
  // Control-UI rationale). The token is resolved here because it's reused later
  // when writing secrets.json and the plugin gatewayToken bootstrap creds.
  const existingGateway = (existing.gateway as Record<string, unknown>) || {};
  const gatewayTokenValue = await readGatewayTokenFromConfig(existing);
  if (!gatewayTokenValue) {
    // DB unavailable and no existing config — log and continue. Token will be
    // provisioned on the next regenerateOpenClawConfig() pass once the DB is ready.
    console.warn(
      "[openclaw-config] No gateway token found. " +
        "Writing empty token — OpenClaw auth will reject requests until the token is provisioned."
    );
  }
  const gateway = buildGatewayBlock(existingGateway, gatewayTokenValue);

  // Read all agents from DB
  const allAgents = await db.select().from(agents);
  // Live (non-tombstoned) agents. Soft-deleted agents must never be emitted as
  // addressable agents, tool configs, or integration grants in the runtime
  // config — they'd point at a deleted workspace and keep their permissions.
  // Prefer `liveAgents` everywhere an agent is emitted; `allAgents` is only for
  // cases that legitimately need tombstones (e.g. id-stability bookkeeping).
  const liveAgents = allAgents.filter((a) => !a.deletedAt);

  // Bring every live agent's workspace up to the current layout before any of
  // it is measured (getAgentBootstrapSizes) or granted (the pinchy-files
  // write_paths below). ensureWorkspace only runs at agent-create time, so a
  // path added to the layout later exists for new agents and for no existing
  // one — which is how MEMORY.md and memory/ came to be granted to every
  // write-capable agent while existing on no agent's disk. It is idempotent,
  // and this runs on boot and on every agent/settings mutation, so it is the
  // retrofit point for anything the layout gains from here on.
  //
  // Note this restores missing SOUL.md / AGENTS.md placeholders too, not just
  // directories: ensureWorkspace writes them when absent, which until now only
  // happened at create time and from here on happens on every regeneration.
  //
  // Failures are per-agent and non-fatal. workspaces/ is a separate Docker
  // volume with its own lifecycle (see the layout note in workspace.ts), so it
  // can be unwritable while /openclaw-config is fine. Letting that throw would
  // trade one agent's missing directory for every agent's config — including
  // the gateway token. The agent keeps the grant it had before; the warning is
  // what says why its memory writes fail.
  for (const agent of liveAgents) {
    try {
      ensureWorkspace(agent.id);
    } catch (err) {
      console.warn(
        `[openclaw-config] Could not materialize workspace for agent ${agent.id}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  // Per-agent settings OpenClaw takes from no other place (agent-settings.ts).
  // Per-agent and non-fatal like the loop above: OpenClaw creates these
  // directories as root, and until fix-config-permissions.sh has handed a new
  // one back, the write is denied. The next regeneration makes it up.
  for (const agent of liveAgents) {
    try {
      writeAgentSettings(agent.id);
    } catch (err) {
      console.warn(
        `[openclaw-config] Could not write settings for agent ${agent.id}: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }
  }

  // Integration permissions joined with their connections, shared by the
  // Odoo and email config sections below. Queried BEFORE the agents list is
  // built because the email aggregation writes each email agent's mailbox
  // context into IDENTITY.md, and the agents-list map sizes the per-agent
  // bootstrap caps from the files on disk (getAgentBootstrapSizes) — it must be
  // on disk before that measurement, or its size would only be reflected one
  // regeneration behind.
  // Only include active connections — pending ones have no usable credentials.
  // See loadAgentConnectionPermissions for why this is two queries + an
  // in-memory reconstruction rather than a single `.innerJoin()` (#OOM
  // fan-out fix, v0.9.0 release verification).
  //
  // Grant rows outlive a soft delete, so they are cut to live agents here,
  // once, for every consumer below: a deleted agent's grants must not keep an
  // MCP server (and its credential-injecting proxy route) or an email/Odoo
  // config alive.
  const liveAgentIds = new Set(liveAgents.map((a) => a.id));
  const allPermissions = (await loadAgentConnectionPermissions(db)).filter((row) =>
    liveAgentIds.has(row.agent_connection_permissions.agentId)
  );

  // Aggregate email permissions per agent, then derive the per-agent
  // pinchy-email plugin config (emitted into plugins.entries further down).
  // See email-agent-config.ts for the LATENT FIRST-WINS BEHAVIOR rationale
  // and why email config carries no decrypted credentials.
  const emailPermsByAgent = aggregateEmailPermissionsByAgent(allPermissions);
  const emailAgentConfigs = buildEmailAgentConfigs(emailPermsByAgent);

  // Materialize each agent's mailbox context (IDENTITY.md, see
  // writeMailboxContext) from the SAME aggregation that feeds the
  // pinchy-email plugin config above, so the bootstrap context can never
  // disagree with what the runtime serves. Agents without email connections
  // get the section actively removed so no stale mailbox identity survives a
  // permission revocation.
  // The shared display order also dedupes ops merged across permission rows.
  //
  // Per-agent and non-fatal, exactly like the ensureWorkspace loop above and
  // for the same reason — same volume, same cross-uid failure mode. This one
  // was not guarded, and #1095 is what that costs: a single EACCES on one
  // agent's root-owned TOOLS.md (where the context lived then) aborted this function BEFORE it pushed
  // openclaw.json, so the symptom was not a stale bootstrap file but every
  // agent save failing and pinchy-email missing from the runtime entirely.
  // Trading one agent's mailbox context for every agent's config is never the
  // right trade. The reclaim path in writeMailboxContext should stop the EACCES
  // happening at all; this is what keeps its failure proportionate if it does.
  for (const agent of liveAgents) {
    try {
      const emailData = emailPermsByAgent.get(agent.id);
      if (!emailData) {
        writeMailboxContext(agent.id, []);
        continue;
      }
      if (emailData.connectionIds.size > 1) {
        // Surface the silent first-wins pick (see the aggregation note above)
        // so operators notice when an agent carries more than one email
        // connection in the DB — the UI prevents this today, but the data
        // model does not.
        console.warn(
          `[openclaw-config] Agent ${agent.name} (${agent.id}) has ${String(emailData.connectionIds.size)} email connections; pinchy-email serves only the first one (${emailData.connectionId}), and IDENTITY.md lists exactly that connection.`
        );
      }
      const conn = emailData.connection;
      const connData =
        conn.data && typeof conn.data === "object" ? (conn.data as { emailAddress?: string }) : {};
      const grantedOps = emailData.ops.get("email") ?? [];
      writeMailboxContext(agent.id, [
        {
          address: connData.emailAddress || conn.name,
          label: conn.name,
          operations: EMAIL_OPERATION_DISPLAY_ORDER.filter((op) => grantedOps.includes(op)),
        },
      ]);
    } catch (err) {
      console.warn(
        `[openclaw-config] Could not write the mailbox context for agent ${agent.name} (${agent.id}): ${
          err instanceof Error ? err.message : String(err)
        }. The agent keeps its previous mailbox context; every other agent's config is unaffected.`
      );
    }
  }

  // Pattern A from CLAUDE.md "Secrets Handling": secret pair for each LLM
  // provider with a configured apiKey. Helper returns a fresh mutable map;
  // ollama-cloud is spliced into providerSecrets at the model-providers call site.
  // `customProviders` is this regenerate's ONE read of the OpenAI-compatible
  // table: every use below (default-model guard, models.providers emission,
  // live discovery) takes slug, base URL, models and key from these rows, so
  // a save committing mid-regenerate can never pair one save's address with
  // another save's key.
  const { providers: providerSecrets, customProviders } = await collectProviderSecrets();

  // Keep agents.defaults minimal. OpenClaw enriches agents.defaults with
  // heartbeat, models, contextPruning, compaction at runtime; if Pinchy were to
  // OVERWRITE those, a cold-start race (Pinchy writes before OpenClaw enriches →
  // OpenClaw enriches → diff → hot-reload → polling dies, openclaw#47458) could
  // recur. We avoid that by (a) only writing the few fields below and (b) the
  // deep-merge over `existingAgents` in buildAgentsBlock (agent-roster.ts) at
  // the config-assembly step, which preserves every OpenClaw-enriched sibling
  // on each regenerate.
  const pinchyDefaults: Record<string, unknown> = {
    // Disable OpenClaw's native pre-compaction memory flush. The flush hard-codes
    // the built-in `read`/`write` tools (OpenClaw's MEMORY_FLUSH_ALLOWED_TOOL_NAMES),
    // which Pinchy never adds to any agent's tool allowlist (see computeAllowedTools
    // in tool-registry.ts — the native fs tools are denied by omission).
    // It therefore runs with zero tools, flails through "tool not found" attempts,
    // returns NO_REPLY, and consumes the user's inbound turn — on production it
    // silently dropped a Telegram receipt image. Pinchy already owns memory
    // persistence through the audited, path-scoped `pinchy_write` (the agent
    // journals to memory/ on its own; see pinchy-files/memory-prompt.ts), so the native flush
    // is a redundant, ungoverned duplicate.
    //
    // OpenClaw reads this flag ONLY from agents.defaults.compaction.memoryFlush —
    // there is no per-agent override (buildMemoryFlushPlan in OpenClaw). Writing it
    // here is reload-safe, verified against the production OpenClaw binary (2026.5.28)
    // on two fronts: (1) the very first write turns compaction from absent→present,
    // but OpenClaw's reload classifier (config-reload-plan) matches the changed path
    // `agents.defaults.compaction.*` to the broad `agents` rule → kind "none" → noop,
    // NOT a gateway restart, so there is no #47458-style polling-death cascade;
    // (2) on every later regenerate, the deep-merge in buildAgentsBlock below
    // preserves whatever compaction siblings OpenClaw stamped, so the config stays
    // byte-identical → zero changed paths → no reload at all. The field is also
    // schema-valid (OpenClaw's zod schema declares memoryFlush.enabled as boolean).
    compaction: { memoryFlush: { enabled: false } },
  };
  // The default-model guard recognises a custom slug from the same read.
  const defaultProvider = await getSetting("default_provider");
  // Emit the default model when `default_provider` names either a built-in OR a
  // known custom OpenAI-compatible slug (#894). `getDefaultModel` is slug-aware
  // (it namespaces `<slug>/<firstModel>` for a custom instance), but the guard
  // must be too — a bare `PROVIDERS[defaultProvider]` would skip custom slugs
  // AND is a prototype-injection sink (a slug like `constructor` walks the
  // prototype chain). `Object.hasOwn` + `.some()` are both prototype-safe.
  const isBuiltInDefault = defaultProvider !== null && Object.hasOwn(PROVIDERS, defaultProvider);
  // A saved base URL the SSRF guard now refuses is neither emitted below nor
  // the default here — one check, shared by both decisions.
  const refusedCustomProviders = await refusedBaseUrlsForEmission(customProviders);
  const isCustomDefault =
    defaultProvider !== null &&
    !refusedCustomProviders.has(defaultProvider) &&
    customProviders.some((p) => p.slug === defaultProvider);
  if (defaultProvider && (isBuiltInDefault || isCustomDefault)) {
    pinchyDefaults.model = { primary: await getDefaultModel(defaultProvider) };
  } else if (customProviders.some((p) => p.slug === defaultProvider)) {
    // A refused default: `undefined` (not omission) so the deep-merge in
    // buildAgentsBlock drops the default an earlier regenerate wrote for it.
    pinchyDefaults.model = undefined;
  }

  // Vision-model chain for the built-in `pdf` and `image` tools. Both use the
  // SAME per-provider resolution (identical preference + logic), so resolve it
  // ONCE — this also avoids fetching the live ollama-cloud catalog twice per
  // config-gen. Emitted as { primary, fallbacks } so OpenClaw retries the next
  // provider when the primary is unreachable (invalid/expired key, retired
  // model) instead of hard-failing — see resolveDefaultVisionModelChain for the
  // staging incident (openai/gpt-5.5 → 401, no fall-through to ollama-cloud).
  const visionChain = await resolveDefaultVisionModelChain();
  const visionSelector =
    visionChain.length > 0
      ? {
          primary: visionChain[0],
          ...(visionChain.length > 1 ? { fallbacks: visionChain.slice(1) } : {}),
        }
      : undefined;
  if (visionSelector) {
    // pdf tool registers only when this resolves — text-only stacks get no PDF.
    pinchyDefaults.pdfModel = visionSelector;
    // Without imageModel, OpenClaw falls through to provider image defaults and
    // may pick a vision-flagged model whose API rejects images (#416).
    pinchyDefaults.imageModel = visionSelector;
  }

  // Build agents list with OpenClaw-side workspace paths, tools.allow, and plugin configs
  const pluginConfigs: Record<string, Record<string, Record<string, unknown>>> = {};
  let contextPluginAgents: Record<string, { tools: string[]; userId: string }> | undefined;
  // Presence-only per-agent gating for pinchy-knowledge's knowledge_search
  // tool (no per-agent parameters — the route derives an agent's KB scope
  // from its existing pinchy-files allowed_paths), same shape as pinchy-docs'
  // agents map.
  let knowledgePluginAgents: Record<string, Record<string, never>> | undefined;

  // Same-provider fallback chain for each agent's chat model (#881). A retired
  // primary (Ollama 410) otherwise 410s forever with next=none because the
  // model is written verbatim with no fallback and regeneration writes the same
  // dead model back. Resolved ONCE per agent up front (the resolver is async;
  // the map below is sync), keyed by agent id. Emitted as { primary, fallbacks }
  // only when a usable fallback exists — otherwise the bare string is kept.
  const chatModelFallbacks = new Map<string, string[]>(
    await Promise.all(
      liveAgents.map(
        async (agent) =>
          [agent.id, await resolveChatModelFallbackChain(agent.model)] as [string, string[]]
      )
    )
  );

  const agentEntries: Record<string, Record<string, unknown>> = {};
  for (const agent of liveAgents) {
    const fallbacks = chatModelFallbacks.get(agent.id) ?? [];
    const agentEntry: Record<string, unknown> = {
      name: agent.name,
      model: fallbacks.length > 0 ? { primary: agent.model, fallbacks } : agent.model,
      workspace: getOpenClawWorkspacePath(agent.id),
    };

    // Issue #373: size the per-agent bootstrap caps to the agent's on-disk
    // instruction files. OpenClaw's prompt bootstrap caps each embedded file at
    // 12k chars (60k total) and replaces the overflow with a "…truncated…"
    // marker — which both starves the model of the tail of its own AGENTS.md and
    // leaks the marker into output when the agent reproduces its instructions.
    // The per-agent override is checked before agents.defaults, so it avoids the
    // agents.defaults hot-reload race (openclaw#47458). Only emitted when the
    // files actually exceed OpenClaw's defaults.
    const bootstrapCaps = resolveBootstrapCaps(getAgentBootstrapSizes(agent.id));
    if (bootstrapCaps.bootstrapMaxChars !== undefined) {
      agentEntry.bootstrapMaxChars = bootstrapCaps.bootstrapMaxChars;
    }
    if (bootstrapCaps.bootstrapTotalMaxChars !== undefined) {
      agentEntry.bootstrapTotalMaxChars = bootstrapCaps.bootstrapTotalMaxChars;
    }
    if (bootstrapCaps.oversized) {
      console.warn(
        `[openclaw-config] Agent ${agent.name} (${agent.id}) has bootstrap instruction files larger than the protective ceiling; OpenClaw will still truncate them and the agent may not see all of its AGENTS.md. Consider splitting the instructions or moving reference material into a knowledge base.`
      );
    }

    // Fail-closed tool policy: emit an explicit allowlist (`tools.allow`) of
    // exactly the Pinchy plugin tools plus the intentionally-allowed read-only
    // built-ins: `session_status` for every agent, and `memory_search` /
    // `memory_get` for an agent holding `pinchy_memory` (see
    // computeAllowedTools — `pdf` and `image` are deliberately NOT among them).
    // With no `tools.profile` set, OpenClaw treats `allow` as an absolute
    // allowlist (full ∩ allow), so every other built-in is denied by default,
    // including ones added in future OpenClaw versions: cron, gateway, message,
    // nodes, subagents, sessions_*, the media generators, raw exec/fs/web, and
    // the native browser/canvas. Per-agent tool gating still happens inside each
    // plugin's config; this allowlist is the outer boundary. Verified live
    // against OpenClaw 2026.6.8 — `allow` matches tool names (not plugin ids,
    // groups, or wildcards) and a profile would intersect the allowlist to ∅.
    // See issue #605.
    //
    // `tools.fs.workspaceOnly` confines the built-in `pdf`/`image` tools to the
    // agent's own workspace; without it they would have unrestricted
    // host-filesystem access (CISO-review note, PR #316).
    const allowedTools = (agent.allowedTools as string[]) || [];
    agentEntry.tools = {
      allow: computeAllowedTools(allowedTools),
      fs: { workspaceOnly: true },
    };

    // pinchy-files: always inject workspace uploads + workbench; merge with
    // admin-configured KB paths. `uploads/` is the user's zone (chat
    // attachments); `workbench/` is the agent's writable zone for pinchy_write.
    // Both are READABLE for every agent, so an agent can revisit what the user
    // gave it and what it produced earlier (#418). Only workbench/ is writable,
    // and only on the grant — see the write_paths block below.
    // Only entries under /data: a row written before v0.9.0 confined the
    // column can still name the workspaces root or `/` (#1272).
    const adminPaths = grantedDataPaths(agent.pluginConfig as AgentPluginConfig | null);
    const workspaceUploads = `${getOpenClawWorkspacePath(agent.id)}/uploads`;
    const workspaceWorkbench = `${getOpenClawWorkspacePath(agent.id)}/workbench`;
    const allowedPaths = [...adminPaths, workspaceUploads, workspaceWorkbench];

    if (!pluginConfigs["pinchy-files"]) pluginConfigs["pinchy-files"] = {};

    // Write access is granted by ZONE, and the two zones are independent grants.
    // `pinchy_write` is the agent's own drawer; `pinchy_memory` is its memory.
    // Neither implies the other — memory used to ride on pinchy_write, which
    // made an agent's recall a side effect of a checkbox about files and left
    // every template-created agent with memory tools and no memory (#755).
    const agentFilesConfig: Record<string, unknown> = { allowed_paths: allowedPaths };
    const writePaths: string[] = [];

    if (allowedTools.includes("pinchy_write")) {
      // workbench/ ONLY. uploads/ is the user's zone — it holds what they
      // attached in chat — and it stays readable but never writable. It was
      // writable for backward-compat with custom AGENTS.md that told agents to
      // write there; that made `pinchy_write` with overwrite:true the one path
      // in the system that could replace a file the user uploaded, while
      // pinchy_generate_file and pinchy-email both deliberately refuse to.
      writePaths.push(workspaceWorkbench);
    }

    if (allowedTools.includes("pinchy_memory")) {
      // Persistent agent memory (OpenClaw-managed): MEMORY.md holds curated
      // long-term knowledge, memory/ holds daily logs.
      //
      // MEMORY.md is granted as a FILE, not the workspace root: the
      // trailing-slash boundary in pinchy-files validate.ts makes the entry
      // match exactly that file and NOT its siblings (SOUL.md, AGENTS.md,
      // IDENTITY.md, USER.md), so the agent can rewrite its memory but never
      // its identity or instructions. memory/ is a directory entry (subtree).
      const workspaceMemoryFile = `${getOpenClawWorkspacePath(agent.id)}/MEMORY.md`;
      const workspaceMemoryDir = `${getOpenClawWorkspacePath(agent.id)}/memory`;

      // Both lists: write_paths ⊆ allowed_paths is enforced build-time
      // (validate-built-config.ts) and runtime (pinchy-files validate.ts).
      agentFilesConfig.allowed_paths = [...allowedPaths, workspaceMemoryFile, workspaceMemoryDir];
      writePaths.push(workspaceMemoryFile, workspaceMemoryDir);
      // The grant itself, for pinchy-files' before_prompt_build hook: it puts
      // the `## Memory` block into every turn of this agent, whichever channel
      // started it (pinchy-files/memory-prompt.ts). write_paths cannot stand in
      // for it — a file-writing agent has them and no memory.
      agentFilesConfig.memory = true;
    }

    // Emit the KEY only when there is something in it. pinchy-files registers
    // `pinchy_write` off write_paths being present and non-empty, so an empty
    // array would hand a no-grant agent a write tool that can reach nothing —
    // a tool it would then describe to the user as available.
    if (writePaths.length > 0) {
      agentFilesConfig.write_paths = writePaths;
    }
    pluginConfigs["pinchy-files"][agent.id] = agentFilesConfig;

    // Collect plugin config for agents that have context tools (pinchy_save_*)
    const contextTools = allowedTools.filter((t: string) => t.startsWith("pinchy_save_"));
    if (contextTools.length > 0 && agent.ownerId) {
      if (!contextPluginAgents) {
        contextPluginAgents = {};
      }
      contextPluginAgents[agent.id] = {
        tools: contextTools.map((t: string) => t.replace("pinchy_", "")),
        userId: agent.ownerId,
      };
    }

    // Collect plugin config for agents granted knowledge_search. Presence in
    // the map is the only signal the plugin needs (see PluginConfig doc
    // comment in pinchy-knowledge/index.ts) — the value carries no fields.
    if (allowedTools.includes("knowledge_search")) {
      if (!knowledgePluginAgents) {
        knowledgePluginAgents = {};
      }
      knowledgePluginAgents[agent.id] = {};
    }

    // Skills (master issue #543). The allowlist is ALWAYS emitted — even
    // empty — because an absent `skills` field lets OC's 58 bundled desktop
    // skills (1password, apple-notes, ...) into Pinchy agents. An explicit
    // `skills: []` excludes them; an explicit list narrows to just our
    // first-party skills. Behavior verified in the smoke-test against OC
    // 2026.6.5: empty list → 0/59 ready, all "excluded".
    //
    // The `?? []` is defense-in-depth. Migration 0040 set the column to
    // `notNull().default('[]')`, so at runtime the value is never null for
    // an inserted row — but Drizzle's type still allows it, and an
    // in-flight insert that races a regenerate could otherwise surface as
    // an opaque TypeError instead of a clean empty allowlist.
    const rawSkills = (agent.skills as string[] | null) ?? [];
    const skills: SkillId[] = [];
    for (const id of rawSkills) {
      if (!isKnownSkill(id)) {
        throw new Error(
          `Agent ${agent.name} (${agent.id}) references unknown skill: ${id}. Add it to KNOWN_SKILLS or remove from agent.skills.`
        );
      }
      skills.push(id);
    }
    agentEntry.skills = skills;

    // OpenClaw 2026.9 renders its own skills section only when the built-in
    // `read` tool is visible, and tools.allow denies it to every Pinchy agent
    // so file access stays governed. pinchy-files lists the skills instead
    // (pinchy-files/skills-prompt.ts) and the agent loads a body with
    // pinchy_read — so it gets the index, and the skills directory READ-ONLY.
    // Never write_paths: a skill body is platform-managed, like AGENTS.md.
    if (skills.length > 0) {
      const workspaceSkills = `${getOpenClawWorkspacePath(agent.id)}/skills`;
      agentFilesConfig.allowed_paths = [
        ...(agentFilesConfig.allowed_paths as string[]),
        workspaceSkills,
      ];
      agentFilesConfig.skills = skills.map((id) => ({
        name: id,
        description: parseSkillFrontmatter(getSkillBody(id)).description,
        location: `${workspaceSkills}/${id}/SKILL.md`,
      }));
    }

    agentEntries[agent.id] = agentEntry;
  }

  // Materialize SKILL.md files into each agent's workspace AFTER the entry
  // map. Two reasons to do it in a second pass rather than inside .map():
  //
  //   1. `.map()` is supposed to be pure; emitting side effects from inside
  //      it surprises both linters and reviewers.
  //   2. It walks liveAgents only, like the entry loop: a soft-deleted
  //      agent's workspace gets no skill files, since OC is never told the
  //      agent exists and the user-delete flow removes the workspace.
  for (const agent of liveAgents) {
    const rawSkills = (agent.skills as string[] | null) ?? [];
    for (const id of rawSkills) {
      if (!isKnownSkill(id)) continue; // already thrown in the map() above
      // SKILL.md body is process-cached (see getSkillBody), so the same
      // skill across N agents costs one disk read total, not N.
      writeWorkspaceSkill(agent.id, id, getSkillBody(id));
    }
  }

  // Build complete config — gateway and OpenClaw-enriched fields preserved,
  // everything else from DB. OpenClaw adds meta, commands, etc. at startup;
  // removing them would cause unnecessary diffs on every write.
  //
  // Deep-merge agents into existing to preserve OpenClaw-enriched fields
  // (contextPruning, heartbeat, models, compaction) that may not yet be
  // in the config file right after a full restart.
  const existingAgents = (existing.agents as Record<string, unknown>) || {};

  // Spread existing.<field> for each top-level we touch so OpenClaw-enriched
  // sub-fields survive the regenerate. Without this, Pinchy strips whatever
  // OpenClaw stamps under these paths (lastAnnouncedAt, lastCheckedAt,
  // boundPort, peer lists, etc.), the diff classifier flags it as a change,
  // and we get exactly the cascade this PR is meant to close (#193, #237).
  // Same shape as the `existingControlUi` spread on the gateway block above.
  const existingDiscovery = (existing.discovery as Record<string, unknown>) || {};
  const existingMdns = (existingDiscovery.mdns as Record<string, unknown>) || {};
  const existingUpdate = (existing.update as Record<string, unknown>) || {};
  const existingAttachments = (existing.attachments as Record<string, unknown>) || {};
  const existingMemory = (existing.memory as Record<string, unknown>) || {};
  const existingMemorySearch = (existingMemory.search as Record<string, unknown>) || {};
  const existingHooks = (existing.hooks as Record<string, unknown>) || {};
  const { load: rawHooksInternalLoad, ...existingHooksInternal } =
    (existingHooks.internal as Record<string, unknown>) || {};
  const existingHooksInternalLoad = (rawHooksInternalLoad as Record<string, unknown>) || {};
  // Pinchy ≤ v0.10 pointed OpenClaw at /opt/pinchy-hooks for its #369 memory
  // filter; the image no longer ships that dir, so the entry goes too.
  const { extraDirs: rawHooksExtraDirs, ...existingHooksInternalLoadRest } =
    existingHooksInternalLoad;
  const existingHooksExtraDirs = (Array.isArray(rawHooksExtraDirs) ? rawHooksExtraDirs : []).filter(
    (dir) => dir !== "/opt/pinchy-hooks"
  ) as string[];
  const hooksInternalLoad = {
    ...existingHooksInternalLoadRest,
    ...(existingHooksExtraDirs.length > 0 ? { extraDirs: existingHooksExtraDirs } : {}),
  };

  // #508: identityLinks is no longer Pinchy-owned. Purge any stale value left by
  // a pre-per-task version so UPGRADES actually un-unify Telegram. We only
  // STOPPED writing it in 2517a0fb; regenerate spreads the on-disk session,
  // which would otherwise preserve a baked-in identityLinks forever — OpenClaw
  // keeps folding the linked Telegram peer's DMs into the web session on exactly
  // the prod/demo installs that already have the key. We purge ONLY
  // identityLinks; every other (OC-enriched) session key is preserved.
  const existingSessionPurged = { ...((existing.session as Record<string, unknown>) || {}) };
  delete existingSessionPurged.identityLinks;
  const existingSessionMaintenance =
    (existingSessionPurged.maintenance as Record<string, unknown> | undefined) || {};

  const config: Record<string, unknown> = {
    gateway,
    // Disable OpenClaw's mDNS announcer. Pinchy always runs OpenClaw inside
    // a container; multicast doesn't route out of Docker bridge networks,
    // so the announcer hangs in `state=announcing`. After ~16 s OpenClaw's
    // internal Bonjour watchdog declares the service stuck and SIGTERMs the
    // gateway, costing ~30 s of "Reconnecting to the agent…" downtime per
    // cold start (observed staging 2026-05-03; see openclaw-integration.log
    // entries `[bonjour] restarting advertiser (service stuck in announcing)`).
    // We connect via OPENCLAW_WS_URL on the bridge network and never need
    // mDNS, so turning it off is safe.
    discovery: { ...existingDiscovery, mdns: { ...existingMdns, mode: "off" } },
    // Skip the npm "update available" check on every gateway boot.
    // Pinchy controls the OpenClaw version via the Docker image tag and
    // ignores the notice; the network call is wasted I/O at startup.
    update: { ...existingUpdate, checkOnStart: false },
    // Inbound channel media (Telegram photos/documents/etc.) is mirrored
    // into the agent workspace within milliseconds of arrival by the
    // pinchy-transcript plugin's mirrorMedia (reported via POST
    // /api/internal/channel-messages), so the original copy OpenClaw stores
    // under ~/.openclaw/media is disposable shortly after capture. OpenClaw
    // only sweeps that store by age when `attachments.ttlHours` is set —
    // OpenClaw 2026.9.2's server maintenance reads
    // `getRuntimeConfig().attachments?.ttlHours` and otherwise only prunes
    // outbound media (unbounded disk growth for inbound). 48h is a generous
    // safety margin over the millisecond-scale mirror, covering mirror
    // outages/retries. Pinchy owns the value deterministically — any admin-
    // or OpenClaw-tuned ttlHours must not survive a regenerate — but other
    // sibling fields OpenClaw may enrich under `attachments` are preserved.
    // (Until OpenClaw 2026.7 the key was root `media.ttlHours`; 2026.8 moved
    // it and its loader rejects the old key. A root key not assembled here
    // never reaches the file, so a `media` an earlier Pinchy wrote goes on the
    // first regenerate.)
    attachments: { ...existingAttachments, ttlHours: OPENCLAW_MEDIA_TTL_HOURS },
    // Pin memory-core's embedding provider to the bundled local GGUF model
    // (the llama-cpp provider + EmbeddingGemma-300m, baked into the openclaw
    // image — see Dockerfile.openclaw and REQUIRED_BUNDLED_PLUGINS below).
    // memory-core defaults to the `openai` embedding provider, for which Pinchy
    // provisions no key (only ollama-cloud) — so in production every index sync
    // failed ("No API key found for provider openai"), leaving 0 chunks and a
    // `disabled` memory_search. ollama-cloud and Anthropic expose NO embedding
    // models, so a local, key-less, offline model is the only provider that
    // works for every Pinchy deployment. EmbeddingGemma is multilingual (100+
    // languages, #1 MTEB-multilingual <500M), which matters for non-English
    // memory. Switching the provider changes the index identity; memory-core
    // rebuilds the index automatically on next sync. Siblings OpenClaw keeps
    // under `memory` / `memory.search` are preserved. (Until OpenClaw 2026.7
    // this lived at `agents.defaults.memorySearch`.)
    memory: {
      ...existingMemory,
      search: {
        ...existingMemorySearch,
        provider: "local",
        local: {
          ...((existingMemorySearch.local as Record<string, unknown> | undefined) ?? {}),
          modelPath: MEMORY_EMBEDDING_MODEL_PATH,
        },
      },
    },
    secrets: {
      providers: {
        pinchy: {
          source: "file",
          // OPENCLAW_SECRETS_PATH_IN_OPENCLAW lets integration tests bind-mount
          // the secrets file at a different path inside the OpenClaw container
          // than the one Pinchy writes from the host. In production both
          // containers share the same tmpfs volume, so OPENCLAW_SECRETS_PATH is
          // sufficient and OPENCLAW_SECRETS_PATH_IN_OPENCLAW stays unset.
          path:
            process.env.OPENCLAW_SECRETS_PATH_IN_OPENCLAW ||
            process.env.OPENCLAW_SECRETS_PATH ||
            "/openclaw-secrets/secrets.json",
          mode: "json",
        },
      },
    },
    agents: buildAgentsBlock(existingAgents, pinchyDefaults, agentEntries),
    // Disable OpenClaw's default daily session reset (4:00 AM gateway-local
    // time). Pinchy's chat UI loads history via the deterministic session key
    // `agent:<agentId>:direct:<userId>` (see client-router.ts:81 —
    // `computeSessionKey`), and OpenClaw's reset rotates the underlying
    // `sessionId` for that key at the boundary — leaving the old transcript
    // JSONL on disk but unreachable from Pinchy. For users in an enterprise
    // chat context, this looks like their entire conversation vanished
    // every morning; the first user to notice was the one whose cron job
    // ran into the post-reset session and surfaced the empty transcript
    // with the cron message as the only content (see openclaw@2026.5.7
    // dist/reset-L5yC6_6J.js — `const DEFAULT_RESET_MODE = "daily"`).
    //
    // `mode: "idle"` with a very large `idleMinutes` value disables the
    // daily reset without using an invalid config. OpenClaw's schema
    // requires `idleMinutes > 0`; using 525600 (1 year) is valid and
    // practically never triggers. No daily branch fires (mode is not
    // "daily"), and the idle branch only fires after a full year of
    // inactivity. Manual `/new` / `/reset` slash commands are still
    // respected for users who explicitly want a fresh chat — this only
    // disables the silent auto-rotation.
    // Spread existing session fields so OpenClaw-enriched sibling keys are
    // preserved across regenerations (same pattern as gateway, discovery, etc.).
    // Pinchy owns `reset`, `notifyOnCreate` and `maintenance.preserveRecent`;
    // everything else OpenClaw may stamp belongs to OpenClaw and must survive a
    // config regenerate unchanged. `identityLinks`
    // is stripped above (see `existingSessionPurged`, #508); stripping it here
    // cascades to the telegram block below, which spreads this already-assembled
    // `config.session` (not raw `existing.session`), so no second strip is needed.
    session: {
      ...existingSessionPurged,
      reset: { mode: "idle" as const, idleMinutes: 525600 },
      // OpenClaw 2026.9 posts a notice with title and creator into the agent's
      // Home session whenever a session is created. On a shared agent that is
      // one user's conversation title in a session that is not theirs.
      notifyOnCreate: false,
      // OpenClaw's session maintenance archives (2026.12) or deletes (2026.7-9)
      // every session idle for 30 days (`pruneAfter`) and the oldest past
      // `maxEntries`. An archived session leaves `sessions.list` and refuses
      // `chat.send`, so a user's chat would vanish from the chat switcher and
      // stop taking messages. A chat is the user's data: it goes when they
      // delete it, not when it idles. `preserveRecent` protects interactive
      // sessions active within the window from age, count and disk-budget
      // cleanup, while cron, sub-agent, hook and heartbeat sessions stay
      // disposable. 100 years keeps every chat. Pinchy owns this one field;
      // the rest of `maintenance` stays as OpenClaw or an operator set it.
      maintenance: {
        ...existingSessionMaintenance,
        preserveRecent: OPENCLAW_CHAT_RETENTION,
      },
    },
    // OpenClaw's internal hooks stay on: every install a Pinchy ≤ v0.10 wrote
    // has run the bundled ones (session-memory, boot-md, command-logger, …)
    // with this forced on, so turning it off now would silently change them.
    // Sibling fields (entries, other load.* keys) are preserved via the spreads.
    //
    // Pinchy used to add /opt/pinchy-hooks here for its own MEMORY.md group
    // filter (#369). OpenClaw keeps MEMORY.md out of group and channel
    // sessions natively since openclaw/openclaw#108881, so the hook and its
    // dir are gone (openclaw-config-hooks.test.ts pins the native behaviour).
    hooks: {
      ...existingHooks,
      internal: {
        ...existingHooksInternal,
        enabled: true,
        ...(Object.keys(hooksInternalLoad).length > 0 ? { load: hooksInternalLoad } : {}),
      },
    },
    // Every Pinchy agent holds `session_status`, and OpenClaw lets session
    // tools reach any session on the Gateway by default ("all", with
    // cross-agent access on). That would let an agent read another agent's
    // sessions, or another user's session of the same shared agent. "self"
    // keeps each session to itself.
    // Tool Search and Code Mode are on by default since OpenClaw 2026.9. Both
    // change what the model is handed in place of the per-agent allowlist;
    // turning either on is its own decision, not a side effect of an upgrade.
    tools: { sessions: { visibility: "self" as const }, toolSearch: false, codeMode: false },
  };

  // Preserve OpenClaw-enriched top-level fields that Pinchy doesn't manage
  for (const key of ["meta", "commands"] as const) {
    if (existing[key] !== undefined) {
      config[key] = existing[key];
    }
  }
  // OpenClaw 2026.11.10+ reads a `skill-workshop` entry only on a file that says
  // its Workshop policy is migrated. Without the marker it ignores the entry
  // Pinchy writes below and refuses the next write that touches `plugins`.
  const meta = (existing.meta as Record<string, unknown> | undefined) ?? {};
  config.meta = {
    ...meta,
    migrations: {
      ...(meta.migrations as Record<string, unknown> | undefined),
      skillWorkshopPlugin: true,
    },
  };
  // `talk` is OpenClaw's too, but it can name an agent — see preserveTalkBlock.
  const talk = preserveTalkBlock(existing.talk, new Set(Object.keys(agentEntries)));
  if (talk) config.talk = talk;

  const entries: Record<string, unknown> = {};

  // Write gateway token to secrets.json so Pinchy can read it at startup from secrets.json
  const gatewaySecret = gatewayTokenValue ? { token: gatewayTokenValue } : undefined;

  // OpenClaw 2026.4.26 does not resolve SecretRef in plugins.entries.*.config —
  // the validator rejects the config with "gatewayToken: invalid config: must be
  // string". We therefore inline the plain token in plugin configs. Can move to
  // SecretRef once we upgrade OpenClaw to a version that resolves them here.
  const gatewayTokenString = gatewayTokenValue || "";

  // pinchy-files needs apiBaseUrl/gatewayToken so it can report vision API
  // token usage (from scanned-PDF processing) back to Pinchy via
  // /api/internal/usage/record. Unlike pinchy-context which only exposes
  // per-agent `agents`, pinchy-files adds the two top-level keys alongside.
  if (pluginConfigs["pinchy-files"]) {
    // Dedicated vision model for pinchy_read's scanned-page description. Same
    // best-live-vision-model resolution as the (legacy) built-in image tool,
    // but consumed by our own plugin — so it works on every provider/version
    // and, resolved against the live /v1/models catalog, never points at a
    // retired model. This is a single provider-default pick (e.g. Anthropic →
    // Haiku), NOT the per-agent chat model — matching the old pdfModel/imageModel
    // behaviour. Omitted when no vision provider is configured; the plugin then
    // falls back to the agent's own model.
    // Reuse the already-resolved vision chain's primary so the live ollama-cloud
    // catalog isn't fetched again for pinchy-files.
    const visionModel = visionChain[0] ?? null;
    entries["pinchy-files"] = {
      enabled: true,
      config: {
        apiBaseUrl: internalApiBaseUrl(),
        gatewayToken: gatewayTokenString,
        ...(visionModel ? { visionModel } : {}),
        agents: pluginConfigs["pinchy-files"],
      },
    };
  }

  // Any additional plugins collected via pluginConfigs get the generic
  // shape (no apiBaseUrl/gatewayToken). Today this branch is empty; it
  // exists to keep the pluginConfigs abstraction for future per-agent plugins.
  for (const [pluginId, agentConfigs] of Object.entries(pluginConfigs)) {
    if (pluginId === "pinchy-files") continue;
    entries[pluginId] = {
      enabled: true,
      config: {
        agents: agentConfigs,
      },
    };
  }

  // Enable pinchy-docs for all personal agents (Smithers) so they can read
  // platform documentation on demand. The plugin scopes itself to listed agents.
  const personalAgentIds = liveAgents.filter((a) => a.isPersonal).map((a) => a.id);
  if (personalAgentIds.length > 0) {
    // Three-state setting (see DOCS_PUBLIC_BASE_URL_SETTING_KEY doc-comment):
    // unset → default, empty → opt-out, value → use as-is.
    const docsBaseUrlSetting = await getSetting(DOCS_PUBLIC_BASE_URL_SETTING_KEY);
    const docsConfig: Record<string, unknown> = {
      docsPath: "/pinchy-docs",
      agents: Object.fromEntries(personalAgentIds.map((id) => [id, {}])),
    };
    const resolvedDocsBaseUrl =
      docsBaseUrlSetting === null ? DEFAULT_DOCS_PUBLIC_BASE_URL : docsBaseUrlSetting;
    if (resolvedDocsBaseUrl) {
      docsConfig.publicBaseUrl = resolvedDocsBaseUrl;
    }
    entries["pinchy-docs"] = {
      enabled: true,
      config: docsConfig,
    };
  }

  // Only include pinchy-context when agents use it. Including disabled plugins
  // with config causes OpenClaw to spam "disabled in config but config is present".
  if (contextPluginAgents) {
    entries["pinchy-context"] = {
      enabled: true,
      config: {
        apiBaseUrl: internalApiBaseUrl(),
        gatewayToken: gatewayTokenString,
        agents: contextPluginAgents,
      },
    };
  }

  // Only include pinchy-knowledge when agents use it — same
  // include-only-when-used rationale as pinchy-context above.
  if (knowledgePluginAgents) {
    entries["pinchy-knowledge"] = {
      enabled: true,
      config: {
        apiBaseUrl: internalApiBaseUrl(),
        gatewayToken: gatewayTokenString,
        agents: knowledgePluginAgents,
      },
    };
  }

  // Always include pinchy-audit and keep it enabled. It logs tool usage from
  // OpenClaw hooks so built-in and custom tools are captured at source, and its
  // before_agent_run gate enforces blocking cost budgets on every channel.
  entries["pinchy-audit"] = {
    enabled: true,
    config: {
      apiBaseUrl: internalApiBaseUrl(),
      gatewayToken: gatewayTokenString,
    },
  };

  // Always include pinchy-transcript and keep it enabled. It captures inbound/
  // outbound channel messages (message_received / message_sent hooks) into
  // Pinchy's durable transcript store so the read-only conversation mirror
  // survives OpenClaw session resets.
  entries["pinchy-transcript"] = {
    enabled: true,
    config: {
      apiBaseUrl: internalApiBaseUrl(),
      gatewayToken: gatewayTokenString,
    },
  };

  // Always include pinchy-approvals and keep it enabled. Its before_tool_call
  // gate must see every tool call to enforce the per-agent confirmation policy
  // (#124 Tier 2). The policy decision is made server-side per call.
  entries["pinchy-approvals"] = {
    enabled: true,
    config: {
      apiBaseUrl: internalApiBaseUrl(),
      gatewayToken: gatewayTokenString,
    },
  };

  // Note: pinchy-files is always included (workspace uploads) — per-agent paths are built above.

  for (const id of CONVERSATION_HOOK_PLUGINS) {
    if (entries[id]) entries[id] = { ...entries[id], hooks: { allowConversationAccess: true } };
  }

  // Collect Odoo integration configs for agents with integration permissions.
  // Uses `allPermissions` queried above (before the agents-list map — see the
  // mailbox-context ordering note there).
  const odooAgentConfigs: Record<string, Record<string, unknown>> = {};
  const integrationSecrets: SecretsBundle["integrations"] = {};
  const permsByAgent = new Map<
    string,
    Map<
      string,
      { connection: typeof integrationConnections.$inferSelect; ops: Map<string, string[]> }
    >
  >();

  for (const row of allPermissions) {
    const perm = row.agent_connection_permissions;
    const conn = row.integration_connections;

    if (conn.type !== "odoo") continue;

    if (!permsByAgent.has(perm.agentId)) {
      permsByAgent.set(perm.agentId, new Map());
    }
    const agentPerms = permsByAgent.get(perm.agentId)!;

    if (!agentPerms.has(perm.connectionId)) {
      agentPerms.set(perm.connectionId, { connection: conn, ops: new Map() });
    }
    const connPerms = agentPerms.get(perm.connectionId)!;

    if (!connPerms.ops.has(perm.model)) {
      connPerms.ops.set(perm.model, []);
    }
    connPerms.ops.get(perm.model)!.push(perm.operation);
  }

  // Build plugin config per agent (using first connection — single connection per agent for now)
  for (const [agentId, connections] of permsByAgent) {
    const [firstConnection] = connections.values();
    if (!firstConnection) continue;

    const conn = firstConnection.connection;

    const permissions: Record<string, string[]> = {};
    for (const [model, ops] of firstConnection.ops) {
      permissions[model] = ops;
    }

    // Build lightweight model name map — only for models with permissions
    // (no field schemas — those are fetched live by the plugin via fields_get())
    const modelNames: Record<string, string> = {};
    if (conn.data && typeof conn.data === "object") {
      const data = conn.data as {
        models?: Array<{ model: string; name: string }>;
      };
      if (data.models) {
        for (const m of data.models) {
          if (permissions[m.model]) {
            modelNames[m.model] = m.name;
          }
        }
      }
    }

    // No credentials in plugin config. The plugin fetches them on demand
    // from /api/internal/integrations/<connectionId>/credentials with the
    // gateway token. See packages/plugins/pinchy-odoo/index.ts and
    // packages/web/src/app/api/internal/integrations/[connectionId]/credentials/route.ts.
    // This keeps openclaw.json free of long-lived per-tenant secrets and
    // lets Pinchy own rotation, audit, and per-agent authorization
    // centrally — same pattern as pinchy-email. See #209 for the bug
    // that motivated the migration away from SecretRef-in-plugin-config.
    odooAgentConfigs[agentId] = {
      connectionId: conn.id,
      permissions,
      modelNames,
    };
  }

  if (Object.keys(odooAgentConfigs).length > 0) {
    entries["pinchy-odoo"] = {
      enabled: true,
      config: {
        apiBaseUrl: internalApiBaseUrl(),
        gatewayToken: gatewayTokenString,
        agents: odooAgentConfigs,
      },
    };
  }

  // Collect web search configs
  const webSearchConnections = await db
    .select()
    .from(integrationConnections)
    .where(eq(integrationConnections.type, "web-search"));

  // The plugin loads whenever an agent holds a web tool, provider or not
  // (#1297). pinchy_web_fetch needs no key at all; pinchy_web_search answers
  // "not configured" until an admin adds one, so the agent can say why
  // instead of claiming it has no web tools. Gating the whole entry on the
  // connection left web-template agents with neither tool.
  const webConn = webSearchConnections[0];
  const webAgentConfigs: Record<string, Record<string, unknown>> = {};

  for (const agent of liveAgents) {
    const allowedTools = (agent.allowedTools as string[]) || [];
    const hasWebSearch = allowedTools.includes("pinchy_web_search");
    const hasWebFetch = allowedTools.includes("pinchy_web_fetch");

    if (hasWebSearch || hasWebFetch) {
      const webConfig = (agent.pluginConfig as AgentPluginConfig)?.["pinchy-web"] ?? {};
      const tools: string[] = [];
      if (hasWebSearch) tools.push("pinchy_web_search");
      if (hasWebFetch) tools.push("pinchy_web_fetch");

      webAgentConfigs[agent.id] = { tools, ...webConfig };
    }
  }

  if (Object.keys(webAgentConfigs).length > 0) {
    // No braveApiKey in plugin config. The plugin fetches it on demand
    // from the credentials API — same pattern as pinchy-odoo / pinchy-email.
    // See #209 for the bug class motivated this migration. Without a
    // connection there is no key to fetch, so connectionId is left out.
    entries["pinchy-web"] = {
      enabled: true,
      config: {
        apiBaseUrl: internalApiBaseUrl(),
        gatewayToken: gatewayTokenString,
        ...(webConn ? { connectionId: webConn.id } : {}),
        agents: webAgentConfigs,
      },
    };
  }

  // Emit the pinchy-email plugin entry from the per-agent email configs
  // aggregated above (before the agents-list map — see the mailbox-context ordering
  // note there).
  if (Object.keys(emailAgentConfigs).length > 0) {
    entries["pinchy-email"] = {
      enabled: true,
      config: {
        apiBaseUrl: internalApiBaseUrl(),
        gatewayToken: gatewayTokenString,
        agents: emailAgentConfigs,
      },
    };
  }

  // Dynamic per-connection MCP skills (D2, T7). Populated below, ONLY when
  // the feature flag is on and a connection has surviving grants — see
  // mcp-skill.ts's module doc. Declared here (outside `if (isMcpEnabled())`)
  // so the cleanup pass after that block can see it even when the map stays
  // empty — e.g. the flag is off, or every MCP connection/grant was removed
  // — which is exactly the "connection gone → skill gone" case (D2) and its
  // generalization "flag off → no dynamic skills survive either".
  const liveMcpSkillIdsByAgent = new Map<string, Set<string>>();

  // Collect MCP integration configs (native OpenClaw mcp.servers + Pinchy's
  // credential-injecting proxy — see native-mcp.ts's module doc for the full
  // rationale). Unlike Odoo/email, MCP is NOT a Pinchy plugin: there is no
  // runtime checkPermission gate inside a plugin, so `mcp.servers` +
  // `tools.allow` in THIS config are the only enforcement point. Behind the
  // feature flag (D3) so a disabled deployment never emits the section or any
  // MCP tool name, even if grant rows still exist in the DB.
  if (isMcpEnabled()) {
    // Reuses `allPermissions` (already joined agent_connection_permissions +
    // integration_connections above for the email/odoo sections) instead of a
    // second query — MCP grants are ordinary rows with model:"mcp" (D1). A
    // connection with zero surviving grants needs no mcp.servers entry at
    // all: no agent would have a matching tools.allow name, so registering it
    // would just be a wasted upstream connection attempt for OpenClaw's own
    // dynamic tool discovery.
    //
    // Connections must be `status === "active"` — `allPermissions` only
    // excludes `pending` (shared with email/odoo), but auth_failed is
    // different for MCP than for Odoo/email: those fetch credentials lazily
    // at tool-call time and let the upstream API produce its own error, so a
    // stale connection degrades gracefully without any config change. MCP's
    // gating lives IN this config — an auth_failed connection would still get
    // a live mcp.servers entry, so OpenClaw would keep attempting (and
    // failing) the initialize handshake on every reload. Filtering here keeps
    // the config honest about what's actually reachable.
    const mcpConnectionsById = new Map<string, typeof integrationConnections.$inferSelect>();
    const mcpAgentToolsByConn = new Map<string, Record<string, string[]>>();
    const ambiguousByConn = new Map<string, Set<string>>();

    for (const row of allPermissions) {
      const perm = row.agent_connection_permissions;
      const conn = row.integration_connections;
      if (perm.model !== "mcp") continue;
      if (conn.type !== "mcp" || conn.status !== "active") continue;

      // Fail closed for a legacy sse row (only creatable through the API
      // before it dropped the transport): the proxy cannot carry it, so no
      // server entry, tools.allow names or skill. The row itself is kept.
      if ((conn.data as McpIntegrationData | null)?.transport === "sse") {
        if (!warnedLegacySseConnections.has(conn.id)) {
          warnedLegacySseConnections.add(conn.id);
          console.warn(`MCP connection ${conn.id} skipped: ${LEGACY_SSE_UNSUPPORTED_MESSAGE}`);
        }
        continue;
      }

      mcpConnectionsById.set(conn.id, conn);

      // DRIFT FILTER: a grant only survives into tools.allow if the tool is
      // STILL present in the connection's most recently synced data.tools. A
      // re-sync (POST .../sync) can remove a tool from data.tools after the
      // grant row was written — the permissions route's own tool-existence
      // check (T5) only guards the moment of granting, not later drift.
      // Without this intersection, a revoked tool would stay silently
      // allowed until some unrelated regenerate happened to notice — this IS
      // that check, on every regenerate.
      const syncedTools = new Set(
        ((conn.data as McpIntegrationData | null)?.tools ?? []).map((t) => t.name)
      );
      if (!syncedTools.has(perm.operation)) continue;

      // COLLISION FILTER: a tool whose safe name equals a sibling's can't be
      // gated (see ambiguousMcpToolNames). Dropping it here, with the drift
      // filter, keeps tools.allow, the skill body and the mcp.servers entry on
      // one intersection: nothing is advertised that isn't allowed.
      if (!ambiguousByConn.has(conn.id)) {
        const ambiguous = ambiguousMcpToolNames(conn.id, [...syncedTools]);
        ambiguousByConn.set(conn.id, ambiguous);
        if (ambiguous.size > 0) {
          console.warn(
            `[mcp] connection ${conn.id}: tools whose safe names collide are never allowed: ${[...ambiguous].join(", ")}`
          );
        }
      }
      if (ambiguousByConn.get(conn.id)!.has(perm.operation)) continue;

      if (!mcpAgentToolsByConn.has(conn.id)) mcpAgentToolsByConn.set(conn.id, {});
      const agentTools = mcpAgentToolsByConn.get(conn.id)!;
      if (!agentTools[perm.agentId]) agentTools[perm.agentId] = [];
      agentTools[perm.agentId].push(perm.operation);
    }

    // Every entry in mcpAgentToolsByConn was only created immediately before
    // pushing its first surviving tool above, so by construction it always
    // has at least one agent with at least one tool — a connection whose
    // every grant drift-filtered out simply never got an entry at all,
    // which is exactly what keeps it out of mcp.servers below.
    const nativeInputs: NativeMcpConnectionInput[] = [];
    for (const [connId, agentTools] of mcpAgentToolsByConn) {
      const conn = mcpConnectionsById.get(connId)!;
      const data = (conn.data ?? {}) as McpIntegrationData;
      nativeInputs.push({
        id: connId,
        transport: "http",
        agentTools,
        connectionTools: (data.tools ?? []).map((t) => t.name),
      });
    }

    if (nativeInputs.length > 0) {
      const proxyBaseUrl = internalApiBaseUrl();
      const native = buildNativeMcp(nativeInputs, {
        proxyBaseUrl,
        gatewayToken: gatewayTokenString,
      });
      config.mcp = { servers: native.servers };

      // Merge the per-agent MCP tool allowlist into
      // agents.entries.<id>.tools.allow, APPENDED after computeAllowedTools()'s
      // fail-closed base — never replacing it. buildAgentsBlock assigns
      // `agentEntries` to config.agents.entries by reference, so mutating the
      // entries here is reflected in the emitted config.
      for (const [agentId, agentEntry] of Object.entries(agentEntries)) {
        const allow = native.toolAllowByAgent[agentId];
        if (!allow || allow.length === 0) continue;
        const tools = (agentEntry.tools as Record<string, unknown>) ?? {};
        const existingAllow = (tools.allow as string[] | undefined) ?? [];
        agentEntry.tools = { ...tools, allow: [...existingAllow, ...allow] };
      }

      // Dynamic per-connection skills (D2, T7): one SKILL.md per (agent,
      // connection) pair with surviving grants, built from EXACTLY the same
      // drift-filtered mcpAgentToolsByConn intersection used for
      // tools.allow above — a tool that isn't allowed never appears in the
      // skill body either. Never written to agents.skills (DB) — dynamic,
      // not persisted.
      // List each dynamic skill in pinchy-files' `## Skills` block, the same
      // way the DB skills are listed above: OpenClaw 2026.9 renders its own
      // skills section only when the built-in `read` tool is visible, which
      // tools.allow denies, so agents.entries.<id>.skills alone never reaches
      // the prompt. The skills directory is granted READ-ONLY, never
      // write_paths.
      const listSkillInFilesConfig = (agentId: string, skillId: string, description: string) => {
        const filesConfig = pluginConfigs["pinchy-files"]?.[agentId] as
          Record<string, unknown> | undefined;
        if (!filesConfig) return;
        const workspaceSkills = `${getOpenClawWorkspacePath(agentId)}/skills`;
        const allowed = (filesConfig.allowed_paths as string[] | undefined) ?? [];
        if (!allowed.includes(workspaceSkills)) {
          filesConfig.allowed_paths = [...allowed, workspaceSkills];
        }
        filesConfig.skills = [
          ...((filesConfig.skills as unknown[] | undefined) ?? []),
          { name: skillId, description, location: `${workspaceSkills}/${skillId}/SKILL.md` },
        ];
      };

      for (const [connId, agentTools] of mcpAgentToolsByConn) {
        const conn = mcpConnectionsById.get(connId)!;
        const data = (conn.data ?? {}) as McpIntegrationData;
        // `?? []` is defense-in-depth, matching the DRIFT FILTER's own
        // `?.tools ?? []` above — by construction every connId reaching
        // this loop already had a matching entry in data.tools (that's
        // exactly what let it survive into mcpAgentToolsByConn), so this
        // guard should never actually be exercised.
        const toolsByName = new Map((data.tools ?? []).map((t) => [t.name, t]));
        const skillId = mcpSkillId(connId);

        for (const [agentId, toolNames] of Object.entries(agentTools)) {
          const grantedTools = toolNames
            .map((name) => toolsByName.get(name))
            .filter((t): t is McpTool => t !== undefined);
          const body = buildMcpSkillBody({ id: conn.id, name: conn.name }, grantedTools);
          writeWorkspaceSkill(agentId, skillId, body);
          listSkillInFilesConfig(agentId, skillId, parseSkillFrontmatter(body).description);

          if (!liveMcpSkillIdsByAgent.has(agentId)) liveMcpSkillIdsByAgent.set(agentId, new Set());
          liveMcpSkillIdsByAgent.get(agentId)!.add(skillId);
        }
      }

      // Append the dynamic skill ids AFTER the KNOWN_SKILLS validation loop
      // earlier in this function (the `for (const id of rawSkills)` block
      // that throws on an unknown id) — these ids are never in KNOWN_SKILLS
      // by design (D2: derived from connections, not authored source), so
      // running them through that validation would throw on every agent
      // with an MCP grant. `agentEntries` is the same object referenced by
      // config.agents.entries (see the tools.allow append above for the same
      // by-reference-mutation rationale).
      for (const [agentId, agentEntry] of Object.entries(agentEntries)) {
        const ids = liveMcpSkillIdsByAgent.get(agentId);
        if (!ids || ids.size === 0) continue;
        const existingSkills = (agentEntry.skills as string[] | undefined) ?? [];
        agentEntry.skills = [...existingSkills, ...ids];
      }
    }
  }

  // Remove skill directories the agent no longer holds. Two cases share one
  // pass: a static skill that left agent.skills (a DB edit, a migration, or
  // the skill editing planned in #543 — agent settings cannot change it
  // today), and an `mcp-*` skill whose connection or grant is gone (D2:
  // "connection gone → skill gone").
  //
  // This is not litter collection. pinchy-files grants <workspace>/skills
  // read-only, so a SKILL.md left on disk stays readable through pinchy_read
  // after the skill is dropped: the agent drops out of the index but can still open the
  // revoked skill's instructions. Tools stay gated by allowedTools and plugin
  // permissions, so what leaks is guidance, never a permission — but the
  // revoke should still take the guidance with it.
  //
  // Runs for every live agent regardless of whether isMcpEnabled() or any
  // connection currently has grants — liveMcpSkillIdsByAgent is empty in both
  // of those cases, so a flag toggled off also clears the dynamic skills.
  // Keep set = the agent's current static skills + its live MCP skills; the
  // rest of <workspace>/skills/ goes. removeWorkspaceSkill validates the id,
  // so a name that is not a plain skill id can never reach outside skills/.
  for (const agent of liveAgents) {
    const keep = new Set<string>(liveMcpSkillIdsByAgent.get(agent.id) ?? []);
    for (const id of (agent.skills as string[] | null) ?? []) keep.add(id);
    for (const onDiskId of listWorkspaceSkillIds(agent.id)) {
      if (keep.has(onDiskId)) continue;
      try {
        removeWorkspaceSkill(agent.id, onDiskId);
      } catch (err) {
        // Defensive: a directory name that somehow doesn't satisfy
        // assertValidSkillId (e.g. external tampering) must not crash the
        // whole config regenerate over one stray entry.
        console.warn(
          `[openclaw-config] Failed to remove stale skill directory "${onDiskId}" for agent ${agent.id}: ${String(err)}`
        );
      }
    }
  }

  // Build the allow list. Two requirements:
  //   1. Include every plugin we have entries for (pinchy-*) and every
  //      OpenClaw-managed plugin (e.g. "telegram") already in the list.
  //   2. Preserve the existing positional order. OpenClaw diffs arrays by
  //      position, so a reorder is a `plugins.allow` change even when the
  //      SET of plugins is unchanged. In 2026.9 that is no gateway restart
  //      (`plugins` hot-reloads), but it still reloads every plugin, and a
  //      plugin reload stops the running channels first: each reorder
  //      bounces the Telegram bots. (Through 2026.7.1 the bundled canvas
  //      plugin made `plugins.allow` restart-class, and a reorder was a full
  //      gateway restart — #237.) The previous implementation rebuilt allow
  //      as `[...existing-non-pinchy, ...our-pinchy-in-insertion-order]`,
  //      which reshuffles the array whenever OpenClaw appended one of its
  //      managed plugins after Pinchy's first write (e.g. `telegram` after
  //      `connectBot`). The next regenerate then moved telegram to position 0
  //      and re-ordered pinchy-* entries — same set, needless reload.
  // We must NOT include Pinchy plugins without entries — OpenClaw validates
  // their config schema and rejects missing required fields like "agents".
  const existingAllow = ((existing.plugins as Record<string, unknown>)?.allow as string[]) || [];
  const ourPlugins = new Set(Object.keys(entries));
  const pinchyPluginPrefixes = ["pinchy-"];
  const isPinchyPlugin = (p: string) => pinchyPluginPrefixes.some((prefix) => p.startsWith(prefix));
  // OpenClaw 2026.4.x ships several plugins enabledByDefault that Pinchy
  // never uses but whose runtime deps still get installed on the first
  // gateway boot (~48s on a 2-vCPU host, observed staging 2026-05-04).
  // `plugins.allow` is a hard whitelist per the OpenClaw schema:
  // "when set, only listed plugins are eligible to load". Keeping these
  // four IDs out of `allow` blocks load and the dep install entirely.
  //
  // We deliberately do NOT also stamp `plugins.entries.<id>.enabled = false`.
  // OpenClaw enriches `plugins.entries.*` at runtime (sibling fields like
  // hooks/subagent state); writing our own value over the existing entry
  // would either drop those enrichments or write a new entry that wasn't
  // there before, and either way the next regenerate diffs `plugins`. Through
  // 2026.7.1 that was a full SIGUSR1 gateway restart (caught by
  // agent-create-no-restart.spec.ts:207); in 2026.9 it is a plugin reload,
  // which still stops and restarts every running channel. The allowlist
  // alone is the correct mechanism here.
  //
  // Why each is safe to disable:
  //   - acpx: Agent Client Protocol bridge for desktop chat clients
  //     (Claude.app, Zed Codex). Pinchy talks to OpenClaw via openclaw-node
  //     over its WebSocket gateway, never via ACP.
  //   - bonjour: mDNS gateway advertiser. Pinchy reaches OpenClaw on the
  //     Docker bridge via OPENCLAW_WS_URL; multicast doesn't route there.
  //     `discovery.mdns.mode = "off"` already silences the watchdog but
  //     still loads ~1MB @homebridge/ciao deps and starts an announcer.
  //   - device-pair: QR-code device pairing UX. Pinchy auto-approves
  //     devices with the gateway token in start-openclaw.sh.
  //   - phone-control: arms/disarms phone-node high-risk commands. Pinchy
  //     has no phone integration.
  //
  // Plugins we keep on (despite Pinchy not using them yet):
  //   - browser: planned feature. The `browser`/`canvas` tools live in
  //     OpenClaw's `group:ui` and are excluded from the fail-closed allowlist
  //     (computeAllowedTools omits them; see the drift guard in
  //     tool-registry.test.ts), so the plugin can load here without any agent
  //     reaching the real browser until we add an explicit per-agent opt-in.
  //   - memory-core: activation.onStartup=false; lazy and free at startup.
  //   - talk-voice: leaf TTS-voice picker; tiny, future voice work.
  // Bundled OpenClaw extensions that Pinchy depends on but that aren't
  // otherwise visible to the build (no `entries` written, not in
  // `existingAllow` on first boot). Without explicit inclusion in
  // plugins.allow they are blocked by the whitelist and the dependent
  // built-in tools fail at runtime.
  //   - document-extract: PDF text + image extraction backend (pdfjs-dist) for
  //     OpenClaw's built-in `pdf` tool. That built-in is now DENIED by the
  //     per-agent allowlist — chat attachments are read via the pinchy-files
  //     `pinchy_read` tool, which bundles its own pdfjs and does NOT depend on
  //     document-extract (see tool-registry.ts § INTENDED_BUILTIN_TOOLS and the
  //     2026-07-14 prod incident). This entry is therefore currently inert; it
  //     is kept until the now-unreachable built-in `pdf` registration
  //     (`pdfModel` below) is dropped together in a follow-up.
  //   - llama-cpp: the external llama.cpp provider plugin (manifest id
  //     `llama-cpp`) that registers memory-core's `local` embedding provider —
  //     the key-less, offline GGUF backend we pin in memory.search above. Installed + bundled in Dockerfile.openclaw; without it in
  //     plugins.allow the `local` provider never loads and memory_search resolves
  //     to nothing (the same silent-recall failure, one layer down).
  //   - memory-core: owner of the memory slot, so the gateway loads it anyway,
  //     but OpenClaw 2026.12 refuses its `openclaw memory` CLI without this.
  //     An upgraded install gets it here, from the regenerate Pinchy runs at
  //     boot before OpenClaw starts.
  // (REQUIRED_BUNDLED_PLUGINS lives in paths.ts: the boot seed writes it too.)

  const DISABLED_OPENCLAW_PLUGINS = new Set([
    "acpx",
    "bonjour",
    "device-pair",
    "phone-control",
    "skill-workshop",
  ]);
  const isWanted = (p: string) =>
    !DISABLED_OPENCLAW_PLUGINS.has(p) && (!isPinchyPlugin(p) || ourPlugins.has(p));
  // Keep existing entries (in their current positions) that we still want.
  // Drops stale pinchy-* entries we no longer emit; preserves OpenClaw-
  // managed plugins as-is.
  const preservedOrder: string[] = [];
  const seen = new Set<string>();
  for (const plugin of existingAllow) {
    if (isWanted(plugin) && !seen.has(plugin)) {
      preservedOrder.push(plugin);
      seen.add(plugin);
    }
  }
  // Append any pinchy-* plugin newly added since the last write. New
  // additions go at the end so the positions of pre-existing entries stay
  // stable (no spurious diff for unrelated plugins).
  const newAdditions = [...ourPlugins].filter((p) => !seen.has(p));
  // Include required bundled plugins that aren't already in the list
  const requiredAdditions = [...REQUIRED_BUNDLED_PLUGINS].filter((p) => !seen.has(p));
  const allowedPlugins = [...preservedOrder, ...newAdditions, ...requiredAdditions];

  // Preserve OpenClaw-managed plugin entries that we don't write ourselves.
  // OpenClaw auto-enables each configured provider (anthropic, openai, google,
  // ollama-cloud) and the telegram channel by writing
  // `plugins.entries.<id> = { enabled: true }` into openclaw.json on startup.
  // Without this preservation the next regenerate strips those entries,
  // OpenClaw treats it as a config diff: through 2026.7.1 a full gateway
  // restart (15-30 s downtime, "Agent runtime is not available" banner —
  // #193), in 2026.9 a plugin reload that bounces every running channel.
  // Same root cause as the channels.telegram.enabled fix above; this covers
  // the plugins.entries.* surface.
  const existingEntries =
    ((existing.plugins as Record<string, unknown>)?.entries as Record<string, unknown>) || {};
  // Preserve all existing non-pinchy entries — including ones for plugins
  // we've filtered out of `plugins.allow` (acpx/bonjour/...). Stripping
  // them would diff `plugins`, which reloads every plugin and bounces the
  // running channels (a full restart through 2026.7.1, caught by
  // agent-create-no-restart.spec.ts:207). The allow
  // whitelist alone keeps them from loading, so leftover entries are inert.
  for (const [pluginId, entry] of Object.entries(existingEntries)) {
    if (!isPinchyPlugin(pluginId) && !(pluginId in entries)) {
      entries[pluginId] = entry;
    }
  }

  // OpenClaw 2026.8.1 turned memory-core's "grounded dreaming" on by default: a
  // nightly cron that ingests interactive session transcripts and rewrites
  // MEMORY.md with the agent's default model. In Pinchy that is a second,
  // ungoverned writer of agent memory (`pinchy_memory` is the governed one), it
  // reads the conversations of every user of a shared agent, and it spends the
  // model budget outside any chat turn. Forced off; whatever else OpenClaw keeps
  // in the entry (enabled, other dreaming settings) is preserved.
  const memoryCoreEntry = (entries["memory-core"] as Record<string, unknown> | undefined) ?? {};
  const memoryCoreConfig = (memoryCoreEntry.config as Record<string, unknown> | undefined) ?? {};
  entries["memory-core"] = {
    ...memoryCoreEntry,
    config: {
      ...memoryCoreConfig,
      dreaming: {
        ...((memoryCoreConfig.dreaming as Record<string, unknown> | undefined) ?? {}),
        enabled: false,
      },
    },
  };

  // Skill Workshop's autonomous self-learning is `auto` by default: after a
  // substantial turn a background model run drafts a skill and applies it
  // without approval. Pinchy agents run an explicit, admin-chosen skill list,
  // and a skill the runtime writes for itself is a change no admin approved and
  // the audit trail never sees. OpenClaw 2026.11.10 made the Workshop a bundled
  // plugin: it is kept off the allow-list, and its mode is forced off as well so
  // that enabling the plugin elsewhere does not start the learning.
  const workshopEntry = (entries["skill-workshop"] as Record<string, unknown> | undefined) ?? {};
  const workshopConfig = (workshopEntry.config as Record<string, unknown> | undefined) ?? {};
  entries["skill-workshop"] = {
    ...workshopEntry,
    config: {
      ...workshopConfig,
      autonomous: {
        ...((workshopConfig.autonomous as Record<string, unknown> | undefined) ?? {}),
        mode: "off",
      },
    },
  };

  // The canvas host (an HTTP server for agent-rendered canvases) stays off:
  // Pinchy renders nothing through it and it would only open another listener
  // in the container. Until OpenClaw 2026.7 this was root `canvasHost.enabled`;
  // 2026.8 moved it into the bundled `canvas` plugin, which is enabled by
  // default, and its loader rejects the old root key.
  const canvasEntry = (entries.canvas as Record<string, unknown> | undefined) ?? {};
  const canvasConfig = (canvasEntry.config as Record<string, unknown> | undefined) ?? {};
  entries.canvas = {
    ...canvasEntry,
    config: {
      ...canvasConfig,
      host: {
        ...((canvasConfig.host as Record<string, unknown> | undefined) ?? {}),
        enabled: false,
      },
    },
  };

  if (allowedPlugins.length > 0 || Object.keys(entries).length > 0) {
    config.plugins = { allow: allowedPlugins, entries };
  }

  // Build models.providers block — built-in providers + Ollama providers.
  // Built-in providers (anthropic, openai, google) use SecretRef for apiKey
  // so OpenClaw resolves the key live from secrets.json without a restart.
  const ollamaCloudKey = await getSetting(PROVIDERS["ollama-cloud"].settingsKey);
  const ollamaLocalUrl = await getSetting(PROVIDERS["ollama-local"].settingsKey);

  const modelProviders: Record<string, unknown> = {};

  // OpenClaw's emitted models.providers.* entries carry no `vision` field — the
  // vision signal rides in `input` (["text", "image"]). Our catalog type keeps
  // `vision` for compile-time safety, so strip it at emission. Shared by the
  // built-in and OpenAI-compatible blocks (ollama-cloud stays separate: its
  // source is a different type and derives `input` from `vision`).
  const stripVision = (models: OpenClawModelDefinition[]) =>
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    models.map(({ vision: _v, ...rest }) => rest);

  // OC 5.x changed models.providers.* to require `baseUrl` for ALL built-in
  // providers (breaking change from 4.x where it was optional). Without
  // baseUrl, the gateway fails to start on health-check restarts:
  //   "models.providers.anthropic.baseUrl: Invalid input: expected string, received undefined"
  //
  // Priority for the emitted baseUrl:
  //   1. PINCHY_PROVIDER_BASEURL_*  — Pinchy's own host override, used by
  //      the LLM mock in E2E/smoke tests so OpenClaw's chat traffic hits the
  //      local stand-in instead of api.openai.com etc. The path suffix
  //      (BUILTIN_PROVIDER_PATH_SUFFIX) is appended to keep OC's URL shape.
  //   2. *_BASE_URL (SDK convention) — used by proxy customers in production.
  //      The value comes through verbatim because SDK env vars already carry
  //      the full path (e.g. https://my-proxy.example.com/v1). No double-
  //      suffix. Covered by the regression tests immediately above.
  //   3. Bare built-in host + path suffix — OC's canonical default.
  for (const providerName of ["anthropic", "openai", "google"] as const) {
    const apiKey = await getSetting(PROVIDERS[providerName].settingsKey);
    if (apiKey) {
      // PINCHY_PROVIDER_BASEURL_* carries only the host, so we append the
      // path suffix to keep the OC URL shape. The SDK *_BASE_URL fallback
      // only kicks in when the PINCHY var is unset; its value comes through
      // verbatim because SDK convention is to include the full path
      // (e.g. https://my-proxy.example.com/v1).
      const pinchyOverride = process.env[`PINCHY_PROVIDER_BASEURL_${providerName.toUpperCase()}`];
      const sdkOverride = process.env[BUILTIN_PROVIDER_BASE_URL_ENV_VARS[providerName]];
      let baseUrl: string;
      if (pinchyOverride) {
        baseUrl = pinchyOverride + BUILTIN_PROVIDER_PATH_SUFFIX[providerName];
      } else if (sdkOverride) {
        baseUrl = sdkOverride;
      } else {
        baseUrl =
          BUILTIN_PROVIDER_DEFAULT_BASE_URLS[providerName] +
          BUILTIN_PROVIDER_PATH_SUFFIX[providerName];
      }
      modelProviders[providerName] = {
        apiKey: secretRef(`/providers/${providerName}/apiKey`),
        api: BUILTIN_PROVIDER_API[providerName],
        baseUrl,
        models: stripVision(getModelCatalogForProvider(providerName)),
      };
    }
  }

  if (ollamaCloudKey) {
    providerSecrets["ollama-cloud"] = { apiKey: ollamaCloudKey };
    modelProviders["ollama-cloud"] = {
      // PINCHY_PROVIDER_BASEURL_OLLAMA_CLOUD redirects OpenClaw's Ollama-Cloud
      // chat traffic to the smoke-test LLM mock. Ollama-Cloud has no SDK env-
      // var convention, so the override goes straight through resolveProvider-
      // BaseUrl() with the canonical https://ollama.com fallback.
      baseUrl: resolveProviderBaseUrl("ollama-cloud", "https://ollama.com") + "/v1",
      apiKey: secretRef("/providers/ollama-cloud/apiKey"),
      api: "openai-completions",
      // Derived from TOOL_CAPABLE_OLLAMA_CLOUD_MODELS — see that file for
      // the source of each capability (ollama.com/library/<name>).
      //
      // `compat.supportsUsageInStreaming: true` is REQUIRED for usage
      // tracking. OpenClaw's default compat detection treats any configured
      // non-OpenAI endpoint as not supporting usage-in-streaming, so it
      // never sends `stream_options: { include_usage: true }`. Ollama Cloud
      // only emits the final usage chunk when that flag is present — without
      // this opt-in, every session has zero tracked tokens and Usage & Costs
      // stays empty. Verified live against https://ollama.com/v1/chat/completions.
      //
      // `reasoning`, `input`, and `cost` are required fields of OpenClaw's
      // ModelDefinitionConfig. Cost is zero because Ollama Cloud bills by
      // subscription plan, not per token — a fabricated rate would mislead
      // users reading the Usage dashboard.
      models: TOOL_CAPABLE_OLLAMA_CLOUD_MODELS.map((m: OllamaCloudModel) => ({
        id: m.id,
        name: m.id,
        contextWindow: m.contextWindow,
        // Researched per-model quality knee, emitted only where the catalog
        // sets one (none today: deepseek-v4-pro/flash carried 131072 until Ollama
        // stopped serving them, 2026-11-16). The global operational ceiling is
        // NOT applied here — applyEffectiveContextCeiling() clamps the whole
        // emitted tree below, so every provider is covered by one rule.
        ...(m.contextTokens !== undefined ? { contextTokens: m.contextTokens } : {}),
        maxTokens: m.maxTokens,
        reasoning: m.reasoning,
        input: m.vision ? ["text", "image"] : ["text"],
        cost: { ...OLLAMA_CLOUD_COST },
        compat: { supportsUsageInStreaming: true },
      })),
    };
  }

  if (ollamaLocalUrl) {
    const ollamaModels = await fetchOllamaLocalModelsFromUrl(ollamaLocalUrl);
    const providerConfig: Record<string, unknown> = {
      baseUrl: rewriteOllamaHostForOpenClaw(ollamaLocalUrl),
      // OC 2026.5.x ships an SSRF guard that blocks fetches to RFC 1918 /
      // loopback / .local addresses by default (log fingerprint:
      // "SsrFBlockedError: Blocked hostname or private/internal/special-use
      // IP address"). For a self-hosted Ollama this is the expected target
      // (host.docker.internal / 192.168.x.x / ollama.local), so opt the
      // ollama-local provider into the private-network allowlist via the
      // provider's `request` sub-block — that's where OC's
      // `ConfiguredModelProviderRequest` schema accepts the flag (sibling
      // of headers/auth/proxy/tls). Other built-in providers stay on the
      // default-deny because they all resolve to public registries.
      request: { allowPrivateNetwork: true },
      // Use openai-completions (not "ollama") so pi-ai's built-in provider handles
      // the stream. The "ollama" api type requires OpenClaw's bundled Ollama runtime
      // plugin to register itself with pi-ai dynamically — that registration only
      // happens via OpenClaw's native setup wizard (credential store: ollama:default
      // profile), not when configured via Pinchy's custom openclaw.json config.
      // Without registration, pi-ai throws "No API provider registered for api: ollama".
      // Ollama's OpenAI-compatible endpoint (/v1/chat/completions) is functionally
      // equivalent and already supported by pi-ai as a built-in.
      api: "openai-completions",
      // OpenClaw 2026.4.27 requires models.length > 0 for the synthetic-local-key
      // path (model-auth-CsyLGY9m.js:130-132). Without at least one entry, OpenClaw
      // falls through to "No API key found for provider 'ollama'".
      models: ollamaModels.map((m) => {
        // Use the bare model id as both `id` and `name`. Pinchy's display label
        // (m.name = "qwen2.5:7b (7B)") looks nicer, but switching `name` to
        // that value tripped a runtime drift in OpenClaw 2026.4.27 — the
        // 5-iteration idempotency stress test (00-config-idempotency.spec.ts)
        // saw the file flip to root:0600 (gateway SIGUSR1 restart) on the
        // first PATCH after setup. Investigation showed OpenClaw's diff
        // classifier treats model `name` changes as restart-required even
        // when the rest of the config is byte-equal. m.name stays UI-only.
        const bareId = m.id.replace(/^ollama\//, "");
        // Real context window when /api/show reported one (Ollama with model_info
        // support); fall back to a safe default for older Ollama versions.
        const contextWindow = m.contextLength ?? OLLAMA_LOCAL_DEFAULT_CONTEXT_WINDOW;
        // Cap maxTokens at the model's context — small-context models would
        // otherwise advertise more output than they can produce.
        const maxTokens = Math.min(OLLAMA_LOCAL_MAX_TOKENS_CAP, contextWindow);
        return {
          id: bareId,
          name: bareId,
          input: m.capabilities.vision ? ["text", "image"] : ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow,
          maxTokens,
        };
      }),
    };
    if (process.env.PINCHY_E2E_OLLAMA_LOCAL_API_KEY === "1") {
      providerSecrets["ollama-local"] = { apiKey: "dummy-integration-test-key" };
      providerConfig.apiKey = secretRef("/providers/ollama-local/apiKey");
    }
    modelProviders["ollama"] = providerConfig;
  }

  // Generic "OpenAI-compatible" providers (#894). Each admin-configured
  // instance emits one models.providers entry keyed by its slug. The baseUrl is
  // verbatim (the user entered the full base incl. /v1), the apiKey is a
  // SecretRef resolved from secrets.json (raw key stays in the bundle, never the
  // config tree), and the models mirror the built-in / ollama-cloud mapping:
  // strip `vision` (the vision signal rides in `input`) and opt into
  // `compat.supportsUsageInStreaming` so usage tracking works against the
  // configured non-OpenAI endpoint (see the ollama-cloud block above).
  //
  // #894 backend redesign: the emitted model list is resolved LIVE via
  // `resolveCustomProviderModels` (short-TTL cache + snapshot fallback — same
  // helper the model dropdown uses in provider-models.ts), not read off
  // `p.models` directly — with `p.models` as the fallback snapshot.
  //
  // Everything here comes from one row of `customProviders` (see above): the
  // base URL, the key discovery authenticates with, and the key's slot, which
  // is versioned (`<slug>@<keyVersion>`, see versionedSecretName). A new key is
  // a new pointer, so the config that moves `baseUrl` is the only one that
  // resolves the key entered for it — the two can never go live apart, and
  // discovery never sends one save's key to another save's address.
  //
  // A saved base URL the SSRF guard now refuses keeps its entry and the model
  // list the file already holds (so the file keeps its size — see
  // openai-compatible-stored-url.ts) but points at REFUSED_BASE_URL, carries
  // no key, and is never fetched.
  for (const p of customProviders) {
    const refused = refusedCustomProviders.has(p.slug);
    const models = refused
      ? refusedProviderModels(existing, p)
      : await resolveCustomProviderModels({
          slug: p.slug,
          baseUrl: p.baseUrl,
          apiKey: p.apiKey,
          keyVersion: p.keyVersion,
          models: p.models,
        });
    modelProviders[p.slug] = {
      baseUrl: refused ? REFUSED_BASE_URL : p.baseUrl,
      api: "openai-completions",
      ...(refused ? {} : { apiKey: secretRef(`/providers/${p.secretSlot}/apiKey`) }),
      models: stripVision(models).map((m) => ({
        ...m,
        compat: { supportsUsageInStreaming: true },
      })),
    };
  }

  // The llama-server memory-core's `local` embeddings run through — see
  // buildManagedLlamaCppProvider. Always present, so memory search works on
  // every install whatever chat providers it has.
  modelProviders[LLAMA_CPP_PROVIDER_ID] = buildManagedLlamaCppProvider();

  // Single choke point for the compaction ceiling: every model emitted above —
  // built-in catalogs, ollama-cloud, locally discovered Ollama models, and
  // OpenAI-compatible instances alike — gets an effective context budget no
  // higher than MAX_EFFECTIVE_CONTEXT_TOKENS, so OpenClaw's shouldCompact()
  // always has a reachable trigger. See effective-context.ts for why this is
  // enforced once over the finished tree instead of per provider block.
  //
  // The clamp is INLINED into the assignment rather than called as a statement
  // above it, so a provider block added later in this function cannot slip past
  // it unnoticed — the ordering is enforced by construction, not by memory.
  (config as Record<string, unknown>).models = {
    providers: applyEffectiveContextCeiling(modelProviders),
  };

  // Build Telegram channel config from DB settings using OpenClaw's multi-account format.
  // Each agent with a bot token gets its own account. Bindings route via accountId.
  //
  // NOTE: allowFrom is NOT written here. Since 2026.9 OpenClaw keeps each
  // account's allow list in its state database, and telegram-allow-store.ts
  // writes it there over the gateway. In openclaw.json it would be a
  // `channels` diff on every link and unlink, which bounces the Telegram
  // channel (and before the plugin loads, restarts the gateway).
  const accounts: Record<string, { botToken: string }> = {};
  interface TelegramBinding {
    agentId: string;
    match: { channel: string; accountId: string; peer?: { kind: string; id: string } };
  }
  const bindings: TelegramBinding[] = [];
  const personalBotsAccountIds: Array<{ accountId: string; ownerId: string | null }> = [];

  // Single batched query instead of one getSetting per liveAgent (#261).
  const botTokenByKey = await getSettingsByPrefix("telegram_bot_token:");
  // Same batching for the conflict-disabled marker — one getSetting per
  // liveAgent otherwise.
  const conflictDisabledByKey = await getSettingsByPrefix("telegram_conflict_disabled:");
  for (const agent of liveAgents) {
    const botToken = botTokenByKey.get(`telegram_bot_token:${agent.id}`);
    // #477 layer 2: an account auto-disabled after a sustained getUpdates-409
    // conflict must stay excluded across a full config regen (restart, agent
    // create, etc.) — not just at the moment of the targeted disable write.
    // The bot token is deliberately left in settings (so [Reconnect] can
    // re-enable it later); this guard is what makes the disable durable.
    const conflictDisabled = conflictDisabledByKey.get(`telegram_conflict_disabled:${agent.id}`);
    if (botToken && !conflictDisabled) {
      accounts[agent.id] = { botToken };
      if (agent.isPersonal) {
        // Personal agents: per-user peer bindings will be added below
        personalBotsAccountIds.push({ accountId: agent.id, ownerId: agent.ownerId });
      } else {
        // Shared agents: one generic binding per account
        bindings.push({ agentId: agent.id, match: { channel: "telegram", accountId: agent.id } });
      }
    }
  }

  if (Object.keys(accounts).length > 0) {
    const links = await db.select().from(channelLinks);

    // Build per-user peer bindings for personal agents (e.g. Smithers).
    // Each linked user's DMs are routed to THEIR personal agent, not the
    // bot owner's agent. This ensures Telegram conversations match the
    // user's personal Smithers in the web UI.
    if (personalBotsAccountIds.length > 0) {
      const telegramLinks = links.filter((l) => l.channel === "telegram");
      // Map userId → their personal agent ID (hoisted outside loop)
      const personalAgents = personalAgentsByOwner(liveAgents);

      // Members may be barred from personal agents (Settings → Organization →
      // Member access). Then a member gets no binding at all: their own agent
      // is paused, and the bot's is its owner's private one. The allow store
      // leaves them out as well (telegram-allow-store).
      // Roles are read only when the switch is off.
      const policy = await getInstancePolicy();
      const roleByUser = policy.memberPersonalAgents
        ? null
        : new Map(
            (await db.select({ id: users.id, role: users.role }).from(users)).map((u) => [
              u.id,
              u.role,
            ])
          );

      for (const { accountId } of personalBotsAccountIds) {
        // The bot's account-wide owner is its own agent. OpenClaw 2026.9 has
        // no default agent once a fleet holds more than one: an account its
        // bindings leave unowned makes the router throw, and the Telegram
        // channel resolves the account's route without a peer as it starts —
        // so the bot exited on start and never answered anyone. OpenClaw
        // ranks peer bindings above this one, so each linked user below still
        // reaches their own agent. Who may write to the bot at all is decided
        // by the allow store, not here: a member barred from personal agents
        // is left out of it, as the comment above says.
        bindings.push({ agentId: accountId, match: { channel: "telegram", accountId } });
        for (const link of telegramLinks) {
          if (
            roleByUser &&
            isPausedPersonalAgent({ isPersonal: true }, roleByUser.get(link.userId), policy)
          ) {
            continue;
          }
          // The allow store lets this user in only once OpenClaw routes them
          // to this same agent, so both ask telegramDirectTarget. No target
          // means no personal agent of their own: no binding, and the allow
          // store leaves them off the bot.
          const target = telegramDirectTarget(
            { id: accountId, isPersonal: true },
            link.userId,
            personalAgents
          );
          if (target === null) continue;
          bindings.push({
            agentId: target,
            match: {
              channel: "telegram",
              accountId,
              peer: { kind: "direct", id: link.channelUserId },
            },
          });
        }
      }
    }

    // Preserve OpenClaw-enriched channel fields. Use a denylist instead of an
    // allowlist: OC 4.27+ writes additional fields to channels.telegram
    // (e.g. pollingMode) that Pinchy doesn't know about. An allowlist strips
    // those fields → config.apply or inotify sees a channels diff → spurious
    // full gateway restart even for agents-only changes. The denylist preserves
    // all OC-managed fields regardless of OC version. Pinchy-owned fields
    // (enabled, dmPolicy, accounts) are always written fresh below and take
    // precedence over any value in the file.
    const existingTelegram =
      ((existing.channels as Record<string, unknown>)?.telegram as Record<string, unknown>) || {};
    const PINCHY_OWNED_TELEGRAM_FIELDS = new Set(["enabled", "dmPolicy", "accounts", "network"]);
    const preservedTelegram: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(existingTelegram)) {
      if (!PINCHY_OWNED_TELEGRAM_FIELDS.has(k)) {
        preservedTelegram[k] = v;
      }
    }
    // Defense in depth: write `enabled: true` actively when we emit the
    // telegram block at all. Pinchy's source of truth is "telegram has
    // ≥1 account configured" → channels.telegram block is emitted; "no
    // accounts" → block is deleted (further down). So whenever the block
    // exists, it should be enabled. Without this active write, the field's
    // presence depends on OpenClaw's auto-enable side-effect having run
    // first, and any regenerate before that side-effect fires would strip
    // it and trigger the ping-pong.
    // OpenClaw's base reload rules do not list `channels.telegram`. Until the
    // Telegram plugin is loaded (before the first bot), the unmatched-prefix
    // fallback makes any diff there a gateway restart: `[reload] config
    // change requires gateway restart (channels)`. Once it is loaded, the
    // plugin's own rule turns the diff into a restart of the whole Telegram
    // channel — every bot, since it declares no account-scoped restart. So
    // any structural diff in the emitted `channels` block (including
    // spurious key-order shifts from spread-then-override and OC-side
    // enrichment ping-pongs) costs either a gateway restart or a bounce of
    // every bot.
    // Build the telegram channel sub-config the same way as before, then
    // skip the write entirely when the new payload is deep-equal to what's
    // already on disk. The downstream equivalence guard
    // (configsAreEquivalentUpToOpenClawMetadata) covers the whole-config
    // case; this nested guard handles the targeted case where everything
    // BUT channels changed — without it the channels write still produces
    // a same-value-different-key-order diff to OC's file watcher.
    const desiredTelegram = {
      ...preservedTelegram,
      enabled: true,
      dmPolicy: "pairing",
      accounts,
      // E2E-only escape hatch. OpenClaw's Telegram media downloader SSRF-
      // guards inbound photo/video/document fetches: it only allows the
      // resolved connection IP to be a private/internal address when
      // `network.dangerouslyAllowPrivateNetwork` is set (real defense
      // against a malicious file_path redirecting the download to an
      // internal host). The Telegram E2E stack DNS-overrides
      // api.telegram.org to the mock server's private Docker IP
      // (docker-compose.test.yml), so without this override every inbound
      // media download is silently SSRF-rejected — resolveMedia swallows
      // the error and the message just has no media, no error surfaces.
      // `PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA=1` is set ONLY in
      // docker-compose.test.yml; production/dev compose files must never
      // set it (guarded by the compose-guardrail tests in
      // openclaw-config.test.ts, mirroring PINCHY_E2E_DISABLE_AUTH_RATE_LIMIT
      // in auth-config-consistency.test.ts). "network" is in
      // PINCHY_OWNED_TELEGRAM_FIELDS above so a later regen with the flag
      // unset actually clears a stale value instead of preserving it.
      ...(process.env.PINCHY_E2E_ALLOW_PRIVATE_TELEGRAM_MEDIA === "1"
        ? { network: { dangerouslyAllowPrivateNetwork: true } }
        : {}),
    };
    const existingChannels = (existing.channels as Record<string, unknown>) || {};
    const existingTelegramForCompare = (existingChannels.telegram as Record<string, unknown>) || {};
    if (!isDeepStrictEqual(existingTelegramForCompare, desiredTelegram)) {
      // Real telegram change. Preserve every other channel sub-block OC
      // may have enriched at the top of `channels` (e.g. `defaults` for
      // botLoopProtection / heartbeat-visibility, `modelByChannel`, other
      // channels' configs). Without this spread, writing `{telegram: ...}`
      // alone would strip the OC-enriched siblings. In 2026.9 `defaults` and
      // `modelByChannel` themselves reload as no-ops, but another channel's
      // block is that channel's restart (see the comment above).
      config.channels = { ...existingChannels, telegram: desiredTelegram };
    } else if (Object.keys(existingChannels).length > 0) {
      // No telegram-level change either — pass channels through byte-for-
      // byte to keep OC's file watcher quiet.
      config.channels = existingChannels;
    }
    config.bindings = bindings;
    // Merge into the existing session block — config.session already carries
    // `reset: { mode: "idle", idleMinutes: 0 }` from the initial config
    // assembly above. Overwriting the whole block here would re-enable
    // OpenClaw's default daily session reset whenever telegram is configured,
    // silently losing chat history at 4:00 AM gateway-local time.
    // #508: per-task session model. We intentionally do NOT emit
    // `session.identityLinks`. Emitting it made OpenClaw fold a linked
    // Telegram peer's DMs into the SAME session as the user's web chat
    // (`agent:<id>:direct:<userId>`), which let a Telegram `/new` wipe web
    // history and prevented Telegram from surfacing as its own chat. Without
    // identityLinks each Telegram peer gets its own per-peer session
    // (`agent:<id>:direct:<peerId>`), which the Chats list shows as a
    // read-only "Telegram" chat (attributed via channel_links). `dmScope:
    // "per-peer"` and the reset override stay; the per-user peer bindings
    // above still route each linked user's DMs to their personal agent.
    const existingSession = (config.session as Record<string, unknown>) ?? {};
    config.session = {
      ...existingSession,
      dmScope: "per-peer",
    };
  }

  // Always write secrets.json — tmpfs is wiped on container restart, secrets.json
  // must be present for OpenClaw to resolve SecretRef pointers (provider API keys etc.).
  const { plugins: pluginSecrets } = await collectPluginSecrets();
  const secretsBundle = buildSecretsBundle({
    gateway: gatewaySecret,
    providers: providerSecrets,
    integrations: integrationSecrets,
    plugins: pluginSecrets,
  });

  // Defense in depth: validate every emitted Pinchy plugin entry against its
  // manifest before writing. Catches manifest/build.ts drift at startup rather
  // than letting OpenClaw silently reject the config at hot-reload time.
  //
  // Run validation BEFORE writing secrets.json to disk: both inputs (config and
  // secretsBundle) are in-memory at this point, so neither needs the other to
  // exist on disk first. If validation throws, we want neither file to have been
  // updated — writing secrets.json first leaves a half-updated state when
  // validation later rejects the change.
  const validation = validateBuiltConfig(config, secretsBundle);
  if (!validation.ok) {
    throw new Error(
      "[openclaw-config] Refusing to write invalid plugin config:\n  - " +
        validation.errors.join("\n  - ") +
        "\nFix the plugin manifest or what build.ts emits."
    );
  }

  // Only write if content actually changed — prevents unnecessary OpenClaw restarts.
  // Format must match what OpenClaw's writeConfigFile produces (trimEnd + "\n")
  // so the SHA256 hashes line up. OpenClaw's reload subsystem dedupes
  // chokidar-fired reloads against `lastAppliedWriteHash` (set when
  // config.apply runs); if our file hash equals the apply's hash, the
  // chokidar reload is correctly skipped. Without the trailing newline,
  // hashes diverge and chokidar fires a redundant reload that diffs against
  // a stale `currentCompareConfig` — see #193 / openclaw#75534.
  const newContent = JSON.stringify(config, null, 2).trimEnd() + "\n";
  // The file as it is NOW, not as this regenerate read it at the start: a push
  // may have landed in between.
  // Unreadable (OpenClaw's root:0600 restart write, before the permission
  // watcher reopens it) is not "missing": the size guard, the key-less bridge and the
  // shrink expectation below all judge against this file, and secrets.json
  // must not lose a key a file we could not read may still name. So a
  // persistent EACCES skips the regenerate, writing neither file — like the
  // first read above.
  let onDiskContent: string | undefined;
  try {
    onDiskContent = readConfigContent();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "EACCES") throw err;
    console.error(
      "[openclaw-config] regenerate skipped: openclaw.json became unreadable " +
        "(EACCES) before the write. See #314. No write performed."
    );
    return;
  }
  let onDiskConfig: Record<string, unknown> | undefined;
  try {
    onDiskConfig =
      onDiskContent === undefined
        ? undefined
        : (JSON.parse(onDiskContent) as Record<string, unknown>);
  } catch {
    // Unparseable: nothing OpenClaw could run either, so nothing it names.
  }
  // Workaround for openclaw#75534: OpenClaw stamps `meta.lastTouchedAt` on
  // every write it performs (config.apply RPC, internal restart bookkeeping).
  // Pinchy preserves `meta` from existing, so back-to-back regenerates with no
  // DB changes still differ on this single field. Without this normalize-
  // compare, sending the byte-different config via config.apply triggers
  // OpenClaw's diff-against-runtime-resolved-snapshot to flag env.* paths as
  // changed (env templates "${VAR}" vs resolved "sk-..."), which falls through
  // `BASE_RELOAD_RULES` to the default full-restart trigger. Result: every
  // settings save costs 15-30 s of "Agent runtime is not available" downtime
  // (#193). Removable when we bump OpenClaw past the upstream fix; tracked in #215.
  //
  // The file stands for OpenClaw's runtime only while every push reached that
  // runtime. After a push fell back to writing the file (noteFileOnlyDelivery),
  // a running OpenClaw may never have loaded it, so the target goes to
  // pushConfigInBackground, which delivers it over config.apply (its no-op
  // guard stands down too: config.get reads the same file).
  const unchanged =
    onDiskContent !== undefined &&
    !fileOnlyDeliveryPending() &&
    (onDiskContent === newContent ||
      configsAreEquivalentUpToOpenClawMetadata(onDiskContent, newContent));
  // Set below when the guard lets a deletion through that OpenClaw will refuse.
  let expectsProviderShrink = false;
  // The one follow-up regenerate a stranded provider deletion queues (see
  // MAX_SHRINK_STEPS in write.ts) — none from that follow-up itself, so the
  // hand-off cannot recurse.
  const resumeStrandedShrink = options.shrinkFollowUp
    ? undefined
    : () => {
        regenerateOpenClawConfig({ shrinkFollowUp: true }).catch((err: unknown) => {
          console.error(
            "[openclaw-config] follow-up regenerate for a stranded provider deletion failed:",
            err instanceof Error ? err.message : String(err)
          );
        });
      };
  const deletesProvider = onDiskConfig !== undefined && deletesAProvider(onDiskConfig, config);
  // A deletion, or a re-keyed provider still waiting in openclaw.json for its
  // new entry (rekeyedProviders): a targeted writer's copy of the file that
  // supersedes this regenerate's push carries the stub back, so the push queues
  // a follow-up then (handsOverProvider in write.ts).
  const handsOverProvider =
    deletesProvider ||
    (onDiskConfig !== undefined &&
      rekeyedProviders(onDiskConfig, config, secretsBundle).length > 0);
  // How a write of openclaw.json below goes to OpenClaw when it falls under
  // the read-side line (writeFileOrApply): carrying this regenerate's change
  // like its own push, and resuming it once it has landed.
  const deferredWrite: PushConfigOptions = {
    regenerateSeq,
    handsOverProvider,
    resumeStrandedShrink,
    onChangeApplied: () => {
      regenerateOpenClawConfig().catch((err: unknown) => {
        console.error(
          "[openclaw-config] regenerate after a config.apply that stood in for a file write failed:",
          err instanceof Error ? err.message : String(err)
        );
      });
    },
  };
  // Set below when the #311 guard refuses the payload: nothing is pushed.
  let refused = false;
  // The key-less bridge, and the re-keyed one that follows secrets.json.
  let bridge: Record<string, unknown> | null = null;
  let rekeyed: Record<string, unknown> | null = null;
  // Dumps older versions left (0644, plaintext tokens) are cleaned on the first
  // regenerate after boot, not only when a new refusal happens to write one.
  sweepRejectedPayloadsOnce(CONFIG_PATH);
  if (onDiskContent !== undefined && !unchanged) {
    // Defense-in-depth size-drop guard (#311). A regenerate that runs through a
    // window where DB-derived state isn't fully loaded (telegram_bot_token race
    // in CI flake) produces a payload missing `channels.telegram` + `bindings`,
    // ~50% smaller than the healthy on-disk file. Mirroring OpenClaw's own 50%
    // threshold (its config writer refuses `size-drop:OLD->NEW`) keeps such a
    // payload off disk and out of the push; the next regenerate writes correct
    // content. The bad payload is saved alongside the config for postmortem —
    // silent skip would hide the underlying race forever (#314).
    //
    // Measured against the existing file MINUS the bytes of every provider and
    // every agent the payload deleted, as long as a provider survives (see
    // size-drop.ts). A deleted agent takes its roster entry, plugin config,
    // Telegram account and bindings with it.
    // Deleting a 40-model OpenAI-compatible provider removes most of the file
    // on purpose; judged against the raw size, it was refused here, every later
    // regenerate was refused the same way, and OpenClaw kept serving the
    // deleted provider. Everything else is still judged in full: an empty
    // provider read, a kept provider whose discovered model list shrank (a
    // half-answered discovery), a kept provider whose catalogue collapsed to
    // `[]` (Ollama unreachable — this voids every deletion discount, agents'
    // included), and any shrink beyond those two deletions: outside
    // `models.providers`, or of an agent the payload still lists (a kept
    // agent's lost Telegram account or bindings is the #311 race itself).
    // Delivering a deletion past OpenClaw's own check is
    // pushConfigInBackground's job (stepwise config.apply).
    const sizeBaseline = sizeGuardBaseline(onDiskContent, config);
    refused = onDiskContent.length > 0 && newContent.length < sizeBaseline * 0.5;
    if (refused) {
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      // Tokens redacted, 0600, newest few kept (see rejected-payload.ts).
      const rejectedPath = writeRejectedPayload(CONFIG_PATH, newContent, ts);
      console.error(
        `[openclaw-config] regenerate produced a suspiciously small config ` +
          `(${newContent.length} bytes, was ${onDiskContent.length}` +
          `${sizeBaseline !== onDiskContent.length ? `; ${sizeBaseline} after discounting deleted providers and agents` : ""}). ` +
          `Refusing the write to keep OpenClaw's existing state intact. ` +
          `Likely a DB-state-loading race; see #311. ` +
          `Rejected payload saved to ${rejectedPath}.`
      );
      // The refused payload is never written or pushed, but secrets.json still
      // is, below — the file OpenClaw keeps running, and restarts on, needs
      // it. The keys come from settings and provider rows, not from the
      // discovery that most often trips this guard (Ollama unreachable at boot
      // answers `[]`), and the secrets volume is a tmpfs: after a host reboot
      // it is empty, and skipping the write would leave OpenClaw nothing to
      // resolve `/providers/anthropic/apiKey` against — "required secrets are
      // unavailable". OpenClaw only starts once Pinchy is healthy, and while
      // it is down nothing regenerates on its own (no first connect, no
      // self-heal): only an admin's next change or Pinchy's next restart, and
      // with Ollama still down that is refused the same way. A key rotation
      // saved meanwhile reaches OpenClaw the same way.
      //
      // When the file still names a key the bundle lacks — a deletion or a
      // re-key not yet handed over — the key-less bridge below goes first,
      // exactly as for a payload that passes. It is built from the on-disk
      // file and the bundle; of the refused payload it takes only each kept
      // provider's address, never its models: it keeps every model of every
      // provider (an empty Ollama catalogue stays out of it) and only drops
      // key references and the addresses on file, so it stays far above half
      // the file this guard protects. A re-keyed provider then
      // takes its entry from the payload, as below: one provider's saved
      // state, whose models fall back to the snapshot stored with it, never
      // to `[]` (resolveCustomProviderModels). When a re-key is what this
      // guard refused — the new address serves far fewer models, a kept
      // provider's shrink — that entry keeps the file's models as well
      // (rekeyedBridge), so the write stays above OpenClaw's read-side check;
      // the shorter list itself is refused here on every regenerate, as any
      // kept provider's shrink is.
      //
      // Except for a payload with no provider at all: Pinchy refuses to delete
      // the last provider, so that is an empty provider read, and a bridge
      // built from it would strip every key from a working OpenClaw. Then
      // neither file is written — secrets.json would drop keys the file
      // still names. Unless secrets.json is gone (keepOnDiskConfigResolvable).
      const dropped = onDiskConfig ? unresolvedSecretRefs(onDiskConfig, secretsBundle) : [];
      if (onDiskConfig && dropped.length > 0 && !keepsAProvider(config)) {
        console.error(
          `[openclaw-config] secrets.json not written either: the payload has no provider, ` +
            `and it would drop ${dropped.join(", ")}, which openclaw.json still names.`
        );
        keepOnDiskConfigResolvable(onDiskConfig, secretsBundle);
        return;
      }
    } else {
      // Past this guard only because deleted providers or agents were
      // discounted, and still under half the file: OpenClaw will refuse it as a size drop. The
      // push must know before OpenClaw says so — its rate limit can keep the
      // refusal from ever arriving, and the file-write fallback must not run
      // for this payload (see MAX_SHRINK_STEPS in write.ts).
      // Compared the way OpenClaw compares — UTF-8 bytes, not `length` (UTF-16
      // units; a CJK model name is one unit and three bytes) — and with
      // headroom, because missing a refusal costs a file write past OpenClaw's
      // guard while expecting one that never comes costs nothing
      // (expectsSizeDropRefusal).
      expectsProviderShrink =
        sizeBaseline < onDiskContent.length && expectsSizeDropRefusal(onDiskContent, newContent);
    }

    // openclaw.json stops naming a key BEFORE secrets.json loses it. A deleted
    // provider's key is not in this bundle, and neither is a re-keyed
    // OpenAI-compatible provider's previous slot (`<slug>@<version>`), but
    // OpenClaw's file names them until the push delivers the change — minutes
    // for a large deletion, or never for an install that hit this before it
    // was fixed — and OpenClaw cannot restart on, or accept a targeted
    // writer's copy of, a file whose SecretRefs do not resolve. So the file
    // first becomes the key-less bridge: itself, with every such provider a
    // stub that keeps its models, which resolves against the old secrets.json
    // and the new one alike. A provider the target keeps — re-keyed, not
    // deleted — then takes the target's entry, once secrets.json holds its new
    // slot (see keyless-bridge.ts) — and so does one the file already holds
    // as a stub, from a bridge some earlier write left there with no re-keyed
    // entry after it (rekeyedProviders): which provider takes the target's
    // entry is read off the file, never off what this regenerate wrote.
    // Decided from the file and the bundle alone; Pinchy cannot read
    // secrets.json in production.
    //
    // A bridge under OpenClaw's read-side line — judged against a bound that
    // can be stale-high (last-good-bound.ts) — goes over config.apply instead
    // (writeFileOrApply), and openclaw.json still names the key, so
    // secrets.json keeps it until the regenerate that runs once the bridge has
    // landed. Unless secrets.json is gone (keepOnDiskConfigResolvable).
    bridge = onDiskConfig ? keylessBridge(onDiskConfig, secretsBundle, config) : null;
    if (bridge && onDiskConfig) {
      const dangling = unresolvedSecretRefs(bridge, secretsBundle);
      if (dangling.length > 0) {
        console.error(
          `[openclaw-config] openclaw.json names SecretRef(s) outside models.providers that the new secrets lack (${dangling.join(", ")}); ` +
            `Pinchy emits none there, so the key-less bridge cannot cover them.`
        );
      }
      if (!writeFileOrApply(bridge, deferredWrite)) {
        keepOnDiskConfigResolvable(onDiskConfig, secretsBundle);
        return;
      }
      console.log(
        `[openclaw-config] openclaw.json no longer names the removed key(s) ${unresolvedSecretRefs(onDiskConfig, secretsBundle).join(", ")} (key-less bridge written before secrets.json)`
      );
    }
    rekeyed = onDiskConfig
      ? rekeyedBridge(
          bridge ?? onDiskConfig,
          onDiskConfig,
          config,
          secretsBundle,
          readSideBaselineBytes(onDiskContent)
        )
      : null;
  }

  // Written even when the config is unchanged or refused (all but an empty
  // provider read, above) — tmpfs is wiped on container restart, and
  // secrets.json must be present for OpenClaw to resolve SecretRef pointers. A
  // removal is safe to write here: the bridge above already took every
  // reference to it out of openclaw.json.
  //
  // No `secrets.reload` when a bridge was written: OpenClaw re-resolves every
  // SecretRef when it hot-reloads the bridge, against this file. A reload
  // would instead re-resolve the config OpenClaw is still running, which names
  // the key this write removes — it fails, and tells the operator to restart.
  writeSecretsAndReload(secretsBundle, { reload: !bridge });
  // Under the read-side line, the re-keyed entry goes over config.apply too;
  // the file keeps the key-less stub, which resolves against this
  // secrets.json, and whichever regenerate runs next writes the entry again
  // should that push not land (rekeyedProviders).
  if (rekeyed) {
    if (!writeFileOrApply(rekeyed, deferredWrite)) return;
    console.log(
      "[openclaw-config] openclaw.json points re-keyed provider(s) at their new key slot (written after secrets.json)"
    );
  }
  if (refused) {
    // Nothing of this regenerate is pushed. When it took a key out of
    // secrets.json (it wrote a bridge), a push still in flight — a
    // regenerate's, or a targeted writer's copy of the pre-bridge file, parked
    // in a rate-limit wait — can name that key: OpenClaw refuses it on every
    // retry. A passing regenerate supersedes such a push with its own; a
    // refused one does it here, and the superseded change reaches OpenClaw
    // with the next regenerate that passes the guard. A refusal that removed
    // no key (Ollama unreachable, a half-answered discovery: the common case)
    // supersedes nothing, as before this guard learned to write secrets.json:
    // what is in flight (a Telegram disconnect, a permission revocation) must
    // still land. A push naming a key removed earlier is caught by its own
    // file fallback (namesRemovedKey in write.ts), and OpenClaw refuses it.
    if (bridge) nextConfigPushGeneration();
    return;
  }
  if (unchanged) {
    // Nothing to push — so no push settles a change owed to OpenClaw's next
    // connect, or cancels a stranded deletion's follow-up, the way one that
    // reaches its target does. Without this, a debt whose change arrived some
    // other way stayed owed — a deletion's push that gave up only after a
    // newer regenerate had landed the same change — and every later reconnect
    // regenerated until Pinchy restarted.
    //
    // This regenerate settles it itself: openclaw.json already holds its
    // target, and the file is what OpenClaw runs or will run. A running
    // OpenClaw wrote it (config.apply persists what it applies); a stopped one
    // starts on it. A push's file fallback is the exception — a running
    // OpenClaw may never reload it — which is why this branch is only reached
    // while no file-only delivery is pending (noteFileOnlyDelivery).
    // Pinchy writes nothing under OpenClaw's read-side line
    // (last-good-bound.ts), and should OpenClaw's startup restore `.bak` all
    // the same, that rewrites the file, so it still holds what OpenClaw runs.
    // A deletion in the file was applied by OpenClaw: Pinchy never file-writes
    // one (MAX_SHRINK_STEPS in write.ts).
    //
    // Only with no push in flight, for the reason a push settles only as the
    // newest one: a push in flight may still land other content (a targeted
    // writer's copy of an older file), and settles or records for itself.
    if (getPendingConfigPushCount() === 0) noteFullRegenerateDelivered(regenerateSeq);
    return;
  }

  // No per-agent auth-profiles.json any more. OpenClaw 2026.9 keeps auth
  // profiles in its SQLite store and treats that file as an unmigrated legacy
  // credential source: beside an empty store it fails every model call for the
  // agent with AuthProfileMigrationRequiredError ("run openclaw doctor --fix").
  // The provider key reaches each agent through the SecretRef on its
  // `models.providers.<p>.apiKey` entry above, which OpenClaw resolves when no
  // auth profile exists. start-openclaw.sh removes the files earlier Pinchy
  // versions wrote, before the gateway starts and reads them.

  // Push config to OpenClaw. When a WS client is available, config.apply
  // is used for immediate runtime propagation and persists the file itself
  // via OC's inner writeConfigFile. When no WS client (or config.apply
  // fails all retries), writeConfigAtomic writes the file so inotify
  // picks it up (~200 ms in CI, ~60 s on production volumes).
  // Fire-and-forget: the caller must not block on this — config.apply
  // can take 10–30 s when a gateway restart is needed, which broke
  // interactive save flows (Odoo "Save & Restart", UI waits for 200 OK).
  pushConfigInBackground(newContent, {
    fullRegenerate: true,
    regenerateSeq,
    expectsProviderShrink,
    handsOverProvider,
    resumeStrandedShrink,
  });
}

/**
 * Write `config` as openclaw.json — or, when writeConfigAtomic refuses it under
 * OpenClaw's read-side line (last-good-bound.ts), send it over config.apply
 * with `push` instead, and return false. The caller then writes nothing more:
 * what would have followed the file follows in the regenerate
 * `push.onChangeApplied` runs once it has landed.
 *
 * Every write of openclaw.json in this file goes through here (pinned by
 * last-good-bound.test.ts). The bound only ever errs high, and it goes stale
 * whenever OpenClaw promotes a file Pinchy wrote with no config.apply landing
 * since — a push's file fallback it started on. A refusal that escaped the
 * regenerate aborted it before any push, the same way on every later one, and
 * no config change reached OpenClaw again. A landed config.apply clears the
 * bound (OpenClaw is running, and promotes its own write), so the regenerate
 * that follows it writes the file. With OpenClaw unreachable, the push owes
 * the change to its next connect, like any file write it gives up on.
 */
function writeFileOrApply(config: Record<string, unknown>, push: PushConfigOptions): boolean {
  const content = JSON.stringify(config, null, 2).trimEnd() + "\n";
  try {
    writeConfigAtomic(content);
    return true;
  } catch (err) {
    if (!(err instanceof UnderReadSideLineError)) throw err;
    console.error(
      `[openclaw-config] NOT writing openclaw.json: ${String(err.nextBytes)} bytes is under half of ` +
        `${String(err.baselineBytes)}, the largest file OpenClaw may still hold as last-known-good. ` +
        `Sending it over config.apply instead; the regenerate carries on once it has landed.`
    );
    pushConfigInBackground(content, push);
    return false;
  }
}

/**
 * For a regenerate that writes no secrets.json because openclaw.json still
 * names a key `bundle` lacks — a bridge waiting for config.apply, or an empty
 * provider read the #311 guard refused. Then secrets.json is normally the one
 * written while the file named that key, and still holds it. When it is gone,
 * write one the file resolves against in full: `bundle`, plus an inert
 * placeholder for each missing key (withRemovedKeyPlaceholders).
 *
 * A host reboot empties the secrets tmpfs, and OpenClaw starts only once
 * Pinchy is healthy, so the boot regenerate runs with no OpenClaw — and
 * OpenClaw starts only on a file whose every SecretRef resolves, the kept
 * providers' included. Without a secrets.json it never came up, so nothing
 * that waits for its connect — the bridge over config.apply, the regenerate
 * that reads the providers again — ever ran. The placeholder is not a
 * recovered key: Pinchy has none, the database dropped it. It leaves with the
 * next regenerate that writes secrets.json: the one that follows the bridge
 * once OpenClaw has taken it, or the first connect's.
 *
 * No `secrets.reload`: OpenClaw is not running on this file yet.
 */
function keepOnDiskConfigResolvable(
  onDiskConfig: Record<string, unknown>,
  bundle: SecretsBundle
): void {
  if (secretsFileExists()) return;
  console.warn(
    `[openclaw-config] secrets.json is missing (host reboot?) while openclaw.json still names ` +
      `${unresolvedSecretRefs(onDiskConfig, bundle).join(", ")}: writing it with an inert placeholder ` +
      `for those, so OpenClaw can start and take the change over config.apply`
  );
  writeSecretsAndReload(withRemovedKeyPlaceholders(onDiskConfig, bundle), { reload: false });
}

/**
 * Write secrets.json, and ask the running OpenClaw to re-read it when a value
 * it already resolved was added or rotated in place.
 *
 * A secrets-only change is invisible to EVERY config guard: `openclaw.json`
 * carries a SecretRef, not the value, so a rotated provider key leaves the
 * emitted config byte-identical, the equivalence check says "unchanged", and
 * the running OpenClaw keeps serving the credential it resolved at process
 * start — 401 on every agent until someone restarts the container (#943).
 * `secrets.reload` is the RPC that closes that gap, and it is fired BEFORE the
 * unchanged return for exactly that reason. It costs no `config.apply`
 * rate-limit slot, so the no-op guard keeps doing the job it exists for.
 *
 * The flag is "a value was added or rotated", NOT "the file changed", and an
 * OpenAI-compatible provider's versioned slot never sets it: a re-key changes
 * the SecretRef in openclaw.json and travels with that config. See
 * writeSecretsFile.
 */
function writeSecretsAndReload(bundle: SecretsBundle, { reload = true } = {}): void {
  const runtimeIsStale = writeSecretsFile(bundle);
  // What the push's file fallback judges a payload's SecretRefs against.
  recordWrittenSecrets(bundle);
  if (runtimeIsStale && reload) reloadSecretsInBackground();
}
