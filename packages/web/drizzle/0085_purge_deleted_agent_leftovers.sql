-- Deleting an agent removes its connection grants and Telegram settings since
-- #298 (`softDeleteAgentRows`). Agents deleted before that still have both, the
-- bot token included: the FK cascade on the grants only fires on a hard delete,
-- and settings have no FK. Readers skip deleted agents, so nothing acts on
-- these rows, but no admin can see or remove them either.
--
-- Not reversible, and nothing needs it to be: no code path restores a deleted
-- agent. The agent row stays, history and audit refer to it.
-- Pinned against rows the old code wrote in
-- migration-purge-deleted-agent-leftovers.integration.test.ts.
DELETE FROM "agent_connection_permissions"
USING "agents"
WHERE "agent_connection_permissions"."agent_id" = "agents"."id"
  AND "agents"."deleted_at" IS NOT NULL;
--> statement-breakpoint
DELETE FROM "settings"
USING "agents"
WHERE "agents"."deleted_at" IS NOT NULL
  AND "settings"."key" IN (
    'telegram_bot_token:' || "agents"."id",
    'telegram_bot_username:' || "agents"."id",
    'telegram_conflict_disabled:' || "agents"."id"
  );
