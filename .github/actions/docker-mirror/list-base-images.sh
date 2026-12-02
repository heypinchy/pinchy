#!/usr/bin/env bash
# Prints the Docker Hub name of every base image the tracked Dockerfiles take
# from mirror.gcr.io (mirror.gcr.io/library/node:24-slim -> node:24-slim), one
# per line and without duplicates, ready for pull-via-mirror.sh. Run it from
# inside the repository.
#
# Digest pins (`@sha256:…`) and build args (`${…}`) are left out: the pre-pull
# cannot tag the former and cannot expand the latter. The guard in
# scripts/lib/base-image-mirror.test.mjs fails as soon as a Dockerfile uses a
# base image that is not listed here.
set -euo pipefail

# shellcheck disable=SC2016 # an awk program, nothing for the shell to expand
git ls-files -z -- '*Dockerfile*' |
  xargs -0 awk '
    toupper($1) == "FROM" {
      i = 2
      while ($i ~ /^--/) i++
      if (sub(/^mirror\.gcr\.io\/library\//, "", $i) && $i !~ /[@$]/) print $i
    }' |
  sort -u
