import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { Chat } from "@/components/chat";
import { loadChatAgentName, loadChatPageAgent } from "@/lib/chats/load-chat-agent";
import { getOpenClawClient } from "@/server/openclaw-client";
import { classifyUserSessions, type RawSession } from "@/lib/chats/classify-sessions";
import { selectMostRecentWebChatId } from "@/lib/chats/select-most-recent-chat";

// This page is where sign-in lands, so it must not wait on OpenClaw for long.
// While OpenClaw applies a config change, sessions.list can sit for 15-35 s
// (the Odoo E2E job showed 15 s and 18.6 s right after a permission save), and
// the browser stays on /login with the navigation pending the whole time. A
// healthy but loaded Gateway answered within about 4.3 s, so past this budget we
// render the default chat, exactly as when OpenClaw is unreachable.
const SESSIONS_LIST_BUDGET_MS = 5_000;

async function listSessionsWithin(budgetMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("sessions.list over budget")), budgetMs);
  });
  try {
    return await Promise.race([getOpenClawClient().sessions.list({}), budget]);
  } finally {
    clearTimeout(timer);
  }
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ agentId: string }>;
}): Promise<Metadata> {
  const { agentId } = await params;
  return { title: (await loadChatAgentName(agentId)) ?? "Chat" };
}

export default async function ChatPage({
  params,
  searchParams,
}: {
  params: Promise<{ agentId: string }>;
  searchParams?: Promise<{ keep?: string }>;
}) {
  const { agentId } = await params;
  const { agent, userId, avatarUrl, canEdit, searchesKnowledge } = await loadChatPageAgent(agentId);

  // Where should a bare /chat/<agentId> land? (#508) The user's most-recently-
  // interacted chat — the sidebar links here when this device has no recorded
  // last-viewed chat. The switcher opens the legacy/default chat explicitly with
  // `?keep`, which skips the redirect so that chat stays reachable.
  const sp = searchParams ? await searchParams : {};
  let mostRecentChatId: string | null = null;
  if (sp.keep === undefined) {
    try {
      const raw = (await listSessionsWithin(SESSIONS_LIST_BUDGET_MS)) as
        { sessions?: RawSession[] } | undefined;
      const sessionsArr = Array.isArray(raw?.sessions) ? raw.sessions : [];
      const scoped = sessionsArr.filter(
        (s) => typeof s?.key === "string" && s.key.split(":")[1] === agentId
      );
      // Only web chats are a valid landing target, so no Telegram peers needed.
      const classified = classifyUserSessions(scoped, userId, new Set());
      mostRecentChatId = selectMostRecentWebChatId(classified);
    } catch {
      // OpenClaw unreachable or too slow — render the default chat rather than failing.
      mostRecentChatId = null;
    }
  }
  // redirect() throws NEXT_REDIRECT, so it must run OUTSIDE the try/catch above.
  if (mostRecentChatId) redirect(`/chat/${agentId}/${mostRecentChatId}`);

  return (
    <Chat
      key={agent.id}
      agentId={agent.id}
      agentName={agent.name}
      isPersonal={agent.isPersonal}
      avatarUrl={avatarUrl}
      canEdit={canEdit}
      searchesKnowledge={searchesKnowledge}
    />
  );
}
