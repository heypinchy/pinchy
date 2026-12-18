#!/bin/bash
# Cross-uid permission repair for the shared `openclaw-config` volume, extracted
# from start-openclaw.sh (same pattern as install-plugin-deps.sh and
# stage-llama-cpp-provider.sh) so its invariants are unit-testable — see
# packages/web/src/__tests__/lib/fix-config-permissions.test.ts.
#
# Two containers share this volume: OpenClaw mounts it at /root/.openclaw and
# runs as root, Pinchy mounts it at /openclaw-config and runs as uid 999. Only
# root can chown, so this script — running in the OpenClaw container — is the
# only place in the stack that can repair cross-uid state. start-openclaw.sh
# calls it on every gateway start AND, through watch_config_permissions below,
# whenever one of these paths changes, because OpenClaw rewrites them on every
# internal reload. (Up to v0.10 that was a 50 ms tick; several comments below
# still explain a gate by what it cost at that rate.)
#
# Every chown here is `find … ! -type l … -execdir chown -h … {}`. The find only
# checks; chown acts afterwards and resolves its argument again, and uid 999 in
# the Pinchy container can swap a name for a symlink in between (and can
# retrigger a pass by touching the watched config). `-h` makes chown act on the
# link itself, and `-execdir` runs it inside the directory on a bare ./name, so
# there is no parent path to swap either.
#
# chmod is the same problem with no `-h` to reach for: coreutils has no
# no-follow chmod. Every mode repair therefore goes through CHMOD_NOFOLLOW_PL,
# which opens each path with O_NOFOLLOW and fchmods the descriptor (a name that
# has become a symlink is skipped; O_NONBLOCK and an `-f`/`-d` check keep a
# FIFO swapped in after find's check from blocking the open or being chmodded), run as `-execdir perl -e … MODE {} +` so it
# gets bare names too. perl-base is Essential in Debian, so node:24-slim has it.
#
# Paths and the target uid are env-overridable so the unit test can drive the
# real function against temp dirs; production uses the defaults.

OPENCLAW_STATE_DIR="${OPENCLAW_STATE_DIR:-/root/.openclaw}"
SECRETS_FILE="${SECRETS_FILE:-${OPENCLAW_SECRETS_PATH:-/openclaw-secrets/secrets.json}}"
# The pinchy user inside the Pinchy container (Dockerfile.pinchy: useradd -u 999).
PINCHY_UID="${PINCHY_UID:-999}"
PINCHY_GID="${PINCHY_GID:-999}"
# OpenClaw runs as root; overridable only so the test can stand in for root.
OPENCLAW_UID="${OPENCLAW_UID:-0}"

# chmod MODE PATH... that never follows a symlink. One process for any number of
# paths, which matters at the watcher's 50 ms tick.
CHMOD_NOFOLLOW_PL='use Fcntl; my $a = shift; for my $p (@ARGV) { sysopen(my $f, $p, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or next; -f $f || -d $f or next; my $m = $a eq "go-rwx" ? (stat $f)[2] & 07700 : oct($a); chmod($m, $f); close $f }'
chmod_nofollow() {
    perl -e "$CHMOD_NOFOLLOW_PL" "$@"
}

