import { describe, it, expect, vi } from "vitest";

import { listAgentSessions, SESSIONS_PAGE_SIZE } from "@/lib/chats/list-agent-sessions";

function session(n: number, agentId = "agent-1") {
  return { key: `agent:${agentId}:direct:user-1:chat-${n}`, sessionId: `s-${n}` };
}

describe("listAgentSessions", () => {
  it("asks OpenClaw for this agent's sessions only", async () => {
    const list = vi.fn().mockResolvedValue({ sessions: [session(1)], hasMore: false });

    await listAgentSessions({ sessions: { list } }, "agent-1");

    expect(list).toHaveBeenCalledWith({ agentId: "agent-1", limit: SESSIONS_PAGE_SIZE, offset: 0 });
  });

  it("asks for archived sessions when told to", async () => {
    const list = vi.fn().mockResolvedValue({ sessions: [], hasMore: false });

    await listAgentSessions({ sessions: { list } }, "agent-1", { archived: true });

    expect(list).toHaveBeenCalledWith({
      agentId: "agent-1",
      archived: true,
      limit: SESSIONS_PAGE_SIZE,
      offset: 0,
    });
  });

  it("reads every page, so chats past OpenClaw's default limit of 100 stay listed", async () => {
    // Unpaged, sessions.list returns the 100 most recent sessions of the whole
    // gateway: on a busy install a user's older chats silently dropped out.
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [session(1), session(2)], hasMore: true, nextOffset: 2 })
      .mockResolvedValueOnce({ sessions: [session(3)], hasMore: false, nextOffset: null });

    const sessions = await listAgentSessions({ sessions: { list } }, "agent-1");

    expect(sessions.map((s) => s.sessionId)).toEqual(["s-1", "s-2", "s-3"]);
    expect(list).toHaveBeenNthCalledWith(2, {
      agentId: "agent-1",
      limit: SESSIONS_PAGE_SIZE,
      offset: 2,
    });
  });

  it("lists a session only once when a newer message moves it across a page boundary", async () => {
    // Pages are offsets into a list sorted by last activity: a chat that gets a
    // message between two requests shifts the list, and one row comes twice.
    const list = vi
      .fn()
      .mockResolvedValueOnce({ sessions: [session(1), session(2)], hasMore: true, nextOffset: 2 })
      .mockResolvedValueOnce({ sessions: [session(2), session(3)], hasMore: false });

    const sessions = await listAgentSessions({ sessions: { list } }, "agent-1");

    expect(sessions.map((s) => s.key)).toEqual([session(1).key, session(2).key, session(3).key]);
  });

  it("keeps only sessions whose key names this agent", async () => {
    const list = vi
      .fn()
      .mockResolvedValue({ sessions: [session(1), session(2, "agent-2"), { key: 7 }, null] });

    const sessions = await listAgentSessions({ sessions: { list } }, "agent-1");

    expect(sessions.map((s) => s.sessionId)).toEqual(["s-1"]);
  });

  it("stops when OpenClaw does not move the offset forward", async () => {
    const list = vi
      .fn()
      .mockResolvedValue({ sessions: [session(1)], hasMore: true, nextOffset: 0 });

    const sessions = await listAgentSessions({ sessions: { list } }, "agent-1");

    expect(list).toHaveBeenCalledTimes(1);
    expect(sessions).toHaveLength(1);
  });

  it("propagates OpenClaw failures", async () => {
    const list = vi.fn().mockRejectedValue(new Error("OpenClaw WS disconnected"));
    await expect(listAgentSessions({ sessions: { list } }, "agent-1")).rejects.toThrow();
  });
});
