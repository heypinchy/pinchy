import { describe, it, expect, vi, beforeEach } from "vitest";

const { appendAuditLog, recordAuditFailure } = vi.hoisted(() => ({
  appendAuditLog: vi.fn(),
  recordAuditFailure: vi.fn(),
}));
vi.mock("@/lib/audit", () => ({ appendAuditLog }));
vi.mock("@/lib/audit-deferred", () => ({ recordAuditFailure }));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/server/inbox-sweep-deps", () => ({ retireInboxRun: vi.fn() }));

import { retireInboxBacklog, type RetireInboxBacklogDeps } from "@/server/retire-inbox-backlog";

const AGENT = "agent-1";
const FINAL = "11111111-1111-4111-8111-111111111111";
const DEFERRED = "22222222-2222-4222-8222-222222222222";
const PENDING_USAGE = "33333333-3333-4333-8333-333333333333";
const MISSING = "44444444-4444-4444-8444-444444444444";
const ARCHIVED_FINAL = "55555555-5555-4555-8555-555555555555";

const inboxKey = (ledgerId: string, agentId = AGENT) => `agent:${agentId}:inbox:${ledgerId}`;

type Row = { key: string; sessionId?: string };

function fakeClient(live: Row[], archived: Row[] = []) {
  const list = vi.fn(async (opts: { archived?: boolean }) => ({
    sessions: opts.archived ? archived : live,
    hasMore: false,
  }));
  return { sessions: { list } };
}

const agentsList = [{ id: AGENT, name: "Inbox Agent" }];

function makeDeps(
  statuses: Record<string, string>,
  overrides: Partial<RetireInboxBacklogDeps> = {}
): RetireInboxBacklogDeps & {
  ledgerStatuses: ReturnType<typeof vi.fn>;
  retire: ReturnType<typeof vi.fn>;
} {
  return {
    ledgerStatuses: vi.fn(async (ids: string[]) => {
      const known = new Map(Object.entries(statuses));
      return new Map(ids.flatMap((id) => (known.has(id) ? [[id, known.get(id)!]] : [])));
    }),
    retire: vi.fn(async () => {}),
    ...overrides,
  } as never;
}