fix_config_permissions() {
    # Gated like the `-not -perm` repairs below, for a stronger reason than
    # ctime alone. OpenClaw 2026.9 watches openclaw.json with a 300 ms debounce
    # that every event restarts, attribute events included, and on Linux a chmod
    # to the mode the file already has is still one. Ungated, this line fired
    # every 50 ms, so the debounce never elapsed: a config Pinchy wrote to the
    # file (the fallback for a change config.apply refuses, such as retiring the
    # implicit `main` agent on a fresh install) was never reloaded, and every
    # later config.apply failed "config changed since last load".
    #
    # Ownership, not a wide mode. OpenClaw (root) rewrites the file root:0600 on
    # every internal reload; Pinchy (uid 999) has to read and write it. Root
    # ignores mode bits, so a pinchy-owned 0600 file serves both and nobody
    # else. Up to v0.11 this was `chmod 666`, which left the file that holds the
    # gateway token writable by every uid sharing the volume (OpenClaw's own
    # `security audit` reports that as fs.config.perms_writable).
    find "$OPENCLAW_STATE_DIR/openclaw.json" -maxdepth 0 -type f ! -uid "$PINCHY_UID" \
        -execdir chown -h "$PINCHY_UID:$PINCHY_GID" {} \; 2>/dev/null || true
    find "$OPENCLAW_STATE_DIR/openclaw.json" -maxdepth 0 -type f -not -perm 0600 \
        -execdir perl -e "$CHMOD_NOFOLLOW_PL" 0600 {} + 2>/dev/null || true
    # Re-take ownership of secrets.json. Pinchy writes it as uid 999 (the
    # pinchy user inside its container); OpenClaw's secret-resolver requires
    # owner == process uid (root) and refuses to reload otherwise. The
    # [reload] pipeline triggered by inotify on openclaw.json fires within
    # ~100 ms of Pinchy's regenerateOpenClawConfig(), so the chown has to land
    # within milliseconds of Pinchy renaming the file in: watch_config_permissions
    # runs this pass on that rename's event. Without it, a freshly created
    # agent surfaces as `unknown agent id` because the reload fails on secrets
    # and the new agents.list never enters runtime. See issue #200.
    #
    # Gated on owner and mode, like every repair here: a chown or chmod to what
    # a file already has is still an inotify attribute event and a ctime bump
    # on Linux. Ungated, every pass would raise the event that starts the next
    # one, and openclaw.json above shows what a stream of attribute events does
    # to a watcher. Nothing in OpenClaw 2026.9 watches the secrets file; the
    # watcher here does.
    find "$SECRETS_FILE" -maxdepth 0 -type f ! -uid "$OPENCLAW_UID" \
        -execdir chown -h root:root {} \; 2>/dev/null || true
    find "$SECRETS_FILE" -maxdepth 0 -type f -not -perm 0600 \
        -execdir perl -e "$CHMOD_NOFOLLOW_PL" 0600 {} + 2>/dev/null || true

    # agents/<id>/agent has to be pinchy-OWNED — the whole of issue #934. Up to
    # OpenClaw 2026.7 Pinchy (uid 999) wrote each agent's auth-profiles.json
    # there; OpenClaw 2026.9 retired that file (see remove_retired_auth_profiles
    # below), so Pinchy writes nothing there any more and this repair is only
    # kept until that is confirmed on a released install.
    #
    # The trap: agents/<id>/agent is not exclusively Pinchy's. OpenClaw derives
    # each agent's models.json there, creating the directory with
    # `mkdir(…, { mode: 0o700 })` and then re-asserting 0700 on every subsequent
    # write (its `enforcePrivatePathMode` chmods and verifies). So whoever gets
    # there first sets the owner:
    #
    #   Pinchy first → 999-owned, and OpenClaw's 0700 reads as "pinchy rwx".
    #                  Both sides keep working; root ignores mode bits anyway.
    #   OpenClaw first → root-owned 0700, and Pinchy is locked out FOREVER.
    #                  writeAgentAuthProfiles() got EACCES, which aborted
    #                  regenerateOpenClawConfig() before it pushes openclaw.json,
    #                  so OpenClaw never learns the provider and every dispatch
    #                  dies with `Unknown model: <provider>/<model>`. What the
    #                  user sees is that Smithers stopped answering.
    #
    # This used to chown only the agents/ root, on the reasoning that Pinchy
    # creates the subdirectories itself — true only when Pinchy wins the race.
    # Repairing the MODE cannot substitute: OpenClaw undoes it on the next
    # models.json write, and root-owned 0755 still denies uid 999 the write.
    # Ownership is the only durable lever.
    #
    # `! -uid` gates the chown so an already-correct directory is left alone:
    # chown rewrites ctime, and OpenClaw's session-takeover detector reads a
    # ctime change as external modification (same reason the `-not -perm` gates
    # above exist). At a 50 ms tick an ungated chown would be ~20 ctime bumps a
    # second, per agent, forever.
    #
    # -maxdepth 1 covers the agents/ root (so new agent dirs can be created) and
    # agents/<id>; the second find covers exactly agents/<id>/agent.
    find "$OPENCLAW_STATE_DIR/agents" -maxdepth 1 -type d ! -uid "$PINCHY_UID" \
        -execdir chown -h "$PINCHY_UID:$PINCHY_GID" {} \; 2>/dev/null || true
    find "$OPENCLAW_STATE_DIR/agents" -mindepth 2 -maxdepth 2 -type d -name agent ! -uid "$PINCHY_UID" \
        -execdir chown -h "$PINCHY_UID:$PINCHY_GID" {} \; 2>/dev/null || true

    # The same trap, one directory over: workspaces/<id>/ holds the bootstrap
    # files (AGENTS.md, SOUL.md, TOOLS.md, IDENTITY.md, USER.md, HEARTBEAT.md)
    # that BOTH sides write. Pinchy writes them as uid 999 from
    # regenerateOpenClawConfig(); OpenClaw creates any that are missing from its
    # own bundled template, as root, when it boots the agent.
    #
    # Pinchy opened the race itself. Up to OpenClaw 2026.7 the mailbox context
    # lived in TOOLS.md, which Pinchy DELETED for an agent with no mailbox
    # (rmSync — so a revoked permission cannot leave a stale mailbox identity
    # behind), and the next agent start found the file missing and re-created
    # it root-owned. Grant that agent an email connection afterwards and
    # Pinchy's writeFileSync got EACCES forever. Since 2026.9 the context lives
    # in IDENTITY.md (writeMailboxContext) and Pinchy only ever removes the old
    # TOOLS.md; IDENTITY.md is one of the files OpenClaw still seeds root-owned.
    #
    # This reached production (#1095): `pinchy.heypinchy.com` carried two
    # root-owned TOOLS.md files on 2026-08-04 and had rejected every agent save
    # since 2026-08-02 08:25, the last successful `agent.updated` audit row. The
    # two symptoms looked unrelated and were one bug — the EACCES aborts
    # regenerateOpenClawConfig() before the push, so the model the user saved
    # never reached the runtime AND pinchy-email never entered the plugin list,
    # leaving the agent to truthfully answer that it has no mailbox access while
    # the UI showed the connection saved.
    #
    # Ownership again, not mode: the file lands 0644 root-owned, which already
    # grants uid 999 read — it is the WRITE that is denied, and root ignores any
    # chmod we make. The directory needs it too, or a deleted TOOLS.md can never
    # be recreated.
    #
    # Scoped to the bootstrap filenames rather than a recursive sweep: this runs
    # on every watched change, and workspaces also hold uploads/ and memory/ with
    # unbounded file counts. Same `! -uid` ctime gate as above.
    #
    # The directory pass has no `-mindepth`, so it covers workspaces/ ITSELF as
    # well as workspaces/<id> — deliberately. ensureWorkspace() mkdirs a new
    # agent's directory as uid 999 and needs write permission on the parent to
    # do it, so a root-owned workspaces/ breaks every agent that does not exist
    # yet, not just the saves of the ones that do.
    find "$OPENCLAW_STATE_DIR/workspaces" -maxdepth 1 -type d ! -uid "$PINCHY_UID" \
        -execdir chown -h "$PINCHY_UID:$PINCHY_GID" {} \; 2>/dev/null || true
    find "$OPENCLAW_STATE_DIR/workspaces" -mindepth 2 -maxdepth 2 -type f \
        \( -name "AGENTS.md" -o -name "SOUL.md" -o -name "TOOLS.md" \
        -o -name "IDENTITY.md" -o -name "USER.md" -o -name "HEARTBEAT.md" \) \
        ! -uid "$PINCHY_UID" \
        -execdir chown -h "$PINCHY_UID:$PINCHY_GID" {} \; 2>/dev/null || true

    # No mode repair under agents/ — on purpose. Up to OpenClaw 2026.8 this
    # tick opened agents/<id> and agents/<id>/sessions to 0755 and
    # sessions.json / *.trajectory.jsonl to 0644, so Pinchy's diagnostics export
    # could read them from its own mount. OpenClaw 2026.9 keeps sessions and
    # trajectories in a per-agent SQLite database (agents/<id>/agent/
    # openclaw-agent.sqlite, mode 0600) that the gateway owns; Pinchy does not
    # read it from its mount. The pinchy-audit plugin reads it inside the
    # gateway and answers `pinchy.trajectory.read`
    # (packages/web/src/lib/diagnostics/jsonl-reader.ts). So the widened modes
    # had no reader, and every chmod on that tree was an inotify event and a
    # ctime bump on files OpenClaw writes on every turn. The one remaining
    # uid-999 read under agents/<id>/ is the legacy migrateSessionKeys boot
    # sweep; it runs after Pinchy's entrypoint chowned the volume to 999 and
    # never needed these modes. Ownership of agents/ and agents/<id>/agent
    # (above) is a separate repair and stays.
}

