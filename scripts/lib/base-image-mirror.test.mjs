import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  COMPOSE,
  COMPOSE_BUILD,
  DOCKER_BUILD,
  commands,
  isBuildPushAction,
} from "./docker-rebuild-disk.mjs";
import { COMPOSE_UP_SCRIPT } from "./ci-compose-up.mjs";

// Base images are named `mirror.gcr.io/library/…` in every Dockerfile, and a
// registry named that way has no fallback of its own: on 2026-12-01 a single
// "429 Too Many Requests" on the HEAD request for node:22-slim lost both image
// builds on main (CI run 46641921482, Pre-release run 46641920468). BuildKit
// repeats such a request a few times within milliseconds and then gives up.
//
// Two builders resolve those FROM lines, and each needs its own fallback:
//
// - `docker/setup-buildx-action` builders run in their own BuildKit container.
//   .github/buildkitd.toml lists Docker Hub as the second host for
//   mirror.gcr.io; BuildKit moves on to it when the first host answers 429.
// - Plain `docker build` / `docker compose up --build` use the daemon, whose
//   `registry-mirrors` setting only covers docker.io. The docker-mirror action
//   therefore pre-pulls the base images (retry, then Docker Hub), and the
//   daemon falls back to the local copy when the mirror answers 429.

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOWS_DIR = join(ROOT, ".github", "workflows");
const ACTIONS_DIR = join(ROOT, ".github", "actions");
const MIRROR_ACTION_DIR = join(ACTIONS_DIR, "docker-mirror");
const LIST_SCRIPT = join(MIRROR_ACTION_DIR, "list-base-images.sh");
const CONFIG_PATH = ".github/buildkitd.toml";

// release.yml's workflow_dispatch checks out an existing tag to republish it.
// Tags cut before the shared file existed do not contain it, so that job has to
// carry the config in the workflow file itself.
const INLINE_BY_DESIGN = new Set(["release.yml:docker"]);

// Jobs that build through the daemon without the pre-pull, on purpose. Both
// are fork-PR or tool builds outside this fix; each is out of scope here and
// would need its own decision.
const UNMIRRORED_BY_DESIGN = new Set(["ci.yml:libreoffice", "sbom.yml:sbom"]);
const MIRROR_ACTION = ".github/actions/docker-mirror";

/** TOML without comments and blank lines, so two copies compare by content. */
const settings = (toml) =>
  toml
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .join("\n");

function sharedConfig() {
  return readFileSync(join(ROOT, CONFIG_PATH), "utf8");
}

/** The `mirrors` list of one `[registry."<host>"]` table. */
function mirrorsFor(toml, host) {
  const lines = settings(toml).split("\n");
  const start = lines.indexOf(`[registry."${host}"]`);
  if (start === -1) return null;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("[")) break;
    const match = /^mirrors\s*=\s*\[(.*)\]$/.exec(line);
    if (match) return [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  }
  return null;
}

function buildxJobs() {
  const jobs = [];
  for (const file of readdirSync(WORKFLOWS_DIR)) {
    if (!/\.ya?ml$/.test(file)) continue;
    const workflow = parse(readFileSync(join(WORKFLOWS_DIR, file), "utf8"), {
      merge: true,
    });
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      const steps = job.steps ?? [];
      steps.forEach((step, index) => {
        if (step.uses?.startsWith("docker/setup-buildx-action@"))
          jobs.push({ id: `${file}:${name}`, steps, index, step });
      });
    }
  }
  return jobs;
}

const usesAction = (step, action) =>
  typeof step.uses === "string" &&
  step.uses.trim().replace(/^\.\//, "").replace(/\/$/, "") === action;

/**
 * A step that builds an image through the Docker daemon. The retry script
 * counts with or without `--build`: its `compose create` builds what is missing.
 */
const buildsWithDaemon = (step) =>
  isBuildPushAction(step) ||
  commands(step).some(
    (cmd) =>
      DOCKER_BUILD.test(cmd) ||
      cmd.includes(COMPOSE_UP_SCRIPT) ||
      (COMPOSE.test(cmd) && COMPOSE_BUILD.test(cmd)),
  );

/**
 * Ids of the jobs whose first daemon build comes before any docker-mirror
 * step. A setup-buildx builder resolves through its own config instead, so a
 * job that sets one up first is covered by the setup-buildx test below.
 */
function jobsBuildingWithoutPrePull(workflows) {
  const ids = [];
  for (const [file, workflow] of Object.entries(workflows))
    for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
      const steps = job.steps ?? [];
      const build = steps.findIndex(buildsWithDaemon);
      if (build === -1) continue;
      const covered = steps
        .slice(0, build)
        .some(
          (step) =>
            usesAction(step, MIRROR_ACTION) ||
            step.uses?.startsWith("docker/setup-buildx-action@"),
        );
      if (!covered) ids.push(`${file}:${name}`);
    }
  return ids;
}

