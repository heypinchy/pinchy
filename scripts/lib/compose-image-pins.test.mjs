import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { trackedFilesIn } from "./tracked-files.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * `image:` refs that resolve to whatever upstream published last: no tag, or
 * `:latest`. A tag Compose interpolates (`${PINCHY_VERSION}`) is the operator's
 * choice, and a digest cannot move.
 */
function floatingImages(yaml) {
  return [...yaml.matchAll(/^\s*image:\s*["']?([^\s"'#]+)/gm)]
    .map((match) => match[1])
    .filter((ref) => {
      if (ref.includes("@sha256:") || ref.includes("${")) return false;
      const name = ref.slice(ref.lastIndexOf("/") + 1);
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
  const offenders = files.flatMap((file) =>
    floatingImages(readFileSync(join(repoRoot, file), "utf8")).map(
      (ref) => `${file}: ${ref}`,
    ),
  );
  assert.deepEqual(offenders, []);
});