# OpenClaw 2026.9 retired the per-agent auth-profiles.json: auth profiles live
# in its SQLite store now, and the file is only ever read to detect an
# unmigrated install. One an earlier Pinchy wrote, next to an empty store, gets
# that agent marked AuthProfileMigrationRequiredError ("run openclaw doctor
# --fix"), which refuses every dispatch for it. The gateway's startup preflight
# runs only doctor's config checks, not that migration; nothing in a Pinchy
# deployment runs `doctor --fix`, and there is nothing to migrate: the file held only a keyRef to
# the provider key that openclaw.json already passes to OpenClaw as a
# SecretRef. Pinchy no longer writes the file, so start-openclaw.sh runs this
# once before each gateway start rather than on every pass.
remove_retired_auth_profiles() {
    find "$OPENCLAW_STATE_DIR/agents" -mindepth 3 -maxdepth 3 -type f -path "*/agent/auth-profiles.json" \
        -delete 2>/dev/null || true
}

# credentials/ belongs to OpenClaw. Up to OpenClaw 2026.8 Pinchy read Telegram
# pairing codes and allow lists from JSON files there, so the 50 ms tick opened
# the tree to everyone (a+rX) and config/fix-volume-ownership.sh handed it to
# uid 999. OpenClaw 2026.9 keeps both in its state database, which Pinchy
# reaches through the pinchy-audit plugin, and Pinchy reads nothing here any
# more. What is left is OpenClaw's own: legacy OAuth files its doctor imports,
# and its browser relay secret. The relay ignores that secret when the file
# belongs to another uid, and chmods it back to 0600 (with a warning) whenever
# someone else can read it — so the old tick and OpenClaw undid each other's
# work every 50 ms.
#
# Neither script opens the tree any more; this takes back a volume an earlier
# Pinchy already opened, with the modes OpenClaw's own `security audit --fix`
# sets (directories 0700, files 0600). start-openclaw.sh runs it before each
# gateway start. Gated on owner and mode like every other repair here.
restore_credentials_privacy() {
    local dir="$OPENCLAW_STATE_DIR/credentials"
    [ -d "$dir" ] || return 0
    find "$dir" ! -type l ! -uid "$OPENCLAW_UID" -execdir chown -h root:root {} \; 2>/dev/null || true
    find "$dir" -type d -not -perm 0700 -execdir perl -e "$CHMOD_NOFOLLOW_PL" 0700 {} + 2>/dev/null || true
    find "$dir" -type f -not -perm 0600 -execdir perl -e "$CHMOD_NOFOLLOW_PL" 0600 {} + 2>/dev/null || true
}

