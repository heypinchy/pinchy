import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { agents, channelLinks, settings } from "@/db/schema";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The settings key an agent's Telegram bot token is stored under. */
export const TELEGRAM_BOT_TOKEN_PREFIX = "telegram_bot_token:";

/**
 * Remove every Telegram pairing if no live agent has a bot any more, and say
 * how many went.
 *
 * Call it after taking a bot away. A pairing that outlives the last bot would
 * let its Telegram account straight back in through a bot connected later,
 * without pairing again (#476). A bot token stored for a soft-deleted agent is
 * no bot: the config build skips deleted agents, so nothing polls it.
 *
 * Inside a transaction, pass `tx`, so it sees the caller's own writes and the
 * pairings come back with them on a rollback.
 */
export async function clearTelegramLinksWithoutBot(
  executor: typeof db | Transaction
): Promise<number> {
  const remainingBots = await executor
    .select({ agentId: agents.id })
    .from(agents)
    .innerJoin(settings, eq(settings.key, sql`${TELEGRAM_BOT_TOKEN_PREFIX} || ${agents.id}`))
    .where(and(isNull(agents.deletedAt), ne(settings.value, "")))
    .limit(1);
  if (remainingBots.length > 0) return 0;

  const cleared = await executor
    .delete(channelLinks)
    .where(eq(channelLinks.channel, "telegram"))
    .returning({ id: channelLinks.id });
  return cleared.length;
}