describe("retireInboxBacklog", () => {
  beforeEach(() => {
    appendAuditLog.mockReset().mockResolvedValue(undefined);
    recordAuditFailure.mockReset();
  });

  it("removes the sessions of finished runs and of runs with no ledger row, and keeps the rest", async () => {
    const client = fakeClient(
      [
        { key: inboxKey(FINAL), sessionId: "s-final" },
        { key: inboxKey(DEFERRED), sessionId: "s-deferred" },
        { key: inboxKey(PENDING_USAGE), sessionId: "s-pending" },
        { key: inboxKey(MISSING), sessionId: "s-missing" },
      ],
      [{ key: inboxKey(ARCHIVED_FINAL), sessionId: "s-archived" }]
    );
    const deps = makeDeps(
      {
        [FINAL]: "done",
        [DEFERRED]: "processing",
        [PENDING_USAGE]: "no_action",
        [ARCHIVED_FINAL]: "failed",
      },
      {
        retire: vi.fn(async (run: { sessionKey: string }) => {
          if (run.sessionKey === inboxKey(PENDING_USAGE)) {
            throw new Error("its usage could not be recorded");
          }
        }),
      }
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await retireInboxBacklog(client, async () => agentsList, deps);
    warn.mockRestore();

    const retired = deps.retire.mock.calls.map(([run]) => run.sessionKey);
    expect(retired).toEqual(
      expect.arrayContaining([
        inboxKey(FINAL),
        inboxKey(MISSING),
        inboxKey(ARCHIVED_FINAL),
        inboxKey(PENDING_USAGE),
      ])
    );
    // A run still processing (running now, or deferred to retry in the same
    // session) is never touched.
    expect(retired).not.toContain(inboxKey(DEFERRED));
    expect(deps.retire).toHaveBeenCalledWith({
      agentId: AGENT,
      sessionKey: inboxKey(ARCHIVED_FINAL),
      sessionId: "s-archived",
    });
    // The session whose usage could not be recorded stays (retire threw).
    expect(result).toEqual({ retired: 3, kept: 1 });
  });

  it("asks the ledger about every inbox session of the agent, live and archived", async () => {
    const client = fakeClient([{ key: inboxKey(FINAL) }], [{ key: inboxKey(ARCHIVED_FINAL) }]);
    const deps = makeDeps({});

    await retireInboxBacklog(client, async () => agentsList, deps);

    expect(client.sessions.list).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: AGENT, archived: true })
    );
    expect(deps.ledgerStatuses.mock.calls.flatMap(([ids]) => ids).sort()).toEqual(
      [FINAL, ARCHIVED_FINAL].sort()
    );
  });

  // Only Pinchy's own run keys: a chat, a ledger id Pinchy never writes, or a
  // longer key under inbox: is not a finished run of ours.
  it.each([
    ["a user chat", `agent:${AGENT}:direct:user-1`],
    ["a non-uuid ledger id", `agent:${AGENT}:inbox:smoke-inbox`],
    ["a nested inbox key", `agent:${AGENT}:inbox:${FINAL}:extra`],
    ["another agent's inbox run", inboxKey(FINAL, "agent-2")],
  ])("leaves %s alone", async (_label, key) => {
    const client = fakeClient([{ key }]);
    const deps = makeDeps({ [FINAL]: "done" });

    const result = await retireInboxBacklog(client, async () => agentsList, deps);

    expect(deps.retire).not.toHaveBeenCalled();
    expect(result).toEqual({ retired: 0, kept: 0 });
  });

  it("keeps every session when the ledger can't be read", async () => {
    const client = fakeClient([{ key: inboxKey(FINAL) }, { key: inboxKey(MISSING) }]);
    const deps = makeDeps({}, { ledgerStatuses: vi.fn().mockRejectedValue(new Error("db down")) });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await retireInboxBacklog(client, async () => agentsList, deps);
    warn.mockRestore();

    // An unreadable ledger must not read as "no ledger row": nothing is removed.
    expect(deps.retire).not.toHaveBeenCalled();
  });

  it("writes one audit row per agent with the counts and a shared sweepId", async () => {
    const client = fakeClient([{ key: inboxKey(FINAL) }, { key: inboxKey(MISSING) }]);
    const deps = makeDeps({ [FINAL]: "done" });

    await retireInboxBacklog(
      client,
      async () => [
        { id: AGENT, name: "Inbox Agent" },
        { id: "agent-2", name: "Other" },
      ],
      deps
    );

    expect(appendAuditLog).toHaveBeenCalledTimes(1);
    expect(appendAuditLog.mock.calls[0][0]).toMatchObject({
      actorType: "system",
      actorId: "retire-inbox-backlog",
      eventType: "inbox.sessions_retired",
      resource: `agent:${AGENT}`,
      outcome: "success",
      detail: {
        agent: { id: AGENT, name: "Inbox Agent" },
        retired: 2,
        kept: 0,
        sweepId: expect.any(String),
      },
    });
  });

  it("records a failure outcome when a session could not be removed", async () => {
    const client = fakeClient([{ key: inboxKey(FINAL) }]);
    const deps = makeDeps(
      { [FINAL]: "done" },
      { retire: vi.fn().mockRejectedValue(new Error("gateway refused")) }
    );
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await retireInboxBacklog(client, async () => agentsList, deps);

    expect(warn).toHaveBeenCalledWith(
      "[retire-inbox-backlog]",
      expect.stringContaining(inboxKey(FINAL)),
      "gateway refused"
    );
    warn.mockRestore();
    expect(result).toEqual({ retired: 0, kept: 1 });
    expect(appendAuditLog.mock.calls[0][0]).toMatchObject({
      outcome: "failure",
      detail: { retired: 0, kept: 1 },
    });
  });

  it("hands a failed audit write to recordAuditFailure", async () => {
    appendAuditLog.mockRejectedValue(new Error("db down"));
    const client = fakeClient([{ key: inboxKey(MISSING) }]);

    await retireInboxBacklog(client, async () => agentsList, makeDeps({}));

    expect(recordAuditFailure).toHaveBeenCalledTimes(1);
  });

  it("writes no audit row when there was nothing to remove", async () => {
    await retireInboxBacklog(fakeClient([]), async () => agentsList, makeDeps({}));

    expect(appendAuditLog).not.toHaveBeenCalled();
  });

  it("goes on with the next agent when listing one fails", async () => {
    const client = fakeClient([{ key: inboxKey(MISSING, "agent-2") }]);
    client.sessions.list.mockRejectedValueOnce(new Error("unreachable"));
    const deps = makeDeps({});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await retireInboxBacklog(
      client,
      async () => [
        { id: AGENT, name: "Inbox Agent" },
        { id: "agent-2", name: "Other" },
      ],
      deps
    );
    warn.mockRestore();

    expect(result).toEqual({ retired: 1, kept: 0 });
  });
});

