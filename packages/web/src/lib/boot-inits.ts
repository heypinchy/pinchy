import { migrateSessionKeys } from "@/lib/session-migration";
import { loadDomainCache } from "@/lib/domain";
import { migrateToSecretRef } from "@/lib/openclaw-migration";
import { migrateGatewayTokenToDb } from "@/lib/migrate-gateway-token";
import {
  sanitizeOpenClawConfig,
  seedRestartClassOverridesIfMissing,
  seedGatewayTokenIfMissing,
  regenerateOpenClawConfig,
} from "@/lib/openclaw-config";
import { isSetupComplete } from "@/lib/setup";
import { migrateExistingSmithers } from "@/lib/migrate-onboarding";
import { migrateSmithersSoul } from "@/lib/migrate-smithers-soul";
import { markOpenClawConfigReady } from "@/lib/openclaw-config-ready";
import { seedBuiltinModels } from "@/lib/model-capabilities/seed";
import { loadModelCapabilityCache } from "@/lib/model-capabilities/cache";
import { checkSecretsVolumeWritable } from "@/lib/openclaw-secrets";
import { recordConfigRegenSuccess, recordConfigRegenFailure } from "@/lib/openclaw-config-health";
import { reportUnknownOriginUsers } from "@/lib/user-provenance";
import { stripUngrantablePaths } from "@/lib/strip-ungrantable-paths";
import { emptyLegacyInstructions } from "@/lib/empty-legacy-instructions";

/**
 * Runs all one-time boot initializations in the correct order and performs
 * exactly one call to regenerateOpenClawConfig() at the end.
 *
 * Returns true if config was regenerated (setup complete), false otherwise.
 */
