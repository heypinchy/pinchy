#!/bin/bash
set -e

echo "OpenClaw Gateway starting..."

# Path to the secrets file Pinchy writes via writeSecretsFile().
# Lives on tmpfs (volume mode 0770, file mode 0600).
SECRETS_FILE="${OPENCLAW_SECRETS_PATH:-/openclaw-secrets/secrets.json}"

# Bootstrap marker — when present, signals that the gateway has already booted
# with secrets.json present at least once during this container's lifetime, so
# subsequent secrets writes don't need to trigger a restart-to-reinitialize.
# Lives on tmpfs alongside secrets.json, which is the correct lifetime:
# container restart wipes both, and the post-boot writer (mark_bootstrap_when_ready)
# re-creates it as soon as the new gateway is healthy with the file present.
SECRETS_BOOTSTRAP_MARKER="$(dirname "$SECRETS_FILE")/.bootstrap-applied"

# Pinchy writes secrets.json as a non-root user (uid 999 in production where
# the pinchy container drops privileges, or the test runner's uid in CI
# integration tests). OpenClaw's secrets-file resolver checks that the file's
# owner equals the reading process's uid (root, here) and rejects any
# cross-uid arrangement.
#
# In OpenClaw 2026.4.12, the json-schema for file-source providers does NOT
# accept the `allowInsecurePath` flag (the flag exists in the resolver code
# and the exec-source schema, but file-source has additionalProperties: false
# and rejects it). The only way to make 2026.4.12 read a Pinchy-owned
# secrets.json is to chown the file before each gateway start/reload — which
# this script can do because it runs as root.
#
# The directory's mode (0770, owner 999) means Pinchy's atomic temp+rename
# in writeSecretsFile() still works after we chown the resulting file: rename
# is a directory-level operation. Pinchy replaces the file → file flips back
# to 999-owned → mtime watcher detects → this script chowns again before the
# next gateway boot.
ensure_secrets_root_owned() {
    if [ ! -f "$SECRETS_FILE" ]; then
        echo "[secrets-fix] $SECRETS_FILE does not exist, skipping"
        return 0
    fi
    local before
    before=$(stat -c "%U:%G %a" "$SECRETS_FILE" 2>/dev/null || echo "stat-failed")
    # Fix BOTH ownership and mode. Ownership: OpenClaw's resolver requires
    # file owner == process uid (root). Mode: OpenClaw's resolver also
    # rejects group/world readable as "permissions are too open" — even
    # mode 0644 (default rw-r--r-- on most umasks) trips this. Pinchy's
    # writeFileSync says { mode: 0o600 } but on bind-mounted volumes
    # in CI the resulting file ends up 0644 anyway (likely Node honoring
    # the host umask over the explicit mode option for non-newly-created
    # paths after rename). chmod 0600 here defensively.
    chown root:root "$SECRETS_FILE" 2>/dev/null || true
    chmod 0600 "$SECRETS_FILE" 2>/dev/null || true
    local after
    after=$(stat -c "%U:%G %a" "$SECRETS_FILE" 2>/dev/null || echo "stat-failed")
    echo "[secrets-fix] $SECRETS_FILE: $before -> $after"
}

# Install pinchy-{files,odoo,web,email} plugin runtime dependencies from the
# container image. In dev mode, source files are volume-mounted from the
# host, but host node_modules contain macOS native bindings that won't work
# in Linux. Extracted to config/install-plugin-deps.sh (same pattern as
# sync-plugins.sh) so its mountpoint-safety invariant is unit-testable — see
# packages/web/src/__tests__/lib/install-plugin-deps.test.ts. Runs before
# every gateway start (including restarts after config changes), defining
# install_plugin_deps() into this shell.
# shellcheck source=install-plugin-deps.sh
source /install-plugin-deps.sh

# Boot-time staging of the bundled llama.cpp embedding provider (memory-core's
# key-less, offline `local` embedding backend). Extracted to its own sourceable
# script so the offline CI smoke test (config/verify-memory-search.sh) runs the
# REAL function and the staging contract is unit-testable — see
# packages/web/src/__tests__/lib/stage-llama-cpp-provider.test.ts. Defines
# stage_llama_cpp_provider() into this shell.
# shellcheck source=stage-llama-cpp-provider.sh
source /stage-llama-cpp-provider.sh

# Fix plugin ownership — bind-mounted plugin files from the host may have
# a different UID than root, causing OpenClaw to block them as "suspicious".
if [ -d /root/.openclaw/extensions ]; then
    chown -R root:root /root/.openclaw/extensions 2>/dev/null || true
fi


