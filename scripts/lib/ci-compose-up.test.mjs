import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  COMPOSE_UP_SCRIPT,
  mockStackStarts,
  unretriedMockStackStarts,
} from "./ci-compose-up.mjs";

// The E2E mocks are built on the runner from `FROM mirror.gcr.io/library/…`.
// BuildKit resolves that ref against the registry while the stack starts, and
// the docker-mirror pre-pull never covered it: it reads the `image:` lines of
// the compose files only. One 429 from the mirror ("Quota exceeded … Requests
// per project … per minute") failed the Odoo E2E job before a single test ran
// (CI run 46683929964).

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, COMPOSE_UP_SCRIPT);
const WORKFLOWS = join(ROOT, ".github", "workflows");

const QUOTA_ERROR =
  "failed to solve: mirror.gcr.io/library/node:22-slim: failed to resolve source metadata: 429 Too Many Requests";

/**
 * Runs the script against a stub `docker` that fails the first `createFails`
 * `compose … create` calls, and fails `compose … up` when `upFails` is set.
 * A stub `sleep` records into the same call log and returns at once.
 */
function runScript({
  args = ["-f", "a.yml", "-f", "b.yml"],
  createFails = 0,
  upFails = false,
  backoff = "0 0",
} = {}) {
  const stubDir = mkdtempSync(join(tmpdir(), "compose-up-stub-"));
  const stubs = {
    docker: `#!/usr/bin/env bash
echo "$*" >> "$STUB_DIR/calls"
case " $* " in
  *" create "*)
    count=$(( $(cat "$STUB_DIR/creates" 2>/dev/null || echo 0) + 1 ))
    printf '%s' "$count" > "$STUB_DIR/creates"
    if [ "$count" -le "$CREATE_FAILS" ]; then
      echo "$QUOTA_ERROR" >&2
      exit 17
    fi
    ;;
  *" up "*)
    if [ "$UP_FAILS" = "1" ]; then
      echo "container exited (1)" >&2
      exit 23
    fi
    ;;
esac
exit 0
`,
    sleep: `#!/usr/bin/env bash
echo "sleep $*" >> "$STUB_DIR/calls"
`,
  };
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(stubDir, name), body);
    chmodSync(join(stubDir, name), 0o755);
  }

  const env = {
    ...process.env,
    PATH: `${stubDir}:${process.env.PATH}`,
    STUB_DIR: stubDir,
    CREATE_FAILS: String(createFails),
    UP_FAILS: upFails ? "1" : "0",
    QUOTA_ERROR,
  };
  delete env.COMPOSE_RETRY_BACKOFF_SECONDS;
  if (backoff !== null) env.COMPOSE_RETRY_BACKOFF_SECONDS = backoff;

  const result = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env,
  });
  const log = join(stubDir, "calls");
  const calls = existsSync(log)
    ? readFileSync(log, "utf8").trim().split("\n")
    : [];
  return { ...result, calls };
}

const CREATE = "compose -f a.yml -f b.yml create";
const UP = "compose -f a.yml -f b.yml up -d";

test("a healthy start creates once, then starts detached", () => {
  const { status, calls, stdout } = runScript();
  assert.equal(status, 0);
  assert.deepEqual(calls, [CREATE, UP]);
  assert.doesNotMatch(stdout, /::warning::/);
});

test("--build goes to create only, so up cannot resolve the base image again", () => {
  const { status, calls } = runScript({
    args: ["--build", "-f", "a.yml", "-f", "b.yml"],
  });
  assert.equal(status, 0);
  assert.deepEqual(calls, [`${CREATE} --build`, UP]);
});

test("a transient registry error is retried after 30s and 60s by default", () => {
  const { status, calls, stdout } = runScript({
    createFails: 2,
    backoff: null,
  });
  assert.equal(status, 0);
  assert.deepEqual(calls, [CREATE, "sleep 30", CREATE, "sleep 60", CREATE, UP]);
  assert.match(stdout, /::warning::.*attempt 3/);
});

test("a persistent error fails the step and never starts the stack", () => {
  const { status, calls, stdout, stderr } = runScript({ createFails: 99 });
  assert.equal(status, 1);
  assert.deepEqual(calls, [CREATE, "sleep 0", CREATE, "sleep 0", CREATE]);
  assert.match(stdout, /::error::/);
  assert.match(stderr, /429 Too Many Requests/);
});

test("a failing up is not retried: a container that dies stays red", () => {
  const { status, calls } = runScript({ upFails: true });
  assert.equal(status, 23);
  assert.deepEqual(calls, [CREATE, UP]);
});