export async function bootInits(): Promise<boolean> {
  const openclawDataPath = process.env.OPENCLAW_DATA_PATH || "/openclaw-config";
  const configPath = process.env.OPENCLAW_CONFIG_PATH || "/openclaw-config/openclaw.json";

  try {
    migrateSessionKeys(openclawDataPath);
  } catch {
    // Non-critical — old sessions start fresh
  }

  try {
    await loadDomainCache();
  } catch (err) {
    console.error(
      "[pinchy] Failed to load domain cache:",
      err instanceof Error ? err.message : err
    );
  }

  try {
    migrateToSecretRef(configPath);
  } catch (err) {
    console.error(
      "[pinchy] Failed to run secret-ref migration:",
      err instanceof Error ? err.message : err
    );
  }

  try {
    await migrateGatewayTokenToDb();
  } catch (err) {
    console.error(
      "[pinchy] Failed to migrate gateway token to DB:",
      err instanceof Error ? err.message : err
    );
  }

  try {
    if (sanitizeOpenClawConfig()) {
      console.log("[pinchy] Sanitized OpenClaw config (removed stale plugin allow entries)");
    }
  } catch (err) {
    console.error(
      "[pinchy] Failed to sanitize OpenClaw config:",
      err instanceof Error ? err.message : err
    );
  }

  // Pre-seed Pinchy's restart-class overrides into openclaw.json BEFORE OC
  // starts. Without this seed, the very first WS-driven config.apply (e.g.
  // from POST /api/setup) produces a diff at `gateway.mode`/`bind`,
  // `gateway.controlUi.enabled`, `update`, `discovery`, the canvas plugin's
  // host, `attachments`, `memory` (all restart-class in OC's reload planner —
  // explicit rules or the no-rule default). It also moves the keys OpenClaw
  // 2026.8/9 retired out of a file an earlier Pinchy wrote: OpenClaw refuses to
  // start on them, and it starts before any regenerate can run. The reload
  // subsystem fires SIGUSR1 → in-process restart, which
  // aborts any run in flight and can hit OC's stale-snapshot bug in
  // `ensureGatewayStartupAuth → replaceConfigFile` (`ConfigMutationConflictError:
  // config changed since last load`). Telegram E2E
  // `agent-create-no-restart.spec.ts` reproduced that as "OpenClaw never quiet
  // for 30000ms within 240000ms".
  // Idempotent: a file that already carries the overrides (e.g. a volume
  // populated from the OpenClaw image's baked-in config/openclaw.json) is left
  // alone. Targeted to ONLY the restart-class fields: a full bootInits
  // regenerate broke the integration test's basic chat by producing a stale
  // agents/models block that interfered with OC's model registry on a later
  // hot-reload.
  try {
    if (seedRestartClassOverridesIfMissing()) {
      console.log(
        "[pinchy] Seeded restart-class overrides into openclaw.json (cascade-prevention baseline)"
      );
    }
  } catch (err) {
    console.error(
      "[pinchy] Failed to seed restart-class overrides:",
      err instanceof Error ? err.message : err
    );
  }

  // Seed gateway.auth.token before OC starts. OC 2026.5.12+ refuses to bind
  // on a non-loopback interface without an auth token ("Refusing to bind
  // gateway to lan without auth"). Earlier OC versions self-bootstrapped a
  // random token at first start; the strict check made the OC container
  // fail health-check on fresh installs because regenerateOpenClawConfig()
  // is gated behind isSetupComplete() and the wizard hasn't run yet.
  // Idempotent: no-op if the token is already present (post-wizard, or set
  // by a previous boot).
  try {
    if (await seedGatewayTokenIfMissing()) {
      console.log("[pinchy] Seeded gateway.auth.token into openclaw.json (pre-wizard bootstrap)");
    }
  } catch (err) {
    // The seed needs the DB (`getOrCreateGatewayToken` reads/writes a settings
    // row). If it fails here on a fresh install, openclaw.json carries no
    // `gateway.auth.token` and OC 2026.5.12+ will sit in its "Refusing to bind
    // gateway to lan without auth" restart loop until either the DB recovers
    // and a later `regenerateOpenClawConfig` writes the token, or the wizard
    // is run. Don't gate `markOpenClawConfigReady()` on this — Pinchy itself
    // must come up so the operator can fix the underlying DB issue. But make
    // the consequence loud so the operator isn't left wondering why OC's
    // healthcheck stays red.
    console.error(
      "[pinchy] FATAL: gateway token seed failed — OpenClaw will refuse to bind " +
        "until the token is written. Underlying error:",
      err instanceof Error ? err.message : err
    );
  }

  try {
    await seedBuiltinModels();
    await loadModelCapabilityCache();
  } catch (err) {
    console.error(
      "[pinchy] Failed to seed built-in models:",
      err instanceof Error ? err.message : err
    );
  }

  // Preflight the secrets volume BEFORE regenerateOpenClawConfig() reaches its
  // writeSecretsFile() step. On an instance upgraded image-only (docker compose
  // pull, keeping a pre-existing docker-compose.yml), the `openclaw-secrets`
  // volume is absent and every regenerate throws EACCES mid-flight — freezing
  // openclaw.json so new providers/agents/models never reach OpenClaw (#878).
  // The generic "Failed to regenerate" catch below would only log a bare
  // EACCES; surface the actionable cause loudly and early instead.
  const secretsCheck = checkSecretsVolumeWritable();
  if (!secretsCheck.ok) {
    console.error(
      "[pinchy] FATAL: OpenClaw secrets volume is not writable — config " +
        "regeneration will fail and this instance will not pick up new " +
        "providers, agents, or model changes until it is fixed.\n" +
        secretsCheck.message
    );
    // Record it so /api/health flags the broken state even if setup is
    // incomplete (regenerate is skipped below) — a successful regenerate
    // clears it again. See recordConfigRegenSuccess/Failure (#879).
    recordConfigRegenFailure(secretsCheck.message);
  }

  let setupWasComplete = false;
  let setupComplete = false;
  try {
    if (await isSetupComplete()) {
      setupComplete = true;
      await migrateExistingSmithers();

      // Rows written before v0.9.0 can grant folders outside /data (#1272).
      // Every reader already ignores those entries; this removes them from the
      // rows and audits each removal. Own try/catch: it must never cost the
      // instance its config regeneration below.
      try {
        const stripped = await stripUngrantablePaths();
        if (stripped > 0) {
          console.warn(
            `[pinchy] Removed file-access grants outside /data from ${stripped} agent(s) — ` +
              "see agent.updated in the audit trail"
          );
        }
      } catch (err) {
        console.error(
          "[pinchy] Failed to remove file-access grants outside /data:",
          err instanceof Error ? err.message : err
        );
      }

      // Bring un-customized Smithers souls up to the soul this build ships.
      // Own try/catch: SOUL.md drift must never cost the instance its config
      // regeneration below. Idempotent — one file read per agent once current.
      try {
        await migrateSmithersSoul();
      } catch (err) {
        console.error(
          "[pinchy] Failed to migrate Smithers souls:",
          err instanceof Error ? err.message : err
        );
      }

      // New agents used to start with an example inside an HTML comment, which
      // the agent read as part of its prompt. Own try/catch, as above.
      try {
        const emptied = await emptyLegacyInstructions();
        if (emptied > 0) {
          console.warn(
            `[pinchy] Emptied the unused instructions placeholder of ${emptied} agent(s) — ` +
              "see agent.updated in the audit trail"
          );
        }
      } catch (err) {
        console.error(
          "[pinchy] Failed to empty old instruction placeholders:",
          err instanceof Error ? err.message : err
        );
      }

      await regenerateOpenClawConfig();
      console.log("[pinchy] OpenClaw config regenerated from DB state");
      // Clear any preflight-recorded failure: the boot regenerate completed.
      recordConfigRegenSuccess();
      setupWasComplete = true;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[pinchy] Failed to regenerate OpenClaw config on startup:", message);
    // #879: readiness is marked below regardless (OpenClaw must be able to
    // start), so record the failure separately. Without this, /api/health
    // reports a perfectly healthy instance while config generation is broken —
    // exactly the silent state observed on the apsa v0.8.0 box.
    recordConfigRegenFailure(message);
  }

  // Signal the Docker Compose healthcheck that Pinchy has finished its startup
  // sequence. OpenClaw depends on this to start. Called unconditionally so the
  // healthcheck passes even on fresh installs (no setup yet) or when config
  // regeneration fails — OpenClaw will start with whatever config is on disk
  // and hot-reload via inotify when the setup wizard writes a new one. The
  // regeneration OUTCOME is tracked separately via recordConfigRegen* above and
  // surfaced through /api/health, so a green healthcheck no longer hides a
  // broken config generation (#879).
  console.log("[pinchy] boot complete: OpenClaw container may now start");
  markOpenClawConfigReady();

  // After readiness, and not awaited: the report reads every account and
  // writes an audit row per flagged one, which on an instance a bot filled
  // with sign-ups is minutes of work that neither OpenClaw's start nor the
  // healthcheck has any reason to wait for. Before setup there is no setup
  // admin, so every account would read as unknown.
  if (setupComplete) void reportUnknownOriginUsersInBackground();

  return setupWasComplete;
}

/**
 * Accounts self-registered through the sign-up endpoint earlier releases left
 * open survive the upgrade that closed it. Report each once in the audit trail;
 * Settings → Users lists them for admins. Never throws: it runs detached from
 * boot, and a rejection here would have no one to catch it.
 */
async function reportUnknownOriginUsersInBackground(): Promise<void> {
  try {
    const reported = await reportUnknownOriginUsers();
    if (reported > 0) {
      console.warn(
        `[pinchy] ${reported} account(s) neither the setup wizard nor an invite created — ` +
          "review them in Settings → Users"
      );
    }
  } catch (err) {
    console.error(
      "[pinchy] Failed to check account provenance:",
      err instanceof Error ? err.message : err
    );
  }
}
