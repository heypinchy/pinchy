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

# Whether any process other than this shell matches the pattern: -f matches the
# full command line, and a shell started as `bash -c '... <pattern> ...'` carries
# the pattern itself, so counting it would make the wait below never end.
gateway_running() {
    pgrep -f "$GATEWAY_PROCESS_PATTERN" 2>/dev/null | grep -vqx "$$"
}

stop_gateway_and_exit() {
    trap '' TERM INT
    echo "Stopping OpenClaw Gateway..."
    pkill -TERM -f "$GATEWAY_PROCESS_PATTERN" 2>/dev/null || true
    # Docker's stop timeout bounds this wait.
    while gateway_running; do
        sleep 0.2
    done
    exit 0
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
GATEWAY_PORT="${GATEWAY_PORT:-18789}"
GATEWAY_WATCH_TICK="${GATEWAY_WATCH_TICK:-1}"
# Ticks with no gateway process in a row before it counts as gone: an in-process
# restart can leave the process list for a moment, and a second gateway started
# on top of the first would fight it for the lock.
GATEWAY_MISSING_TICKS="${GATEWAY_MISSING_TICKS:-2}"
GATEWAY_PORT_CHECK_EVERY="${GATEWAY_PORT_CHECK_EVERY:-30}"
# OpenClaw's own restart closes the port for ~5 s while the process stays up.
GATEWAY_PORT_RECHECK_DELAY="${GATEWAY_PORT_RECHECK_DELAY:-10}"

gateway_port_open() {
    (echo > "/dev/tcp/127.0.0.1/$GATEWAY_PORT") 2>/dev/null
}

wait_until_gateway_needs_restart() {
    local ticks=0 missing=0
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

        ticks=$((ticks + 1))
        if [ $((ticks % GATEWAY_PORT_CHECK_EVERY)) -eq 0 ] && ! gateway_port_open; then
            interruptible_sleep "$GATEWAY_PORT_RECHECK_DELAY"
            if ! gateway_port_open; then
                return 0
            fi
        fi
    done
}
