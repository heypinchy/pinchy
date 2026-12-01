// Guard: a workflow that builds an E2E mock must do it through
// scripts/ci-compose-up.sh.
//
// The mocks build on the runner from `FROM mirror.gcr.io/library/…`, and
// BuildKit asks the registry about that ref while the stack starts. The
// docker-mirror action retries only what it pre-pulls, which is the `image:`
// lines of the compose files, so a bare `docker compose up` has no retry at
// all for this: one 429 from the mirror fails the job before any test runs
// (CI run 46683929964).
//
// Counted: a `docker compose` command with `up`, `create`, `build` or `run`
// whose `-f` files give a service a `build:` outside the repo root. Files that
// arrive through a variable cannot be read, so they count — unreadable input
// fails loud. Root-image builds (the dev stack, the release images) are not
// mock builds and are left alone. Only workflow `run:` steps are read, not the
// steps inside local composite actions.

import {
  composeBuildsMockImage,
  composeFiles,
  workflowCommands,
} from "./docker-rebuild-disk.mjs";

export const COMPOSE_UP_SCRIPT = "scripts/ci-compose-up.sh";

const BARE_COMPOSE = /\bdocker\s+compose\b/;
const STARTS_OR_BUILDS = /\s(?:up|create|build|run)(?![\w-])/;

function matching(file, text, readFile, matches) {
  return workflowCommands(file, text)
    .filter(
      ({ command }) =>
        matches(command) &&
        composeBuildsMockImage(composeFiles(command), readFile),
    )
    .map(
      ({ job, index, label }) => `${file}:${job} step ${index + 1} (${label})`,
    );
}

/** Steps that start a mock stack through the retrying script. */
export function mockStackStarts(file, text, readFile) {
  return matching(file, text, readFile, (command) =>
    command.includes(COMPOSE_UP_SCRIPT),
  );
}

/** Steps that build or start a mock stack without the retry. */
export function unretriedMockStackStarts(file, text, readFile) {
  return matching(
    file,
    text,
    readFile,
    (command) => BARE_COMPOSE.test(command) && STARTS_OR_BUILDS.test(command),
  ).map(
    (step) =>
      `${step} builds an E2E mock without a retry — use \`bash ${COMPOSE_UP_SCRIPT} -f …\``,
  );
}
