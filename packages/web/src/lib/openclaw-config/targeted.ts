import { readFileSync, existsSync } from "fs";
import {
  CONFIG_PATH,
  MEMORY_EMBEDDING_MODEL_PATH,
  OPENCLAW_CONTROL_UI_ALLOWED_ORIGINS,
  OPENCLAW_GATEWAY_BIND,
  OPENCLAW_GATEWAY_MODE,
  OPENCLAW_CHAT_RETENTION,
  OPENCLAW_MEDIA_TTL_HOURS,
  REQUIRED_BUNDLED_PLUGINS,
} from "./paths";
import { writeConfigAtomic, readExistingConfig, pushConfigInBackground } from "./write";
import { migrateRetiredOpenClawKeys } from "./retired-keys";
import { restartState } from "@/server/restart-state";
import { getOrCreateGatewayToken } from "@/lib/gateway-token-source";

/**
 * Remove stale Pinchy plugins from the allow list that have no matching entry.
 * OpenClaw validates config schemas for allowed plugins — if a plugin is in
 * `allow` but has no `entries` config, OpenClaw rejects the config and refuses
 * to start. This can happen when an older config volume is reused with a fresh
 * DB (e.g. after deleting pgdata). Runs before setup is complete (no DB needed).
 */
export function sanitizeOpenClawConfig(): boolean {
  if (!existsSync(CONFIG_PATH)) return false;

  const raw = readFileSync(CONFIG_PATH, "utf-8");
  const config = JSON.parse(raw);
  const plugins = config.plugins as Record<string, unknown> | undefined;
  if (!plugins) return false;

  const allow = plugins.allow as string[] | undefined;
  const entries = (plugins.entries ?? {}) as Record<string, unknown>;
  if (!allow) return false;

  const cleaned = allow.filter((p) => !p.startsWith("pinchy-") || p in entries);

  if (cleaned.length === allow.length) return false;

  plugins.allow = cleaned;
  writeConfigAtomic(JSON.stringify(config, null, 2).trimEnd() + "\n");
  return true;
}

/**
 * Result of a targeted Telegram channel update. "agent-not-in-config" means
 * the on-disk roster (`agents.entries`) does not (yet) contain the agent the
 * new binding would reference — the caller must run `regenerateOpenClawConfig()`
 * instead, which emits the roster, the account, and the binding from the DB in
 * one consistent write.
 */
export type UpdateTelegramChannelConfigResult = "applied" | "agent-not-in-config";

/**
 * Update a single Telegram account in the config (add or remove).
 *
 * Uses OpenClaw's multi-account format: channels.telegram.accounts.<accountId>.
 * Preserves all other accounts, bindings, and OpenClaw-enriched fields.
 *
 * Pass `account: null` to remove an account. When the last account is removed,
 * the entire telegram channel config is removed.
 *
 * Used by bot connect/disconnect to avoid full config regeneration, which
 * overwrites OpenClaw-enriched fields (agents.defaults.*) and triggers
 * hot-reloads that break Telegram polling (openclaw#47458).
 */
