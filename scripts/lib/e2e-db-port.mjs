/**
 * Drift guard for the standard E2E suite's Postgres port.
 *
 * The port is defined once, in `packages/web/e2e/shared/e2e-db.ts`, and
 * `E2E_DB_PORT` moves it. A second hard-coded copy would stay on the default
 * while the rest of the suite moved — and global setup and teardown drop a
 * database on whatever answers on their port, so on a developer machine that
 * copy talks to somebody else's Postgres.
 *
 * Comments count too: one that names the port goes stale the moment somebody
 * sets the override, and none needs to.
 */

import { execFileSync } from "node:child_process";

export const DEFINITION_FILE = "packages/web/e2e/shared/e2e-db.ts";

const SCANNED_PATHSPECS = [
  "packages/web/e2e",
  ":(glob)packages/web/**/playwright*.config.ts",
];

// Text sources only: the digits can turn up by chance in a binary fixture.
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|json|ya?ml|sh)$/;

/**
 * Repo-relative paths of the E2E sources and Playwright configs. Asks git, and
 * lets it throw: an empty corpus would turn the guard green forever.
 *
 * @param {string} root absolute path to the repository
 * @returns {string[]}
 */
export function e2eDbSources(root) {
  return execFileSync(
    "git",
    [
      "ls-files",
      "-z",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      ...SCANNED_PATHSPECS,
    ],
    { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  )
    .split("\0")
    .filter((file) => SOURCE_FILE.test(file));
}

/** 1-based numbers of the lines that name `port` as a number of its own. */
export function findHardcodedPorts(source, port) {
  const standalone = new RegExp(`(?<![\\w.])${port}(?!\\w)`);
  return source
    .split("\n")
    .flatMap((line, index) => (standalone.test(line) ? [index + 1] : []));
}

/** The default port, read from the shared definition's source. */
export function readDefaultPort(definitionSource) {
  const match = definitionSource.match(
    /^export const DEFAULT_E2E_DB_PORT = (\d+);$/m,
  );
  if (!match) {
    throw new Error(
      `${DEFINITION_FILE} no longer declares DEFAULT_E2E_DB_PORT as a literal`,
    );
  }
  return Number(match[1]);
}
