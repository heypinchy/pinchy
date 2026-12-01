/**
 * Integration test for the 0085_purge_deleted_agent_leftovers migration.
 *
 * Before `softDeleteAgentRows` (#298), deactivating a user soft-deleted their
 * personal agents but left those agents' connection grants and Telegram
 * settings behind, the bot token included. A shared agent could keep them too,
 * where the cleanup after its deletion failed.
 *
 * The migration runs against rows the OLD code wrote (agent-rules/testing.md
 * § "Test Migrations Against Pre-Existing Data"): a fresh database has none.
 */

import { describe, expect, it } from "vitest";
import { db } from "@/db";
import {
  agentConnectionPermissions,
  agents,
  integrationConnections,
  settings,
  users,
} from "@/db/schema";
import { migrationStatements, runMigrationFile } from "@/test-helpers/run-migration-file";

const MIGRATION = "0085_purge_deleted_agent_leftovers.sql";

const DELETED_PERSONAL = "mig-0085-deleted-personal";
const DELETED_SHARED = "mig-0085-deleted-shared";
const DELETED = [DELETED_PERSONAL, DELETED_SHARED];
const LIVE = "mig-0085-live";
const CONNECTION = "mig-0085-connection";

const TELEGRAM_PREFIXES = [
  "telegram_bot_token:",
  "telegram_bot_username:",
  "telegram_conflict_disabled:",
];

function telegramKeysOf(agentId: string): string[] {
  return TELEGRAM_PREFIXES.map((prefix) => `${prefix}${agentId}`);
}

/** A deactivated user's personal agent, a deleted shared agent and a live one. */
async function seedAgents() {
  const [owner] = await db
    .insert(users)
    .values({ email: "mig-0085@test.local", name: "Deactivated" })
    .returning();
  const common = { model: "anthropic/claude-sonnet-4-6", greetingMessage: "Hi" };
  const deletedAt = new Date("2026-01-15T10:00:00Z");
  await db.insert(agents).values([
    {
      ...common,
      id: DELETED_PERSONAL,
      name: "Smithers",
      isPersonal: true,
      ownerId: owner.id,
      deletedAt,
    },
    { ...common, id: DELETED_SHARED, name: "Shared", deletedAt },
    { ...common, id: LIVE, name: "Live" },
  ]);
}

/** Bot tokens are stored encrypted, the other settings here are not. */
async function seedSettings(keys: string[]) {
  await db
    .insert(settings)
    .values(
      keys.map((key) => ({ key, value: "v", encrypted: key.startsWith("telegram_bot_token:") }))
    );
}

async function settingKeys(): Promise<string[]> {
  const rows = await db.select({ key: settings.key }).from(settings);
  return rows.map((row) => row.key);
}

async function seedGrants() {
  await db.insert(integrationConnections).values({
    id: CONNECTION,
    type: "odoo",
    name: "Migration 0085",
    credentials: "encrypted",
  });
  await db.insert(agentConnectionPermissions).values(
    [...DELETED, LIVE].map((agentId) => ({
      agentId,
      connectionId: CONNECTION,
      model: "sale.order",
      operation: "read",
    }))
  );
}

async function grantedAgentIds(): Promise<string[]> {
  const rows = await db
    .select({ agentId: agentConnectionPermissions.agentId })
    .from(agentConnectionPermissions);
  return rows.map((row) => row.agentId);
}

describe("0085 purge deleted agents' leftovers migration", () => {
  it("is one DELETE per table", () => {
    // The tests below that expect a row untouched would pass on an empty file.
    const statements = migrationStatements(MIGRATION);
    expect(statements).toHaveLength(2);
    expect(statements[0]).toMatch(/^DELETE FROM "agent_connection_permissions"/);
    expect(statements[1]).toMatch(/^DELETE FROM "settings"/);
  });

  it("removes deleted agents' connection grants and keeps a live agent's", async () => {
    await seedAgents();
    await seedGrants();

    await runMigrationFile(MIGRATION);

    expect(await grantedAgentIds()).toEqual([LIVE]);
  });

  it("removes all of the deleted agents' Telegram settings and keeps a live agent's", async () => {
    await seedAgents();
    await seedSettings([...DELETED, LIVE].flatMap(telegramKeysOf));

    await runMigrationFile(MIGRATION);

    const keys = await settingKeys();
    for (const key of DELETED.flatMap(telegramKeysOf)) expect(keys).not.toContain(key);
    expect(keys).toEqual(expect.arrayContaining(telegramKeysOf(LIVE)));
  });

  it("leaves every other setting alone, also one that merely looks similar", async () => {
    // `_` is a LIKE wildcard, and an id can be a prefix of another id.
    const others = [
      `telegram_bot_token:${DELETED_PERSONAL}-2`,
      `telegramXbotXtoken:${DELETED_PERSONAL}`,
      `other_setting:${DELETED_PERSONAL}`,
      "default_provider",
    ];
    await seedAgents();
    await seedSettings(others);

    await runMigrationFile(MIGRATION);

    expect(await settingKeys()).toEqual(expect.arrayContaining(others));
  });

  it("keeps the deleted agents' rows, which history and audit refer to", async () => {
    await seedAgents();

    await runMigrationFile(MIGRATION);

    const rows = await db.select({ id: agents.id }).from(agents);
    expect(rows.map((row) => row.id)).toEqual(expect.arrayContaining([...DELETED, LIVE]));
  });
});
