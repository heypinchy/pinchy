// Real-DB test for encrypting the gateway token at rest. Installs up to v0.11
// stored `openclaw_gateway_token` in plaintext; the boot migration has to turn
// that existing row into ciphertext without changing the token OpenClaw
// trusts. Mocking @/db would assert none of that.
import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createCipheriv, randomBytes } from "crypto";
import { rmSync, writeFileSync } from "fs";

// migrate-gateway-token reads OPENCLAW_CONFIG_PATH when it loads, so the
// path is set before the imports below run.
const { configDir, configPath } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");
  const { join } = await import("path");
  const configDir = mkdtempSync(join(tmpdir(), "pinchy-gateway-token-"));
  const configPath = join(configDir, "openclaw.json");
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  return { configDir, configPath };
});

import { db } from "@/db";
import { settings } from "@/db/schema";
import { encryptSettingAtRest, getSetting } from "@/lib/settings";
import { migrateGatewayTokenToDb } from "@/lib/migrate-gateway-token";
import { getOrCreateGatewayToken } from "@/lib/gateway-token-source";

const KEY = "openclaw_gateway_token";

function writeConfigToken(token: string) {
  writeFileSync(configPath, JSON.stringify({ gateway: { auth: { token } } }));
}

// Ciphertext in Pinchy's format under a key this install does not have.
function encryptWithForeignKey(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", randomBytes(32), iv);
  const ct = cipher.update(plaintext, "utf8", "hex") + cipher.final("hex");
  return `${iv.toString("hex")}:${cipher.getAuthTag().toString("hex")}:${ct}`;
}

async function storedRow() {
  const [row] = await db.select().from(settings).where(eq(settings.key, KEY));
  return row;
}

describe("gateway token at rest", () => {
  beforeEach(() => {
    // No openclaw.json unless a test writes one: the token comes from the
    // database alone.
    rmSync(configPath, { force: true });
  });

  afterAll(() => {
    rmSync(configDir, { recursive: true, force: true });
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

  it("leaves an encrypted row alone when asked to encrypt it at rest", async () => {
    await getOrCreateGatewayToken();
    const before = await storedRow();

    expect(await encryptSettingAtRest(KEY)).toBe(false);
    expect(await storedRow()).toEqual(before);
  });

  // A lost or replaced encryption key: the stored token is unreadable, and
  // openclaw.json carries the one OpenClaw trusts.
  it.each([
    ["encrypted under another key", encryptWithForeignKey("old-token")],
    ["malformed ciphertext", "00:00:00"],
  ])("replaces a stored token it cannot decrypt (%s) with the config token", async (_, value) => {
    await db.insert(settings).values({ key: KEY, value, encrypted: true });
    writeConfigToken("token-openclaw-trusts");

    expect(await getOrCreateGatewayToken()).toBe("token-openclaw-trusts");

    const row = await storedRow();
    expect(row.encrypted).toBe(true);
    expect(row.value).not.toContain("token-openclaw-trusts");
    expect(await getSetting(KEY)).toBe("token-openclaw-trusts");
  });
});
