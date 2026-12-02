import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { splitWorkflowIntoJobs } from "./workflow-jobs.mjs";

// Regression guard for the failed v0.5.0 release: the screenshots.yml
// workflow ran `docker compose up -d` without setting PINCHY_VERSION,
// after the `0a1e4ebd2 feat(compose): pin image versions via PINCHY_VERSION
// env var` switch made the variable required by the compose file. This is
// the second time this kind of bug appears (commit 2a07fecc6 fixed an
// earlier round of CI-job omissions). Without a guard, every new job that
// adds `docker compose up/pull/down` is a chance to regress release
// installability.
//
// Heuristic: any workflow JOB that runs `docker compose up`, `pull`, or
// `down` MUST mention PINCHY_VERSION somewhere within the same job (either
// in a step's env block, the job's env block, or in a `run:` body that
// writes/sets it on .env). The textual sweep keeps the test dependency-
// free; precision is enough because every legitimate compose-using job in
// this repo references PINCHY_VERSION literally.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOW_DIR = join(ROOT, ".github", "workflows");

// Commands that interpolate ${PINCHY_VERSION} from docker-compose.yml.
// Global options (`-f a.yml`, `-p name`, `$FILES`) may stand between
// `compose` and the subcommand, and a `\` continuation may split the line.
const GLOBAL_OPTIONS =
  /(?:\s+(?:-f|--file|-p|--project-name|--profile|--env-file|--project-directory)\s+\S+|\s+[-$]\S*)*/
    .source;
const composeCommand = (subcommand) =>
  new RegExp(`\\bdocker\\s+compose${GLOBAL_OPTIONS}\\s+${subcommand}\\b`);
const COMPOSE_CMDS = [
  composeCommand("up"),
  composeCommand("pull"),
  composeCommand("down"),
  // Runs `compose create` and `compose up` on the files it is given.
  /\bci-compose-up\.sh\b/,
];

function listWorkflows() {
  return readdirSync(WORKFLOW_DIR)
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .map((f) => join(WORKFLOW_DIR, f));
}

function jobInvokesCompose(job) {
  const body = job.body.replace(/\\\r?\n\s*/g, " ");
  return COMPOSE_CMDS.some((re) => re.test(body));
}

function jobReferencesPinchyVersion(job) {
  return /PINCHY_VERSION/.test(job.body);
}

test("every workflow job that invokes docker compose references PINCHY_VERSION", () => {
  const offenders = [];
  for (const wf of listWorkflows()) {
    for (const job of splitWorkflowIntoJobs(wf)) {
      if (!jobInvokesCompose(job)) continue;
      if (!jobReferencesPinchyVersion(job)) {
        const rel = job.path.replace(`${ROOT}/`, "");
        offenders.push(`${rel}::${job.jobName}`);
      }
    }
  }
  assert.equal(
    offenders.length,
    0,
    `Workflow job(s) run docker compose without setting PINCHY_VERSION ` +
      `(neither step env, job env, nor .env file write). The compose file ` +
      `requires PINCHY_VERSION since 0a1e4ebd2 — without it docker compose ` +
      `up fails with "required variable PINCHY_VERSION is missing a value".\n` +
      `Offenders:\n  - ${offenders.join("\n  - ")}`,
  );
});

test("a stack started through ci-compose-up.sh counts as invoking compose", () => {
  assert.ok(
    jobInvokesCompose({
      body: "        run: bash scripts/ci-compose-up.sh -f docker-compose.yml",
    }),
  );
});

test("a compose command with global options or continuation lines counts as invoking compose", () => {
  for (const body of [
    "run: docker compose -f a.yml -f b.yml up -d",
    "run: |\n  docker compose -f a.yml \\\n    -f b.yml \\\n    up -d",
    'run: docker compose --project-directory "$DIR" down',
    "run: docker compose -p pinchy $COMPOSE_FILES pull",
  ])
    assert.ok(jobInvokesCompose({ body }), body);
  for (const body of [
    "run: docker compose -f a.yml exec -T pinchy pnpm run up",
    "run: docker compose logs pinchy | grep -q up",
  ])
    assert.ok(!jobInvokesCompose({ body }), body);
});

// Sanity: the helpers themselves work as intended. Catches a future drift
// where the splitter fails to find any jobs (e.g. workflow YAML restructure)
// which would silently let the main assertion pass with zero coverage.
test("workflow splitter actually finds jobs in our repo", () => {
  let totalJobs = 0;
  let totalComposeJobs = 0;
  for (const wf of listWorkflows()) {
    const jobs = splitWorkflowIntoJobs(wf);
    totalJobs += jobs.length;
    totalComposeJobs += jobs.filter(jobInvokesCompose).length;
  }
  assert.ok(
    totalJobs >= 10,
    `expected ≥10 jobs across workflows, got ${totalJobs}`,
  );
  assert.ok(
    totalComposeJobs >= 3,
    `expected ≥3 compose-using jobs (release end-user-install, ci end-user-* etc.), got ${totalComposeJobs}`,
  );
});
