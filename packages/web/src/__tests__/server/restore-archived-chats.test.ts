import { describe, it, expect, vi, beforeEach } from "vitest";

const { appendAuditLog, recordAuditFailure } = vi.hoisted(() => ({
  appendAuditLog: vi.fn(),
  recordAuditFailure: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ appendAuditLog }));
vi.mock("@/lib/audit-deferred", () => ({ recordAuditFailure }));
vi.mock("@/db", () => ({ db: {} }));

import { restoreArchivedChats } from "@/server/restore-archived-chats";

type Row = Record<string, unknown>;

function archived(n: number, archiveReason: string | undefined, agentId = "agent-1"): Row {
  return {
    key: `agent:${agentId}:direct:user-1:chat-${n}`,
    sessionId: `s-${n}`,
    archivedAt: 1_700_000_000_000,
    archiveReason,
    lifecycleRevision: `rev-${n}`,
  };
}

function fakeClient(rowsByAgent: Record<string, Row[]>, patchError?: Error) {
  const list = vi.fn(async (opts: { agentId: string }) => ({
    sessions: rowsByAgent[opts.agentId] ?? [],
    hasMore: false,
  }));
  const request = vi.fn(async () => {
    if (patchError) throw patchError;
    return { ok: true, payload: { ok: true } };
  });
  return { sessions: { list }, request };
}

const agentsList = [{ id: "agent-1", name: "Smithers" }];