const readWorkflows = () =>
  Object.fromEntries(
    readdirSync(WORKFLOWS_DIR)
      .filter((file) => /\.ya?ml$/.test(file))
      .map((file) => [
        file,
        parse(readFileSync(join(WORKFLOWS_DIR, file), "utf8"), { merge: true }),
      ]),
  );

test("a job that builds with the daemon is reported unless docker-mirror ran first", () => {
  const job = (...steps) => ({ jobs: { build: { steps } } });
  const build = { run: "docker compose -f x.yml up --build -d" };
  const mirror = { uses: "./.github/actions/docker-mirror" };
  assert.deepEqual(jobsBuildingWithoutPrePull({ "a.yml": job(build) }), [
    "a.yml:build",
  ]);
  assert.deepEqual(
    jobsBuildingWithoutPrePull({ "a.yml": job(build, mirror) }),
    ["a.yml:build"],
    "a pre-pull after the build is too late",
  );
  assert.deepEqual(
    jobsBuildingWithoutPrePull({ "a.yml": job(mirror, build) }),
    [],
  );
  assert.deepEqual(
    jobsBuildingWithoutPrePull({
      "a.yml": job(
        { uses: "docker/setup-buildx-action@v4" },
        { uses: "docker/build-push-action@v7" },
      ),
    }),
    [],
  );
  assert.deepEqual(
    jobsBuildingWithoutPrePull({
      "a.yml": job({ run: "bash scripts/ci-compose-up.sh -f x.yml" }),
    }),
    ["a.yml:build"],
    "the retry script's `compose create` builds missing images without --build",
  );
  assert.deepEqual(
    jobsBuildingWithoutPrePull({ "a.yml": job({ run: "docker build ." }) }),
    ["a.yml:build"],
  );
});

test("every job that builds with the Docker daemon pre-pulls the base images first", () => {
  assert.deepEqual(
    jobsBuildingWithoutPrePull(readWorkflows()).filter(
      (id) => !UNMIRRORED_BY_DESIGN.has(id),
    ),
    [],
    "add `- uses: ./.github/actions/docker-mirror` before the build, or the base image has no fallback when mirror.gcr.io answers 429",
  );
  const unmirrored = new Set(jobsBuildingWithoutPrePull(readWorkflows()));
  for (const id of UNMIRRORED_BY_DESIGN)
    assert.ok(
      unmirrored.has(id),
      `UNMIRRORED_BY_DESIGN lists ${id}, which now pre-pulls or no longer builds`,
    );
});

test("BuildKit tries mirror.gcr.io first and Docker Hub second for mirror.gcr.io images", () => {
  // Order matters and is not obvious: BuildKit asks the listed mirrors first
  // and the table's own host last. Listing only Docker Hub would send every
  // base-image request to the rate-limited registry the mirror exists to avoid.
  assert.deepEqual(mirrorsFor(sharedConfig(), "mirror.gcr.io"), [
    "mirror.gcr.io",
    "registry-1.docker.io",
  ]);
});

test("BuildKit still reads docker.io references through the mirror", () => {
  assert.deepEqual(mirrorsFor(sharedConfig(), "docker.io"), ["mirror.gcr.io"]);
});

test("every setup-buildx step uses the shared BuildKit config", () => {
  const jobs = buildxJobs();
  assert.ok(jobs.length >= 3, "expected ci, pre-release and release builders");
  for (const { id, steps, index, step } of jobs) {
    if (INLINE_BY_DESIGN.has(id)) {
      assert.equal(
        settings(step.with?.["buildkitd-config-inline"] ?? ""),
        settings(sharedConfig()),
        `${id}: buildkitd-config-inline must carry the same settings as ${CONFIG_PATH}`,
      );
      continue;
    }
    assert.equal(
      step.with?.["buildkitd-config"],
      CONFIG_PATH,
      `${id}: set \`with: { buildkitd-config: ${CONFIG_PATH} }\` on setup-buildx-action`,
    );
    const checkout = steps.findIndex((s) =>
      s.uses?.startsWith("actions/checkout@"),
    );
    assert.ok(
      checkout !== -1 && checkout < index,
      `${id}: check out the repository before setup-buildx, or the config file is missing`,
    );
    assert.equal(
      steps[checkout].with?.ref,
      undefined,
      `${id}: checks out another ref, which may predate ${CONFIG_PATH} — carry the config inline and list the job in INLINE_BY_DESIGN`,
    );
  }
  const ids = new Set(jobs.map((job) => job.id));
  for (const id of INLINE_BY_DESIGN)
    assert.ok(
      ids.has(id),
      `INLINE_BY_DESIGN lists ${id}, which has no builder`,
    );
});

