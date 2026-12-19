import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { getAgentWithAccess } from "@/lib/agent-access";
import { getOpenClawClient } from "@/server/openclaw-client";
import { listUserAgentChats } from "@/lib/chats/list-user-agent-chats";
import { firstUserMessageTitle } from "@/lib/chats/first-user-message-title";
import { getCachedChatTitle, setCachedChatTitle } from "@/lib/chats/title-cache";
import { runWithConcurrency } from "@/lib/concurrency";
import { errorLine } from "@/lib/log-line";
import type { RawHistoryMessage } from "@/lib/chats/telegram-transcript";
import type { ChatListItem } from "@/lib/schemas/sessions";

type RouteContext = { params: Promise<{ agentId: string }> };

// How many trailing history entries to read when deriving a title — we only
// need the FIRST user message, but OpenClaw returns the newest entries, so we
// pull a small window that reliably contains the opening turn of short chats.
const TITLE_HISTORY_LIMIT = 30;

// Every unlabeled web chat needs one `sessions.history` RPC against OpenClaw
// to derive its title. Bounding how many run at once keeps a dropdown open
// on an agent with 100+ unlabeled chats from firing 100+ simultaneous RPCs.
const TITLE_FETCH_CONCURRENCY = 5;

/**
 * Derive a labelless web chat's title from its first user message, with a brief
 * cache (see `@/lib/chats/title-cache`). Returns `null` (the date-fallback
 * signal) when the chat has no usable user message or its history can't be
 * read — a title is a convenience, never a reason to fail the whole list.
 */
async function deriveWebChatTitle(sessionKey: string, sessionId: string): Promise<string | null> {
  const cached = getCachedChatTitle(sessionId);
  if (cached !== undefined) return cached;

  let title: string | null = null;
  try {
    const raw = (await getOpenClawClient().sessions.history(sessionKey, {
      limit: TITLE_HISTORY_LIMIT,
    })) as { messages?: RawHistoryMessage[] } | undefined;
    title = firstUserMessageTitle(raw?.messages ?? []);
  } catch {
    // History unreachable — fall back to the date-stamped label client-side.
    title = null;
  }

  setCachedChatTitle(sessionId, title);
  return title;
}

/**
 * List the requesting user's own chats with this agent. Read-only overview for
 * the Chats UI — the authorization boundary lives in `classifyUserSessions`,
 * which fails closed on anything it can't positively attribute to this user.
 */
// audit-exempt: read-only chats list — no state change.
export const GET = withAuth<RouteContext>(async (_request, { params }, session) => {
  const { agentId } = await params;

  const agentOrError = await getAgentWithAccess(agentId, session.user.id!, session.user.role);
  if (agentOrError instanceof NextResponse) return agentOrError;

  const userId = session.user.id!;

  // Shared, authorized enumeration of the user's own chats (web + linked
  // Telegram peers). Throws when OpenClaw is unreachable / mid-reconnect — 502
  // (not 500) so the client can surface a retryable "couldn't load chats" toast.
  let classified: Awaited<ReturnType<typeof listUserAgentChats>>["chats"];
  let labelByKey: Map<string, string | null>;
  try {
    ({ chats: classified, labelByKey } = await listUserAgentChats(agentId, userId));
  } catch (err) {
    // The response stays generic; the log is the only place that says why.
    console.error(
      `[agent-chats] could not list chats for agent ${agentOrError.id}: ${errorLine(err)}`
    );
    return NextResponse.json({ error: "Failed to load chats" }, { status: 502 });
  }

  // Carry the human-readable title and sort by recency so the most recent
  // conversation surfaces first. The internal session `key` stays server-side —
  // the client only needs the fields in `ChatListItem`.
  //
  // Title precedence: the saved session label wins; otherwise, for the user's
  // OWN web chats, derive it from the first user message. Telegram chats keep
  // their label/null (their transcript has a dedicated endpoint), and labelled
  // chats never trigger a history read. Bounded fan-out (see
  // TITLE_FETCH_CONCURRENCY above) — a plain Promise.all would fire one RPC
  // per unlabeled chat all at once.
  const chats: ChatListItem[] = (
    await runWithConcurrency(
      classified.map((c) => async () => {
        const label = labelByKey.get(c.key) ?? null;
        let title = label;
        if (!title && c.origin === "web") {
          title = await deriveWebChatTitle(c.key, c.sessionId);
        }
        return {
          chatId: c.chatId,
          sessionId: c.sessionId,
          origin: c.origin,
          writable: c.writable,
          title,
          lastInteractionAt: c.lastInteractionAt,
        };
      }),
      TITLE_FETCH_CONCURRENCY
    )
  ).sort((a, b) => b.lastInteractionAt - a.lastInteractionAt);

  return NextResponse.json({ chats });
});
