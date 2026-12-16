/**
 * E2E regression for #193: creating an agent must NOT trigger a full
 * gateway restart on a stable stack.
 *
 * Background — staging-observed cascade (2026-05-01):
 *   Pinchy's `regenerateOpenClawConfig()` was non-idempotent for
 *   `channels.telegram.enabled`. OpenClaw's auto-enable step writes
 *   `enabled: true` back to openclaw.json on every gateway start;
 *   Pinchy's preservation allow-list lacked the field, so the next
 *   regenerate (e.g. POST /api/agents) stripped it. OpenClaw then
 *   diff'd the file, decided the change required a full process restart,
 *   restarted, auto-enabled again, re-added the field — endless loop.
 *   User-visible symptom: "Agent runtime is not available right now"
 *   banner for 15-30 s after every settings save.
 *
 * What this test reproduces:
 *   1. Wait for stable connectivity (cold-start cascade settled — this
 *      is the part that made the previous E2E from #203 flaky and got
 *      it dropped; here it's pure setup, never raced against).
 *   2. POST /api/agents with a fresh custom agent.
 *   3. Read OpenClaw logs for the next 10 s and assert:
 *      a) `agents.list` reload event WAS detected — proves the config
 *         push reached runtime (regression for #200 fix).
 *      b) NO `requires gateway restart` line — the bug fingerprint.
 *      c) NO `received SIGUSR2` line — defense-in-depth in case OpenClaw
 *         renames the restart-trigger log shape.
 *
 * Robustness choices vs the dropped agent-hot-reload.spec.ts:
 *   - No browser, no LLM round-trip, no chat WebSocket assertion.
 *     Removes Playwright timing flakes, model-prewarm timeouts, and
 *     mock-provider auth races as causes of false failures.
 *   - Deterministic log scan with a timestamp `--since` window, not
 *     "wait for some text to appear in the UI within X seconds."
 *   - Stable-wait is setup-only (15 s of continuous connectivity before
 *     the test action), not a race-during-test.
 */

import { test, expect } from "@playwright/test";
import { execSync } from "child_process";
import { resolve } from "path";
import {
  login,
  getAgentId,
  connectBot,
  resetMockTelegram,
  waitForPinchy,
  waitForMockTelegram,
  waitForOpenClawConnected,
  waitForTelegramPolling,
  seedSetup,
  pinchyPost,
  pinchyGet,
} from "./helpers";
import { waitForAgentDispatchable } from "../shared/dispatch-probe";
import { RESTART_LINE } from "../shared/restart-markers";

// Same bot token as telegram-flow.spec.ts. The Telegram E2E suites share Smithers
// across spec files, and this one runs first (alphabetical). If we connected with
// a *different* token here, telegram-flow's test 3 connectBot would rotate the
// token on the same agent — and OpenClaw's targeted-write inotify path doesn't
// reliably restart the channel on token-rotation, so the second polling provider
// never picks up the new token. The bot reply for test 4 then queues under one
// token while the live polling runner is on the other (#flake-test-4-test-10).
//
// Sharing the literal here is the simplest defense: test 3's connectBot sees
// "same token already configured", file-write is a no-op (current === newContent),
// nothing destabilizes the running poller. The /api/agents endpoint we actually
// exercise here doesn't care about the token text — it only needs *some* main
// Telegram bot configured to satisfy hasMainTelegramBot().
const BOT_TOKEN = "123456:ABC-test-token-for-e2e";

// docker compose must run from the repo root where the compose files live.
// Playwright's cwd is `packages/web/`, so resolve up two levels. Also set
// PINCHY_VERSION because the production-image overlay (docker-compose.yml)
// requires it for `image:` interpolation; any non-empty string works.
const REPO_ROOT = resolve(__dirname, "../../../..");
const COMPOSE_FILES = "-f docker-compose.yml -f docker-compose.e2e.yml -f docker-compose.test.yml";
const COMPOSE_ENV = { ...process.env, PINCHY_VERSION: process.env.PINCHY_VERSION || "local" };