# Make OpenClaw config writable by Pinchy (non-root).
# OpenClaw creates openclaw.json with 600 (root-only). Pinchy needs write access
# to update provider keys and agent configuration via regenerateOpenClawConfig().
#
# Also fixes the per-agent directory ownership of #934. credentials/ is no
# longer opened: up to OpenClaw 2026.8 Pinchy read Telegram pairing codes there,
# 2026.9 keeps them in its state database (restore_credentials_privacy).
#
# Extracted to config/fix-config-permissions.sh (same pattern as
# install-plugin-deps.sh / stage-llama-cpp-provider.sh) so each of those
# cross-uid invariants is unit-testable — see
# packages/web/src/__tests__/lib/fix-config-permissions.test.ts. Defines
# fix_config_permissions(), remove_retired_auth_profiles(),
# restore_gateway_lock_ownership() and restore_credentials_privacy() into this
# shell;
# it reads $SECRETS_FILE from above.
# shellcheck source=fix-config-permissions.sh
source /fix-config-permissions.sh
# shellcheck source=gateway-shutdown.sh
source /gateway-shutdown.sh
fix_config_permissions

# One-time import of pre-2026.9 OpenClaw state (session stores, workspace setup
# state) into SQLite. OpenClaw 2026.9 refuses to start while that state is on
# disk and only `openclaw doctor --fix` imports it, so an install upgraded from
# Pinchy v0.10.x would crash-loop without this. Detection mirrors the gateway's
# guards and costs one `node -e` on a migrated install; doctor runs against a
# throwaway copy of openclaw.json. Called after restore_credentials_privacy
# (doctor resolves secrets, which must be root-owned by then) and before every
# gateway start. See config/migrate-openclaw-state.sh. Defines
# migrate_legacy_openclaw_state() into this shell.
# shellcheck source=migrate-openclaw-state.sh
source /migrate-openclaw-state.sh

# Rebuilds agent memory indexes OpenClaw will not rebuild on its own — ones
# stamped "fts-only" after a failed embed, which memory_search then answers
# with nothing until `openclaw memory index` runs. Costs one
# `openclaw memory status --json` when every index is fine. Runs once per
# container start, before the first gateway start: the CLI's llama-server must
# not share the provider's port with a running gateway. See
# config/heal-memory-indexes.sh. Defines heal_memory_indexes() into this shell.
# shellcheck source=heal-memory-indexes.sh
source /heal-memory-indexes.sh

# Auto-approve pending device pairing requests (needed for Docker networking
# where connections come from container IPs, not localhost).
# Stops as soon as Pinchy signals successful connection (writes signal file).
# Running this loop continuously kills Telegram polling because each CLI
# invocation loads the full plugin system.
auto_approve_devices() {
    # Remove stale signal file from previous run
    rm -f /root/.openclaw/pinchy-device-approved
    sleep 5
    local elapsed=0
    while [ $elapsed -lt 300 ]; do
        # Stop once Pinchy signals successful connection
        if [ -f /root/.openclaw/pinchy-device-approved ]; then
            echo "auto_approve_devices: Pinchy connected, stopping"
            return 0
        fi
        # Re-read the token on every iteration. With Pinchy-first ordering
        # (openclaw depends_on: pinchy: condition: service_healthy) the token is
        # already in openclaw.json by the time this loop runs — the bootstrap
        # path where OpenClaw self-generates the token no longer exists. Re-read
        # is kept defensively in case OpenClaw rewrites the file.
        local token
        token=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('/root/.openclaw/openclaw.json','utf8')).gateway.auth.token)}catch{}")
        if [ -z "$token" ]; then
            elapsed=$((elapsed + 5))
            sleep 5
            continue
        fi
        # Approve the *live* pending request, tracking requestId churn.
        #
        # `openclaw devices approve --latest` is preview-only: it prints the
        # pending requestId and exits 1 without approving, so the id must be
        # approved with a second, explicit `approve <id>` call. While pairing is
        # pending Pinchy keeps reconnecting (exponential backoff), and every
        # reconnect makes OpenClaw mint a fresh requestId — so the discovered id
        # can already be stale by the time a separate approve call lands, and the
        # gateway rejects it with "unknown requestId" (or "device pairing
        # approval denied" on the operator.admin scope-upgrade round). The old
        # two-step bash discover→approve left a multi-second window for that
        # churn and then slept 5 s before retrying, so the device could stay
        # unapproved long enough that Pinchy never connected within the
        # setup-wizard E2E budget (the flake; CI run 28011331943).
        #
        # auto-approve-once.mjs collapses discover+approve into one process and
        # re-discovers immediately on a stale-id failure, converging on whatever
        # request is actually pending now. It omits --url so the CLI resolves the
        # gateway from openclaw.json and connects over loopback — which is what
        # lets the in-container CLI authenticate as a trusted operator to approve
        # the operator.admin request. The outer loop here still owns cadence, the
        # token gate, the connected-signal stop condition, and the safety cap.
        # Covered by config/__tests__/auto-approve-once.test.mjs.
        node /auto-approve-once.mjs || true
        elapsed=$((elapsed + 5))
        sleep 5
    done
    echo "auto_approve_devices: safety timeout (5min), stopping"
}