export function updateTelegramChannelConfig(
  accountId: string | null,
  account: { botToken: string } | null
): UpdateTelegramChannelConfigResult {
  const existing = readExistingConfig();

  // Safety: refuse to write a config that would clobber the gateway block.
  // If readExistingConfig returned an empty/partial object (EACCES race or
  // corrupted file), modifying channels/bindings on top of it and writing
  // back would produce a config without gateway.mode — OpenClaw refuses
  // to start with "Gateway start blocked: existing config is missing
  // gateway.mode" and falls into a restart loop. Throwing here lets the
  // calling API route return 503 to the user instead of silently dropping
  // the channel update.
  const existingGateway = existing.gateway as Record<string, unknown> | undefined;
  if (!existingGateway?.mode) {
    throw new Error(
      "[openclaw-config] updateTelegramChannelConfig: existing config has no gateway.mode " +
        "(likely EACCES race on /openclaw-config/openclaw.json). Retry the request."
    );
  }

  if (accountId && account) {
    // OpenClaw cross-validates the whole config: every bindings[].agentId
    // must exist in the roster (`agents.entries` since 2026.9; skipped only
    // while the roster is empty). The on-disk roster can predate a
    // just-created agent because the create-regen is fire-and-forget, and a
    // binding patched on top of that stale roster produces a config OpenClaw
    // rejects on BOTH transports — the config.apply RPC (INVALID_REQUEST)
    // and the file-watcher reload ("config reload skipped (invalid
    // config)") — silently stranding the new account with no polling.
    // Signal the caller to run the full regeneration instead.
    const roster = (existing.agents as { entries?: Record<string, unknown> } | undefined)?.entries;
    if (roster && Object.keys(roster).length > 0 && !(accountId in roster)) {
      return "agent-not-in-config";
    }

    const existingTelegram =
      ((existing.channels as Record<string, unknown>)?.telegram as Record<string, unknown>) || {};
    const existingAccounts = (existingTelegram.accounts as Record<string, unknown>) || {};

    existingAccounts[accountId] = { botToken: account.botToken };

    existing.channels = {
      ...((existing.channels as Record<string, unknown>) || {}),
      telegram: {
        ...existingTelegram,
        // Write `enabled: true` explicitly so the targeted write matches
        // what `build.ts:regenerateOpenClawConfig` produces. Without it,
        // connectBot emits `{dmPolicy, accounts}` while the next
        // regenerate emits `{enabled: true, dmPolicy, accounts}` — a
        // `channels.telegram` diff: a gateway restart before the Telegram
        // plugin loads (the cascade #193 / agent-create-no-restart asserts
        // against), a bounce of every bot after it.
        enabled: true,
        dmPolicy: "pairing",
        accounts: existingAccounts,
      },
    };

    // Update bindings: add this account's binding, preserve others
    const existingBindings =
      (existing.bindings as Array<{ agentId: string; match: Record<string, string> }>) || [];
    const otherBindings = existingBindings.filter((b) => b.match?.accountId !== accountId);
    existing.bindings = [
      ...otherBindings,
      { agentId: accountId, match: { channel: "telegram", accountId } },
    ];
  } else if (accountId && !account) {
    const existingTelegram =
      ((existing.channels as Record<string, unknown>)?.telegram as Record<string, unknown>) || {};
    const existingAccounts = (existingTelegram.accounts as Record<string, unknown>) || {};

    delete existingAccounts[accountId];

    if (Object.keys(existingAccounts).length === 0) {
      // Last account removed — remove entire telegram config
      const channels = (existing.channels as Record<string, unknown>) || {};
      delete channels.telegram;
      existing.channels = Object.keys(channels).length > 0 ? channels : undefined;
      existing.bindings = undefined;
    } else {
      existing.channels = {
        ...((existing.channels as Record<string, unknown>) || {}),
        telegram: { ...existingTelegram, accounts: existingAccounts },
      };
      // Remove this account's binding
      const existingBindings =
        (existing.bindings as Array<{ agentId: string; match: Record<string, string> }>) || [];
      existing.bindings = existingBindings.filter((b) => b.match?.accountId !== accountId);
    }
  } else {
    // No accountId — remove ALL telegram config (used by remove-all)
    const channels = (existing.channels as Record<string, unknown>) || {};
    delete channels.telegram;
    existing.channels = Object.keys(channels).length > 0 ? channels : undefined;
    existing.bindings = undefined;
  }

  // #508: identityLinks is no longer Pinchy-owned. Purge any stale value left by
  // a pre-per-task version unconditionally — this targeted writer spreads the
  // on-disk `session` block independently of build.ts, so without the strip a
  // bot connect/disconnect on a prod/demo install that still carries a baked-in
  // identityLinks would preserve it forever, keeping OpenClaw's unification of
  // Telegram and the web session alive. We purge ONLY identityLinks; every other
  // (OC-enriched) session key is preserved.
  const session = { ...((existing.session as Record<string, unknown>) || {}) };
  delete session.identityLinks;
  existing.session = {
    ...session,
    dmScope: "per-peer",
  };

  const newContent = JSON.stringify(existing, null, 2).trimEnd() + "\n";
  try {
    const current = readFileSync(CONFIG_PATH, "utf-8");
    if (current === newContent) return "applied";
  } catch {
    // File doesn't exist
  }

  // Issue #476 Gap 1: route through pushConfigInBackground (the same
  // WS config.apply path regenerateOpenClawConfig uses) instead of an
  // unconditional writeConfigAtomic. Previously this ALWAYS wrote the file
  // directly and relied entirely on OpenClaw's inotify watcher to notice the
  // change — even when a live WS client was connected. That left an
  // unbounded latency gap between "Pinchy removed/rotated a Telegram
  // account" and "OpenClaw actually stops polling that token", during which
  // a disconnected bot's channel worker kept hitting Telegram's getUpdates —
  // the root cause of the cross-instance getUpdates 409 flap #476 was filed
  // for. When a WS client is available, pushConfigInBackground delivers the
  // diff via the synchronous config.apply RPC, so OpenClaw reloads (or, for
  // a channels diff, restarts) immediately rather than waiting for a
  // filesystem-watch tick. When no client is available (cold start, WS
  // down), pushConfigInBackground's own no-client branch falls straight
  // back to a SYNCHRONOUS writeConfigAtomic — identical to this function's
  // previous unconditional behavior — so there is no regression for
  // installs where OpenClaw isn't reachable over the gateway WS yet.
  //
  // This does NOT reintroduce the restart cascade agent-create-no-restart.spec.ts
  // and telegram-flow.spec.ts guard against: a structural `channels.telegram`
  // diff restarts the gateway (before the Telegram plugin loads) or every bot
  // (after) regardless of transport (file+inotify or WS config.apply) —
  // routing through config.apply changes WHEN OC learns about the diff, not
  // WHETHER it restarts for it. See write.ts's pushConfigInBackground for the
  // no-op/rate-limit/stale-hash handling this delegates to.
  //
  // channels.telegram and bindings sit in OC's restart-trigger set, so a real
  // mutation here causes a Gateway restart (via config.apply, or inotify in the
  // no-client fallback). Mark restart-state so /api/health/openclaw returns
  // "restarting" and the client overlay stays up until OC's Telegram polling is
  // back (server.ts calls notifyReady() on Gateway reconnect, closing the loop).
  //
  // notifyRestart is driven by `onChangeApplied` — it fires ONLY when the push
  // actually applies/writes a change, never on a semantic no-op. The plain
  // file-content dedup above cannot cover the WS path: config.apply persists an
  // OC-enriched file that never byte-matches `newContent`, so a repeated
  // identical connect/disconnect would slip past the dedup and, if we notified
  // unconditionally here, strand the UI overlay for a restart that never happens
  // (until RestartProvider's 30 s client-side "taking longer than expected"
  // timeout). Delegating to the push's own no-op guard (supplemented payload ≡
  // OC runtime) keeps the overlay honest. (#476 Gap 1)
  pushConfigInBackground(newContent, {
    onChangeApplied: () => restartState.notifyRestart(),
  });
  return "applied";
}