describe("restoreArchivedChats", () => {
  beforeEach(() => {
    appendAuditLog.mockReset().mockResolvedValue(undefined);
    recordAuditFailure.mockReset();
  });

  it("asks OpenClaw for each agent's archived sessions", async () => {
    const client = fakeClient({});

    await restoreArchivedChats(client, async () => agentsList);

    expect(client.sessions.list).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: "agent-1", archived: true })
    );
  });

  it("restores chats OpenClaw archived for age or the session cap, guarded against concurrent changes", async () => {
    const client = fakeClient({
      "agent-1": [archived(1, "age-retention"), archived(2, "active-session-cap")],
    });

    const result = await restoreArchivedChats(client, async () => agentsList);

    expect(client.request).toHaveBeenCalledWith("sessions.patch", {
      key: "agent:agent-1:direct:user-1:chat-1",
      agentId: "agent-1",
      archived: false,
      expectedArchived: true,
      expectedSessionId: "s-1",
      expectedLifecycleRevision: "rev-1",
    });
    expect(client.request).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ restored: 2, failed: 0 });
  });

  it("restores chats archived as stale dashboard sessions", async () => {
    const client = fakeClient({ "agent-1": [archived(1, "stale-dashboard")] });

    await restoreArchivedChats(client, async () => agentsList);

    expect(client.request).toHaveBeenCalledTimes(1);
  });

  // Only user chats come back. An inbox run is one session per processed email,
  // and an idle Control-UI session is not a chat: both stay archived.
  it.each([
    ["an inbox run", "agent:agent-1:inbox:ledger-5", "age-retention"],
    ["a Control-UI session", "agent:agent-1:main", "stale-dashboard"],
    ["a direct key without a user", "agent:agent-1:direct:", "age-retention"],
  ])("leaves %s archived", async (_label, key, reason) => {
    const client = fakeClient({ "agent-1": [{ ...archived(1, reason), key }] });

    const result = await restoreArchivedChats(client, async () => agentsList);

    expect(client.request).not.toHaveBeenCalled();
    expect(result).toEqual({ restored: 0, failed: 0 });
  });

  // Somebody archived these on purpose (or we cannot tell): leave them alone.
  it.each([["manual"], ["restart-recovery"], [undefined], ["something-new"]])(
    "leaves a chat archived for reason %s",
    async (reason) => {
      const client = fakeClient({ "agent-1": [archived(1, reason)] });

      const result = await restoreArchivedChats(client, async () => agentsList);

      expect(client.request).not.toHaveBeenCalled();
      expect(result).toEqual({ restored: 0, failed: 0 });
    }
  );

  it("ignores rows that are not archived or belong to another agent", async () => {
    const notArchived = { ...archived(1, "age-retention"), archivedAt: undefined };
    const client = fakeClient({
      "agent-1": [notArchived, archived(2, "age-retention", "agent-2")],
    });

    await restoreArchivedChats(client, async () => agentsList);

    expect(client.request).not.toHaveBeenCalled();
  });

  it("writes one audit row per agent with the counts and a shared sweepId", async () => {
    const client = fakeClient({
      "agent-1": [archived(1, "age-retention"), archived(2, "active-session-cap")],
      "agent-2": [archived(3, "age-retention", "agent-2")],
    });

    await restoreArchivedChats(client, async () => [...agentsList, { id: "agent-2", name: "Ops" }]);

    expect(appendAuditLog).toHaveBeenCalledTimes(2);
    const [first] = appendAuditLog.mock.calls[0];
    const [second] = appendAuditLog.mock.calls[1];
    expect(first).toMatchObject({
      actorType: "system",
      eventType: "chat.sessions_restored",
      resource: "agent:agent-1",
      outcome: "success",
      detail: {
        agent: { id: "agent-1", name: "Smithers" },
        restored: 2,
        failed: 0,
        reasons: { "age-retention": 1, "active-session-cap": 1 },
      },
    });
    expect(first.detail.sweepId).toEqual(expect.any(String));
    expect(second.detail.sweepId).toBe(first.detail.sweepId);
  });

  it("writes no audit row when nothing was archived", async () => {
    await restoreArchivedChats(fakeClient({}), async () => agentsList);

    expect(appendAuditLog).not.toHaveBeenCalled();
  });

  it("counts a refused restore as failed and records it as a failure", async () => {
    const client = fakeClient(
      { "agent-1": [archived(1, "age-retention")] },
      new Error("Session changed. Refresh the session list.")
    );

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await restoreArchivedChats(client, async () => agentsList);

    expect(result).toEqual({ restored: 0, failed: 1 });
    // The reason is what makes a restore refused on every reconnect diagnosable.
    expect(warn).toHaveBeenCalledWith(
      "[restore-archived-chats]",
      expect.stringContaining("agent:agent-1:direct:user-1:chat-1"),
      "Session changed. Refresh the session list."
    );
    warn.mockRestore();
    expect(appendAuditLog.mock.calls[0][0]).toMatchObject({
      outcome: "failure",
      detail: { restored: 0, failed: 1 },
    });
  });

  it("hands a failed audit write to recordAuditFailure", async () => {
    appendAuditLog.mockRejectedValue(new Error("db down"));
    const client = fakeClient({ "agent-1": [archived(1, "age-retention")] });

    await restoreArchivedChats(client, async () => agentsList);

    expect(recordAuditFailure).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ eventType: "chat.sessions_restored" })
    );
  });

  it("goes on with the next agent when listing one fails", async () => {
    const client = fakeClient({ "agent-2": [archived(3, "age-retention", "agent-2")] });
    client.sessions.list.mockRejectedValueOnce(new Error("unreachable"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await restoreArchivedChats(client, async () => [
      ...agentsList,
      { id: "agent-2", name: "Ops" },
    ]);

    expect(result).toEqual({ restored: 1, failed: 0 });
    warn.mockRestore();
  });
});

describe("restoreArchivedChatsOnConnect", () => {
  it("logs a failed run instead of rejecting the connected handler", async () => {
    const { restoreArchivedChatsOnConnect } = await import("@/server/restore-archived-chats");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      restoreArchivedChatsOnConnect(fakeClient({}), async () => {
        throw new Error("database is locked");
      })
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      "[restore-archived-chats]",
      "failed to restore archived chats:",
      "database is locked"
    );
    warn.mockRestore();
  });

  it("does not start a second run while one is still going", async () => {
    const { restoreArchivedChatsOnConnect } = await import("@/server/restore-archived-chats");
    let release!: (agents: { id: string; name: string }[]) => void;
    const listAgents = vi.fn(
      () => new Promise<{ id: string; name: string }[]>((resolve) => (release = resolve))
    );

    const first = restoreArchivedChatsOnConnect(fakeClient({}), listAgents);
    await restoreArchivedChatsOnConnect(fakeClient({}), listAgents);
    release([]);
    await first;

    expect(listAgents).toHaveBeenCalledTimes(1);
  });
});
