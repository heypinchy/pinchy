import type { RawSession } from "./classify-sessions";

/** Sessions per `sessions.list` page. OpenClaw sets no upper bound on `limit`. */
export const SESSIONS_PAGE_SIZE = 500;

// A runaway guard, not a product limit: 200 pages are 100,000 sessions of one agent.
const MAX_PAGES = 200;

interface SessionsListClient {
  sessions: { list(options?: Record<string, unknown>): Promise<unknown> };
}

// `sessions.list` is untyped wire output.
type SessionsListPage =
  { sessions?: unknown[]; hasMore?: boolean; nextOffset?: number | null } | undefined;

/**
 * Every session OpenClaw holds for one agent.
 *
 * Without paging, `sessions.list` returns the 100 most recent sessions of the
 * whole gateway — every agent, every user, cron and sub-agent runs included —
 * so on a busy install a user's older chats dropped out of Pinchy without a
 * trace. This asks for one agent and reads every page.
 *
 * The result is filtered to keys of the form `agent:<agentId>:…` as well, so
 * cross-agent isolation does not rest on OpenClaw honouring `agentId`.
 *
 * Throws when OpenClaw is unreachable.
 */
export async function listAgentSessions(
  client: SessionsListClient,
  agentId: string,
  /** `archived: true` lists the sessions OpenClaw archived instead of the live ones. */
  options: { archived?: boolean } = {}
): Promise<RawSession[]> {
  const sessions: RawSession[] = [];
  // Pages are offsets into a list OpenClaw sorts by last activity, so a chat
  // that gets a message between two requests can come twice. The first copy
  // wins; a duplicate would also give the chat list a duplicate React key.
  const seen = new Set<string>();
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const result = (await client.sessions.list({
      agentId,
      ...(options.archived ? { archived: true } : {}),
      limit: SESSIONS_PAGE_SIZE,
      offset,
    })) as SessionsListPage;
    for (const s of Array.isArray(result?.sessions) ? result.sessions : []) {
      const key = (s as RawSession | null)?.key;
      if (typeof key === "string" && key.split(":")[1] === agentId && !seen.has(key)) {
        seen.add(key);
        sessions.push(s as RawSession);
      }
    }
    const next = result?.nextOffset;
    if (result?.hasMore !== true || typeof next !== "number" || next <= offset) break;
    offset = next;
  }
  return sessions;
}