/**
 * Land `gateway.auth.token` in `openclaw.json` if it's not already set, so
 * the OpenClaw container can start on a fresh install (pre-setup-wizard).
 *
 * OC 2026.5.12+ strictly refuses to bind on a non-loopback interface without
 * an auth token — the log line is "Refusing to bind gateway to lan without
 * auth". Earlier OC versions self-bootstrapped a random token at first start
 * when `gateway.auth.token` was missing; with the new strict check, the OC
 * container fails health-check and the whole compose stack stays stuck at
 * "Wait for services" on a fresh install.
 *
 * This function runs unconditionally in bootInits() — before the
 * `OpenClaw container may now start` signal — so the file always carries a
 * valid token by the time OC reads it. `getOrCreateGatewayToken()` persists
 * the token in the settings DB so a subsequent regenerateOpenClawConfig()
 * after the wizard finishes uses the same value (no reconnect storm).
 *
 * Idempotent: if `gateway.auth.token` is already a non-empty string, this
 * is a no-op and returns false.
 */
export async function seedGatewayTokenIfMissing(): Promise<boolean> {
  let existing: Record<string, unknown>;
  try {
    existing = readExistingConfig();
  } catch (err) {
    // EACCES means the file exists but is unreadable right now (race with
    // OC's 0600 rewrite and the permission watcher handing it back to Pinchy). Refuse to seed in that case — writing
    // `{gateway: {auth: {...}}}` on top of an empty `existing` would clobber
    // every OC-enriched field the file currently carries (agents, plugins,
    // models, secrets blocks) and undo the post-setup-wizard regenerate.
    // Bail out; the next bootInits run (or the regenerate cascade once
    // chmod catches up) will land the token. Same defence pattern as
    // regenerateOpenClawConfig (#314).
    if ((err as NodeJS.ErrnoException)?.code === "EACCES") {
      console.error(
        "[openclaw-config] seedGatewayTokenIfMissing skipped: openclaw.json " +
          "is currently EACCES (likely OC's 0600 restart-write race). The " +
          "next regenerate (or boot-inits) will heal once the file is " +
          "readable again. Skipping rather than clobbering existing state."
      );
      return false;
    }
    // readExistingConfig returns {} for ENOENT and unparseable files and only
    // throws on a persistent EACCES, so this is a defensive fallback.
    existing = {};
  }

  const gateway = (existing.gateway as Record<string, unknown>) || {};
  const auth = (gateway.auth as Record<string, unknown>) || {};
  const existingToken = typeof auth.token === "string" ? auth.token : "";
  if (existingToken.length > 0) return false;

  const token = await getOrCreateGatewayToken();

  // Set `mode: "token"` together with the token. Without it, the eventual
  // post-wizard regenerateOpenClawConfig() (which always writes
  // `auth: { mode: "token", token }`) produces a diff at gateway.auth.mode,
  // and OC's reload classifier flags that as restart-class:
  //   [reload] config change requires gateway restart (gateway.auth.mode)
  // The restart then loads only `activation.onStartup: true` plugins (e.g.
  // pinchy-audit), and lazy plugins (pinchy-context, pinchy-docs, pinchy-files)
  // disappear from the running runtime. Setting mode here keeps the seeded
  // shape byte-equal to what the wizard would produce, so the post-wizard
  // write is a no-op restart-class-wise and the lazy plugins stay loaded.
  const updated: Record<string, unknown> = {
    ...existing,
    gateway: {
      ...gateway,
      auth: { ...auth, mode: "token", token },
    },
  };

  writeConfigAtomic(JSON.stringify(updated, null, 2).trimEnd() + "\n");
  return true;
}

