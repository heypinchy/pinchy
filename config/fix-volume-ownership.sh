#!/bin/sh
# Ownership repair for the shared `openclaw-config` volume, run by the pinchy
# container's entrypoint before it drops privileges. Extracted from entrypoint.sh
# (same pattern as config/sync-plugins.sh) so the one path it must NOT repair is
# unit-testable — see packages/web/src/__tests__/lib/fix-volume-ownership.test.ts.
#
# OpenClaw runs as root and creates most of this volume; Pinchy runs as uid 999
# and needs write access to a few paths in it. So the entrypoint takes ownership
# of exactly those, because only root can chown and this is the last moment in
# the boot where the pinchy container still is root:
#
#   - the volume root (Pinchy writes openclaw.json atomically into it)
#   - openclaw.json and its siblings, pinchy-* and Pinchy's migration marker
#   - agents/ and workspaces/
#
# EVERYTHING ELSE IS OPENCLAW'S, and that rule is the whole reason this file
# exists. It used to be the other way round — chown the volume, prune what
# OpenClaw refuses to share — and lost every time OpenClaw added a private
# directory, because OpenClaw refuses a foreign owner:
#
#   - npm/, its plugin store: "blocked plugin candidate: suspicious ownership",
#     so the bundled embedding provider sat blocked on production (#1196)
#   - tmp/, the gateway lock: "device identity coordinator directory belongs to
#     another user", and the gateway never started again (2026.9)
#   - credentials/: its browser relay ignores a foreign-owned secret (2026.9)
#   - client/ and the runtime pin store: "Client credential directory is
#     unsafe", "Runtime pin store directory is unsafe", failing the state
#     migration and with it the gateway (2026.12)
#
# Repairing on the OpenClaw side alone is not enough: that repair runs at
# OpenClaw CONTAINER boot, and docker-compose.yml declares
# `openclaw: depends_on: pinchy: service_healthy`. A pinchy-only restart would
# otherwise re-break the tree while OpenClaw keeps running. The migration half
# for a volume an earlier Pinchy already chowned is restore_openclaw_ownership
# in config/fix-config-permissions.sh, run before every gateway start; keep its
# list of Pinchy's paths in step with this one.
#
# `! -uid` gates the chown so an already-correct tree is left alone. Same
# reasoning as config/fix-config-permissions.sh: this volume carries
# agents/<id>/sessions and workspaces/ with unbounded file counts, and chown
# rewrites ctime — which OpenClaw's session-takeover detector reads as external
# modification. The gate is on the uid only, so a file that is already
# pinchy-owned keeps whatever group it has; ownership is what grants the write,
# and root ignores group bits anyway.
#
# `! -type l` on every chown: this volume is writable by root in the OpenClaw
# container, so a symlink in it is not ours, and chown follows a symlink to its
# target — a path in THIS container, e.g. /entrypoint.sh, which uid 999 could
# then rewrite and root would run on the next start.
#
# `! -type l` only checks; chown acts later and resolves its argument again, and
# root in the OpenClaw container can retrigger this pass. So the chown is
# `-execdir chown -h … {}`: -h is lchown (a name swapped for a symlink after the
# check is chowned as the link, not its target), and -execdir runs it from
# inside the directory on a bare ./name, so no parent path is left to swap.
#
# Paths and the target uid are env-overridable so the unit test can drive the
# real script against temp dirs; production uses the defaults.
set -e

# The mode repair below is perl (O_NOFOLLOW + fchmod: coreutils chmod has no
# no-follow form), and every call is `|| true`. Without perl the modes would
# silently stay open, so stop instead. Same line as config/fix-config-permissions.sh,
# which is copied into the other image; a test keeps the two in step.
command -v perl >/dev/null 2>&1 || {
    echo "[entrypoint] perl missing, cannot set file modes safely" >&2
    exit 1
}
CHMOD_NOFOLLOW_PL='use Fcntl; my $a = shift; for my $p (@ARGV) { sysopen(my $f, $p, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or next; -f $f || -d $f or next; my $m = $a eq "go-rwx" ? (stat $f)[2] & 07700 : oct($a); chmod($m, $f); close $f }'

# Trailing slash stripped so the -path match below matches what find prints.
OPENCLAW_CONFIG_DIR="${OPENCLAW_CONFIG_DIR:-/openclaw-config}"
OPENCLAW_CONFIG_DIR="${OPENCLAW_CONFIG_DIR%/}"
# The pinchy user inside the Pinchy container (Dockerfile.pinchy: useradd -u 999).
PINCHY_UID="${PINCHY_UID:-999}"
PINCHY_GID="${PINCHY_GID:-999}"

# The volume root and the files directly in it.
find "$OPENCLAW_CONFIG_DIR" -maxdepth 1 \
    \( -path "$OPENCLAW_CONFIG_DIR" -o -name 'openclaw.json*' -o -name 'pinchy-*' \
    -o -name '.secret-ref-migrated-v1' \) \
    ! -type l ! -uid "$PINCHY_UID" -execdir chown -h "$PINCHY_UID:$PINCHY_GID" {} + 2>/dev/null || true

# openclaw.json and every copy of it carry the gateway token: OpenClaw's
# backups (`.bak*`, `.last-good`, `.clobbered.*`) and a `.tmp` a crash left
# behind. Up to 0.11 they were created world-readable, and a file keeps its
# mode across writes. Gated on any group/other bit, so a correct file is not
# touched. The image's GNU find would take `-perm /077`, but the unit test runs
# this script on macOS too, whose BSD find has no `/mode`: hence six tests.
find "$OPENCLAW_CONFIG_DIR" -maxdepth 1 -type f -name 'openclaw.json*' \
    \( -perm -040 -o -perm -020 -o -perm -010 -o -perm -004 -o -perm -002 -o -perm -001 \) \
    -execdir perl -e "$CHMOD_NOFOLLOW_PL" go-rwx {} + 2>/dev/null || true

# The two trees. Either may not exist yet on a fresh volume.
find "$OPENCLAW_CONFIG_DIR/agents" "$OPENCLAW_CONFIG_DIR/workspaces" \
    ! -type l ! -uid "$PINCHY_UID" -execdir chown -h "$PINCHY_UID:$PINCHY_GID" {} + 2>/dev/null || true

# Belt-and-suspenders: ensure pinchy can stat AND write the directory itself.
# The Dockerfile mkdir -p creates /openclaw-config as root:0755; the chown above
# fixes ownership but the directory mode is not always 0755 in fresh CI volumes.
chmod 0755 "$OPENCLAW_CONFIG_DIR"
echo "[entrypoint] $OPENCLAW_CONFIG_DIR: $(stat -c '%U:%G %a' "$OPENCLAW_CONFIG_DIR" 2>/dev/null || echo 'stat-failed')"