describe("retireInboxBacklogOnConnect", () => {
  it("does not start a second run while one is still going", async () => {
    const { retireInboxBacklogOnConnect } = await import("@/server/retire-inbox-backlog");
    let release!: () => void;
    const listAgents = vi.fn(
      () =>
        new Promise<{ id: string; name: string }[]>((resolve) => {
          release = () => resolve([]);
        })
    );
    const deps = makeDeps({});

    const first = retireInboxBacklogOnConnect(fakeClient([]) as never, listAgents, deps);
    await retireInboxBacklogOnConnect(fakeClient([]) as never, listAgents, deps);
    release();
    await first;

    expect(listAgents).toHaveBeenCalledTimes(1);
  });

  // Right after a connect the gateway can answer before the plugin that reads
  // a run's usage has registered its methods; every session is then kept.
  // Pinchy starts with exactly that connect, so without a retry the backlog
  // would stay until a connect that happens to win the race.
  it("tries again later while sessions are kept, and stops after the last retry", async () => {
    const { retireInboxBacklogOnConnect, RETRY_DELAYS_MS } =
      await import("@/server/retire-inbox-backlog");
    vi.useFakeTimers();
    try {
      const client = fakeClient([{ key: inboxKey(MISSING) }]);
      const deps = makeDeps({}, { retire: vi.fn().mockRejectedValue(new Error("unknown method")) });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});

      await retireInboxBacklogOnConnect(client as never, async () => agentsList, deps);
      expect(deps.retire).toHaveBeenCalledTimes(1);

      for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(deps.retire).toHaveBeenCalledTimes(i + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(deps.retire).toHaveBeenCalledTimes(i + 2);
      }
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(deps.retire).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
      warn.mockRestore();
      log.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("schedules no retry once nothing is kept, and a new connect replaces a pending one", async () => {
    const { retireInboxBacklogOnConnect, RETRY_DELAYS_MS } =
      await import("@/server/retire-inbox-backlog");
    vi.useFakeTimers();
    try {
      const client = fakeClient([{ key: inboxKey(MISSING) }]);
      const retire = vi.fn().mockRejectedValueOnce(new Error("unknown method"));
      const deps = makeDeps({}, { retire });
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const log = vi.spyOn(console, "log").mockImplementation(() => {});

      await retireInboxBacklogOnConnect(client as never, async () => agentsList, deps);
      // A reconnect before the retry is due runs now, succeeds, and cancels it.
      await retireInboxBacklogOnConnect(client as never, async () => agentsList, deps);
      expect(retire).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS.reduce((a, b) => a + b, 0));
      expect(retire).toHaveBeenCalledTimes(2);
      warn.mockRestore();
      log.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("logs a failed run instead of rejecting the connected handler", async () => {
    const { retireInboxBacklogOnConnect } = await import("@/server/retire-inbox-backlog");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      retireInboxBacklogOnConnect(
        fakeClient([]) as never,
        async () => {
          throw new Error("database is locked");
        },
        makeDeps({})
      )
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      "[retire-inbox-backlog]",
      expect.stringContaining("run failed"),
      "database is locked"
    );
    warn.mockRestore();
  });
});