/**
 * Ensure Pinchy's restart-class overrides are present in openclaw.json BEFORE
 * OpenClaw starts. Writes ONLY the fields that, when missing-then-added later
 * via WS config.apply, OpenClaw's reload planner classifies as restart-class —
 * `gateway` / `discovery` (explicit `kind:"restart"` rules), `update` /
 * `memory` (no rule at all, which defaults to restart) and the `canvas`
 * plugin's host — and trigger
 * a SIGUSR1 → in-process restart that crashes with
 * `ConfigMutationConflictError: config changed since last load` (OC 5.3
 * stale-snapshot bug in `prepareGatewayStartupConfig → ensureGatewayStartupAuth →
 * replaceConfigFile`). The cascade is the failure mode behind the Telegram
 * E2E `agent-create-no-restart.spec.ts` "OpenClaw never quiet for 30000ms"
 * flake on this branch.
 *
 * Why a targeted write rather than running full `regenerateOpenClawConfig()`
 * unconditionally in bootInits: the full regenerate broke the integration
 * test's basic chat (`Pinchy agent responds via OpenClaw`) — the agent failed
 * with `404 status code (no body)` from fake-ollama on `ollama/llama3.2`,
 * apparently because the bootInits-time regenerate's models/agents block
 * (built from an empty DB) interfered with later setup-wizard regenerate +
 * OC's model registry refresh on hot-reload. Restricting the bootInits write
 * to ONLY the gateway/discovery/canvas/update/attachments/memory/session.maintenance
 * fields avoids that interaction while still aligning OC's compare baseline.
 *
 * `attachments` is seeded too, although it hot-reloads as of OpenClaw 2026.9
 * (as `media` it had no rule); trimming the seed to what is still
 * restart-class is tracked in #1441.
 *
 * This function is idempotent: if the file already has all the overrides
 * with their expected values, no write happens. The skip path covers a volume
 * populated from the OpenClaw image's baked-in `config/openclaw.json`, which
 * already carries these fields. A production-image fresh install usually never
 * gets that file (pinchy mounts the shared volume first); it starts from
 * entrypoint.sh's minimal `{gateway:{mode,bind}}` seed, and this function
 * supplies the rest of its baseline.
 *
 * It first moves the keys OpenClaw 2026.8/9 retired (`migrateRetiredOpenClawKeys`):
 * on an install upgraded from an earlier Pinchy, OpenClaw refuses to start on
 * the file as it is, and this boot seed is the last write before it starts.
 */
