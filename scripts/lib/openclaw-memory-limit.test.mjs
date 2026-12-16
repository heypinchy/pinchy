import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

// OpenClaw 2026.12 picks its `lean` resource profile whenever the container's
// memory limit is below 8 GiB, and then admits worker growth only while usage
// stays under 85% of that limit. With the plugins Pinchy loads, the gateway's
// floor alone (no growth) measured 1799 MiB in the CI e2e stack. Under the old
// 2 GiB default the budget was 1741 MiB, so the gateway ran in permanent
// "memory pressure: critical": config.apply took 20 to 38 s instead of under
// 3 s, and agent dispatch, the wizard's settle check and registry reads timed
// out. These tests pin the limit that keeps the floor inside the budget, so the
// default cannot slide back to a value on which the stack is unusable.

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const COMPOSE = readFileSync(join(REPO_ROOT, "docker-compose.yml"), "utf8");
const DOCS = [
  "docs/src/content/docs/guides/customizing-deployment.mdx",
  "docs/src/content/docs/reference/environment-variables.mdx",
].map((rel) => ({ rel, text: readFileSync(join(REPO_ROOT, rel), "utf8") }));

const FLOOR_ONLY_USAGE_MIB = 1799;
const LEAN_BUDGET_SHARE = 0.85;
const MIN_USABLE_MIB = Math.ceil(FLOOR_ONLY_USAGE_MIB / LEAN_BUDGET_SHARE);
const MIN_DEFAULT_MIB = 3 * 1024;

function toMiB(value) {
  const match = /^(\d+(?:\.\d+)?)\s*([mg])$/i.exec(value.trim());
  assert.ok(match, `cannot read memory value "${value}"`);
  const amount = Number(match[1]);
  return match[2].toLowerCase() === "g" ? amount * 1024 : amount;
}

test("toMiB reads the compose and docs spellings", () => {
  assert.equal(toMiB("3g"), 3072);
  assert.equal(toMiB("1.5g"), 1536);
  assert.equal(toMiB("640m"), 640);
});

test("the OpenClaw container's default memory limit leaves headroom above the gateway's floor", () => {
  const match = /OPENCLAW_MEM_LIMIT:-([^}]+)\}/.exec(COMPOSE);
  assert.ok(match, "docker-compose.yml no longer reads OPENCLAW_MEM_LIMIT");
  assert.ok(
    toMiB(match[1]) >= MIN_DEFAULT_MIB,
    `OPENCLAW_MEM_LIMIT defaults to ${match[1]}, below ${MIN_DEFAULT_MIB} MiB`,
  );
});

for (const { rel, text } of DOCS) {
  test(`${rel} documents no OPENCLAW_MEM_LIMIT below what the gateway needs to start`, () => {
    const values = [
      ...text.matchAll(
        /OPENCLAW_MEM_LIMIT\s*(?:=|`\s*\|\s*`)\s*([0-9.]+[mg])/gi,
      ),
    ].map((m) => m[1]);
    assert.ok(values.length > 0, `${rel} does not mention OPENCLAW_MEM_LIMIT`);
    for (const value of values) {
      assert.ok(
        toMiB(value) >= MIN_USABLE_MIB,
        `${rel} shows OPENCLAW_MEM_LIMIT=${value}, below ${MIN_USABLE_MIB} MiB`,
      );
    }
  });
}