for (const [name, args] of [
  ["no compose file", []],
  ["--build alone", ["--build"]],
  ["a -f without a path", ["-f"]],
  ["an argument it does not know", ["-f", "a.yml", "--no-deps"]],
]) {
  test(`${name} is rejected before docker runs`, () => {
    const { status, calls, stdout } = runScript({ args });
    assert.equal(status, 2);
    assert.deepEqual(calls, []);
    assert.match(stdout, /::error::/);
  });
}

// ---------------------------------------------------------------------------
// Wiring guard
// ---------------------------------------------------------------------------

const COMPOSE = {
  "base.yml": "services:\n  db:\n    image: postgres:17\n",
  "root-build.yml": "services:\n  pinchy:\n    build:\n      context: .\n",
  "mock-build.yml":
    "services:\n  mock:\n    build:\n      context: config/mock\n",
};
const readFixture = (file) => COMPOSE[file] ?? null;

const workflow = (run) =>
  `jobs:\n  job:\n    runs-on: ubuntu-latest\n    steps:\n      - run: ${JSON.stringify(run)}\n`;

const unretried = (run) =>
  unretriedMockStackStarts("w.yml", workflow(run), readFixture);

for (const [name, run] of [
  ["up", "docker compose -f base.yml -f mock-build.yml up -d"],
  ["up --build", "docker compose -f base.yml -f mock-build.yml up --build -d"],
  ["build", "docker compose -f mock-build.yml build"],
  ["create", "docker compose -f mock-build.yml create"],
  ["run", "docker compose -f mock-build.yml run --rm mock"],
  [
    "up over continuation lines",
    "docker compose -f base.yml \\\n  -f mock-build.yml \\\n  up -d",
  ],
  ["unreadable compose files", "docker compose $COMPOSE_FILES up -d"],
]) {
  test(`a bare compose ${name} that builds a mock is reported`, () => {
    const found = unretried(run);
    assert.equal(found.length, 1);
    assert.match(found[0], /w\.yml:job step 1 .*ci-compose-up\.sh/);
  });
}

for (const [name, run] of [
  ["a stack without a mock", "docker compose -f base.yml up -d"],
  [
    "a root image build",
    "docker compose -f base.yml -f root-build.yml up --build -d",
  ],
  ["logs of a mock stack", "docker compose -f mock-build.yml logs mock"],
  ["teardown of a mock stack", "docker compose -f mock-build.yml down -v"],
  [
    "a command run inside a mock stack",
    "docker compose -f mock-build.yml exec -T pinchy pnpm run seed",
  ],
  [
    "a log check that mentions up",
    'docker compose -f mock-build.yml logs pinchy | grep -q "is up"',
  ],
  [
    "an up of a stack without a mock, with a variable among its options",
    'docker compose -f base.yml --project-directory "$INSTALL_DIR" up -d --wait-timeout "$T" 2>&1 | tee "$RUNNER_TEMP/up.log"',
  ],
  ["the script", `bash ${COMPOSE_UP_SCRIPT} -f base.yml -f mock-build.yml`],
]) {
  test(`${name} is not reported`, () => {
    assert.deepEqual(unretried(run), []);
  });
}

test("the message tells a run or build what to use instead", () => {
  const [found] = unretried("docker compose -f mock-build.yml run --rm mock");
  assert.match(
    found,
    /build and start the stack with `bash scripts\/ci-compose-up\.sh -f …`/,
  );
});

test("a compose file that does not exist throws instead of passing", () => {
  assert.throws(
    () => unretried("docker compose -f typo.yml up -d"),
    /typo\.yml does not exist/,
  );
});

const readRepoFile = (file) => {
  const path = join(ROOT, file);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
};
const workflows = readdirSync(WORKFLOWS)
  .filter((file) => /\.ya?ml$/.test(file))
  .map((file) => [file, readFileSync(join(WORKFLOWS, file), "utf8")]);

test("every workflow starts its mock stacks through the retrying script", () => {
  assert.deepEqual(
    workflows.flatMap(([file, text]) =>
      unretriedMockStackStarts(file, text, readRepoFile),
    ),
    [],
  );
});

test("the sweep actually sees the mock stack starts", () => {
  // Eight E2E suites with a CI and a fork-PR step each, plus screenshots. A
  // parser that reads nothing would pass the check above.
  const starts = workflows.flatMap(([file, text]) =>
    mockStackStarts(file, text, readRepoFile),
  );
  assert.ok(starts.length >= 17, `found only ${starts.length}`);
});
