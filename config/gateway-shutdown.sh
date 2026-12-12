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