function openClawLogsSince(sinceIso: string): string {
  return execSync(`docker compose ${COMPOSE_FILES} logs openclaw --since "${sinceIso}" 2>&1`, {
    encoding: "utf-8",
    cwd: REPO_ROOT,
    env: COMPOSE_ENV,
    maxBuffer: 16 * 1024 * 1024,
  });
}

/**
 * TCP-probe OpenClaw's gateway port via `docker compose exec`. A successful
 * TCP connect is a definitive "the Node.js event loop is processing
 * accept()s" signal — independent of log activity, which goes silent when
 * OC is genuinely idle (no SIGUSR2, no reloads, no WS traffic from Pinchy).
 *
 * Used by `waitForOpenClawQuiet` to disambiguate "OC is quiet because nothing
 * is happening" (✓ test should return) from "OC's event loop is blocked"
 * (✗ keep waiting). The previous heuristic was "any log line in the last
 * 10 s" — that broke after the restart-cascade fix because the test's
 * subject (idle OC) genuinely produces zero logs for 30+ s once Pinchy
 * stops issuing applies, and the heuristic interpreted that as a hang.
 *
 * Implementation note: probe via the OpenClaw container's bundled `node`
 * (always present in the openclaw image — OpenClaw is a Node program).
 * Don't reach for `sh -c 'echo > /dev/tcp/...'` — Debian/Ubuntu base images
 * symlink `/bin/sh` to `dash`, which does NOT implement bash's `/dev/tcp`
 * pseudo-device, so the redirect would silently fail with "No such file or
 * directory" and the probe would report unresponsive even when the port is
 * up. node's `net.connect` works regardless of shell.
 */