# OpenClaw 2026.9 keeps its gateway lock directory in the state dir
# (`tmp/openclaw-<uid>`, mode 0700) and refuses to start when that directory is
# not owned by its own uid: "Gateway failed to start: device identity
# coordinator directory belongs to another user". config/fix-volume-ownership.sh
# no longer hands tmp/ to the pinchy uid; an earlier Pinchy did, on every boot,
# so a volume upgraded from it still carries a 999-owned lock directory. Hand it
# back before each gateway start. Gated on the uid like every other chown here.
restore_gateway_lock_ownership() {
    [ -d "$OPENCLAW_STATE_DIR/tmp" ] || return 0
    find "$OPENCLAW_STATE_DIR/tmp" ! -type l ! -uid 0 -execdir chown -h root:root {} \; 2>/dev/null || true
}

# OpenClaw 2026.12 decides whether the holder of a gateway lock is gone from the
# processNamespace the holder wrote into it. OpenClaw 2026.9, which Pinchy v0.11
# ships, wrote no such field into either of its two locks, tmp/openclaw-<uid>/
# gateway.state.lock and gateway.<hash of the config path>.lock, and 2026.12
# cannot rule a lock without it stale, however old: the gateway and doctor both
# refuse with "cannot verify Gateway ownership from this process … holder N at
# unknown host", and the container crash-loops on the first boot after the
# upgrade. That holder died with its container. Remove such a lock once it was
# written more than 90 s ago (OpenClaw's own staleness window,
# GATEWAY_OWNER_HEARTBEAT_STALE_MS; 2026.9 never renews its locks); the watchdog
# loop retries a fresher one. Every lock 2026.12 writes names its namespace and
# is left to OpenClaw, as is anything that is not JSON (the .sqlite siblings).
clear_unverifiable_gateway_lock() {
    [ -d "$OPENCLAW_STATE_DIR/tmp" ] || return 0
    OPENCLAW_STATE_DIR="$OPENCLAW_STATE_DIR" node -e '
const fs = require("fs");
const path = require("path");
const tmp = path.join(process.env.OPENCLAW_STATE_DIR, "tmp");
for (const dir of fs.readdirSync(tmp)) {
  if (!dir.startsWith("openclaw-")) continue;
  let names;
  try {
    names = fs.readdirSync(path.join(tmp, dir));
  } catch {
    continue;
  }
  for (const name of names) {
    if (!/^gateway\.[^/]+\.lock$/.test(name)) continue;
    const lock = path.join(tmp, dir, name);
    let payload, age;
    try {
      payload = JSON.parse(fs.readFileSync(lock, "utf8"));
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      continue;
    }
    if (!payload || typeof payload !== "object" || "processNamespace" in payload) continue;
    if (age <= 90000) continue;
    fs.unlinkSync(lock);
    console.log("[gateway-lock] Removed " + lock + ", left by OpenClaw before 2026.12 (holder " + payload.pid + ", written " + Math.floor(age / 1000) + " s ago).");
  }
}
' || echo "[gateway-lock] WARNING: could not check for a gateway lock left by OpenClaw before 2026.12 (see the error above)."
}

