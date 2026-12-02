import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFINITION_FILE,
  e2eDbSources,
  findHardcodedPorts,
  readDefaultPort,
} from "./e2e-db-port.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file) => readFileSync(join(ROOT, file), "utf8");

test("finds the port in a connection URL, a number and a comment", () => {
  const source = [
    `const URL = "postgresql://pinchy:pinchy_dev@localhost:5433/pinchy_test";`,
    `const port = 5433;`,
    `// needs the database on 5433`,
  ].join("\n");

  assert.deepEqual(findHardcodedPorts(source, 5433), [1, 2, 3]);
});

test("ignores the digits inside a longer number or identifier", () => {
  const source = [
    `const embedding = 0.5433;`,
    `const big = 154330;`,
    `const id = "29ea51b1-67af-4fad-8864-f550c7543333";`,
    `const hash = "a5433f";`,
  ].join("\n");

  assert.deepEqual(findHardcodedPorts(source, 5433), []);
});

test("the corpus covers the standard suite's files", () => {
  const sources = e2eDbSources(ROOT);
  for (const file of [
    "packages/web/playwright.config.ts",
    "packages/web/e2e/global-setup.ts",
    "packages/web/e2e/global-teardown.ts",
    "packages/web/e2e/helpers.ts",
    "packages/web/e2e/23-accessibility.spec.ts",
    "packages/web/e2e/workspace-fs/workspace-fs.spec.ts",
    DEFINITION_FILE,
  ]) {
    assert.ok(sources.includes(file), `${file} is not scanned`);
  }
});

test("only the shared definition names the standard E2E Postgres port", () => {
  const port = readDefaultPort(read(DEFINITION_FILE));
  const offenders = e2eDbSources(ROOT)
    .filter((file) => file !== DEFINITION_FILE)
    .flatMap((file) =>
      findHardcodedPorts(read(file), port).map((line) => `${file}:${line}`),
    );

  assert.deepEqual(
    offenders,
    [],
    `These lines hard-code port ${port}. Use e2eDbUrl() from ${DEFINITION_FILE}, ` +
      `so E2E_DB_PORT moves the whole suite: global setup and teardown drop a ` +
      `database on whatever answers on the port they use.`,
  );
});

test("CI publishes its Postgres service on the default port", () => {
  const port = readDefaultPort(read(DEFINITION_FILE));

  assert.match(
    read(".github/workflows/ci.yml"),
    new RegExp(`^\\s*- ${port}:5432$`, "m"),
  );
});
