// Unit tests for the sweep's production dependency wiring.
//
// The sweep engine and the OpenClaw run adapter are both covered by their own
// tests against injected fakes. What is proven here is the seam between them:
// the two dependencies this module builds for real (the agent's model, read
// from Pinchy's DB; the runtime-readiness gate, asked of the live Gateway).
//
// The readiness gate carries a load-bearing decision — see the guard below.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockAgentFindFirst, mockRecordUsage } = vi.hoisted(() => ({
  mockAgentFindFirst: vi.fn(),
  mockRecordUsage: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: { query: { agents: { findFirst: mockAgentFindFirst } } },
}));

vi.mock("@/lib/usage-per-turn", () => ({
  recordSessionTurnsUsage: mockRecordUsage,
}));

import { createEmailPort } from "@/lib/email-workflows/port";
import {
  buildSweepDeps,
  createAgentReadinessGate,
  loadAgentModel,
  retireInboxRun,
} from "@/server/inbox-sweep-deps";

/** The slice of the gateway client the sweep's deps actually touch. */
function makeClient(overrides: Record<string, unknown> = {}) {
  return {
    chat: vi.fn(),
    chatAbort: vi.fn(),
    isConnected: true,
    hasMethod: vi.fn().mockReturnValue(true),
    agents: { list: vi.fn().mockResolvedValue({ agents: [] }) },
    ...overrides,
  } as unknown as Parameters<typeof buildSweepDeps>[0];
}

describe("loadAgentModel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the agent's configured model from Pinchy's DB", async () => {
    mockAgentFindFirst.mockResolvedValue({ model: "ollama-cloud/gemini-3-flash" });

    await expect(loadAgentModel("agent-1")).resolves.toBe("ollama-cloud/gemini-3-flash");
  });

  it("answers null for an agent that no longer exists", async () => {
    // The run adapter turns null into a clear "no model configured" failure.
    // Answering a bogus default instead would dispatch against the
    // gateway-wide model and silently mis-attribute the run (#324).
    mockAgentFindFirst.mockResolvedValue(undefined);

    await expect(loadAgentModel("gone")).resolves.toBeNull();
  });
});

describe("createAgentReadinessGate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reports ready once the agent is present in the runtime", async () => {
    const client = makeClient({
      agents: {
        list: vi.fn().mockResolvedValue({ agents: [{ id: "agent-1", name: "Inbox" }] }),
      },
    });

    await expect(createAgentReadinessGate(client)("agent-1")).resolves.toBe(true);
  });

  it("reports NOT ready when the agent never appears within the deadline", async () => {
    // A real miss must stay `false`: the adapter defers, the row stays
    // `processing`, and the next sweep retries it. Nothing is lost.
    const client = makeClient();

    await expect(createAgentReadinessGate(client, { deadlineMs: 0 })("agent-1")).resolves.toBe(
      false
    );
  });

  it("reports NOT ready for an agent OpenClaw only found on disk", async () => {
    // While OC's runtime agents.list is empty, `agents.list` lists every agent
    // directory under its state dir — without a name — and the dispatch handler
    // still rejects those ids. Reading them as ready would dispatch the already
    // claimed email into the race and fail the run on `unknown agent id`.
    const client = makeClient({
      agents: {
        list: vi.fn().mockResolvedValue({
          defaultId: "main",
          agents: [{ id: "main" }, { id: "agent-1" }],
        }),
      },
    });

    await expect(createAgentReadinessGate(client, { deadlineMs: 0 })("agent-1")).resolves.toBe(
      false
    );
  });

  it("reports ready when the Gateway cannot answer readiness at all", async () => {
    // LOAD-BEARING. `waitForAgentInRuntime` returns false for TWO different
    // things: "the agent isn't there yet" and "this Gateway has no agents.list,
    // so readiness is unobservable". The adapter treats false as "defer".
    //
    // Conflating them would be catastrophic and silent: on a Gateway without
    // agents.list every email would be claimed, deferred, reset by the next
    // sweep, re-claimed, deferred again — forever — while the workflow happily
    // reports `active` and not one mail is ever processed.
    //
    // Unobservable is not "no". Proceed and let the run answer: a genuinely
    // unknown agent id fails that run loudly instead of looping in silence.
    const list = vi.fn().mockResolvedValue({ agents: [] });
    const client = makeClient({
      hasMethod: vi.fn().mockReturnValue(false),
      agents: { list },
    });

    await expect(createAgentReadinessGate(client)("agent-1")).resolves.toBe(true);
    expect(list).not.toHaveBeenCalled();
  });

  it("reports NOT ready while the Gateway is disconnected", async () => {
    // LOAD-BEARING, and the reason `isConnected` is consulted before hasMethod:
    // the client's advertised-method list is populated at the hello-ok
    // handshake and is EMPTY until then, so a disconnected Gateway and an old
    // one are indistinguishable through hasMethod alone.
    //
    // Reading a disconnected Gateway as "unobservable, proceed" would claim the
    // email, fail the chat, and — since the dispatcher makes any run throw
    // terminal — mark a never-examined mail `failed` and notify the user about
    // it. Deferring instead costs one cadence and loses nothing.
    //
    // This bites on the ordinary path: the first sweep fires 30 s after boot,
    // which a cold start or a config.apply cascade can easily outlast.
    const list = vi.fn().mockResolvedValue({ agents: [] });
    const client = makeClient({
      isConnected: false,
      hasMethod: vi.fn().mockReturnValue(false),
      agents: { list },
    });

    await expect(createAgentReadinessGate(client)("agent-1")).resolves.toBe(false);
    expect(list).not.toHaveBeenCalled();
  });
});

