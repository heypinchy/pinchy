#!/bin/bash
# Shutdown forwarding for start-openclaw.sh, extracted so it is unit-testable —
# see packages/web/src/__tests__/lib/gateway-shutdown.test.ts.
#
# start-openclaw.sh is PID 1 in the OpenClaw container, and the kernel drops a
# SIGTERM that PID 1 has no handler for. Without one, `docker compose stop` and
# every recreate ran into the stop timeout and SIGKILLed the gateway, which left
# the gateway lock behind. Since OpenClaw 2026.12 a new container cannot tell
# that the owner is gone and waits for the lock's heartbeat to expire, so every
# upgrade came up unhealthy.

# The full-command-line pattern the secrets watcher uses too; overridable only
# for the test.
GATEWAY_PROCESS_PATTERN="${GATEWAY_PROCESS_PATTERN:-openclaw gateway}"

# The processes matching the pattern, other than this shell: -f matches the full
# command line, and a shell started as `bash -c '... <pattern> ...'` carries the
# pattern itself, so counting it would make the wait below never end. Every fork
# of this shell carries that command line too until it execs, and there are
# several at any pgrep: the `$(...)` callers run this in, and the one bash forks
# for pgrep itself. Their pids are not knowable from here ($BASHPID misses the
# inner one), so anything whose command line equals this shell's is left out.
# A real gateway never has the watchdog's command line. A pid whose command line
# is gone by the time it is read (such a fork, or a zombie) is not running either.
# Without /proc (macOS) only $$ is left out; macOS pgrep does not match the
# unexec'd forks anyway.
gateway_pids() {
    local self pid cmdline
    self=$(tr '\0' ' ' 2>/dev/null <"/proc/$$/cmdline") || self=""
    for pid in $(pgrep -f "$GATEWAY_PROCESS_PATTERN" 2>/dev/null); do
        [ "$pid" = "$$" ] && continue
        if [ -n "$self" ]; then
            cmdline=$(tr '\0' ' ' 2>/dev/null <"/proc/$pid/cmdline") || cmdline=""
            if [ -z "$cmdline" ] || [ "$cmdline" = "$self" ]; then
                continue
            fi
        fi
        echo "$pid"
    done
}

gateway_running() {
    [ -n "$(gateway_pids)" ]
}

# Signals the same processes gateway_running sees, never this shell: a pkill -f
# would also hit a watchdog whose own command line carries the pattern.
signal_gateway() {
    local pid
    for pid in $(gateway_pids); do
        kill "-$1" "$pid" 2>/dev/null || true
    done
}

stop_gateway_and_exit() {
    trap '' TERM INT
    echo "Stopping OpenClaw Gateway..."
    signal_gateway TERM
    # Docker's stop timeout bounds this wait.
    while gateway_running; do
        sleep 0.2
    done
    exit 0
}

# How long a gateway gets to end after TERM before it is killed.
GATEWAY_STOP_TIMEOUT="${GATEWAY_STOP_TIMEOUT:-20}"

# The watchdog's variant: stops a gateway that is still alive, then returns, so
# the caller can start a new one. Unlike the exit above nothing bounds this wait
# from outside, hence the KILL; the 0.2 s ticks are counted in fifths of a second.
stop_gateway() {
    echo "Stopping the stuck OpenClaw Gateway before starting a new one..."
    signal_gateway TERM
    local waited=0 limit
    limit=$(awk -v t="$GATEWAY_STOP_TIMEOUT" 'BEGIN { printf "%d", t * 5 }')
    while gateway_running; do
        if [ "$waited" -ge "$limit" ]; then
            signal_gateway KILL
            waited=0
        fi
        interruptible_sleep 0.2
        waited=$((waited + 1))
    done
}

forward_shutdown_to_gateway() {
    trap stop_gateway_and_exit TERM INT
}

# bash runs a trap only after the foreground command returns; `wait` returns at
# once, so the watchdog loop sleeps through this.
interruptible_sleep() {
    sleep "$1" &
    wait $!
}

# The watchdog: blocks until the gateway has to be started again, then returns.
#
# It used to look at the port every 30 s and wait another 10 s before acting, so
# a gateway that was gone stayed down for up to 40 s. The first-time secrets.json
# restart (start-openclaw.sh on_secrets_written) kills it on purpose, and on
# OpenClaw 2026.12 that wait plus its own start no longer fit the setup-wizard
# E2E's 60 s settle budget. A gateway process that has ended is now noticed on
# the next tick; the port check stays for a gateway that is alive but stuck.
#
# "Stuck" needs a gateway that was serving once. On the first start after an
# upgrade OpenClaw 2026.12 migrates its sqlite state and bootstraps for 70-80 s
# or more on a small VPS before it opens the port; judged by the port alone it
# looked stuck after ~40 s, and a second gateway was started beside the first.
# That one can never work (the first holds the state lock), failed with "state
# database is busy" after growing to ~600 MB, and did it again and again until
# the first finished. So a port that has not opened yet only counts after a
# generous startup grace, which still recovers a gateway hung during startup.
GATEWAY_PORT="${GATEWAY_PORT:-18789}"
GATEWAY_WATCH_TICK="${GATEWAY_WATCH_TICK:-1}"
# Ticks with no gateway process in a row before it counts as gone: an in-process
# restart can leave the process list for a moment, and a second gateway started
# on top of the first would fight it for the lock.
GATEWAY_MISSING_TICKS="${GATEWAY_MISSING_TICKS:-2}"
GATEWAY_PORT_CHECK_EVERY="${GATEWAY_PORT_CHECK_EVERY:-30}"
# OpenClaw's own restart closes the port for ~5 s while the process stays up.
GATEWAY_PORT_RECHECK_DELAY="${GATEWAY_PORT_RECHECK_DELAY:-10}"
# Seconds a freshly started gateway may take to open its port for the first time.
GATEWAY_STARTUP_GRACE="${GATEWAY_STARTUP_GRACE:-600}"

gateway_port_open() {
    (echo > "/dev/tcp/127.0.0.1/$GATEWAY_PORT") 2>/dev/null
}

wait_until_gateway_needs_restart() {
    local ticks=0 missing=0 port_seen=0 grace_reported=0 started=$SECONDS
    while true; do
        interruptible_sleep "$GATEWAY_WATCH_TICK"

        if gateway_running; then
            missing=0
        else
            missing=$((missing + 1))
            if [ "$missing" -ge "$GATEWAY_MISSING_TICKS" ]; then
                return 0
            fi
        fi

        # Looked at every tick until it has been seen: a port that is only open
        # between two of the periodic checks must still count as served.
        if [ "$port_seen" -eq 0 ] && gateway_port_open; then
            port_seen=1
        fi

        if [ "$port_seen" -eq 0 ] && [ "$grace_reported" -eq 0 ] \
            && [ $((SECONDS - started)) -ge "$GATEWAY_STARTUP_GRACE" ]; then
            grace_reported=1
            echo "OpenClaw Gateway never opened port ${GATEWAY_PORT} within ${GATEWAY_STARTUP_GRACE}s of starting."
        fi

        ticks=$((ticks + 1))
        if [ $((ticks % GATEWAY_PORT_CHECK_EVERY)) -eq 0 ] \
            && { [ "$port_seen" -eq 1 ] || [ $((SECONDS - started)) -ge "$GATEWAY_STARTUP_GRACE" ]; } \
            && ! gateway_port_open; then
            interruptible_sleep "$GATEWAY_PORT_RECHECK_DELAY"
            if ! gateway_port_open; then
                # A restart beside a live gateway always fails on its state lock.
                stop_gateway
                return 0
            fi
        fi
    done
}