const listBaseImages = (cwd) =>
  spawnSync("bash", [LIST_SCRIPT], { cwd, encoding: "utf8" });

function fixtureRepo(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "base-images-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return dir;
}

test("lists each mirror.gcr.io base image of all tracked Dockerfiles once, under its Docker Hub name", (t) => {
  const repo = fixtureRepo(t, {
    "Dockerfile.app":
      "# syntax=docker/dockerfile:1\nFROM mirror.gcr.io/library/node:22-slim AS base\nFROM base AS build\nFROM mirror.gcr.io/library/node:22-slim\n",
    "config/mock/Dockerfile":
      "FROM --platform=$BUILDPLATFORM mirror.gcr.io/library/alpine:3.21\n# FROM mirror.gcr.io/library/commented:1\n",
    "config/other/Dockerfile": "FROM ghcr.io/example/tool:1\n",
    // `docker tag` cannot create a digest reference and a build arg has no
    // value here, so neither can be pre-pulled by this route. Leaving them out
    // makes the repository-wide check below fail instead of the CI job.
    "config/pinned/Dockerfile":
      "FROM mirror.gcr.io/library/alpine@sha256:0123abcd\nFROM mirror.gcr.io/library/node:${NODE_VERSION}\n",
    "notes.md": "FROM mirror.gcr.io/library/prose:1\n",
  });
  const result = listBaseImages(repo);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split("\n"), [
    "alpine:3.21",
    "node:22-slim",
  ]);
});

test("succeeds with no output when no Dockerfile names the mirror", (t) => {
  const result = listBaseImages(
    fixtureRepo(t, { Dockerfile: "FROM ghcr.io/example/tool:1\n" }),
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
});

// A FROM form the discovery does not understand (a digest pin, a build arg)
// would silently drop out of the pre-pull and lose its fallback. Compare
// against a deliberately dumb scan of the real tree so that fails here.
test("no external base image in the repository escapes the pre-pull", () => {
  const result = listBaseImages(ROOT);
  assert.equal(result.status, 0, result.stderr);
  const listed = new Set(result.stdout.trim().split("\n"));

  const dockerfiles = execFileSync("git", ["ls-files", "*Dockerfile*"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .filter((file) => existsSync(join(ROOT, file)));
  assert.ok(dockerfiles.length > 5, "expected the repository's Dockerfiles");

  for (const file of dockerfiles) {
    const stages = new Set();
    for (const line of readFileSync(join(ROOT, file), "utf8").split("\n")) {
      if (!/^\s*FROM\s/i.test(line)) continue;
      const words = line.trim().split(/\s+/).slice(1);
      const ref = words.find((word) => !word.startsWith("--"));
      assert.ok(ref, `${file}: cannot read the base image from "${line}"`);
      if (ref !== "scratch" && !stages.has(ref))
        assert.ok(
          listed.has(ref.replace("mirror.gcr.io/library/", "")) &&
            ref.startsWith("mirror.gcr.io/library/"),
          `${file}: base image ${ref} is not pre-pulled by docker-mirror — name it mirror.gcr.io/library/<image>:<tag> or extend list-base-images.sh`,
        );
      if (words.at(-2)?.toUpperCase() === "AS") stages.add(words.at(-1));
    }
  }
});

test("the docker-mirror action pre-pulls the listed base images through pull-via-mirror.sh", () => {
  const action = parse(
    readFileSync(join(MIRROR_ACTION_DIR, "action.yml"), "utf8"),
  );
  const run = action.runs.steps.map((step) => step.run ?? "").join("\n");
  assert.match(
    run,
    /base_images=\$\(bash "\$GITHUB_ACTION_PATH\/list-base-images\.sh"\)/,
  );
  assert.match(
    run,
    /bash "\$GITHUB_ACTION_PATH\/pull-via-mirror\.sh" \$base_images/,
  );
});
