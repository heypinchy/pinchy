#!/usr/bin/env bash
# Start a compose stack in CI, retrying the part that talks to a registry.
#
# Usage: ci-compose-up.sh [--build] -f <compose file> [-f <compose file> …]
#
# The E2E mocks are built on the runner from `FROM mirror.gcr.io/library/…`.
# BuildKit asks the registry about that ref while it builds, and the mirror
# answers `429 Too Many Requests` once its per-minute quota is spent (CI run
# 46683929964). The docker-mirror action also pre-pulls those `FROM` images, so
# BuildKit can fall back to the local copy; the retry covers what that misses,
# such as the `# syntax=` frontend or a tag republished in between.
#
# `compose create` builds and pulls exactly what `up` would, and starts
# nothing, so it is safe to repeat. `up` then runs once, so a dependency that
# never gets healthy, or any other start failure, stays red on the first try;
# a container nothing depends on is checked by the wait step after it.
# `--build` goes to `create` only — on `up` it would build again, outside the
# retry.

set -euo pipefail

usage() {
  echo "::error::$1 (usage: ci-compose-up.sh [--build] -f <compose file> …)"
  exit 2
}

files=()
create_flags=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -f)
      [ "$#" -ge 2 ] || usage "-f needs a compose file"
      files+=(-f "$2")
      shift 2
      ;;
    --build)
      create_flags="--build"
      shift
      ;;
    *) usage "unknown argument '$1'" ;;
  esac
done
[ "${#files[@]}" -gt 0 ] || usage "no compose file given"

# Waits between attempts, in seconds. The quota that rejects us is counted per
# minute, so shorter waits would spend every attempt inside the same window.
read -r -a backoff <<<"${COMPOSE_RETRY_BACKOFF_SECONDS:-30 60}"
attempts=$((${#backoff[@]} + 1))

attempt=1
# `$create_flags` is unquoted on purpose: empty must add no argument.
until docker compose "${files[@]}" create $create_flags; do
  if [ "$attempt" -ge "$attempts" ]; then
    echo "::error::docker compose create failed $attempts times — the output above has the cause"
    exit 1
  fi
  wait_seconds="${backoff[$((attempt - 1))]}"
  attempt=$((attempt + 1))
  echo "::warning::docker compose create failed, attempt $attempt of $attempts in ${wait_seconds}s"
  sleep "$wait_seconds"
done

docker compose "${files[@]}" up -d
