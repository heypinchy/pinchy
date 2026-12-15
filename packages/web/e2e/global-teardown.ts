import { e2eDbUrl } from "./shared/e2e-db";

const ADMIN_URL = e2eDbUrl("postgres");
const TEST_DB = "pinchy_test";

export default async function globalTeardown() {
  const postgres = (await import("postgres")).default;
  const sql = postgres(ADMIN_URL);
  await sql.unsafe(`DROP DATABASE IF EXISTS ${TEST_DB} WITH (FORCE)`);
  await sql.end();
}