# Everything on this volume that Pinchy does not use is OpenClaw's, and it
# refuses much of it under a foreign owner ("Client credential directory is
# unsafe", "Runtime pin store directory is unsafe"). config/
# fix-volume-ownership.sh now hands Pinchy only its own paths; an earlier Pinchy
# handed over nearly the whole volume on every boot, so take the rest back before
# each gateway start. The exclusions are that script's list, plus extensions/
# (its own volume). Gated on the uid like every other chown here.
restore_openclaw_ownership() {
    find "$OPENCLAW_STATE_DIR" -mindepth 1 \
        \( -path "$OPENCLAW_STATE_DIR/agents" -o -path "$OPENCLAW_STATE_DIR/workspaces" \
        -o -path "$OPENCLAW_STATE_DIR/extensions" -o -path "$OPENCLAW_STATE_DIR/openclaw.json*" \
        -o -path "$OPENCLAW_STATE_DIR/pinchy-*" \
        -o -path "$OPENCLAW_STATE_DIR/.secret-ref-migrated-v1" \) -prune -o \
        ! -type l ! -uid "$OPENCLAW_UID" -execdir chown -h root:root {} \; 2>/dev/null || true
}

# ---------------------------------------------------------------------------
# watch_config_permissions — runs fix_config_permissions when something it
# repairs changes, instead of on a clock.
#
# Up to Pinchy v0.10 start-openclaw.sh ran fix_config_permissions every 50 ms.
# Its repairs are gated, so a pass over a correct volume changes nothing, but
# the pass itself is seven `find` forks: 140 processes a second per container,
# forever. At the TEDAI workshop (29 Oct 2026) ~130 awake instances on one
# CCX63 held the host at a load of 60–88 while users barely typed — that load
# was this tick, not the agents.
#
# What the tick guaranteed still holds:
#
#   * openclaw.json is pinchy-owned 0600 again within milliseconds of OpenClaw
#     writing it root-only (rename → moved_to, in-place chmod → attrib). Pinchy's
#     readExistingConfig retries 5 × 100 ms and then writes a stripped config.
#   * A new agents/<id>, agents/<id>/agent, workspaces/<id> or bootstrap file
#     is handed to the pinchy uid as soon as OpenClaw creates it (#934, #1095).
#   * secrets.json is root's and 0600 right after Pinchy renames it in (#200).
#
# Our own chmod/chown raises an attrib event on what it repaired. That costs
# one more pass, which finds nothing to repair, so it ends there: the gates in
# fix_config_permissions are what keeps this from becoming a feedback loop.
#
# The watches are not recursive. The state dir holds extensions/ and plugin
# node_modules (thousands of directories, and fs.inotify.max_user_watches is
# shared by every root process on the host), and workspaces hold the agents'
# own files. So the watch list is exactly the directories the passes look
# into, and inotifywait is restarted when one of them appears.
#
# The secrets watcher used to be its own inotifywait. It runs in this one now
# (start-openclaw.sh defines on_secrets_written): every container on a host
# runs as root, and fs.inotify.max_user_instances (128 by default) is shared
# between all of them, gateway included, so a second instance per container
# would halve how many fit before watchers stop starting.
#
# If inotifywait cannot run at all, each retry still runs a pass, paced by
# CONFIG_PERMISSIONS_RESPAWN_SECONDS, and its error is logged once. While it
# runs, a pass also runs at least every CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS
# in case an event was lost, and re-reads the directories to watch; a queue
# overflow does that at once. Both env-overridable for the unit test
# (packages/web/src/__tests__/lib/watch-config-permissions.test.ts).
#
# Written for bash 3.2 as well (no fractional read timeouts, no {fd}
# allocation, no mapfile) so that test runs on a developer's Mac.
# ---------------------------------------------------------------------------

CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS="${CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS:-5}"
CONFIG_PERMISSIONS_RESPAWN_SECONDS="${CONFIG_PERMISSIONS_RESPAWN_SECONDS:-1}"

# Directories a pass looks into, one per line, existing ones only.
_config_watch_dirs() {
    local d
    for d in "$OPENCLAW_STATE_DIR" "$OPENCLAW_STATE_DIR/agents" \
        "$OPENCLAW_STATE_DIR/workspaces" "$(dirname "$SECRETS_FILE")"; do
        [ -d "$d" ] && printf '%s\n' "$d"
    done
    for d in "$OPENCLAW_STATE_DIR"/agents/*/ "$OPENCLAW_STATE_DIR"/workspaces/*/; do
        [ -d "$d" ] && printf '%s\n' "${d%/}"
    done
    return 0
}

# Decides what one inotify event means. Sets _cfg_fix=1 when a pass is due,
# _cfg_rewatch=1 when a directory to watch appeared, and calls
# on_secrets_written (if defined) for a finished write of the secrets file.
_classify_config_event() {
    local events="$1" dir="${2%/}" name="$3"
    local state="$OPENCLAW_STATE_DIR"
    local new_dir=0
    case "$events" in
        # Lost events may include a new directory's or a secrets write: re-read
        # the directories, which also re-checks secrets.json.
        *Q_OVERFLOW*) _cfg_fix=1; _cfg_rewatch=1; return 0 ;;
    esac
    case "$events" in
        *ISDIR*) case "$events" in *CREATE*|*MOVED_TO*) new_dir=1 ;; esac ;;
    esac
    case "$dir" in
        "$state")
            case "$name" in
                openclaw.json) _cfg_fix=1 ;;
                agents|workspaces) _cfg_fix=1; [ "$new_dir" = 1 ] && _cfg_rewatch=1 ;;
            esac
            ;;
        "$state/agents"|"$state/workspaces")
            _cfg_fix=1
            [ "$new_dir" = 1 ] && _cfg_rewatch=1
            ;;
        "$state/agents/"*)
            [ "$name" = agent ] && _cfg_fix=1
            ;;
        "$state/workspaces/"*)
            case "$name" in
                AGENTS.md|SOUL.md|TOOLS.md|IDENTITY.md|USER.md|HEARTBEAT.md) _cfg_fix=1 ;;
            esac
            ;;
        "$(dirname "$SECRETS_FILE")")
            if [ "$name" = "$(basename "$SECRETS_FILE")" ]; then
                _cfg_fix=1
                case "$events" in
                    *CLOSE_WRITE*|*MOVED_TO*)
                        _cfg_secrets_seen=$(_secrets_signature)
                        _call_secrets_hook
                        ;;
                esac
            fi
            ;;
    esac
    return 0
}