# Mark the secrets bootstrap as applied once the gateway is up AND secrets.json
# exists at that point. Semantics: "the secrets-provider was initialized with
# a present file, so subsequent file writes don't need a restart."
#
# On fresh installs, secrets.json doesn't exist at first boot — the inotify
# handler will pkill, the gateway will respawn with the file present, and a
# later call to this function (after the respawn) will mark it. The marker
# lives on tmpfs so it's wiped on container restart, and gets re-created
# correctly during the next post-boot wait.
#
# Runs in the background so it doesn't block the main script. Up to 60 s
# polling for the gateway port to come up; gives up silently if the port
# never opens (the health-check loop will handle restart, and a later call
# of this helper will mark on the next successful boot).
mark_bootstrap_when_ready() {
    (
        # Wait for BOTH conditions: gateway port up AND secrets.json present.
        # Returning early on port-up alone (without checking the file)
        # breaks the Telegram E2E `agent-create-no-restart.spec.ts` test:
        # if Pinchy writes secrets.json AFTER the port came up but BEFORE
        # this loop ticked again, the inotify handler fires `pkill` because
        # the marker was never set — turning a hot-reload into a full
        # gateway restart and tripping the `no restart cascade` (#193)
        # assertion. Requiring both means we keep polling until the next
        # secrets-write lands, then mark, so subsequent writes correctly
        # skip the pkill.
        for _ in $(seq 1 60); do
            if (echo > /dev/tcp/127.0.0.1/18789) 2>/dev/null && [ -f "$SECRETS_FILE" ]; then
                touch "$SECRETS_BOOTSTRAP_MARKER" 2>/dev/null || true
                return
            fi
            sleep 1
        done
    ) &
}

install_plugin_deps
stage_llama_cpp_provider

# OpenClaw rewrites openclaw.json with root-only permissions on every startup
# and internal restart. Run a tight background loop that fixes permissions
# faster than Pinchy can hit the EACCES window. 0.2s tick keeps the worst
# case under 250ms — comfortably inside Pinchy's readExistingConfig retry
# budget (5 × 100ms). Was 3s previously, which let Pinchy give up before
# the chmod caught up and silently wrote a stripped config (see
# fix(openclaw-config): guard targeted writes against EACCES read).
# 0.05 s tick (was 0.2 s): tightened in May 2026 after the Docker smoke
# test's `Verify OpenClaw config writable by Pinchy` step caught the race
# more often once Pinchy started writing openclaw.json earlier in
# bootInits (cascade-prevention seed in `seedRestartClassOverridesIfMissing`,
# more file activity = more 600-mode windows for OpenClaw's restart writes).
# 50 ms is well under the 5 s `docker compose exec stat` round-trip the
# test uses, so the race is effectively closed. A repair in this tick is not
# free just because the syscall is cheap: each chmod or chown is an attribute
# event, 20 a second. On OpenClaw 2026.9 the ungated chmod of openclaw.json
# starved the config watcher, which is why that repair, like the secrets one,
# only fires when the mode is actually wrong (see fix_config_permissions).
(while true; do sleep 0.05; fix_config_permissions; done) &

