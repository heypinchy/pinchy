// Real-DB test for encrypting the gateway token at rest. Installs up to v0.11
// stored `openclaw_gateway_token` in plaintext; the boot migration has to turn
// that existing row into ciphertext without changing the token OpenClaw
// trusts. Mocking @/db would assert none of that.
import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import { settings } from "@/db/schema";
import { migrateGatewayTokenToDb } from "@/lib/migrate-gateway-token";
import { getOrCreateGatewayToken } from "@/lib/gateway-token-source";

const KEY = "openclaw_gateway_token";

async function storedRow() {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
  return row;
}

describe("gateway token at rest", () => {
  beforeEach(() => {
    // No openclaw.json: the token must come from the database alone.
    process.env.OPENCLAW_CONFIG_PATH = "/nonexistent/openclaw.json";
  });

  it("encrypts a plaintext token an earlier version stored, keeping its value", async () => {
    await db.insert(settings).values({ key: KEY, value: "legacy-plain-token", encrypted: false });

    await migrateGatewayTokenToDb();

    const row = await storedRow();
    expect(row.encrypted).toBe(true);
    expect(row.value).not.toContain("legacy-plain-token");
    expect(await getOrCreateGatewayToken()).toBe("legacy-plain-token");
  });

  it("leaves an already encrypted token alone on the next boot", async () => {
    await db.insert(settings).values({ key: KEY, value: "legacy-plain-token", encrypted: false });
    await migrateGatewayTokenToDb();
    const first = await storedRow();

    await migrateGatewayTokenToDb();

    expect(await storedRow()).toEqual(first);
  });

  it("stores a newly generated token encrypted", async () => {
    const token = await getOrCreateGatewayToken();

    const row = await storedRow();
    expect(row.encrypted).toBe(true);
    expect(row.value).not.toContain(token);
    expect(await getOrCreateGatewayToken()).toBe(token);
  });

  it("leaves other plaintext settings as they are", async () => {
    await db
      .insert(settings)
      .values({ key: "org.timezone", value: "Europe/Vienna", encrypted: false });

    await migrateGatewayTokenToDb();

    const [row] = await db.select().from(settings).where(eq(settings.key, "org.timezone"));
    expect(row).toMatchObject({ value: "Europe/Vienna", encrypted: false });
  });
});