# Identifies one version of the secrets file by its content (checksum and
# length), read in one go. Not by inode: a filesystem may hand a freed inode
# to the next file, so two same-size writes in one gap can end where they
# started. A rewrite with identical content gives nothing to reload. Empty
# when the file is missing.
_secrets_signature() {
    [ -f "$SECRETS_FILE" ] || return 0
    { cksum < "$SECRETS_FILE"; } 2>/dev/null
    return 0
}

_call_secrets_hook() {
    if declare -F on_secrets_written >/dev/null; then
        on_secrets_written "$SECRETS_FILE"
    fi
    return 0
}

# Calls the hook for a secrets write no event reported: one made while
# nothing was watched (a rewatch or a respawn), or lost to a queue overflow.
_check_secrets_unseen() {
    local sig
    sig=$(_secrets_signature)
    [ "$sig" = "$_cfg_secrets_seen" ] && return 0
    _cfg_secrets_seen=$sig
    [ -n "$sig" ] && _call_secrets_hook
    return 0
}

# A pass, stamped for the safety-pass clock.
_config_pass() {
    fix_config_permissions
    _cfg_last_pass=$SECONDS
}

# Whether inotifywait still runs. kill -0 alone also succeeds on a child that
# has exited but is not reaped yet, whose fifo already reads end-of-file.
_config_watcher_alive() {
    kill -0 "$1" 2>/dev/null || return 1
    case "$(ps -o stat= -p "$1" 2>/dev/null)" in
        Z*) return 1 ;;
    esac
    return 0
}

_config_watch_cleanup() {
    [ -n "$_cfg_pid" ] && kill "$_cfg_pid" 2>/dev/null
    [ -n "$_cfg_fifo_dir" ] && rm -rf "$_cfg_fifo_dir"
    return 0
}