# Defense in depth for the secrets owner race (#200): the 0.2 s tick above
# averages ~100 ms behind a Pinchy write, but OpenClaw's inotify-driven
# reload pipeline also fires within ~50–100 ms — leaving a small window
# where the reload sees uid 999 and bails with SECRETS_RELOADER_DEGRADED.
# inotifywait reacts within a handful of milliseconds to Pinchy's atomic
# rename, closing the window before any reload can pick up the bad owner.
# Watches the directory (not the file) because Pinchy's writeSecretsFile
# uses tmp+rename, which replaces the inode each time.
#
# Wrapped in a respawn loop: inotifywait can die if the kernel watch limit
# (fs.inotify.max_user_watches) is exhausted or the binary OOMs. Without
# this loop the secrets file would be defended only by the 0.2 s chmod
# tick — still safer than nothing, but the tighter inotify response is the
# primary guarantee. The 1 s sleep prevents a tight crash loop from
# burning CPU if inotifywait fails to start at all.
(while true; do
    inotifywait -m -q -e close_write,moved_to "$(dirname "$SECRETS_FILE")" 2>/dev/null | \
        while read -r _dir _events filename; do
            # Only react to the secrets file itself, ignoring sibling .tmp writes
            # and any other unrelated activity in the directory.
            if [ "$filename" = "$(basename "$SECRETS_FILE")" ]; then
                chown root:root "$SECRETS_FILE" 2>/dev/null || true
                chmod 0600 "$SECRETS_FILE" 2>/dev/null || true
                # First-time appearance: OpenClaw's secrets-provider was
                # initialized at boot with "file missing" and will NOT
                # reinitialize on inotify of openclaw.json (the secrets
                # section diff is empty). Restart the gateway exactly once
                # so the provider picks up the new file on the next boot.
                # The health-check loop below will respawn it within ~10s
                # (port-probe wait) + ~5s (gateway startup).
                # See docs/plans/2026-05-27-setup-wizard-smoke-tests.md for context.
                #
                # The bootstrap marker is set by mark_bootstrap_when_ready
                # after each successful gateway boot with secrets.json present,
                # NOT here. That way a container restart on an existing customer
                # stack (where secrets.json already exists at boot) marks the
                # bootstrap immediately, and the next user-triggered secrets
                # write correctly skips this restart — no 15–40 s downtime.
                if [ ! -f "$SECRETS_BOOTSTRAP_MARKER" ]; then
                    echo "[secrets-watcher] first-time secrets.json detected, restarting gateway to reinitialize secrets-provider"
                    # pkill -f matches the full command line. "openclaw gateway"
                    # is unique to the gateway subcommand (other subcommands
                    # like "openclaw devices" wouldn't match).
                    pkill -TERM -f "openclaw gateway" 2>/dev/null || true
                fi
            fi
        done
    echo "[secrets-watcher] inotifywait exited; respawning in 1s"
    sleep 1
done) &

# Start gateway in the background so the health-check loop below can run.
# OpenClaw 2026.4.26 keeps `openclaw gateway` in the foreground (it does NOT
# daemonize), so without `&` the script would block here and the loop below
# would never run — a crashed gateway would never get restarted.
forward_shutdown_to_gateway
ensure_secrets_root_owned
remove_retired_auth_profiles
restore_gateway_lock_ownership
restore_credentials_privacy
restore_openclaw_ownership
migrate_legacy_openclaw_state
heal_memory_indexes
# Start auto-approver in background — stops when Pinchy signals connection
# (writes pinchy-device-approved). Safety timeout: 5 minutes, counted from
# here, so it starts after the migration and the memory-index rebuild: either
# can take long enough to use up the cap, and each tick's openclaw CLI would
# run its own migration preflight beside doctor.
auto_approve_devices &
echo "Starting OpenClaw Gateway..."
openclaw gateway --port 18789 &
mark_bootstrap_when_ready

# Keep the container alive. Health-check restarts gateway if it crashes.
#
# Provider API keys need no env-export and no gateway restart on rotation —
# but NOT because they are resolved live. They are not: OpenClaw resolves
# SecretRefs eagerly into an in-memory snapshot at activation time, never on
# the request path (openclaw docs, gateway/secrets.md "Runtime model"). This
# comment used to claim otherwise, which is exactly why #943 stayed invisible:
# a rotated key sat in secrets.json unread, every agent kept presenting the
# revoked one, and the bootstrap marker above deliberately suppresses the
# restart for anything past the first write. Pinchy closes that gap from its
# side by calling the `secrets.reload` RPC whenever the bundle changes (see
# packages/web/src/lib/openclaw-config/secrets-reload.ts).
while true; do
    interruptible_sleep 30

    if ! (echo > /dev/tcp/127.0.0.1/18789) 2>/dev/null; then
        # Port is down — wait 10s and check again (internal restart takes ~5s)
        interruptible_sleep 10
        if ! (echo > /dev/tcp/127.0.0.1/18789) 2>/dev/null; then
            echo "OpenClaw Gateway stopped (port 18789 not responding after 10s), restarting..."
            fix_config_permissions
            install_plugin_deps
            stage_llama_cpp_provider
            ensure_secrets_root_owned
            remove_retired_auth_profiles
            restore_gateway_lock_ownership
            restore_credentials_privacy
            restore_openclaw_ownership
            migrate_legacy_openclaw_state
            openclaw gateway --port 18789 &
            mark_bootstrap_when_ready
        fi
    fi
done