describe("buildSweepDeps", () => {
  it("reaches real mailboxes through createEmailPort", async () => {
    // The sweep is only as real as its port: wired to anything else, every
    // pass would list an empty mailbox and report a clean bill of health.
    const deps = buildSweepDeps(makeClient());

    expect(deps.createPort).toBe(createEmailPort);
    expect(typeof deps.runAgent).toBe("function");
  });

  it("retires each finished run's session", async () => {
    mockAgentFindFirst.mockResolvedValue({ model: "ollama-cloud/m", name: "Inbox Agent" });
    mockRecordUsage.mockResolvedValue(1);
    const report = '```json\n{"status":"no_action","title":"t","content":"c"}\n```';
    const client = makeClient({
      chat: vi.fn().mockReturnValue(
        (async function* () {
          yield { type: "text", text: report, runId: "r" };
        })()
      ),
      agents: {
        list: vi.fn().mockResolvedValue({ agents: [{ id: "agent-1", name: "Inbox Agent" }] }),
      },
      sessions: { delete: vi.fn().mockResolvedValue({ ok: true }) },
    });
    const deps = buildSweepDeps(client);

    await deps.runAgent({
      workflow: {
        id: "wf",
        agentId: "agent-1",
        connectionId: "c",
        name: "w",
        filter: {},
        action: "a",
        recipientUserIds: [],
      },
      email: {
        providerMessageId: "m",
        from: "f@x.test",
        to: [],
        subject: "s",
        folder: "INBOX",
        attachments: [],
        receivedAt: new Date(0),
      },
      ledgerId: "ledger-5",
    });

    expect(client.sessions.delete).toHaveBeenCalledWith("agent:agent-1:inbox:ledger-5", {
      deleteTranscript: true,
    });
  });
});

describe("retireInboxRun", () => {
  const run = { agentId: "agent-1", sessionKey: "agent:agent-1:inbox:ledger-5" };

  function sessionsClient() {
    return {
      ...makeClient(),
      sessions: { delete: vi.fn().mockResolvedValue({ ok: true }) },
    } as unknown as Parameters<typeof retireInboxRun>[0];
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentFindFirst.mockResolvedValue({ name: "Inbox Agent" });
  });

  it("reads the usage of a known session id, so an archived session is found too", async () => {
    mockRecordUsage.mockResolvedValue(0);

    await retireInboxRun(sessionsClient(), { ...run, sessionId: "s-archived" });

    expect(mockRecordUsage).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: run.sessionKey, sessionId: "s-archived" })
    );
  });

  it("deletes only the session it read the usage of", async () => {
    // A session id that changed in between is a new session under the same
    // key: its usage was not recorded, so it must not go.
    mockRecordUsage.mockResolvedValue(1);
    const client = sessionsClient();

    await retireInboxRun(client, { ...run, sessionId: "s-archived" });

    expect(client.sessions.delete).toHaveBeenCalledWith(run.sessionKey, {
      deleteTranscript: true,
      expectedSessionId: "s-archived",
    });
  });

  it("records the run's usage, then deletes the session and its transcript", async () => {
    // Once the session is gone nothing can count its tokens: record first.
    const order: string[] = [];
    mockRecordUsage.mockImplementation(async () => {
      order.push("record");
      return 2;
    });
    const client = sessionsClient();
    vi.mocked(client.sessions.delete).mockImplementation(async () => {
      order.push("delete");
      return { ok: true };
    });

    await retireInboxRun(client, run);

    expect(mockRecordUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        openclawClient: client,
        agentId: "agent-1",
        userId: "system",
        agentName: "Inbox Agent",
        sessionKey: run.sessionKey,
      })
    );
    expect(client.sessions.delete).toHaveBeenCalledWith(run.sessionKey, {
      deleteTranscript: true,
    });
    expect(order).toEqual(["record", "delete"]);
  });

  it("keeps the session when its usage could not be recorded", async () => {
    // Deleting it would lose the cost for good; kept, the poller retries.
    mockRecordUsage.mockResolvedValue(null);
    const client = sessionsClient();

    await expect(retireInboxRun(client, run)).rejects.toThrow(/usage/);
    expect(client.sessions.delete).not.toHaveBeenCalled();
  });

  it("falls back to the agent id when the agent row is gone", async () => {
    mockAgentFindFirst.mockResolvedValue(undefined);
    mockRecordUsage.mockResolvedValue(0);
    const client = sessionsClient();

    await retireInboxRun(client, run);

    expect(mockRecordUsage).toHaveBeenCalledWith(expect.objectContaining({ agentName: "agent-1" }));
  });
});