watch_config_permissions() {
    local safety="$CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS"
    local respawn="$CONFIG_PERMISSIONS_RESPAWN_SECONDS"
    local fifo line events dir name established dirs d watched left error
    local tab
    tab=$(printf '\t')
    _cfg_pid=""
    _cfg_fifo_dir=""
    trap _config_watch_cleanup EXIT
    trap 'exit 143' TERM INT HUP

    # Under a second the safety pass would be the 50 ms tick again, or worse.
    [ "$safety" -ge 1 ] 2>/dev/null || safety=1

    # A full or missing /tmp at boot must not end the watcher for good (set -e
    # would): keep repairing on the slow clock until the fifo can be made.
    # The template is explicit because macOS mktemp ignores TMPDIR without one.
    until _cfg_fifo_dir=$(mktemp -d "${TMPDIR:-/tmp}/config-perms.XXXXXX" 2>/dev/null) \
        && mkfifo "$_cfg_fifo_dir/events" 2>/dev/null; do
        [ -n "$_cfg_fifo_dir" ] && rm -rf "$_cfg_fifo_dir"
        _cfg_fifo_dir=""
        echo "[config-perms] cannot create the event fifo; retrying in ${respawn}s"
        _config_pass
        sleep "$respawn"
    done
    fifo="$_cfg_fifo_dir/events"

    # The secrets file as the hook last saw it. Between one inotifywait and
    # the next (a rewatch or a respawn) nothing is watched, and events still
    # queued in the fifo are dropped, so a write there has no event. Each new
    # watch, each overflow and each safety pass compares against this.
    _cfg_secrets_seen=$(_secrets_signature)
    error=""

    while true; do
        # Directory names come from agent ids (UUIDs): no newlines, no tabs.
        dirs=()
        while IFS= read -r d; do dirs+=("$d"); done < <(_config_watch_dirs)
        watched=$(printf '%s\n' "${dirs[@]}")

        inotifywait -m -e create,moved_to,close_write,attrib \
            --format "%e${tab}%w${tab}%f" "${dirs[@]}" > "$fifo" 2>&1 &
        _cfg_pid=$!
        exec 3< "$fifo"

        # Wait until the watches are up, so the pass below cannot miss a
        # change made while they were being set up. Anything else inotifywait
        # prints here is why it failed; logged once, not on every retry.
        established=0
        while IFS= read -r -t 10 -u 3 line; do
            case "$line" in
                "Watches established.") established=1; break ;;
                "Setting up watches."*) ;;
                *)
                    if [ "$line" != "$error" ]; then
                        echo "[config-perms] inotifywait: $line"
                        error=$line
                    fi
                    ;;
            esac
        done

        _cfg_rewatch=0
        if [ "$established" = 1 ]; then
            error=""
            _check_secrets_unseen
            # A directory made after the list above was read, before inotify
            # covered its parent, has no event coming: watch again.
            if [ "$(_config_watch_dirs)" != "$watched" ]; then _cfg_rewatch=1; fi
        fi

        _config_pass

        while [ "$established" = 1 ] && [ "$_cfg_rewatch" = 0 ]; do
            # The safety pass runs on its own clock: events that need no
            # pass (an agent writing its notes) must not keep pushing it back.
            left=$((safety - (SECONDS - _cfg_last_pass)))
            if [ "$left" -lt 1 ]; then
                _check_secrets_unseen
                _config_pass
                # A directory whose event was lost would otherwise stay
                # unwatched until some later one makes the watcher re-watch.
                if [ "$(_config_watch_dirs)" != "$watched" ]; then _cfg_rewatch=1; fi
                continue
            fi
            if IFS="$tab" read -r -t "$left" -u 3 events dir name; then
                _cfg_fix=0
                _classify_config_event "$events" "$dir" "$name"
                [ "$_cfg_fix" = 1 ] && _config_pass
            elif ! _config_watcher_alive "$_cfg_pid"; then
                # End-of-file: inotifywait died. (A timeout, the other way
                # read fails, comes back round to the safety pass above.)
                break
            fi
        done

        kill "$_cfg_pid" 2>/dev/null || true
        wait "$_cfg_pid" 2>/dev/null || true
        _cfg_pid=""
        exec 3<&-

        if [ "$_cfg_rewatch" = 0 ]; then
            [ -n "$error" ] || echo "[config-perms] inotifywait not running; retrying in ${respawn}s"
            sleep "$respawn"
        fi
    done
}