export function seedRestartClassOverridesIfMissing(): boolean {
  let existing: Record<string, unknown>;
  try {
    existing = readExistingConfig();
  } catch (err) {
    // EACCES means the file exists but is unreadable right now (OpenClaw's
    // 0600 restart-write window). Seeding onto `{}` would replace every field
    // the file carries — agents, models, plugins, secrets, the gateway token —
    // with these overrides. Skip; the next boot (or regenerate) heals it. Same
    // defence as seedGatewayTokenIfMissing.
    if ((err as NodeJS.ErrnoException)?.code === "EACCES") {
      console.error(
        "[openclaw-config] seedRestartClassOverridesIfMissing skipped: openclaw.json " +
          "is currently EACCES (likely OC's 0600 restart-write race). Skipping rather " +
          "than clobbering existing state."
      );
      return false;
    }
    // readExistingConfig returns {} for ENOENT and unparseable files and only
    // throws on a persistent EACCES, so this is a defensive fallback.
    existing = {};
  }

  const migrated = migrateRetiredOpenClawKeys(existing);
  const needsMigration = migrated !== existing;
  existing = migrated;

  const gateway = (existing.gateway as Record<string, unknown>) || {};
  const controlUi = (gateway.controlUi as Record<string, unknown>) || {};
  const terminal = (gateway.terminal as Record<string, unknown>) || {};
  const cliAgents = (gateway.cliAgents as Record<string, unknown>) || {};
  const discovery = (existing.discovery as Record<string, unknown>) || {};
  const mdns = (discovery.mdns as Record<string, unknown>) || {};
  const update = (existing.update as Record<string, unknown>) || {};
  const plugins = (existing.plugins as Record<string, unknown>) || {};
  const pluginEntries = (plugins.entries as Record<string, unknown>) || {};
  const canvas = (pluginEntries.canvas as Record<string, unknown>) || {};
  const canvasConfig = (canvas.config as Record<string, unknown>) || {};
  const canvasHost = (canvasConfig.host as Record<string, unknown>) || {};
  const workshop = (pluginEntries["skill-workshop"] as Record<string, unknown>) || {};
  const workshopConfig = (workshop.config as Record<string, unknown>) || {};
  const autonomous = (workshopConfig.autonomous as Record<string, unknown>) || {};
  const meta = (existing.meta as Record<string, unknown>) || {};
  const migrations = (meta.migrations as Record<string, unknown>) || {};
  const attachments = (existing.attachments as Record<string, unknown>) || {};
  const memory = (existing.memory as Record<string, unknown>) || {};
  const memorySearch = (memory.search as Record<string, unknown>) || {};
  const memorySearchLocal = (memorySearch.local as Record<string, unknown>) || {};
  const session = (existing.session as Record<string, unknown>) || {};
  const maintenance = (session.maintenance as Record<string, unknown>) || {};

  // The production image's entrypoint.sh already writes mode/bind into an empty
  // volume. The dev image and a host-run Pinchy do not, and OpenClaw refuses to
  // start on a config without gateway.mode; the regenerate adding mode/bind
  // later would also be a restart-class `gateway` diff.
  const needsGatewayMode =
    gateway.mode !== OPENCLAW_GATEWAY_MODE || gateway.bind !== OPENCLAW_GATEWAY_BIND;
  const needsControlUi = controlUi.enabled !== false;
  // OpenClaw seeds controlUi.allowedOrigins in memory only (never persisted),
  // so an on-disk config that lacks it makes every later regenerate drop the
  // field and trigger a restart-class diff. Seed it up front. See
  // OPENCLAW_CONTROL_UI_ALLOWED_ORIGINS in paths.ts for the full rationale.
  const needsAllowedOrigins = !Array.isArray(controlUi.allowedOrigins);
  // Workspace terminals (OpenClaw 2026.7.1+, gateway.terminal.enabled). OC's own
  // default is false, but it *materializes* gateway.terminal={enabled:false} in
  // its parsed compare config even when the file omits it. So an on-disk config
  // that omits terminal makes the next regenerate a missing-then-added diff on
  // the restart-class `gateway` path → SIGUSR1 restart cascade. Pin it off up
  // front (also the explicit governance posture — see gateway.ts).
  const needsTerminalOff = terminal.enabled !== false;
  // OpenClaw's default is on; the regenerate writing it off would be one more
  // restart-class `gateway` diff.
  const needsCliAgentsOff = cliAgents.enabled !== false;
  const needsMdnsOff = mdns.mode !== "off";
  const needsUpdateCheck = update.checkOnStart !== false;
  const needsCanvasHostOff = canvasHost.enabled !== false;
  // Skill Workshop's self-learning is on by default, and OpenClaw reads the entry
  // that switches it off only on a file marked as migrated (2026.11.10+).
  const needsWorkshopOff = autonomous.mode !== "off" || migrations.skillWorkshopPlugin !== true;
  // OpenClaw has no reload rule for `attachments` (root `media` until 2026.7),
  // so it falls back to a gateway restart — and the in-process restart aborts
  // any run in flight ("Agent run belongs to a stale gateway lifecycle").
  // build.ts always writes ttlHours; without it on disk first, the setup
  // wizard's regenerate restarts the gateway right when a new user sends their
  // first message.
  const needsAttachmentsTtl = attachments.ttlHours !== OPENCLAW_MEDIA_TTL_HOURS;
  // `memory.search` is restart-class in OpenClaw 2026.9 (as
  // `agents.defaults.memorySearch` it reloaded hot). build.ts always pins the
  // bundled local embedding model; on disk first, the regenerate is a no-op.
  const needsLocalMemorySearch =
    memorySearch.provider !== "local" ||
    memorySearchLocal.modelPath !== MEMORY_EMBEDDING_MODEL_PATH;
  // Pinchy installs its plugins globally (~/.openclaw/extensions), and OpenClaw
  // 2026.9 enables a global plugin when there is no allow-list, then validates
  // its config. Before the setup wizard that config is `{}`, every pinchy-*
  // plugin fails its required fields, and the gateway refuses to start. It
  // checks as soon as the file has a `plugins` block — which this seed writes
  // (`plugins.entries.canvas`). The regenerate extends the list with each
  // plugin it writes a config for; a list already on disk is left to it.
  const needsPluginsAllow = !Array.isArray(plugins.allow);
  // Not restart-class, but time-critical: OpenClaw runs its session maintenance
  // on its own writes, so on an upgrade it can drop or archive every chat that
  // idled 30 days before the first regenerate. The seed is the earliest write.
  const needsChatRetention = maintenance.preserveRecent !== OPENCLAW_CHAT_RETENTION;

  if (
    !needsMigration &&
    !needsGatewayMode &&
    !needsControlUi &&
    !needsAllowedOrigins &&
    !needsTerminalOff &&
    !needsCliAgentsOff &&
    !needsMdnsOff &&
    !needsUpdateCheck &&
    !needsCanvasHostOff &&
    !needsWorkshopOff &&
    !needsAttachmentsTtl &&
    !needsLocalMemorySearch &&
    !needsPluginsAllow &&
    !needsChatRetention
  ) {
    return false;
  }

  const updated: Record<string, unknown> = {
    ...existing,
    meta: { ...meta, migrations: { ...migrations, skillWorkshopPlugin: true } },
    gateway: {
      ...gateway,
      mode: OPENCLAW_GATEWAY_MODE,
      bind: OPENCLAW_GATEWAY_BIND,
      controlUi: {
        ...controlUi,
        enabled: false,
        allowedOrigins: Array.isArray(controlUi.allowedOrigins)
          ? controlUi.allowedOrigins
          : OPENCLAW_CONTROL_UI_ALLOWED_ORIGINS,
      },
      terminal: { ...terminal, enabled: false },
      cliAgents: { ...cliAgents, enabled: false },
    },
    discovery: { ...discovery, mdns: { ...mdns, mode: "off" } },
    update: { ...update, checkOnStart: false },
    plugins: {
      ...plugins,
      allow: Array.isArray(plugins.allow) ? plugins.allow : [...REQUIRED_BUNDLED_PLUGINS],
      entries: {
        ...pluginEntries,
        canvas: { ...canvas, config: { ...canvasConfig, host: { ...canvasHost, enabled: false } } },
        "skill-workshop": {
          ...workshop,
          config: { ...workshopConfig, autonomous: { ...autonomous, mode: "off" } },
        },
      },
    },
    attachments: { ...attachments, ttlHours: OPENCLAW_MEDIA_TTL_HOURS },
    session: {
      ...session,
      maintenance: { ...maintenance, preserveRecent: OPENCLAW_CHAT_RETENTION },
    },
    memory: {
      ...memory,
      search: {
        ...memorySearch,
        provider: "local",
        local: { ...memorySearchLocal, modelPath: MEMORY_EMBEDDING_MODEL_PATH },
      },
    },
  };

  writeConfigAtomic(JSON.stringify(updated, null, 2).trimEnd() + "\n");
  return true;
}
