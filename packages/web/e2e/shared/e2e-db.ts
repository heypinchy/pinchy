// The standard E2E suite's Postgres (playwright.config.ts), and the only place
// that names its port. Set E2E_DB_PORT when something else on this machine owns
// the default: global setup and teardown drop `pinchy_test` on whatever answers
// there. `scripts/lib/e2e-db-port.test.mjs` fails on a second copy of the port.

export const DEFAULT_E2E_DB_PORT = 5433;

function e2eDbPort(): number {
  const value = process.env.E2E_DB_PORT;
  if (!value) return DEFAULT_E2E_DB_PORT;
  const port = Number(value);
  // No fallback to the default: that is the server the override avoids.
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error(`E2E_DB_PORT must be a port number from 1 to 65535, got "${value}"`);
  }
  return port;
}

export function e2eDbUrl(database = "pinchy_test"): string {
  return `postgresql://pinchy:pinchy_dev@localhost:${e2eDbPort()}/${database}`;
}
