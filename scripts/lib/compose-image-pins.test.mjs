import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { trackedFilesIn } from "./tracked-files.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Every `image:` ref as written. An interpolation may contain spaces. */
function imageRefs(yaml) {
  return [
    ...yaml.matchAll(/^\s*image:[ \t]*["']?((?:\$\{[^}]*\}|[^\s"'#])+)/gm),
  ].map((match) => match[1]);
}

/**
 * The ref Compose uses when no variable is set: `${VAR:-default}` becomes its
 * default. A variable without one is the operator's choice, so it stands in as
 * a pinned ref. Innermost first, because defaults nest.
 */
function withDefaults(ref) {
  const interpolation = /\$\{\w+(?:(:?[-?+])([^{}]*))?\}/;
  let resolved = ref;
  while (interpolation.test(resolved)) {
    resolved = resolved.replace(interpolation, (_, operator, value) =>
      operator?.endsWith("-") ? value : "operator:choice",
    );
  }
  return resolved;
}

/**
 * `image:` refs that resolve to whatever upstream published last: no tag, or
 * `:latest`. A digest cannot move.
 */
function floatingImages(yaml) {
  return imageRefs(yaml).filter((ref) => {
    const resolved = withDefaults(ref);
    if (resolved.includes("@sha256:")) return false;
    const name = resolved.slice(resolved.lastIndexOf("/") + 1);
    return !name.includes(":") || name.endsWith(":latest");
  });
}

test("floatingImages flags a missing tag and :latest, and nothing pinned", () => {
  const yaml = [
    "services:",
    "  a:",
    "    image: greenmail/standalone:latest",
    "  b:",
    "    image: registry:5000/team/app",
    '  c:\n    image: "caddy:2"',
    "  d:\n    image: ghcr.io/heypinchy/pinchy:${PINCHY_VERSION:?}",
    "  e:\n    image: redis:latest@sha256:abc",
    "  f:\n    image: pgvector/pgvector:pg17-trixie # image: x:latest",
  ].join("\n");
  assert.deepEqual(floatingImages(yaml), [
    "greenmail/standalone:latest",
    "registry:5000/team/app",
  ]);
});

test("floatingImages judges the tag an interpolated ref falls back to", () => {
  const yaml = [
    "image: ${MAIL_IMAGE:-greenmail/standalone:latest}",
    "image: greenmail/standalone:${MAIL_TAG:-latest}",
    "image: ${OUTER:-${INNER:-redis}}",
    "image: ${REGISTRY:?set it}/team/app",
    "image: ${PINCHY_IMAGE:-pinchy:e2e}",
    "image: ${PINCHY_IMAGE}",
    "image: ghcr.io/heypinchy/pinchy:${PINCHY_VERSION:?set it first}",
  ].join("\n");
  assert.deepEqual(floatingImages(yaml), [
    "${MAIL_IMAGE:-greenmail/standalone:latest}",
    "greenmail/standalone:${MAIL_TAG:-latest}",
    "${OUTER:-${INNER:-redis}}",
    "${REGISTRY:?set it}/team/app",
  ]);
});

// greenmail/standalone:latest moved from 2.1.15 to 2.1.16 between two CI runs.
// 2.1.16 advertises STARTTLS with a self-signed certificate, every mail client
// in the IMAP suite refused it, and the job went red on branches that had not
// touched mail (run 46686475708).
test("no compose file runs an image whose tag moves under us", () => {
  // git, not readdir, so a developer's untracked docker-compose.local.yml is theirs.
  const files = (trackedFilesIn(repoRoot) ?? readdirSync(repoRoot)).filter(
    (name) => /^docker-compose[^/]*\.ya?ml$/.test(name),
  );
  assert.ok(files.length > 5, "compose files not found");
  const composeFiles = files.map((file) => ({
    file,
    yaml: readFileSync(join(repoRoot, file), "utf8"),
  }));
  // A regex that stopped matching would otherwise pass here by finding nothing.
  for (const { file, yaml } of composeFiles) {
    const declared = yaml
      .split("\n")
      .filter((line) => line.trim().startsWith("image:")).length;
    assert.equal(imageRefs(yaml).length, declared, `unreadable image: ${file}`);
  }
  const images = composeFiles.flatMap(({ yaml }) => imageRefs(yaml));
  assert.ok(images.length > 5, `only ${images.length} images found`);
  const offenders = composeFiles.flatMap(({ file, yaml }) =>
    floatingImages(yaml).map((ref) => `${file}: ${ref}`),
  );
  assert.deepEqual(offenders, []);
});