function isOpenClawPortResponsive(): boolean {
  try {
    execSync(
      `docker compose ${COMPOSE_FILES} exec -T openclaw node -e ` +
        `"require('net').createConnection(18789,'127.0.0.1').on('connect',function(){this.end();process.exit(0)}).on('error',function(){process.exit(1)})"`,
      { cwd: REPO_ROOT, env: COMPOSE_ENV, stdio: "pipe", timeout: 5000 }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Wait until the OpenClaw gateway has been quiet (no restart events) for
 * at least `quietMs`. WS connectivity alone is unreliable: a hot-reload
 * doesn't drop the WS, but a full restart 10–20 s later still ruins the
 * test. We scan OpenClaw's logs directly for the canonical restart
 * markers and require them to be older than `quietMs`.
 *
 * Markers we treat as "restart happened" (any of):
 *   - `[gateway] received SIGUSR2; restarting`
 *   - `[reload] config change requires gateway restart`
 *   - `[gateway] received SIGTERM; shutting down` (start-openclaw.sh kill)
 *   - `[gateway] ready` — included intentionally even though it's the
 *     trailing edge of a restart, not the leading edge: every cold-start
 *     stack emits at least one of these. By treating it as a marker we
 *     correctly wait `quietMs` after the gateway becomes operational, not
 *     just after the SIGUSR2 fires.
 *
 * Liveness guard: an empty log window is ambiguous — could be "OC's Node.js
 * event loop blocked" (CI load, 30+ s zero-log stalls observed at
 * eventLoopDelayMaxMs=6526 ms) or "OC is genuinely idle, doing nothing
 * because nothing is happening on the gateway". The cascade-restart fix on
 * this branch eliminated the SIGUSR1 storm that previously kept producing
 * log activity, so post-fix idle OC sustains 30+ s of zero logs in the
 * normal happy path. We can't distinguish via logs — so we TCP-probe the
 * gateway port as the definitive liveness signal. A successful connect
 * means the Node.js event loop is processing accept()s, ergo not blocked.
 *
 * Zombie-startup guard: SIGUSR2 → child restart → on rare CI timing the
 * child fails to load config with `ConfigMutationConflictError` and writes
 * a `gateway.restart_startup_failed.json` stability bundle. The process
 * stays alive (per OpenClaw's own design) but the gateway is in a
 * degraded state — TCP listens, WS can't fully handshake, new
 * config.apply RPCs are rejected with "invalid handshake". Without a
 * subsequent `[gateway] ready` line confirming recovery, declaring this
 * state "quiet" gives the caller a false green that propagates into the
 * actual test — which then sees ~zero log activity around its POST
 * because OpenClaw can't process the agent-create config change.
 * Scan a wider window for the failed-bundle marker and require a later
 * "ready" before considering the gateway recoverable.
 */
async function waitForOpenClawQuiet(quietMs = 30000, timeout = 240000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const logs = openClawLogsSince(new Date(Date.now() - quietMs - 5000).toISOString());
    const restartMarkers = logs
      .split("\n")
      .filter((l) =>
        /received SIGUSR2|received SIGTERM|requires gateway restart|\[gateway\] ready/.test(l)
      );

    // Zombie-startup detection. Look at a wider window than `quietMs`
    // because the failed-bundle marker can land 30+ s before the test
    // calls in. Pattern matches OpenClaw's actual log line:
    //   [gateway] wrote stability bundle: .../gateway.restart_startup_failed.json
    const wideLookback = Math.max(quietMs + 5000, 120000);
    const wideLogs = openClawLogsSince(new Date(Date.now() - wideLookback).toISOString());
    const failedBundleMatch = wideLogs.match(
      /\[gateway\] wrote stability bundle:[^\n]*gateway\.restart_startup_failed/
    );
    if (failedBundleMatch && failedBundleMatch.index !== undefined) {
      const afterFailure = wideLogs.slice(failedBundleMatch.index);
      if (!/\[gateway\] ready/.test(afterFailure)) {
        // Gateway tried to restart, hit ConfigMutationConflictError, and
        // has not logged a successful ready line since. Port-probe lies:
        // TCP listens but gateway is functionally dead. Keep waiting.
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
    }

    if (restartMarkers.length === 0) {
      if (!isOpenClawPortResponsive()) {
        // Port unreachable → event loop blocked or container down. Keep
        // waiting (a real container crash will surface as the outer timeout).
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      return;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`OpenClaw never quiet for ${quietMs}ms within ${timeout}ms`);
}

test.describe.serial("Agent create — no gateway restart cascade (#193)", () => {
  let smithersAgentId: string;

  test.beforeAll(async ({}, testInfo) => {
    testInfo.setTimeout(360000);
    await waitForPinchy();
    await waitForMockTelegram();
    await seedSetup();
    await resetMockTelegram();
    await waitForOpenClawConnected(120000);
    await login();

    smithersAgentId = await getAgentId();

    // Telegram MUST be configured for this bug to be reproducible — the
    // ping-pong loop is driven by OpenClaw's auto-enable side-effect on
    // `channels.telegram.enabled`. Without a configured account, Pinchy
    // never emits the channels.telegram block at all.
    await connectBot(smithersAgentId, BOT_TOKEN);
    await waitForTelegramPolling();

    // After connectBot, OpenClaw restarts to pick up the new bot account.
    // Wait until logs show no restart activity for 30 s.
    await waitForOpenClawQuiet();

    // Warm-up regenerate. After a fresh gateway start, OpenClaw's reload
    // subsystem keeps the config it loaded at startup as `currentCompareConfig`.
    // If that config is sparse (e.g. an early Pinchy write before
    // seedSetup populated provider/bot settings), the FIRST Pinchy
    // regenerate after gateway boot diffs against the sparse baseline —
    // showing 6+ paths as changed (env, plugins.allow, plugins.entries.telegram,
    // bindings, channels, session) regardless of what actually changed at
    // the user level. The first restart-trigger paths there bypass our
    // env-redact workaround because file-watcher's diff doesn't go through
    // `restoreRedactedValues`.
    //
    // To establish a baseline that matches Pinchy's full regenerated config,
    // do an explicit warm-up agent create here. Cascade resolves, baseline
    // updates, then the actual test action below has a true small diff.
    //
    // Earlier versions of this beforeAll did ONE warmup and logged a warning
    // if it triggered a restart, on the theory that one cascade is enough
    // to update the baseline. Practice disagreed: CI runs 26511658136
    // (passed) and 26513340371 (failed) both logged the same
    // "[warmup] gateway restarted" warning, but only the second hit a
    // SECOND restart cascade on the test action. The first warmup updated
    // some restart-required fields in OC's baseline, but not all — the
    // residual diff against Pinchy's regenerated config still contained
    // restart-required fields (channels in run 26513340371). Doing a
    // SECOND warmup absorbs that residual diff; by warmup-3 the baseline
    // is consistently quiet.
    //
    // Bounded retry: max 4 attempts. If the warmup never converges (every
    // attempt triggers another restart), that's a config-emission bug, not
    // a baseline race, and the test should fail loudly rather than continue
    // to a misleading test assertion.
    const MAX_WARMUP_ATTEMPTS = 4;
    let warmupTriggeredRestart = true;
    for (let attempt = 1; attempt <= MAX_WARMUP_ATTEMPTS && warmupTriggeredRestart; attempt++) {
      const warmupMark = new Date(Date.now() - 1000).toISOString();
      const warmupRes = await pinchyPost("/api/agents", {
        name: `Warmup-${attempt}-${Date.now()}`,
        templateId: "custom",
      });
      expect(warmupRes.status, await warmupRes.text()).toBeLessThan(300);

      // The warmup's config.apply propagates async (fire-and-forget). Wait
      // until OpenClaw has actually OBSERVED the warmup before doing anything
      // else. A bare 5 s sleep + waitForOpenClawQuiet can return false-quiet
      // when OpenClaw's event loop is blocked (no logs at all in the lookback
      // window even though config.apply work is queued). Polling for the
      // warmup's reload-detected line guarantees the cascade — if any —
      // happens here, not during the test assertion below.
      const warmupDeadline = Date.now() + 90000;
      while (Date.now() < warmupDeadline) {
        const logs = openClawLogsSince(warmupMark);
        if (/\[reload\] config change detected.*agents/.test(logs)) break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      // Then absorb any restart cascade triggered by the warmup before continuing.
      await waitForOpenClawQuiet();

      const warmupLogs = openClawLogsSince(warmupMark);
      warmupTriggeredRestart = /requires gateway restart/.test(warmupLogs);
      if (warmupTriggeredRestart) {
        // Note: a restart in this iteration is expected on the first attempt
        // when the baseline is sparse. We log progress so a future operator
        // reviewing CI logs can tell convergence apart from cascade-loop.
        console.warn(
          `[warmup] attempt ${attempt}/${MAX_WARMUP_ATTEMPTS} triggered gateway restart; retrying to absorb residual baseline drift.`
        );
      } else if (attempt > 1) {
        console.log(
          `[warmup] baseline stabilised after ${attempt} attempts (no restart on the last warmup).`
        );
      }
    }
    // If we exhausted attempts and the baseline still hasn't stabilised,
    // every Pinchy regenerate is still producing a restart-required diff.
    // That's not a flake to absorb — surface it loudly so the underlying
    // config-emission bug can be tracked. The original "warn-and-continue"
    // behaviour masked exactly this signal: the test would then fail at the
    // assertion below with the same restart fingerprint, and triage couldn't
    // tell warmup-instability from a real regression in POST /api/agents.
    if (warmupTriggeredRestart) {
      throw new Error(
        `[warmup] every one of ${MAX_WARMUP_ATTEMPTS} warmup POSTs triggered a gateway restart cascade. ` +
          `This is not the sparse-baseline race the warmup retry exists to absorb — Pinchy's regenerated config ` +
          `keeps producing restart-required diffs. Inspect openclaw-config emission for non-determinism or channel drift.`
      );
    }
  });

  test("POST /api/agents triggers a hot-reload, not a full gateway restart", async () => {
    // Mark log position with one second of slack on each side. `docker
    // compose logs --since` precision is whole seconds.
    const beforeMark = new Date(Date.now() - 1000).toISOString();

    const createRes = await pinchyPost("/api/agents", {
      name: `NoRestartTest-${Date.now()}`,
      templateId: "custom",
    });
    // Read the body ONCE. The previous version called `await createRes.text()`
    // (for the assert's failure message) AND then `await createRes.json()`,
    // which threw `Body is unusable: Body has already been read` on the
    // happy path. Read into a string, then parse the JSON for the agent id.
    const responseBody = await createRes.text();
    expect(createRes.status, responseBody).toBeLessThan(300);
    const createdAgent = JSON.parse(responseBody) as { id: string };

    // Wait for OC's runtime to ACTUALLY reflect the new agent. POST returns
    // after a 5 s best-effort wait (`waitForAgentInRuntime` inside POST
    // /api/agents); if OC was rate-limited or just slow, POST returns 201
    // but the apply hasn't landed yet. The original test then polled OC
    // logs for the reload event and threw at 60 s if it never appeared
    // (CI run 26507951006 hit this — 27 s of OC log silence after POST,
    // then the test timed out). Polling agent-dispatchability via
    // `/api/health/openclaw?agentId=X` is a stronger signal: by the time
    // OC's `agents.list` contains the id, config.apply MUST have landed,
    // so the reload-detected log line is guaranteed to be in the captured
    // logs. 90 s deadline matches the CI worst case documented in
    // `dispatch-probe.ts`: typical fresh-runner ≤3 s, post-restart cold
    // gateway ≤40 s.
    await waitForAgentDispatchable(
      (agentId) => pinchyGet(`/api/health/openclaw?agentId=${agentId}`),
      createdAgent.id,
      { deadlineMs: 90_000 }
    );
    // 3 s grace window after dispatchability so any follow-up
    // `requires gateway restart` cascade lands in the captured logs (the
    // negative assertions below need it).
    await new Promise((r) => setTimeout(r, 3000));
    const logs = openClawLogsSince(beforeMark);

    // (a) Positive: the config change reached OpenClaw's runtime. This is
    //     ALREADY proven above by `waitForAgentDispatchable`, which polls OC's
    //     live `agents.list` via `config.get` and THROWS if the agent never
    //     appears — so reaching this line means the apply landed and we are
    //     not vacuously satisfying (b).
    //
    //     We deliberately do NOT scrape a "[reload] config change detected"
    //     log line here. That line is emitted only on OpenClaw's file-watcher
    //     reload path, but Pinchy applies agent changes through the WS
    //     `config.apply` RPC (which hot-reloads WITHOUT emitting it — see
    //     write.ts `pushConfigInBackground`). On 2026.5.x that made the scrape
    //     a flaky proxy: whenever the WS path was taken, `openClawLogsSince`
    //     came back empty and the assertion failed even though the agent was
    //     dispatchable and no restart occurred (#193 CI flake). The runtime
    //     `agents.list` check is the stronger, path-independent signal.

    // (b) The bug fingerprint. With the bug present, OpenClaw logs:
    //     "[reload] config change requires gateway restart (...)"
    //     "[gateway] received SIGUSR2; restarting"
    //     "[gateway] restart mode: full process restart"
    //     None of these should appear if the config diff is only on
    //     hot-reloadable paths (`agents.list`, `bindings`).
    expect(logs, logs).not.toMatch(/requires gateway restart/);
    expect(logs, logs).not.toMatch(RESTART_LINE);
    expect(logs, logs).not.toMatch(/full process restart/);
  });
});
