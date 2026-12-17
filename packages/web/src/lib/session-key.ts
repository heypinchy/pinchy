/**
 * The OpenClaw session key for a user's direct conversation with an agent.
 *
 * Single source of truth for the formula `agent:{agentId}:direct:{userId}`
 * (optionally suffixed with `:{chatId}` for a named per-chat session, #508).
 * The WS router (`server/client-router.ts`) and any REST route that needs to
 * address the same conversation (e.g. the durable chat-error banner) MUST both
 * derive the key here so they can never drift onto different conversations.
 */
export function directSessionKey(agentId: string, userId: string, chatId?: string): string {
  const base = `agent:${agentId}:direct:${userId}`;
  return chatId ? `${base}:${chatId}` : base;
}

/**
 * The OpenClaw session key for one isolated Inbox-Agent run (#139).
 *
 * Keyed by the `processed_emails` ledger row so run ↔ ledger correlation is
 * one string comparison, and deliberately NOT in the `:direct:` namespace —
 * chat listing keys on `:direct:`, so an inbox run can never surface as a user
 * conversation. Sessions in this namespace are throwaway, but OpenClaw does
 * not treat `inbox:` as disposable and Pinchy keeps interactive sessions
 * forever (`session.maintenance.preserveRecent`): the run adapter deletes
 * each one once its run is over (`retireSession`).
 */
export function inboxSessionKey(agentId: string, ledgerId: string): string {
  return `agent:${agentId}:inbox:${ledgerId}`;
}

/**
 * The Pinchy user id a direct session key names, or undefined for any other
 * key. Captures only the userId segment: a `:<chatId>` can follow it (#508),
 * and the userId itself never contains a colon — a greedy `(.+)$` once
 * swallowed `<userId>:<chatId>` and mis-attributed audit rows.
 *
 * OpenClaw lowercases session keys, so for a key read back from the runtime
 * this is `lower(users.id)`; resolve it with `findUserIdIgnoringCase`.
 */
export function directSessionUserId(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  return /^agent:[^:]+:direct:([^:]+)/.exec(sessionKey)?.[1];
}

/**
 * The chat identifier to put in an audit row's `detail` in place of the session
 * key: the `:{chatId}` of a per-chat session, null for the default chat or any
 * key that is not a direct session. A web-chat session key embeds the raw
 * `users.id`, and `detail` is verbatim, immutable and out of crypto-erasure's
 * reach (#824). The run's user, where a row attributes one, is the row's
 * pseudonymized `actorId`.
 */
export function auditChatId(sessionKey: string | undefined): string | null {
  return directSessionChatId(sessionKey) ?? null;
}

/**
 * The chat a direct session key names: the `:{chatId}` suffix of a per-chat
 * session (#508), null for the default chat, undefined for a key that is not a
 * direct session at all. Chat ids are lowercase by `chatIdSchema`, so the id
 * compares equal to Pinchy's even though OpenClaw lowercases session keys.
 */
export function directSessionChatId(sessionKey: string | undefined): string | null | undefined {
  const parts = sessionKey?.split(":") ?? [];
  if (parts.length < 4 || parts[0] !== "agent" || parts[2] !== "direct") return undefined;
  if (!parts[1] || !parts[3]) return undefined;
  return parts.length > 4 ? parts.slice(4).join(":") : null;
}
