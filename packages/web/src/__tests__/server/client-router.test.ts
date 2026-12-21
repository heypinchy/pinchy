// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import type { LicenseState } from "@/lib/license-state";
import { clearToolStartMarkers, recordToolStart } from "@/lib/tool-start-markers";
import {
  _resetConfigPushState,
  noteFileOnlyDelivery,
  scheduleFileOnlyFollowUp,
} from "@/lib/openclaw-config/push-state";

const {
  mockChat,
  mockSessionsHistory,
  mockSessionsList,
  mockAgentsList,
  mockFindFirst,
  mockUserFindFirst,
  mockAppendAuditLog,
  mockGetUserGroupIds,
  mockGetAgentGroupIds,
  mockShouldEmitModelUnavailableAudit,
  mockShouldEmitSilentStreamAudit,
  mockMaterializeAttachments,
  mockListVisionModels,
  mockIsModelVisionCapable,
  mockReadExistingConfig,
  mockRecordChatSessionError,
  mockSupersedeChatSessionErrors,
  mockAgentRanToolSince,
  mockAgentToolNamesSince,
  mockUploadedFileRows,
} = vi.hoisted(() => ({
  mockChat: vi.fn(),
  mockSessionsHistory: vi.fn(),
  mockSessionsList: vi.fn(),
  mockAgentsList: vi.fn(),
  mockFindFirst: vi.fn(),
  mockUserFindFirst: vi.fn(),
  mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
  mockGetUserGroupIds: vi.fn().mockResolvedValue([]),
  mockGetAgentGroupIds: vi.fn().mockResolvedValue([]),
  mockShouldEmitModelUnavailableAudit: vi.fn().mockReturnValue(true),
  mockShouldEmitSilentStreamAudit: vi.fn().mockReturnValue(true),
  mockMaterializeAttachments: vi.fn().mockResolvedValue({ chatAttachments: [], workspaceRefs: [] }),
  // Image-fallback I/O adapters used by the chat router on image turns.
  mockListVisionModels: vi.fn().mockResolvedValue([]),
  mockIsModelVisionCapable: vi.fn().mockReturnValue(false),
  mockReadExistingConfig: vi.fn().mockReturnValue({}),
  mockRecordChatSessionError: vi.fn().mockResolvedValue(undefined),
  mockSupersedeChatSessionErrors: vi.fn().mockResolvedValue(undefined),
  mockAgentRanToolSince: vi.fn().mockResolvedValue(false),
  mockAgentToolNamesSince: vi.fn().mockResolvedValue([]),
  // Rows the #1195 upload-id recovery reads back for history user turns.
  // Empty by default: every other history test asserts `files` without an
  // `uploadId`, which is what "no matching upload row" produces.
  mockUploadedFileRows: vi.fn().mockResolvedValue([]),
}));

type MockWhere = { col: unknown; val: unknown } | { and: MockWhere[] } | { isNull: unknown };

// Evaluates the where tree the drizzle-orm mock builds against a row, the way
// the database would: eq compares the column, isNull needs it null, and an
// unknown shape (e.g. an `or`) throws instead of passing silently.
function matchesWhere(where: MockWhere, row: Record<string, unknown>): boolean {
  if ("and" in where) return where.and.every((w) => matchesWhere(w, row));
  if ("isNull" in where) return row[agentColumnKey(where.isNull)] == null;
  if ("col" in where) return row[agentColumnKey(where.col)] === where.val;
  throw new Error("unsupported where shape");
}
const COLUMN_KEYS: Record<string, string> = { id: "id", deleted_at: "deletedAt" };
function agentColumnKey(col: unknown): string {
  const key = COLUMN_KEYS[col as string];
  if (!key) throw new Error(`unmapped column in where: ${String(col)}`);
  return key;
}
vi.mock("@/lib/agent-access", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/agent-access")>();
  return {
    ...actual,
    assertAgentAccess: vi.fn(
      (
        agent: { isPersonal?: boolean; ownerId?: string; visibility?: string },
        userId: string,
        userRole: string,
        userGroupIds: string[] = [],
        agentGroupIds: string[] = [],
        licenseState: LicenseState = "paid"
      ) => {
        if (userRole === "admin") return;
        if (agent.isPersonal) {
          if (agent.ownerId === userId) return;
          throw new Error("Access denied");
        }
        const vis = actual.effectiveVisibility(agent.visibility, licenseState);
        if (vis === "restricted") {
          if (userGroupIds.some((gId: string) => agentGroupIds.includes(gId))) return;
          throw new Error("Access denied");
        }
      }
    ),
  };
});

vi.mock("@/lib/enterprise", () => ({
  isEnterprise: vi.fn().mockResolvedValue(true),
  getLicenseState: vi.fn().mockResolvedValue("paid"),
}));

const { mockGetInstancePolicy, mockGetExhaustedBlockingBudget } = vi.hoisted(() => ({
  mockGetInstancePolicy: vi.fn(),
  mockGetExhaustedBlockingBudget: vi.fn(),
}));
vi.mock("@/lib/budgets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/budgets")>()),
  getExhaustedBlockingBudget: mockGetExhaustedBlockingBudget,
}));
vi.mock("@/lib/instance-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/instance-policy")>();
  return { ...actual, getInstancePolicy: mockGetInstancePolicy };
});

vi.mock("@/db", () => ({
  db: {
    query: {
      agents: {
        findFirst: mockFindFirst,
      },
      users: {
        findFirst: mockUserFindFirst,
      },
    },
    // db.select().from(models).where(...) — used by listVisionCandidates on image
    // turns AND by the #703 delivery glue's grant-existence lookup (both resolve
    // to an array; [] means "no rows", which the delivery path reads as "no
    // pre-existing grant").
    //
    // Routed by table for `uploaded_files` (#1195 upload-id recovery), via the
    // `__table` marker on the schema mock below: it runs on the SAME history
    // path as the grants lookup, so a single shared resolver would make a test
    // that seeds upload rows depend on which of the two queries fires first.
    select: () => ({
      from: (table: unknown) => ({
        where: () =>
          (table as { __table?: string } | undefined)?.__table === "uploaded_files"
            ? mockUploadedFileRows()
            : mockListVisionModels(),
      }),
    }),
    // db.insert(agentDeliveredFiles).values(...) — the #703 delivery grant write.
    insert: () => ({ values: vi.fn().mockResolvedValue(undefined) }),
  },
}));

vi.mock("@/db/schema", () => ({
  agents: { id: "id", deletedAt: "deleted_at" },
  users: { id: "id" },
  models: { vision: "vision", provider: "provider", modelId: "modelId", tools: "tools" },
  agentDeliveredFiles: {
    filename: "filename",
    mimeType: "mime_type",
    createdAt: "created_at",
    sessionKey: "session_key",
  },
  uploadedFiles: {
    __table: "uploaded_files",
    id: "id",
    filename: "filename",
    agentId: "agent_id",
    userId: "user_id",
    status: "status",
  },
}));

const mockLoadRefusalFallbackConfig = vi.fn();
vi.mock("@/lib/model-resolver/refusal-fallback", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/model-resolver/refusal-fallback")>()),
  loadRefusalFallbackConfig: () => mockLoadRefusalFallbackConfig(),
}));

const mockValidateAgentModel = vi.fn();
vi.mock("@/lib/agent-model-validation", () => ({
  validateAgentModel: (model: string) => mockValidateAgentModel(model),
}));

vi.mock("@/lib/model-vision", () => ({
  isModelVisionCapable: (...args: unknown[]) => mockIsModelVisionCapable(...args),
}));

vi.mock("@/lib/openclaw-config/write", () => ({
  readExistingConfig: (...args: unknown[]) => mockReadExistingConfig(...args),
  pushConfigInBackground: vi.fn(),
}));

vi.mock("drizzle-orm", () => ({
  eq: vi.fn((col, val) => ({ col, val })),
  and: vi.fn((...conds) => ({ and: conds })),
  inArray: vi.fn((col, vals) => ({ col, vals })),
  isNull: vi.fn((col) => ({ isNull: col })),
}));

vi.mock("@/lib/audit", async (importOriginal) => {
  // Pull `safeProviderError` (and any sibling pure helpers like
  // `scrubEmails`, `truncateDetail`, `redactEmail`) from the real module
  // so client-router integration tests assert against the SAME scrub +
  // truncate logic that production uses. The previous version reimplemented
  // the email regex inline here, which meant a future tweak to
  // `EMAIL_LIKE_PATTERN` in `@/lib/audit` would silently leave this mock
  // testing the old behaviour.
  //
  // Safe to importOriginal here because `@/db` is mocked above (no real
  // postgres connection) and `@/lib/encryption` is side-effect-free at
  // module load (its `getOrCreateSecret` is lazy). Only `appendAuditLog`
  // is replaced with the spy because we assert on its call arguments.
  const actual = await importOriginal<typeof import("@/lib/audit")>();
  return {
    ...actual,
    appendAuditLog: mockAppendAuditLog,
  };
});

vi.mock("@/lib/groups", () => ({
  getUserGroupIds: (...args: unknown[]) => mockGetUserGroupIds(...args),
  getAgentGroupIds: (...args: unknown[]) => mockGetAgentGroupIds(...args),
}));

vi.mock("@/server/chat-session-errors", () => ({
  recordChatSessionError: (...args: unknown[]) => mockRecordChatSessionError(...args),
  supersedeChatSessionErrors: (...args: unknown[]) => mockSupersedeChatSessionErrors(...args),
  agentRanToolSince: (...args: unknown[]) => mockAgentRanToolSince(...args),
  agentToolNamesSince: (...args: unknown[]) => mockAgentToolNamesSince(...args),
}));

vi.mock("@/server/model-unavailable-throttle", () => ({
  shouldEmitModelUnavailableAudit: (...args: unknown[]) =>
    mockShouldEmitModelUnavailableAudit(...args),
  shouldEmitSilentStreamAudit: (...args: unknown[]) => mockShouldEmitSilentStreamAudit(...args),
}));

vi.mock("@/server/attachment-pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/attachment-pipeline")>();
  return {
    ...actual,
    materializeAttachments: mockMaterializeAttachments,
  };
});

import { ClientRouter } from "@/server/client-router";
import { SessionCache } from "@/server/session-cache";
import { ActiveRuns } from "@/server/active-runs";
import { CHAT_HISTORY_OVERSIZED_PLACEHOLDER } from "@/lib/openclaw-history";
import { getUserSocketRegistry, ACCOUNT_DEACTIVATED_CLOSE_CODE } from "@/server/user-sockets";

function createMockClientWs() {
  const sent: string[] = [];
  return {
    send: vi.fn((data: string) => sent.push(data)),
    close: vi.fn(),
    sent,
    readyState: 1,
  };
}

const defaultAgent = {
  id: "agent-1",
  name: "Smithers",
  ownerId: null,
  isPersonal: false,
  greetingMessage: "Hello.",
};

// Helper for tests that need to disconnect mid-stream. Yields each chunk
// from `chunks` after one macrotask tick (setImmediate) — that gap is the
// test's window to mutate clientWs.readyState before the next yield.
// Using setImmediate rather than Promise.resolve() ensures the test's own
// setImmediate fires in between stream chunks (microtasks wouldn't suffice
// because the for-await loop drains all microtasks before yielding to the
// event loop).
async function* steppedStream<T>(chunks: T[]): AsyncGenerator<T> {
  for (const chunk of chunks) {
    await new Promise<void>((r) => setImmediate(r));
    yield chunk;
  }
}

function createMockOpenClawClient(connected = true) {
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    chat: mockChat,
    sessions: { history: mockSessionsHistory, list: mockSessionsList },
    // Mirrors openclaw-node >= 0.12.0: the dispatch-race readiness gate calls
    // hasMethod("agents.list") then agents.list() to confirm the agent is in
    // OC's runtime before re-dispatching.
    hasMethod: (method: string) => method === "agents.list",
    agents: { list: mockAgentsList },
    // Native RPC surface (openclaw-node >= 0.13). The #703 delivery glue polls
    // `artifacts.list` after a run; default to an empty artifact set so ordinary
    // streaming tests deliver nothing. Delivery tests override this per-case.
    request: vi.fn().mockResolvedValue({ payload: {} }),
    isConnected: connected,
  });
  return client;
}

describe("ClientRouter", () => {
  let router: ClientRouter;
  let mockOpenClawClient: ReturnType<typeof createMockOpenClawClient>;
  let sessionCache: SessionCache;

  beforeEach(() => {
    vi.clearAllMocks();
    mockAgentRanToolSince.mockResolvedValue(false);
    mockAgentToolNamesSince.mockResolvedValue([]);
    // Default: no refusal fallback configured.
    mockLoadRefusalFallbackConfig.mockResolvedValue({ model: null, allowCrossProvider: false });
    mockValidateAgentModel.mockResolvedValue(null);
    sessionCache = new SessionCache();
    // Default: session exists and cache is fresh (equivalent to runtimeActivated: true)
    sessionCache.refresh([{ key: "agent:agent-1:direct:user-1" }]);
    mockOpenClawClient = createMockOpenClawClient(true);
    router = new ClientRouter(mockOpenClawClient as any, "user-1", "member", sessionCache);

    // Default: agent exists and is accessible
    mockFindFirst.mockResolvedValue(defaultAgent);
    // Default: members may use their personal agent and its automations.
    mockGetInstancePolicy.mockResolvedValue({
      memberPersonalAgents: true,
      memberAutomations: true,
    });
    // Default: no budget has stopped anything.
    mockGetExhaustedBlockingBudget.mockResolvedValue(null);
    // Default: user has no context
    mockUserFindFirst.mockResolvedValue({ id: "user-1", context: null });
    // Default: empty history for history-mode requests
    mockSessionsHistory.mockResolvedValue({ messages: [] });
    // Default: the agent is present in OC's runtime agents.list, so the
    // dispatch-race readiness gate confirms readiness on the first poll.
    mockAgentsList.mockResolvedValue({
      defaultId: "agent-1",
      agents: [{ id: "agent-1", name: "Smithers" }],
    });
  });

  describe("computeSessionKey", () => {
    // computeSessionKey is private; reach it via a typed cast seam, mirroring
    // the `as unknown as` casts used elsewhere in this file. The userId
    // segment must always come from the server-side `this.userId`, never from
    // client input.
    type SessionKeyAccess = { computeSessionKey(agentId: string, chatId?: string): string };

    it("returns the bare per-user key when no chatId is given", () => {
      const key = (router as unknown as SessionKeyAccess).computeSessionKey("agent-1");
      expect(key).toBe("agent:agent-1:direct:user-1");
    });

    it("appends the chatId segment when a chatId is given", () => {
      const key = (router as unknown as SessionKeyAccess).computeSessionKey("agent-1", "v1k2n3p4");
      expect(key).toBe("agent:agent-1:direct:user-1:v1k2n3p4");
    });

    it("keeps the userId segment from this.userId regardless of chatId", () => {
      const access = router as unknown as SessionKeyAccess;
      expect(access.computeSessionKey("agent-1", "chat-a")).toBe(
        "agent:agent-1:direct:user-1:chat-a"
      );
      expect(access.computeSessionKey("agent-2")).toBe("agent:agent-2:direct:user-1");
    });
  });

  describe("durable chat-session-error wiring", () => {
    it("persists a durable error on an error chunk, sideEffects=true when a tool ran", async () => {
      // OpenClaw doesn't emit a tool chunk; the run's tool execution is detected
      // from the audit trail (agentRanToolSince), mocked true here.
      mockAgentRanToolSince.mockResolvedValue(true);
      async function* stream() {
        yield {
          type: "userMessagePersisted" as const,
          clientMessageId: "cm-1",
          sessionKey: undefined,
          persistedAt: 0,
          runId: "r1",
        };
        yield { type: "error" as const, text: "⚠️ API rate limit reached", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "do it",
        agentId: "agent-1",
        clientMessageId: "cm-1",
      });

      expect(mockRecordChatSessionError).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "user-1",
          agentId: "agent-1",
          sessionKey: "agent:agent-1:direct:user-1",
          clientMessageId: "cm-1",
          agentName: "Smithers",
          errorClass: "transient",
          transientReason: "rate_limit",
          sideEffects: true,
        })
      );
    });

    it("records sideEffects=false for a read-only run with no tool calls", async () => {
      async function* stream() {
        yield {
          type: "userMessagePersisted" as const,
          clientMessageId: "cm-2",
          sessionKey: undefined,
          persistedAt: 0,
          runId: "r1",
        };
        yield { type: "error" as const, text: "the model is overloaded", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "hi",
        agentId: "agent-1",
        clientMessageId: "cm-2",
      });

      expect(mockRecordChatSessionError).toHaveBeenCalledWith(
        expect.objectContaining({ transientReason: "overloaded", sideEffects: false })
      );
    });

    it("stores the run window so the gate can be re-derived later (#1013)", async () => {
      // `sideEffects: false` above is exactly the answer #1013 says may be
      // wrong — the audit row can still be in flight. Persisting the window it
      // was derived over is what lets the retry gate ask again at click time;
      // without it the stale `false` is the final word.
      async function* stream() {
        yield { type: "error" as const, text: "the model is overloaded", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());
      const before = Date.now();

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "hi",
        agentId: "agent-1",
        clientMessageId: "cm-window",
      });

      const [entry] = mockRecordChatSessionError.mock.calls.at(-1)!;
      const runStartedAt = (entry as { runStartedAt: Date }).runStartedAt;
      expect(runStartedAt).toBeInstanceOf(Date);
      // The same bound `agentRanToolSince` was asked with, so re-deriving later
      // covers the same run rather than a wider or narrower slice of history —
      // and about this user's tools only, never a shared agent's other members
      // (#1274).
      expect(mockAgentRanToolSince).toHaveBeenLastCalledWith("agent-1", "user-1", runStartedAt);
      // Starts before the run and not in the future — a window that opens after
      // the first tool call would miss exactly what it exists to find.
      expect(runStartedAt.getTime()).toBeLessThanOrEqual(before);
    });

    it("records an inline-only class too, but keeps it out of the banner", async () => {
      // `unknown` shows no banner (nothing actionable to put in one) — but the
      // inline bubble still offers Retry, so the gate still needs a window.
      // Gating the INSERT on `shouldPersistDurableError` left that retry with
      // nothing to re-derive from.
      async function* stream() {
        yield { type: "error" as const, text: "LLM request failed.", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "hi",
        agentId: "agent-1",
        clientMessageId: "cm-unknown",
      });

      expect(mockRecordChatSessionError).toHaveBeenCalledWith(
        expect.objectContaining({ errorClass: "unknown", showBanner: false })
      );
    });

    it("marks a banner-worthy class as banner-eligible", async () => {
      async function* stream() {
        yield { type: "error" as const, text: "⚠️ API rate limit reached", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "hi",
        agentId: "agent-1",
        clientMessageId: "cm-transient",
      });

      expect(mockRecordChatSessionError).toHaveBeenCalledWith(
        expect.objectContaining({ errorClass: "transient", showBanner: true })
      );
    });

    it("records a window for a thrown failure too generic to show, without storing its text", async () => {
      // The #882 security gate: a thrown failure whose message isn't
      // provider-facing gets the generic bubble and is deliberately NOT stored,
      // because the banner would re-render the raw text. That bubble is still
      // retryable, so the retry gate had no window here at all. Store the
      // window — never the text — and keep it off the banner.
      async function* stream(): AsyncGenerator<never> {
        throw new Error("connect ECONNREFUSED 10.1.2.3:5432");
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "hi",
        agentId: "agent-1",
        clientMessageId: "cm-generic",
      });

      expect(mockRecordChatSessionError).toHaveBeenCalledWith(
        expect.objectContaining({ showBanner: false, runStartedAt: expect.any(Date) })
      );
      const [entry] = mockRecordChatSessionError.mock.calls.at(-1)!;
      expect((entry as { providerError: string }).providerError).not.toContain("10.1.2.3");
    });

    it("supersedes the session's earlier durable errors once a run succeeds", async () => {
      async function* stream() {
        yield {
          type: "userMessagePersisted" as const,
          clientMessageId: "cm-3",
          sessionKey: undefined,
          persistedAt: 0,
          runId: "r1",
        };
        yield { type: "text" as const, text: "All done!", runId: "r1" };
        yield { type: "done" as const, text: "", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "hi",
        agentId: "agent-1",
        clientMessageId: "cm-3",
      });

      // Every error recorded before this success, not only the one this
      // message raised: a later turn that went through answers them all (#1301).
      expect(mockSupersedeChatSessionErrors).toHaveBeenCalledWith({
        sessionKey: "agent:agent-1:direct:user-1",
        before: expect.any(Date),
      });
      expect(mockRecordChatSessionError).not.toHaveBeenCalled();
    });

    it("does NOT supersede when the run errors and then emits a terminal done", async () => {
      // OpenClaw emits a terminal `done` after an `error` chunk to close the
      // stream. Superseding on that would immediately clear the error we just
      // persisted, so the durable banner would never appear (caught by the E2E).
      async function* stream() {
        yield {
          type: "userMessagePersisted" as const,
          clientMessageId: "cm-err",
          sessionKey: undefined,
          persistedAt: 0,
          runId: "r1",
        };
        yield { type: "error" as const, text: "Rate limit reached", runId: "r1" };
        yield { type: "done" as const, text: "", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "x",
        agentId: "agent-1",
        clientMessageId: "cm-err",
      });

      expect(mockRecordChatSessionError).toHaveBeenCalledTimes(1);
      expect(mockSupersedeChatSessionErrors).not.toHaveBeenCalled();
    });

    it("does NOT supersede on a turn boundary inside a run that then fails", async () => {
      // openclaw-node emits `done` between the turns of one run ("one moment",
      // a tool, then the reply). The run has not gone through until it ends.
      async function* stream() {
        yield { type: "text" as const, text: "One moment", runId: "r1" };
        yield { type: "done" as const, text: "", runId: "r1" };
        yield { type: "error" as const, text: "Rate limit reached", runId: "r1" };
        yield { type: "done" as const, text: "", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "x",
        agentId: "agent-1",
        clientMessageId: "cm-mid",
      });

      expect(mockSupersedeChatSessionErrors).not.toHaveBeenCalled();
    });

    it("does NOT supersede when the run throws after it said something", async () => {
      async function* stream() {
        yield { type: "text" as const, text: "Working on it", runId: "r1" };
        throw new Error("FailoverError: upstream exploded");
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "x",
        agentId: "agent-1",
        clientMessageId: "cm-throw",
      });

      expect(mockSupersedeChatSessionErrors).not.toHaveBeenCalled();
    });

    it("does NOT supersede on a turn that said nothing", async () => {
      // A silent run is a failure of its own (the silent-stream banner), not a
      // message that went through.
      async function* stream() {
        yield { type: "done" as const, text: "", runId: "r1" };
      }
      mockChat.mockReturnValue(stream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "x",
        agentId: "agent-1",
        clientMessageId: "cm-silent",
      });

      expect(mockSupersedeChatSessionErrors).not.toHaveBeenCalled();
    });
  });

  describe("thrown run-level failure surfacing (#882)", () => {
    it("classifies, audits, persists and richly surfaces a THROWN provider failure instead of a generic bubble", async () => {
      // Some run-level failures reach Pinchy as a THROWN exception from the
      // chat() generator (an RPC-level rejection OpenClaw raises instead of
      // yielding an `error` chunk) rather than an in-stream error chunk. Before
      // #882 this hit the send-handler catch and collapsed to the opaque
      // "Something went wrong. Please try again." — no class, no audit, no
      // durable row, no model name. It must now get the SAME rich treatment as
      // an in-stream error chunk.
      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: "gpt-5-turbo" });
      async function* stream() {
        // A first chunk clears the dispatch-race first-chunk window, so the
        // throw below propagates as a genuine mid-stream generator rejection.
        yield {
          type: "userMessagePersisted" as const,
          clientMessageId: "cm-throw",
          sessionKey: undefined,
          persistedAt: 0,
          runId: "r1",
        };
        throw new Error("FailoverError: HTTP 410 gpt-5-turbo was retired");
      }
      mockChat.mockReturnValue(stream());

      const ws = createMockClientWs();
      await router.handleMessage(ws as any, {
        type: "message",
        content: "do it",
        agentId: "agent-1",
        clientMessageId: "cm-throw",
      });

      const frames = ws.sent.map((s) => JSON.parse(s));
      const errorFrame = frames.find((f) => f.type === "error");
      expect(errorFrame).toBeDefined();
      // Rich, cause-specific frame — NOT the generic sanitized bubble.
      expect(errorFrame.message).not.toBe("Something went wrong. Please try again.");
      expect(errorFrame.providerError).toBeTruthy();
      // Names the dead model and the retirement cause (ask #3).
      expect(errorFrame.providerError).toContain("gpt-5-turbo");
      expect(errorFrame.providerError.toLowerCase()).toContain("retired");
      expect(errorFrame.agentName).toBe("Smithers");
      // Terminal failed liveness so the client never guesses failure from silence.
      expect(frames.some((f) => f.type === "liveness" && f.state === "failed")).toBe(true);

      // Durable record — the "chat_session_errors had 0 rows" fix. A retired
      // model classifies as model_retired and persists so the banner re-surfaces
      // after a reload.
      expect(mockRecordChatSessionError).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: "user-1",
          agentId: "agent-1",
          sessionKey: "agent:agent-1:direct:user-1",
          agentName: "Smithers",
          model: "gpt-5-turbo",
          errorClass: "model_retired",
        })
      );
      // Umbrella audit fired for the thrown failure too.
      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.agent_error",
          detail: expect.objectContaining({ errorClass: "model_retired" }),
        })
      );
    });

    // The security half of the same sink: a THROWN error is `err.message`, which
    // is NOT guaranteed to be provider-facing. An infra error can carry an
    // internal host/IP/DB-user AND happen to classify as a known provider class
    // (a connection `ETIMEDOUT` matches `transient` via "timed out"; a Postgres
    // "authentication failed" matches `provider_config` via "authenticat"), so a
    // class check alone can't gate it. Only a class with a CANNED rewrite (which
    // never echoes the raw text) may be surfaced/persisted; everything else falls
    // back to the generic bubble. These two lock that the raw text never reaches
    // the browser through the live frame, the liveness `reason`, OR the durable
    // row (which the reload banner re-renders verbatim).
    it.each([
      [
        "a connection ETIMEDOUT (classifies transient, but is internal infra)",
        "connect ETIMEDOUT 10.0.0.42:8443",
        ["10.0.0.42", "8443", "ETIMEDOUT"],
      ],
      [
        "a Postgres auth failure (classifies provider_config, but is internal infra)",
        'password authentication failed for user "pinchy" at 10.0.0.5',
        ["10.0.0.5", "pinchy", "password"],
      ],
    ])(
      "does NOT leak raw thrown infra text to the browser and does NOT persist it: %s",
      async (_label, thrown, secrets) => {
        mockFindFirst.mockResolvedValue({ ...defaultAgent, model: "gpt-5-turbo" });
        async function* stream() {
          yield {
            type: "userMessagePersisted" as const,
            clientMessageId: "cm-leak",
            sessionKey: undefined,
            persistedAt: 0,
            runId: "r1",
          };
          throw new Error(thrown);
        }
        mockChat.mockReturnValue(stream());

        const ws = createMockClientWs();
        await router.handleMessage(ws as any, {
          type: "message",
          content: "do it",
          agentId: "agent-1",
          clientMessageId: "cm-leak",
        });

        // No raw text in ANY frame sent to the browser — covers the live error
        // frame's providerError, the liveness `reason`, and any other field.
        const wire = ws.sent.join("\n");
        for (const secret of secrets) {
          expect(wire).not.toContain(secret);
        }

        // The user still gets a terminal error — the generic, non-leaking bubble.
        const frames = ws.sent.map((s) => JSON.parse(s));
        const errorFrame = frames.find((f) => f.type === "error");
        expect(errorFrame).toBeDefined();
        expect(errorFrame.message).toBe("Something went wrong. Please try again.");
        // No cause-specific fields that would carry the raw text.
        expect(errorFrame.providerError).toBeUndefined();

        // A row IS written now — the generic bubble is retryable, and #1013's
        // gate needs this run's window to answer for that retry. What must never
        // happen is the leak this branch exists to prevent, so assert the row's
        // WHOLE payload rather than its absence: no secret in any field, and no
        // path to the banner that would re-render it.
        expect(mockRecordChatSessionError).toHaveBeenCalledTimes(1);
        const [persisted] = mockRecordChatSessionError.mock.calls[0];
        const stored = JSON.stringify(persisted);
        for (const secret of secrets) {
          expect(stored).not.toContain(secret);
        }
        expect(persisted).toMatchObject({
          showBanner: false,
          providerError: "Something went wrong. Please try again.",
          runStartedAt: expect.any(Date),
        });

        // But it IS audited server-side (PII-scrubbed) — the diagnosability trail
        // #882 asks for is kept even for the failures we won't show the user.
        expect(mockAppendAuditLog).toHaveBeenCalledWith(
          expect.objectContaining({ eventType: "chat.agent_error" })
        );
      }
    );
  });

  it("should return error when agent not found", async () => {
    const clientWs = createMockClientWs();
    mockFindFirst.mockResolvedValue(null);

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "nonexistent-agent",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe("error");
    expect(messages[0].message).toBe("Agent not found");
  });

  describe("soft-deleted agents", () => {
    function seedDeletedAgent() {
      const deleted = { ...defaultAgent, deletedAt: new Date() };
      mockFindFirst.mockImplementation(async ({ where }: { where: MockWhere }) =>
        matchesWhere(where, deleted) ? deleted : null
      );
    }

    it.each([
      ["history", { type: "history", agentId: "agent-1" }],
      ["message", { type: "message", content: "Hi", agentId: "agent-1" }],
    ])("answers %s for a deleted agent with Agent not found", async (_name, msg) => {
      seedDeletedAgent();
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, msg as any);

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages).toEqual([{ type: "error", message: "Agent not found" }]);
      expect(mockChat).not.toHaveBeenCalled();
      expect(mockSessionsHistory).not.toHaveBeenCalled();
    });
  });

  it("answers a denied agent exactly as it answers a missing one", async () => {
    const clientWs = createMockClientWs();
    mockFindFirst.mockResolvedValue({
      id: "agent-1",
      name: "Personal Agent",
      ownerId: "other-user",
      isPersonal: true,
    });

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    expect(messages).toHaveLength(1);
    expect(messages[0].type).toBe("error");
    // Deliberately the same string the "nonexistent-agent" test above asserts:
    // over the socket as over HTTP, a personal agent owned by someone else must
    // not be distinguishable from an id that was never issued.
    expect(messages[0].message).toBe("Agent not found");
  });

  describe("multi-device live-sync subscription is gated on access (Lane B)", () => {
    function withPokeBridge() {
      const pokeBridge = { view: vi.fn().mockResolvedValue(undefined) };
      const guarded = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        sessionCache,
        undefined,
        undefined,
        pokeBridge as any
      );
      return { pokeBridge, guarded };
    }

    it("does NOT register a session subscriber when the history request is access-denied", async () => {
      const { pokeBridge, guarded } = withPokeBridge();
      // A personal agent owned by someone else → assertAgentAccess throws before
      // any path into handleHistory.
      mockFindFirst.mockResolvedValue({
        id: "agent-1",
        name: "Personal Agent",
        ownerId: "other-user",
        isPersonal: true,
      });

      const clientWs = createMockClientWs();
      await guarded.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

      // The denial short-circuits before handleHistory, so the socket is never
      // subscribed — the structural no-cross-user-leak guarantee. A regression
      // that moved view() above the gate would leak "a session changed" pokes
      // to a user who may not access the agent; this pins the ordering.
      expect(pokeBridge.view).not.toHaveBeenCalled();
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages[0].message).toBe("Agent not found");
    });

    it("registers the socket to its OWN server-built session key once access is granted", async () => {
      const { pokeBridge, guarded } = withPokeBridge();

      const clientWs = createMockClientWs();
      await guarded.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

      // Subscribed behind the gate, always with the SERVER-built key derived from
      // this.userId — never a client-supplied identity.
      expect(pokeBridge.view).toHaveBeenCalledWith(
        "agent:agent-1:direct:user-1",
        expect.anything()
      );
    });
  });

  it("should allow access to restricted agent when user is in matching group", async () => {
    const restrictedAgent = {
      id: "agent-restricted",
      name: "Restricted Agent",
      ownerId: null,
      isPersonal: false,
      visibility: "restricted",
      greetingMessage: null,
    };
    mockFindFirst.mockResolvedValue(restrictedAgent);
    mockGetUserGroupIds.mockResolvedValue(["g1", "g2"]);
    mockGetAgentGroupIds.mockResolvedValue(["g2", "g3"]);

    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    const clientWs = createMockClientWs();
    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-restricted",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    expect(messages.some((m) => m.type === "chunk")).toBe(true);
    expect(messages.some((m) => m.type === "error")).toBe(false);
  });

  it("names the web chat as the run's channel, so tools know a file reaches the user", async () => {
    async function* fakeStream() {
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Export this as CSV",
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith(
      "Export this as CSV",
      expect.objectContaining({ channel: "webchat" })
    );
  });

  it("should pass agentId and sessionKey to OpenClaw chat", async () => {
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Hi Smithers",
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith("Hi Smithers", {
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      channel: "webchat",
    });
  });

  it("should fetch history via openclawClient.sessions.history", async () => {
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        { role: "user", content: "Hello", timestamp: 1708460000000 },
        {
          role: "assistant",
          content: [{ type: "text", text: "Hi there!" }],
          timestamp: 1708460001000,
        },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    // Session is in cache, so sessions.list should NOT be called
    expect(mockSessionsList).not.toHaveBeenCalled();
    expect(mockSessionsHistory).toHaveBeenCalledWith("agent:agent-1:direct:user-1");
    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("history");
    expect(sent[0].messages).toEqual([
      { role: "user", content: "Hello", timestamp: 1708460000000 },
      { role: "assistant", content: "Hi there!", timestamp: 1708460001000 },
    ]);
  });

  describe("chatId session-key threading (#508)", () => {
    it("dispatches to the chatId-scoped session key when a valid chatId is sent", async () => {
      // Seed the chatId-scoped key into the cache so the first-time-greeting
      // prompt isn't appended — this test isolates the session-key value.
      sessionCache.refresh([{ key: "agent:agent-1:direct:user-1:v1k2n3p4" }]);
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi Smithers",
        agentId: "agent-1",
        chatId: "v1k2n3p4",
      });

      expect(mockChat).toHaveBeenCalledWith("Hi Smithers", {
        agentId: "agent-1",
        sessionKey: "agent:agent-1:direct:user-1:v1k2n3p4",
        channel: "webchat",
      });
    });

    it("falls back to the legacy per-user key when no chatId is sent", async () => {
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi Smithers",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith("Hi Smithers", {
        agentId: "agent-1",
        sessionKey: "agent:agent-1:direct:user-1",
        channel: "webchat",
      });
    });

    it("rejects an invalid chatId with INVALID_CHAT_ID and does not dispatch", async () => {
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      const clientWs = createMockClientWs();
      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi Smithers",
        agentId: "agent-1",
        chatId: "bad/id",
      });

      // No dispatch to OpenClaw — a malformed chatId must not leak the message
      // into the wrong (or default) conversation.
      expect(mockChat).not.toHaveBeenCalled();

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m) => m.type === "error" && m.code === "INVALID_CHAT_ID")).toBe(true);
    });

    it("rejects a colon-bearing chatId with INVALID_CHAT_ID and does not dispatch", async () => {
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      const clientWs = createMockClientWs();
      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi Smithers",
        agentId: "agent-1",
        chatId: "a:b",
      });

      expect(mockChat).not.toHaveBeenCalled();
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m) => m.type === "error" && m.code === "INVALID_CHAT_ID")).toBe(true);
    });

    it("loads history for the chatId-scoped session key when a valid chatId is sent", async () => {
      const clientWs = createMockClientWs();
      mockSessionsHistory.mockResolvedValue({
        messages: [{ role: "user", content: "Hello", timestamp: 1708460000000 }],
      });

      await router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
        chatId: "v1k2n3p4",
      });

      expect(mockSessionsHistory).toHaveBeenCalledWith("agent:agent-1:direct:user-1:v1k2n3p4");
    });

    it("rejects an invalid chatId on the history path with INVALID_CHAT_ID and does not load history", async () => {
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
        chatId: "bad/id",
      });

      expect(mockSessionsHistory).not.toHaveBeenCalled();
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m) => m.type === "error" && m.code === "INVALID_CHAT_ID")).toBe(true);
    });
  });

  it("should send streamed chunks to browser client", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello " };
      yield { type: "text" as const, text: "there!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    expect(textChunks).toHaveLength(2);
    expect(textChunks[0].content).toBe("Hello ");
    expect(textChunks[1].content).toBe("there!");
  });

  it("binds a live-delivered file chip to the assistant turn that streamed, not a rotated id (#703)", async () => {
    // Regression guard: deliverRunArtifacts runs AFTER the stream loop, and the
    // final `done` rotates messageId to a fresh id for the next turn. If we hand
    // that fresh id to the delivery poll, the client can't match it to the reply
    // bubble and spawns a stray empty bubble for the chip (and live placement
    // then disagrees with the timestamp-based reload re-attach). The file frame's
    // messageId MUST equal the id the reply streamed into (the `done` frame's id).
    const clientWs = createMockClientWs();
    mockOpenClawClient.request = vi.fn().mockResolvedValue({
      payload: { artifacts: [{ type: "file", title: "invoice.pdf", mimeType: "application/pdf" }] },
    });
    // A delivery is pinned to the bytes it was minted from (#903), so the file
    // has to exist for a grant — and therefore a chip — to be produced at all.
    const workspaceRoot = mkdtempSync(join(tmpdir(), "pinchy-client-router-delivery-"));
    vi.stubEnv("WORKSPACE_BASE_PATH", workspaceRoot);
    mkdirSync(join(workspaceRoot, "agent-1", "workbench"), { recursive: true });
    writeFileSync(join(workspaceRoot, "agent-1", "workbench", "invoice.pdf"), "%PDF-1.4\n");

    async function* fakeStream() {
      yield { type: "text" as const, text: "Here is your invoice." };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    try {
      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "get the invoice",
        agentId: "agent-1",
      });

      const frames = clientWs.sent.map((s) => JSON.parse(s));
      const doneFrame = frames.find((f: any) => f.type === "done");
      const fileFrame = frames.find((f: any) => f.type === "file");
      expect(fileFrame).toBeTruthy();
      expect(fileFrame.filename).toBe("invoice.pdf");
      expect(doneFrame).toBeTruthy();
      expect(fileFrame.messageId).toBe(doneFrame.messageId);
    } finally {
      vi.unstubAllEnvs();
      rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("recovers from the cold-start 'Unknown model' dispatch race without surfacing an error", async () => {
    // End-to-end guard for the OC 2026.6.1 setup-wizard flake: the cold-start
    // config-apply storm lands the agent before its model's provider, so the
    // first dispatch is ACCEPTED (emits the `userMessagePersisted` ack) and
    // only THEN fails resolving the model. The chat path must retry and stream
    // the recovered reply — never surface "Unknown model" to the browser.
    const clientWs = createMockClientWs();
    const clientMessageId = "client-msg-race";

    async function* acceptedThenModelRace() {
      yield { type: "userMessagePersisted" as const, clientMessageId, runId: "run-failed" };
      yield {
        type: "error" as const,
        text: "Unknown model: google/gemini-2.5-pro",
        runId: "run-failed",
      };
    }
    async function* succeedsAfterProviderApplies() {
      yield { type: "userMessagePersisted" as const, clientMessageId, runId: "run-ok" };
      yield { type: "text" as const, text: "Sure, happy to help!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat
      .mockReturnValueOnce(acceptedThenModelRace())
      .mockReturnValueOnce(succeedsAfterProviderApplies());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hello, are you working?",
      agentId: "agent-1",
      clientMessageId,
    });

    // The race was retried (a second dispatch), not surfaced.
    expect(mockChat).toHaveBeenCalledTimes(2);
    const frames = clientWs.sent.map((s) => JSON.parse(s));
    // The recovered reply reached the browser...
    const chunks = frames.filter((m: { type: string }) => m.type === "chunk");
    expect(chunks.map((c: { content: string }) => c.content).join("")).toContain(
      "Sure, happy to help!"
    );
    // ...and the "Unknown model" error never did (no false "Smithers couldn't respond").
    expect(frames.some((m: { type: string }) => m.type === "error")).toBe(false);
    // The user's message was still acked immediately (ack-timeout safety), so the
    // optimistic bubble isn't marked failed during the retry window.
    expect(frames.some((m: { type: string }) => m.type === "ack")).toBe(true);
  });

  it("should strip <final> tags from streamed chunks", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "<final>" };
      yield { type: "text" as const, text: "Hello there!" };
      yield { type: "text" as const, text: "</final>" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "hi",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    const allText = textChunks.map((c: any) => c.content).join("");
    expect(allText).not.toContain("<final>");
    expect(allText).not.toContain("</final>");
    expect(allText).toContain("Hello there!");
  });

  it("should strip <final> tags when they appear mid-chunk", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "<final>Right away!" };
      yield { type: "text" as const, text: " How can I help?</final>" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "hi",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    const allText = textChunks.map((c: any) => c.content).join("");
    expect(allText).toBe("Right away! How can I help?");
  });

  it("strips OpenClaw's MEDIA: directive lines from streamed chunks (#1298)", async () => {
    // The agent's system prompt tells it to name an attachment on its own
    // `MEDIA:<path>` line. The chip already stands for the file, and the path
    // is an internal container path the user must not see.
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "Here is smoke.csv.\nME" };
      yield { type: "text" as const, text: "DIA:/root/.openclaw/workspaces/agent-1/workbench/" };
      yield { type: "text" as const, text: "smoke.csv" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "hi",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const allText = messages
      .filter((m: any) => m.type === "chunk")
      .map((c: any) => c.content)
      .join("");
    expect(allText).toBe("Here is smoke.csv.\n");
  });

  it("should suppress NO_REPLY sentinel arriving as a single text chunk", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "NO_REPLY" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "say nothing",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    expect(textChunks).toHaveLength(0);
  });

  it("should suppress NO_REPLY sentinel even when streamed across chunk boundaries", async () => {
    // Reproduces the user-reported bug where "NO_REPL" leaked into the chat
    // UI because OpenClaw streams the silent-reply token character-by-character
    // and the truncated prefix flushed before the full sentinel was assembled.
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "NO" };
      yield { type: "text" as const, text: "_REPL" };
      yield { type: "text" as const, text: "Y" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "say nothing",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    expect(textChunks).toHaveLength(0);
    const allText = textChunks.map((c: any) => c.content).join("");
    expect(allText).not.toContain("NO_REPL");
    expect(allText).not.toContain("NO_REPLY");
  });

  it("should suppress <final>NO_REPLY</final> envelope variant", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "<final>NO_REPLY</final>" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "say nothing",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    expect(textChunks).toHaveLength(0);
  });

  it("should strip <final> envelope even when split across chunk boundaries", async () => {
    // The original chunk-level strip leaked partial tags ("<fin", "</fi")
    // into the UI when OpenClaw fragmented the envelope across chunks.
    // Buffer-level holding of <final>-/</final>-prefix suffixes prevents
    // that — the tail is retained until it either completes the tag (then
    // stripped) or proves to be unrelated text (then emitted).
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "<fin" };
      yield { type: "text" as const, text: "al>Hello world</fi" };
      yield { type: "text" as const, text: "nal>" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "hi",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    const allText = textChunks.map((c: any) => c.content).join("");
    expect(allText).toBe("Hello world");
  });

  it("should still emit text that begins with letters from NO_REPLY", async () => {
    // Buffering must not swallow legitimate replies that happen to start with
    // characters that are also a prefix of the NO_REPLY sentinel (e.g. "Now").
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "N" };
      yield { type: "text" as const, text: "ow let me help." };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      agentId: "agent-1",
      content: "hi",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    const allText = textChunks.map((c: any) => c.content).join("");
    expect(allText).toBe("Now let me help.");
  });

  it("should include consistent messageId within a single turn", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "a" };
      yield { type: "text" as const, text: "b" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    // Stream terminators (complete) have no messageId — only turn-bound
    // frames (thinking, chunk, done) carry one. They must all share the
    // same messageId so the browser can merge chunks into one assistant
    // message.
    const turnFrames = messages.filter((m: any) => ["thinking", "chunk", "done"].includes(m.type));
    const messageIds = turnFrames.map((m: any) => m.messageId);
    expect(new Set(messageIds).size).toBe(1);
    expect(messageIds[0]).toBeTruthy();
  });

  it("should assign different messageIds to each agent turn in a multi-turn stream", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      // Turn 1: agent searches documents
      yield { type: "text" as const, text: "Let me search..." };
      yield { type: "done" as const, text: "" };
      // Turn 2: agent gives final answer
      yield { type: "text" as const, text: "The house is 231m²." };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "How big is the house?",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const turn1Chunks = messages.filter(
      (m: any) => m.type === "chunk" && m.content.includes("search")
    );
    const turn2Chunks = messages.filter(
      (m: any) => m.type === "chunk" && m.content.includes("231")
    );
    const doneMessages = messages.filter((m: any) => m.type === "done");

    // Each turn should have its own messageId
    expect(turn1Chunks[0].messageId).not.toBe(turn2Chunks[0].messageId);

    // Chunks within a turn share the same messageId
    expect(turn1Chunks[0].messageId).toBe(doneMessages[0].messageId);
    expect(turn2Chunks[0].messageId).toBe(doneMessages[1].messageId);

    // Both messageIds should be truthy
    expect(turn1Chunks[0].messageId).toBeTruthy();
    expect(turn2Chunks[0].messageId).toBeTruthy();
  });

  it("should keep the browser WebSocket alive during long stream pauses by sending periodic thinking heartbeats", async () => {
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      let resolveFirstChunk: () => void = () => {};
      let resolveSecondChunk: () => void = () => {};
      const firstChunkArrived = new Promise<void>((r) => (resolveFirstChunk = r));
      const secondChunkArrived = new Promise<void>((r) => (resolveSecondChunk = r));

      async function* fakeStream() {
        // First quick text chunk so the stream is past the initial thinking
        yield { type: "text" as const, text: "Let me look that up." };
        yield { type: "done" as const, text: "" };
        resolveFirstChunk();
        // Long pause: simulates local LLM doing inference for a follow-up turn
        // — during this time the server must keep the browser socket alive.
        await new Promise<void>((r) => setTimeout(r, 60_000));
        yield { type: "text" as const, text: "Here is the answer." };
        yield { type: "done" as const, text: "" };
        resolveSecondChunk();
      }
      mockChat.mockReturnValue(fakeStream());

      const handlePromise = router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Let the generator produce its first chunks
      await vi.advanceTimersByTimeAsync(0);
      await firstChunkArrived;

      const sentBeforePause = clientWs.sent.length;

      // Advance well past one heartbeat interval (15s) but before the
      // generator's 60s sleep ends. The server must have sent at least one
      // additional thinking frame in this window.
      await vi.advanceTimersByTimeAsync(20_000);

      const sentDuringPause = clientWs.sent.slice(sentBeforePause).map((s) => JSON.parse(s));
      const heartbeats = sentDuringPause.filter((m: any) => m.type === "thinking");
      expect(heartbeats.length).toBeGreaterThanOrEqual(1);

      // Drain the rest
      await vi.advanceTimersByTimeAsync(60_000);
      await secondChunkArrived;
      await handlePromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("should clear the heartbeat interval after the stream ends so no timer leaks", async () => {
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hi" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      const beforeTimers = vi.getTimerCount();
      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });
      // The heartbeat interval must be cleaned up — otherwise long-lived
      // sessions would accumulate timers for every message sent.
      expect(vi.getTimerCount()).toBe(beforeTimers);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should clear the heartbeat interval when the client disconnects mid-stream", async () => {
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hi" };
        // Simulate client close mid-stream
        clientWs.readyState = 3; // CLOSED
        yield { type: "text" as const, text: "more" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      const beforeTimers = vi.getTimerCount();
      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });
      expect(vi.getTimerCount()).toBe(beforeTimers);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should clear the heartbeat interval when the stream throws", async () => {
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      mockChat.mockImplementation(async function* () {
        yield { type: "text" as const, text: "part" };
        throw new Error("upstream kaboom");
      });

      const beforeTimers = vi.getTimerCount();
      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });
      expect(vi.getTimerCount()).toBe(beforeTimers);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should not send heartbeats before the first chunk arrives so the client stuck-timer fires when OpenClaw hangs", async () => {
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      let resolveStream: () => void = () => {};

      async function* hangingStream() {
        // Never yields a chunk — simulates OpenClaw being unresponsive after a restart
        await new Promise<void>((r) => (resolveStream = r));
      }
      mockChat.mockReturnValue(hangingStream());

      const handlePromise = router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Let synchronous code (including initial thinking) run
      await vi.advanceTimersByTimeAsync(0);

      const afterInitial = clientWs.sent.map((s) => JSON.parse(s));
      expect(afterInitial.filter((m: any) => m.type === "thinking")).toHaveLength(1);

      // Advance well past one heartbeat interval — no additional thinking should
      // fire because no chunk has arrived from OpenClaw yet. Without this fix the
      // heartbeat would reset the client stuck-timer indefinitely.
      await vi.advanceTimersByTimeAsync(20_000);

      const afterInterval = clientWs.sent.map((s) => JSON.parse(s));
      expect(afterInterval.filter((m: any) => m.type === "thinking")).toHaveLength(1);

      // Clean up
      resolveStream();
      await handlePromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("DOES keep the client alive while a KNOWN dispatch-race retry is in flight (not a hang)", async () => {
    // Distinct from the hang case above: here OpenClaw actively rejects with
    // "unknown agent id" (a transient apply-lag during a config reload), so the
    // resilient retry kicks in and can stay silent for up to ~90 s. The client
    // stuck-timer is 60 s — without a keep-alive the retry would land after the
    // browser already gave up. We re-emit `thinking` ONLY because a race was
    // observed; a generic hang (test above) never triggers this, so the
    // stuck-timer still surfaces real hangs.
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      let resolveHang: () => void = () => {};

      async function* raceError() {
        yield {
          type: "error" as const,
          text: 'invalid agent params: unknown agent id "agent-1"',
          runId: "r0",
        };
      }
      async function* hang() {
        await new Promise<void>((r) => (resolveHang = r));
      }
      // Attempt 0 hits the race; the retry then hangs (OC still applying).
      mockChat.mockReturnValueOnce(raceError()).mockReturnValue(hang());

      const handlePromise = router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Initial thinking + consume the race error (starts the keep-alive). The
      // readiness gate then confirms the agent is present (default mock
      // agents.list) and re-dispatches into the hanging retry attempt.
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(600);

      const before = clientWs.sent
        .map((s) => JSON.parse(s))
        .filter((m: any) => m.type === "thinking").length;

      // Past one keep-alive interval — a fresh `thinking` must have fired.
      await vi.advanceTimersByTimeAsync(20_000);

      const after = clientWs.sent
        .map((s) => JSON.parse(s))
        .filter((m: any) => m.type === "thinking").length;

      expect(after).toBeGreaterThan(before);

      resolveHang();
      await handlePromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a turn again when OpenClaw lacks the key of a config still being delivered", async () => {
    // What write.ts does when a push falls back to the file for a passing reason.
    noteFileOnlyDelivery();
    scheduleFileOnlyFollowUp(() => {});
    try {
      const clientWs = createMockClientWs();
      async function* keyError() {
        yield {
          type: "error" as const,
          text: 'No API key found for provider "anthropic".',
          runId: "r0",
        };
      }
      async function* reply() {
        yield { type: "text" as const, text: "Hello!", runId: "r1" };
        yield { type: "done" as const, text: "", runId: "r1" };
      }
      mockChat.mockReturnValueOnce(keyError()).mockReturnValueOnce(reply());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledTimes(2);
      expect(clientWs.sent.join("")).not.toContain("No API key");
    } finally {
      _resetConfigPushState();
    }
  });

  it("shows a missing key at once when the delivery left has no retry coming", async () => {
    // What a refused config leaves behind: the file only, and no follow-up.
    noteFileOnlyDelivery();
    try {
      const clientWs = createMockClientWs();
      async function* keyError() {
        yield {
          type: "error" as const,
          text: 'No API key found for provider "anthropic".',
          runId: "r0",
        };
      }
      async function* reply() {
        yield { type: "text" as const, text: "Hello!", runId: "r1" };
        yield { type: "done" as const, text: "", runId: "r1" };
      }
      mockChat.mockReturnValueOnce(keyError()).mockReturnValueOnce(reply());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledTimes(1);
      expect(clientWs.sent.join("")).toContain("No API key");
    } finally {
      _resetConfigPushState();
    }
  });

  it("does not re-dispatch while agents.list lists the agent only from disk", async () => {
    // CI run 41569393728: right after a gateway restart OpenClaw's runtime
    // agents.list is empty, so its `agents.list` RPC reports every agent
    // directory on disk — without a `name` — while the dispatch handler rejects
    // the id. Reading those raw ids as "ready" re-dispatched ~4,800 times in
    // 19 s. The gate must wait until the response comes from the configured list.
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      async function* raceError() {
        yield {
          type: "error" as const,
          text: 'invalid agent params: unknown agent id "agent-1"',
          runId: "r0",
        };
      }
      async function* success() {
        yield { type: "done" as const, text: "", runId: "r1" };
      }
      mockChat.mockReturnValueOnce(raceError()).mockReturnValue(success());
      mockAgentsList.mockResolvedValue({
        defaultId: "main",
        agents: [{ id: "main" }, { id: "agent-1" }],
      });

      const handlePromise = router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2_000);
      // Gate is polling, nothing re-dispatched yet.
      expect(mockAgentsList.mock.calls.length).toBeGreaterThan(1);
      expect(mockChat).toHaveBeenCalledTimes(1);

      // The agents apply: the entry now comes from the configured list.
      mockAgentsList.mockResolvedValue({
        defaultId: "agent-1",
        agents: [{ id: "agent-1", name: "Smithers" }],
      });
      await vi.advanceTimersByTimeAsync(600);
      expect(mockChat).toHaveBeenCalledTimes(2);

      await handlePromise;
    } finally {
      vi.useRealTimers();
    }
  });

  it("should send a thinking message before consuming the stream so the UI can show a spinner", async () => {
    const clientWs = createMockClientWs();
    let firstSent: unknown = null;
    let textChunkSeen = false;
    async function* fakeStream() {
      // Capture what was sent before the first text chunk arrived
      firstSent = clientWs.sent.length > 0 ? JSON.parse(clientWs.sent[0]) : null;
      textChunkSeen = true;
      yield { type: "text" as const, text: "Hello" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    expect(textChunkSeen).toBe(true);
    expect(firstSent).toMatchObject({ type: "thinking" });
    // Thinking message must share the messageId with the chunks that follow
    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const thinkingMsg = messages.find((m: any) => m.type === "thinking");
    const chunkMsg = messages.find((m: any) => m.type === "chunk");
    expect(thinkingMsg.messageId).toBeTruthy();
    expect(chunkMsg.messageId).toBe(thinkingMsg.messageId);
  });

  it("should send a done message after stream completes", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const doneMsg = messages.find((m: any) => m.type === "done");
    expect(doneMsg).toBeDefined();
    expect(doneMsg.messageId).toBeTruthy();
  });

  it("should send a single 'complete' message after the entire stream ends", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      // Multi-turn: two intra-stream done events, but the stream as a whole
      // only really ends when the iterator is exhausted.
      yield { type: "text" as const, text: "Let me search..." };
      yield { type: "done" as const, text: "" };
      yield { type: "text" as const, text: "Found it." };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const completeMessages = messages.filter((m: any) => m.type === "complete");
    expect(completeMessages).toHaveLength(1);
    // The complete event must be the very last thing sent so the client can
    // safely turn off the spinner only when no more chunks are coming.
    expect(messages[messages.length - 1].type).toBe("complete");
  });

  it("should not send a 'complete' message when the stream errors", async () => {
    const clientWs = createMockClientWs();
    mockChat.mockImplementation(async function* () {
      throw new Error("upstream failure");
    });

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const completeMessages = messages.filter((m: any) => m.type === "complete");
    expect(completeMessages).toHaveLength(0);
  });

  it("should send error to browser on stream failure", async () => {
    const clientWs = createMockClientWs();
    mockChat.mockImplementation(async function* () {
      throw new Error("OpenClaw unavailable");
    });

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const errorMessages = messages.filter((m: any) => m.type === "error");
    expect(errorMessages).toHaveLength(1);
    expect(errorMessages[0].message).toBe("Something went wrong. Please try again.");
  });

  it("should not send to client if WebSocket is not open", async () => {
    const clientWs = createMockClientWs();
    clientWs.readyState = 3; // CLOSED

    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    expect(clientWs.send).not.toHaveBeenCalled();
  });

  it("should drain the full stream even when the client WebSocket closes mid-stream, but only forward frames while WS is open", async () => {
    const clientWs = createMockClientWs();
    let chunksYielded = 0;

    async function* fakeStream() {
      chunksYielded++;
      yield { type: "text" as const, text: "First " };
      // Simulate WS closing after first chunk is consumed
      clientWs.readyState = 3; // CLOSED
      chunksYielded++;
      yield { type: "text" as const, text: "Second " };
      chunksYielded++;
      yield { type: "text" as const, text: "Third" };
      chunksYielded++;
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    // Stream must be drained to its natural end regardless of WS state
    // (issue #199 Layer B — server-side accounting must keep up with OpenClaw).
    expect(chunksYielded).toBe(4);
    // Only frames sent while the WS was open should have reached the client
    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const textChunks = messages.filter((m: any) => m.type === "chunk");
    expect(textChunks).toHaveLength(1);
    expect(textChunks[0].content).toBe("First ");
  });

  it("should return empty history when session has no messages", async () => {
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      mockSessionsHistory.mockResolvedValue({ messages: [] });

      const messagePromise = router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent).toHaveLength(1);
      expect(sent[0].type).toBe("history");
      expect(sent[0].messages).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should still handle regular message type after adding history support", async () => {
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    const clientWs = createMockClientWs();
    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith("Hi", {
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      channel: "webchat",
    });
    expect(mockSessionsHistory).not.toHaveBeenCalled();
    const messages = clientWs.sent.map((s) => JSON.parse(s));
    expect(messages.some((m: any) => m.type === "chunk")).toBe(true);
  });

  it("sends PROTOCOL_OUTDATED and does not forward to OpenClaw when content contains image_url parts", async () => {
    const clientWs = createMockClientWs();

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image_url", image_url: { url: "data:image/png;base64,abc123" } },
      ],
      agentId: "agent-1",
    });

    // The legacy attachment path is rejected; chat must NOT be called.
    expect(mockChat).not.toHaveBeenCalled();
    const messages = clientWs.sent.map((s) => JSON.parse(s));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toEqual({ type: "error", code: "PROTOCOL_OUTDATED" });
  });

  it("should join multiple text parts from structured content with spaces", async () => {
    async function* fakeStream() {
      yield { type: "text" as const, text: "OK" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    const structuredContent = [
      { type: "text", text: "First part." },
      { type: "text", text: "Second part." },
    ];

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: structuredContent,
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith("First part. Second part.", {
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      channel: "webchat",
    });
  });

  it("calls materializeAttachments with correct params when attachmentIds is provided", async () => {
    // The new two-phase upload path: client first stages files via POST /api/agents/:id/files,
    // then sends attachmentIds in the WS message. The server materializes them using
    // materializeAttachments, which handles DB lookup, promotion, and audit logging.
    const attachmentId = "550e8400-e29b-41d4-a716-446655440000";
    mockMaterializeAttachments.mockResolvedValue({ chatAttachments: [], workspaceRefs: [] });

    async function* fakeStream() {
      yield { type: "text" as const, text: "ok" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Analyze this file",
      agentId: "agent-1",
      attachmentIds: [attachmentId],
    });

    expect(mockMaterializeAttachments).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        userId: "user-1",
        attachmentIds: [attachmentId],
        agentName: "Smithers",
      })
    );
  });

  it("tells materializeAttachments that a retry frame is a retry", async () => {
    // The one line connecting the client half of #1195 to the server half. The
    // client tests assert only the outgoing frame and the pipeline integration
    // tests set `isRetry` by hand, so without this the wiring can be deleted
    // with every other test still green — and the regression that returns is
    // the whole bug: a retry of a message whose first attempt materialized is
    // refused outright with AttachmentAlreadyAttachedError.
    const attachmentId = "550e8400-e29b-41d4-a716-446655440000";
    mockMaterializeAttachments.mockResolvedValue({ chatAttachments: [], workspaceRefs: [] });

    async function* fakeStream() {
      yield { type: "text" as const, text: "ok" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Analyze this file",
      agentId: "agent-1",
      attachmentIds: [attachmentId],
      isRetry: true,
      retryReason: "send_failure",
    });

    expect(mockMaterializeAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ attachmentIds: [attachmentId], isRetry: true })
    );
  });

  it("does not claim a retry on an ordinary send", async () => {
    // The negative control: `isRetry` is what gates the already-attached
    // exemption, so a send that reports itself as a retry would hand any of
    // the user's own earlier uploads back into a fresh message.
    const attachmentId = "550e8400-e29b-41d4-a716-446655440001";
    mockMaterializeAttachments.mockResolvedValue({ chatAttachments: [], workspaceRefs: [] });

    async function* fakeStream() {
      yield { type: "text" as const, text: "ok" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Analyze this file",
      agentId: "agent-1",
      attachmentIds: [attachmentId],
    });

    expect(mockMaterializeAttachments).toHaveBeenCalledWith(
      expect.objectContaining({ isRetry: false })
    );
  });

  it("rejects attachmentIds with more than the configured maximum (10)", async () => {
    // Clients are bounded by attachmentIdsSchema to 10 ids/message. A frame
    // that exceeds this is almost certainly malicious (or a buggy client) and
    // must be rejected without calling materializeAttachments — otherwise the
    // server burns DB queries on a payload the schema already disallows.
    const tooMany = Array.from(
      { length: 11 },
      (_, i) => `550e8400-e29b-41d4-a716-44665544000${i % 10}`
    );

    const clientWs = createMockClientWs();
    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Analyze",
      agentId: "agent-1",
      attachmentIds: tooMany,
    });

    expect(mockMaterializeAttachments).not.toHaveBeenCalled();
    const sentFrame = JSON.parse(clientWs.sent.at(-1) ?? "{}");
    expect(sentFrame.type).toBe("error");
    expect(sentFrame.code).toBe("attachment_invalid");
  });

  it("rejects attachmentIds containing non-UUID strings", async () => {
    const clientWs = createMockClientWs();
    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Analyze",
      agentId: "agent-1",
      attachmentIds: ["not-a-uuid"],
    });

    expect(mockMaterializeAttachments).not.toHaveBeenCalled();
    const sentFrame = JSON.parse(clientWs.sent.at(-1) ?? "{}");
    expect(sentFrame.type).toBe("error");
    expect(sentFrame.code).toBe("attachment_invalid");
  });

  it("should append a <pinchy:attachments> block to the user text so file metadata is recorded per-message in session history", async () => {
    // Without per-message file metadata, OpenClaw's JSONL only stores the user
    // text — so on Turn 2, when reading history, the agent has no record of
    // which file Turn 1 was about. Embedding the block in the user text fixes
    // both the agent's history view AND chip rendering on reload, without a
    // separate persistence layer.
    //
    // This test exercises the new attachmentIds path: materializeAttachments
    // returns workspaceRefs which buildAttachmentBlock embeds in the message text.
    async function* fakeStream() {
      yield { type: "text" as const, text: "ok" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    mockMaterializeAttachments.mockResolvedValue({
      chatAttachments: [],
      workspaceRefs: [
        {
          relativePath: "uploads/invoice.pdf",
          absolutePath: "/root/.openclaw/workspaces/agent-1/uploads/invoice.pdf",
          mimeType: "application/pdf",
          sizeBytes: 12345,
          contentHash: "a".repeat(64),
          reused: false,
        },
      ],
    });

    const attachmentId = "550e8400-e29b-41d4-a716-446655440000";
    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Was steht hier?",
      attachmentIds: [attachmentId],
      agentId: "agent-1",
    });

    const [text, options] = mockChat.mock.calls[0];
    expect(text).toContain("Was steht hier?");
    expect(text).toContain("<pinchy:attachments>");
    expect(text).toContain("</pinchy:attachments>");
    expect(text).toContain("uploads/invoice.pdf");
    expect(text).toContain("application/pdf");
    expect(text).toMatch(/\bpdf\b/);
    // The legacy `extraSystemPrompt`-side upload hint is gone — file
    // attribution lives in the message itself now. If extraSystemPrompt is
    // present (e.g. for greeting/user context) it must NOT carry the path.
    if (typeof options.extraSystemPrompt === "string") {
      expect(options.extraSystemPrompt).not.toContain("uploads/invoice.pdf");
    }
  });

  it("should strip <pinchy:attachments> block from history user messages and surface it as a files field", async () => {
    // On reload, the chat must show the file chip on the user's bubble even
    // though OpenClaw's JSONL only knows the message text. We round-trip the
    // metadata via the in-message block: the server parses it out before
    // sending history to the browser so the user never sees the markup, and
    // populates `files` so the UI can render the chip.
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "user",
          content:
            "Was steht in dieser Datei?\n\n<pinchy:attachments>\n" +
            "The user attached these files (already saved into your workspace). Read each file with the listed tool, using the exact absolute path:\n" +
            "- `/root/.openclaw/workspaces/agent-1/uploads/invoice.pdf` (application/pdf, 240 KB) — analyze with `pinchy_read`\n" +
            "\nIf you delegate this task to a sub-agent or another tool, pass these exact paths verbatim — do not retype from memory.\n" +
            "</pinchy:attachments>",
          timestamp: 1708460000000,
        },
      ],
    });

    await router.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages).toHaveLength(1);
    const userMsg = sent[0].messages[0];
    expect(userMsg.role).toBe("user");
    expect(userMsg.content).toBe("Was steht in dieser Datei?");
    expect(userMsg.files).toEqual([{ filename: "invoice.pdf", mimeType: "application/pdf" }]);
  });

  it("surfaces the upload id behind each history file chip so a retry can re-send it", async () => {
    // #1195. The client keeps `attachmentIds` in message state, which dies on
    // reload — while the retry affordance does not (ChatErrorBanner
    // re-surfaces the session's last agent error on mount). Without the id on
    // the history frame, that Retry sends the text alone: the production
    // symptom, one layer out from the in-tab path the client fix covers.
    const clientWs = createMockClientWs();
    mockUploadedFileRows.mockResolvedValueOnce([{ id: "upload-42", filename: "invoice.pdf" }]);
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "user",
          content:
            "Was steht in dieser Datei?\n\n<pinchy:attachments>\n" +
            "The user attached these files (already saved into your workspace). Read each file with the listed tool, using the exact absolute path:\n" +
            "- `/root/.openclaw/workspaces/agent-1/uploads/invoice.pdf` (application/pdf, 240 KB) — analyze with `pinchy_read`\n" +
            "\nIf you delegate this task to a sub-agent or another tool, pass these exact paths verbatim — do not retype from memory.\n" +
            "</pinchy:attachments>",
          timestamp: 1708460000000,
        },
      ],
    });

    await router.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages[0].files).toEqual([
      { filename: "invoice.pdf", mimeType: "application/pdf", uploadId: "upload-42" },
    ]);
  });

  it("should preserve user messages that contain ONLY an attachment block (no accompanying text)", async () => {
    // A common UX flow: the user drops a PDF and hits send without typing
    // anything. attachment-pipeline.buildAttachmentBlock then produces a
    // message whose `text` is *just* the block (no leading user prose).
    //
    // On reload, parseAttachmentBlock strips the block → cleanText === "".
    // Without the fix, the `.filter((msg) => msg.content)` step in
    // handleHistory drops the entire row — and with it the `files`
    // metadata — so the user's own upload disappears from history.
    //
    // The contract: an empty-content message with non-empty `files` MUST
    // survive history reload so the chip is rendered.
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "user",
          content:
            "<pinchy:attachments>\n" +
            "The user attached these files (already saved into your workspace). Read each file with the listed tool, using the exact absolute path:\n" +
            "- `/root/.openclaw/workspaces/agent-1/uploads/silent-pdf.pdf` (application/pdf, 100 KB) — analyze with `pinchy_read`\n" +
            "\nIf you delegate this task to a sub-agent or another tool, pass these exact paths verbatim — do not retype from memory.\n" +
            "</pinchy:attachments>",
          timestamp: 1708460000000,
        },
      ],
    });

    await router.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages).toHaveLength(1);
    const userMsg = sent[0].messages[0];
    expect(userMsg.role).toBe("user");
    // Text is empty post-strip — that's correct. The chip carries the meaning.
    expect(userMsg.content).toBe("");
    expect(userMsg.files).toEqual([{ filename: "silent-pdf.pdf", mimeType: "application/pdf" }]);
  });

  it("preserves an oversized-omitted user message instead of silently dropping it", async () => {
    // Root cause of the vanishing-user-message bug (image sent to a
    // text-only-model agent, discovered in v0.8.0 staging): OpenClaw's
    // `chat.history` RPC replaces ANY message over its internal
    // CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES cap (128 KB — an inline image
    // trips this on nearly every image-bearing turn) with the literal
    // placeholder below, discarding the original text AND the
    // <pinchy:attachments> block embedded in it.
    //
    // Without this fix, the timestamp-strip regex (`/^\[.*?\]\s*/`) matches
    // the WHOLE bracketed placeholder (there's no other `]` in it) and
    // reduces content to "" — then the content-or-files filter drops the row
    // entirely. The assistant's reply survives; the user's own message does
    // not. Verified against real OpenClaw 2026.6.8 output on staging.
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: CHAT_HISTORY_OVERSIZED_PLACEHOLDER }],
          timestamp: 1708460000000,
        },
        {
          role: "assistant",
          content: "Ein richtig schönes Bild! Es zeigt einen Jungen …",
          timestamp: 1708460001000,
        },
      ],
    });

    await router.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages).toHaveLength(2);
    const userMsg = sent[0].messages[0];
    expect(userMsg.role).toBe("user");
    // Non-empty so it survives the content-or-files filter, and distinct from
    // OpenClaw's raw placeholder so the user never sees the internal RPC name.
    expect(userMsg.content.length).toBeGreaterThan(0);
    expect(userMsg.content).not.toContain("chat.history");
    // The client's reconcile logic (use-ws-runtime.ts) needs this flag to
    // prefer a richer LOCAL copy of the same message over this placeholder.
    expect(userMsg.oversized).toBe(true);
  });

  it("detects an oversized placeholder even when OpenClaw prepends a timestamp", async () => {
    // OpenClaw stamps user messages with a leading `[timestamp]` prefix (see
    // "should strip timestamp prefix from user messages in history"). If it
    // ever also stamps an oversized user turn, an exact-equality check would
    // miss it: the timestamp-strip would then leave the RAW internal string
    // "[chat.history omitted: message too large]" visible to the user, and the
    // row would not be flagged oversized (so the client can't prefer the local
    // copy). Detection must survive the prefix.
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "user",
          content: `[Fri 2026-02-20 21:30 UTC] ${CHAT_HISTORY_OVERSIZED_PLACEHOLDER}`,
          timestamp: 1708460000000,
        },
        { role: "assistant", content: "reply", timestamp: 1708460001000 },
      ],
    });

    await router.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    const userMsg = sent[0].messages[0];
    expect(userMsg.role).toBe("user");
    expect(userMsg.content).not.toContain("chat.history");
    expect(userMsg.oversized).toBe(true);
  });

  it("should omit attachments when content has no images", async () => {
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith("Hi", {
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      channel: "webchat",
    });
  });

  it("should extract text from content block arrays in history", async () => {
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Let me think..." },
            { type: "text", text: "Here is the answer." },
            { type: "text", text: "And more." },
          ],
        },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages).toEqual([
      { role: "assistant", content: "Here is the answer. And more.", timestamp: undefined },
    ]);
  });

  it("should strip <final> tags from history messages", async () => {
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: "<final>Right away! How can I help?</final>",
        },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages[0].content).toBe("Right away! How can I help?");
  });

  it("strips MEDIA: directive lines from history assistant messages (#1298)", async () => {
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content:
            "Here is smoke.csv.\nMEDIA:/root/.openclaw/workspaces/agent-1/workbench/smoke.csv",
        },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages[0].content).toBe("Here is smoke.csv.\n");
  });

  it("keeps a reply that was only a MEDIA: directive as the anchor of its delivered chip (#1298)", async () => {
    // Stripping the directive empties the reply. Dropping it as empty would
    // move the file chip onto an earlier answer (grants attach by timestamp);
    // keep it while the chip is attached, then drop it if no chip landed.
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        { role: "user", content: "first", timestamp: 1000 },
        { role: "assistant", content: "Earlier answer", timestamp: 2000 },
        { role: "user", content: "make a csv", timestamp: 3000 },
        { role: "assistant", content: "MEDIA:/root/.openclaw/x/smoke.csv", timestamp: 4000 },
        { role: "user", content: "and another", timestamp: 5000 },
        { role: "assistant", content: "MEDIA:/root/.openclaw/x/gone.csv", timestamp: 6000 },
      ],
    });
    mockListVisionModels.mockResolvedValueOnce([
      { filename: "smoke.csv", mimeType: "text/csv", createdAt: new Date(4500) },
    ]);

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    const assistant = sent[0].messages.filter((m: any) => m.role === "assistant");
    expect(assistant).toHaveLength(2);
    expect(assistant[0]).toMatchObject({ content: "Earlier answer" });
    expect(assistant[0].files).toBeUndefined();
    expect(assistant[1]).toMatchObject({
      content: "",
      files: [{ filename: "smoke.csv", mimeType: "text/csv" }],
    });
    expect(JSON.stringify(sent[0].messages)).not.toContain("MEDIA:");
  });

  it.each([
    ["attachment", { url: "/api/chat/media/outgoing/x", kind: "document", label: "smoke.csv" }],
    ["attachment_error", { code: "unavailable", kind: "document", label: "smoke.csv" }],
    ["image", { url: "/api/chat/media/outgoing/x", kind: "image", label: "smoke.png" }],
  ])(
    "keeps a reply that OpenClaw stored as a lone %s part as the anchor of its delivered chip",
    async (type, attachment) => {
      // In a web chat run OpenClaw replaces the `MEDIA:` line with this part, so
      // a reply that was only a directive comes back with no text at all.
      const clientWs = createMockClientWs();
      mockSessionsHistory.mockResolvedValue({
        messages: [
          { role: "user", content: "first", timestamp: 1000 },
          { role: "assistant", content: "Earlier answer", timestamp: 2000 },
          { role: "user", content: "make a csv", timestamp: 3000 },
          { role: "assistant", content: [{ type, attachment }], timestamp: 4000 },
          { role: "user", content: "and another", timestamp: 5000 },
          { role: "assistant", content: [{ type, attachment }], timestamp: 6000 },
        ],
      });
      mockListVisionModels.mockResolvedValueOnce([
        { filename: "smoke.csv", mimeType: "text/csv", createdAt: new Date(4500) },
      ]);

      await router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });

      const sent = clientWs.sent.map((s) => JSON.parse(s));
      const assistant = sent[0].messages.filter((m: any) => m.role === "assistant");
      expect(assistant).toHaveLength(2);
      expect(assistant[0]).toMatchObject({ content: "Earlier answer" });
      expect(assistant[0].files).toBeUndefined();
      expect(assistant[1]).toMatchObject({
        content: "",
        files: [{ filename: "smoke.csv", mimeType: "text/csv" }],
      });
    }
  );

  it("keeps the text of a reply that OpenClaw stored with an attachment part", async () => {
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Here is smoke.csv." },
            { type: "attachment", attachment: { kind: "document", label: "smoke.csv" } },
          ],
        },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages).toHaveLength(1);
    expect(sent[0].messages[0].content).toBe("Here is smoke.csv.");
  });

  it("should strip timestamp prefix from user messages in history", async () => {
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "user",
          content: "[Fri 2026-02-20 21:30 UTC] Hello!",
          timestamp: 1708460000000,
        },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages[0].content).toBe("Hello!");
  });

  it("should skip non-user/assistant roles in history", async () => {
    const clientWs = createMockClientWs();
    mockSessionsHistory.mockResolvedValue({
      messages: [
        { role: "user", content: "Hi" },
        { role: "toolResult", content: "some data" },
        { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages).toHaveLength(2);
    expect(sent[0].messages[0].role).toBe("user");
    expect(sent[0].messages[1].role).toBe("assistant");
  });

  it("should fetch history from OpenClaw even when session not in cache", async () => {
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    const clientWs = createMockClientWs();

    // Cache is stale and sessions.list returns no matching session
    mockSessionsList.mockResolvedValue({ sessions: [] });
    // But OpenClaw actually has history for this session
    mockSessionsHistory.mockResolvedValue({
      messages: [
        { role: "user", content: "Hello", timestamp: "2025-01-01T00:00:00Z" },
        { role: "assistant", content: "Hi there!", timestamp: "2025-01-01T00:00:01Z" },
      ],
    });

    await freshRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    expect(mockSessionsHistory).toHaveBeenCalledWith("agent:agent-1:direct:user-1");
    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("history");
    expect(sent[0].messages).toHaveLength(2);
    expect(sent[0].messages[0].content).toBe("Hello");
    expect(sent[0].messages[1].content).toBe("Hi there!");
  });

  it("should return greeting when OpenClaw has no history for session", async () => {
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    const clientWs = createMockClientWs();
    mockFindFirst.mockResolvedValue({
      ...defaultAgent,
      greetingMessage: "Hello! I'm Smithers, your AI assistant. How can I help?",
    });

    // OpenClaw returns empty history
    mockSessionsHistory.mockResolvedValue({ messages: [] });

    await freshRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    expect(mockSessionsHistory).toHaveBeenCalledWith("agent:agent-1:direct:user-1");
    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("history");
    expect(sent[0].messages).toEqual([
      {
        role: "assistant",
        content: "Hello! I'm Smithers, your AI assistant. How can I help?",
      },
    ]);
  });

  it("should include extraSystemPrompt with greeting context on first message", async () => {
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    mockFindFirst.mockResolvedValue({
      ...defaultAgent,
      greetingMessage: "Hello! I'm Smithers.",
    });
    async function* fakeStream() {
      yield { type: "text" as const, text: "Sure!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await freshRouter.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "What can you do?",
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith("What can you do?", {
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      channel: "webchat",
      extraSystemPrompt: expect.stringContaining("Hello! I'm Smithers."),
    });
  });

  it("should NOT include extraSystemPrompt on subsequent messages", async () => {
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith("Hi", {
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      channel: "webchat",
    });
  });

  it("should NOT include extraSystemPrompt when agent has no greeting", async () => {
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    mockFindFirst.mockResolvedValue({
      ...defaultAgent,
      greetingMessage: null,
    });
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await freshRouter.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    expect(mockChat).toHaveBeenCalledWith("Hi", {
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      channel: "webchat",
    });
  });

  it("should add session key to cache after successful chat", async () => {
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    // Before chat: key is not in cache
    expect(freshCache.has("agent:agent-1:direct:user-1")).toBe(false);

    await freshRouter.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    // After chat completes: key should be in cache
    expect(freshCache.has("agent:agent-1:direct:user-1")).toBe(true);
  });

  it("should fall back to empty history when history fetch fails and no greeting", async () => {
    vi.useFakeTimers();
    try {
      const clientWs = createMockClientWs();
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: null,
      });
      mockSessionsHistory.mockRejectedValue(new Error("Gateway unavailable"));

      const messagePromise = router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent).toHaveLength(1);
      expect(sent[0].type).toBe("history");
      expect(sent[0].messages).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should sanitize internal error messages before sending to client", async () => {
    const clientWs = createMockClientWs();
    mockChat.mockImplementation(async function* () {
      throw new Error("ECONNREFUSED 127.0.0.1:18789 - WebSocket connection failed");
    });

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const errorMsg = messages.find((m: any) => m.type === "error");
    expect(errorMsg).toBeDefined();
    expect(errorMsg.message).not.toContain("ECONNREFUSED");
    expect(errorMsg.message).not.toContain("127.0.0.1");
    expect(errorMsg.message).toBe("Something went wrong. Please try again.");
  });

  it("should fall back to greeting when history fetch throws for unknown session", async () => {
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    const clientWs = createMockClientWs();
    mockFindFirst.mockResolvedValue({
      ...defaultAgent,
      greetingMessage: "Hello!",
    });
    mockSessionsHistory.mockRejectedValue(new Error("Internal: /root/.openclaw/config error"));

    await freshRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].type).toBe("history");
    expect(sent[0].messages).toEqual([{ role: "assistant", content: "Hello!" }]);
  });

  it("should retry history fetch when session is known to cache but first attempt fails", async () => {
    vi.useFakeTimers();
    try {
      // Session was previously active (known to cache)
      sessionCache.add("agent:agent-1:direct:user-1");

      const clientWs = createMockClientWs();
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Hello!",
      });

      // First call fails (OpenClaw still restarting), second succeeds
      mockSessionsHistory
        .mockRejectedValueOnce(new Error("connection reset"))
        .mockResolvedValueOnce({
          messages: [
            { role: "user", content: "Hi there" },
            { role: "assistant", content: "Hello! How can I help?" },
          ],
        });

      const messagePromise = router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      expect(mockSessionsHistory).toHaveBeenCalledTimes(2);
      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent[0].type).toBe("history");
      expect(sent[0].messages).toHaveLength(2);
      expect(sent[0].messages[0].content).toBe("Hi there");
    } finally {
      vi.useRealTimers();
    }
  });

  it("should retry when session is known to cache but history returns empty", async () => {
    vi.useFakeTimers();
    try {
      sessionCache.add("agent:agent-1:direct:user-1");

      const clientWs = createMockClientWs();
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Hello!",
      });

      // First call returns empty (OpenClaw hasn't indexed yet), second returns history
      mockSessionsHistory.mockResolvedValueOnce({ messages: [] }).mockResolvedValueOnce({
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hey!" },
        ],
      });

      const messagePromise = router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      expect(mockSessionsHistory).toHaveBeenCalledTimes(2);
      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent[0].type).toBe("history");
      expect(sent[0].messages).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should send empty history (not greeting) when session known but retry also fails", async () => {
    vi.useFakeTimers();
    try {
      sessionCache.add("agent:agent-1:direct:user-1");

      const clientWs = createMockClientWs();
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Hello!",
      });

      // Both attempts fail
      mockSessionsHistory
        .mockRejectedValueOnce(new Error("fail 1"))
        .mockRejectedValueOnce(new Error("fail 2"));

      const messagePromise = router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      expect(mockSessionsHistory).toHaveBeenCalledTimes(2);
      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent[0].type).toBe("history");
      // Session is known — signal client to retry rather than overwriting real history.
      expect(sent[0].messages).toEqual([]);
      expect(sent[0].sessionKnown).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should send empty history (not greeting) when session known but history remains empty after retry", async () => {
    // This is the core settings-save bug: after permissions change, OpenClaw restarts.
    // The browser WS reconnects but history is temporarily unavailable during the restart.
    // The server must NOT send a greeting — the client will preserve its existing messages.
    vi.useFakeTimers();
    try {
      sessionCache.add("agent:agent-1:direct:user-1");

      const clientWs = createMockClientWs();
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Hello! I'm Smithers.",
      });

      // Both history fetches return empty (OpenClaw still restarting)
      mockSessionsHistory.mockResolvedValue({ messages: [] });

      const messagePromise = router.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      expect(mockSessionsHistory).toHaveBeenCalledTimes(2);
      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent).toHaveLength(1);
      expect(sent[0].type).toBe("history");
      // Must send empty array — NOT the greeting. Signal client to retry.
      expect(sent[0].messages).toEqual([]);
      expect(sent[0].sessionKnown).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("should retry history via sessions.list fallback when cache is empty but session exists in OpenClaw", async () => {
    // Scenario: Pinchy was restarted (empty cache). seedSessionCache() raced with
    // this request and lost — the session exists in OpenClaw but the cache is empty.
    // sessions.list() is the live fallback check.
    vi.useFakeTimers();
    try {
      const freshCache = new SessionCache();
      const freshRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );
      const clientWs = createMockClientWs();
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Hello!",
      });

      // First sessions.history() returns empty (OpenClaw still re-indexing after restart)
      // Second call (after retry delay) returns the actual history
      mockSessionsHistory.mockResolvedValueOnce({ messages: [] }).mockResolvedValueOnce({
        messages: [
          { role: "user", content: "Hi" },
          { role: "assistant", content: "Hey there!" },
        ],
      });

      // sessions.list() confirms the session exists
      mockSessionsList.mockResolvedValue({
        sessions: [{ key: "agent:agent-1:direct:user-1" }],
      });

      const messagePromise = freshRouter.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      expect(mockSessionsList).toHaveBeenCalledOnce();
      expect(mockSessionsHistory).toHaveBeenCalledTimes(2);
      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent[0].type).toBe("history");
      expect(sent[0].messages).toHaveLength(2);
      expect(sent[0].messages[0].content).toBe("Hi");
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds the session on a later sessions.list page of this agent", async () => {
    // Unpaged, sessions.list returns the gateway's 100 most recent sessions; an
    // older chat outside them was taken for new and got the greeting.
    vi.useFakeTimers();
    try {
      const freshRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        new SessionCache()
      );
      const clientWs = createMockClientWs();
      mockFindFirst.mockResolvedValue({ ...defaultAgent, greetingMessage: "Hello!" });
      mockSessionsHistory.mockResolvedValueOnce({ messages: [] }).mockResolvedValueOnce({
        messages: [{ role: "user", content: "Hi" }],
      });
      mockSessionsList
        .mockResolvedValueOnce({
          sessions: [{ key: "agent:agent-1:direct:user-2" }],
          hasMore: true,
          nextOffset: 1,
        })
        .mockResolvedValueOnce({ sessions: [{ key: "agent:agent-1:direct:user-1" }] });

      const messagePromise = freshRouter.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });
      await vi.advanceTimersByTimeAsync(2100);
      await messagePromise;

      expect(mockSessionsList).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "agent-1", offset: 1 })
      );
      expect(mockSessionsHistory).toHaveBeenCalledTimes(2);
      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent[0].messages[0].content).toBe("Hi");
    } finally {
      vi.useRealTimers();
    }
  });

  it("should send greeting immediately when cache is empty and session not in sessions.list", async () => {
    // No session in cache and sessions.list confirms it doesn't exist — new session,
    // show greeting without retry delay.
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    const clientWs = createMockClientWs();
    mockFindFirst.mockResolvedValue({
      ...defaultAgent,
      greetingMessage: "Hello!",
    });

    // No history and session does not exist
    mockSessionsHistory.mockResolvedValue({ messages: [] });
    mockSessionsList.mockResolvedValue({ sessions: [] });

    await freshRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    expect(mockSessionsList).toHaveBeenCalledOnce();
    expect(mockSessionsHistory).toHaveBeenCalledTimes(1); // no retry
    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].type).toBe("history");
    expect(sent[0].messages).toEqual([{ role: "assistant", content: "Hello!" }]);
  });

  it("should wait for reconnect and succeed when OpenClaw reconnects in time", async () => {
    // Start disconnected — sessions.history throws like real client
    const disconnectedClient = createMockOpenClawClient(false);
    const disconnectedRouter = new ClientRouter(
      disconnectedClient as any,
      "user-1",
      "member",
      sessionCache
    );

    mockSessionsHistory.mockResolvedValue({ messages: [] });

    // Simulate reconnect after 50ms
    setTimeout(() => {
      disconnectedClient.isConnected = true;
      disconnectedClient.emit("connected");
    }, 50);

    const clientWs = createMockClientWs();
    await disconnectedRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("history");
  });

  it("should send empty history (not greeting) after timeout when session is known but OpenClaw unavailable", async () => {
    // Session is in cache (from beforeEach), so even if OpenClaw times out we must
    // not replace real history with a greeting on reconnect.
    vi.useFakeTimers();

    const disconnectedClient = createMockOpenClawClient(false);
    const disconnectedRouter = new ClientRouter(
      disconnectedClient as any,
      "user-1",
      "member",
      sessionCache
    );
    mockFindFirst.mockResolvedValue({
      ...defaultAgent,
      greetingMessage: "Hello!",
    });

    const clientWs = createMockClientWs();
    const messagePromise = disconnectedRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    // Advance past the connection timeout (10s) + retry delay (2s)
    await vi.advanceTimersByTimeAsync(13_000);
    await messagePromise;

    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent).toHaveLength(1);
    expect(sent[0].type).toBe("history");
    // Session known — signal client to retry rather than overwriting real history.
    expect(sent[0].messages).toEqual([]);
    expect(sent[0].sessionKnown).toBe(true);

    vi.useRealTimers();
  });

  describe("empty-history invariant (issue #197)", () => {
    // The browser uses `sessionKnown: true` to escape "starting" with an
    // empty thread. If the server ever ships an empty history without that
    // flag while OpenClaw is connected, the chat would sit in "starting"
    // forever. These tests pin the invariant: any empty-history emission
    // either carries `sessionKnown: true` OR happens with OpenClaw down.
    it("emits sessionKnown:true when empty history comes back via cache fallback", async () => {
      vi.useFakeTimers();
      try {
        const freshCache = new SessionCache();
        const freshRouter = new ClientRouter(
          mockOpenClawClient as any,
          "user-1",
          "member",
          freshCache
        );
        const clientWs = createMockClientWs();
        mockFindFirst.mockResolvedValue({
          ...defaultAgent,
          greetingMessage: "Hello!",
        });
        // Cache is empty; live sessions.list reveals the session does exist.
        mockSessionsList.mockResolvedValue({
          sessions: [{ key: "agent:agent-1:direct:user-1" }],
        });
        // Both fetches return empty — restart-race not yet resolved.
        mockSessionsHistory.mockResolvedValue({ messages: [] });

        const messagePromise = freshRouter.handleMessage(clientWs as any, {
          type: "history",
          agentId: "agent-1",
        });
        await vi.advanceTimersByTimeAsync(2100);
        await messagePromise;

        const sent = clientWs.sent.map((s) => JSON.parse(s));
        expect(sent).toHaveLength(1);
        expect(sent[0].messages).toEqual([]);
        expect(sent[0].sessionKnown).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("never emits empty messages without sessionKnown when OpenClaw is connected", async () => {
      // Brute-force regression guard: every code path that fires while
      // OpenClaw is connected must either send messages or set sessionKnown.
      // Three failure shapes that previously could land us in "empty no
      // sessionKnown": throw on first fetch with cold cache, throw on retry
      // with warm cache, and steady-state empty with warm cache.
      vi.useFakeTimers();
      try {
        const cases: Array<() => void> = [
          // Cold cache + history throws → must fall back to greeting (not empty).
          () => {
            sessionCache = new SessionCache();
            mockSessionsHistory.mockRejectedValue(new Error("transient"));
            mockSessionsList.mockResolvedValue({ sessions: [] });
          },
          // Warm cache + history throws on both attempts.
          () => {
            mockSessionsHistory
              .mockRejectedValueOnce(new Error("fail 1"))
              .mockRejectedValueOnce(new Error("fail 2"));
          },
          // Warm cache + history returns empty on both attempts.
          () => {
            mockSessionsHistory.mockResolvedValue({ messages: [] });
          },
        ];

        for (const setup of cases) {
          mockFindFirst.mockResolvedValue({ ...defaultAgent, greetingMessage: "Hi!" });
          mockUserFindFirst.mockResolvedValue({ id: "user-1", context: null });
          mockSessionsHistory.mockReset();
          mockSessionsList.mockReset();
          setup();

          const localRouter = new ClientRouter(
            mockOpenClawClient as any,
            "user-1",
            "member",
            sessionCache
          );
          const clientWs = createMockClientWs();
          const promise = localRouter.handleMessage(clientWs as any, {
            type: "history",
            agentId: "agent-1",
          });
          await vi.advanceTimersByTimeAsync(3000);
          await promise;

          const sent = clientWs.sent.map((s) => JSON.parse(s));
          expect(sent).toHaveLength(1);
          const frame = sent[0];
          expect(frame.type).toBe("history");
          // Either the chat has content, or we explicitly told the client
          // it's a known-empty session — never the silent-empty shape.
          const hasContent = (frame.messages?.length ?? 0) > 0;
          const flaggedKnown = frame.sessionKnown === true;
          expect(hasContent || flaggedKnown).toBe(true);
        }
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("a user deactivated while their chat was open", () => {
    // DELETE /api/users/:id closes the user's sockets (user-sockets.ts), but a
    // frame already in flight on a closing socket still reaches the router.
    // It must not reach the agent: no lookup, no OpenClaw call, no tool run.
    beforeEach(() => getUserSocketRegistry().revoke("user-1"));
    afterEach(() => getUserSocketRegistry().restore("user-1"));

    it.each(["message", "history", "abort"] as const)(
      "refuses its %s frame and closes the socket",
      async (type) => {
        const clientWs = createMockClientWs();

        await router.handleMessage(
          clientWs as any,
          {
            type,
            content: "Run the payroll export",
            agentId: "agent-1",
          } as any
        );

        expect(mockChat).not.toHaveBeenCalled();
        expect(mockSessionsHistory).not.toHaveBeenCalled();
        expect(mockFindFirst).not.toHaveBeenCalled();
        expect(clientWs.sent.map((s) => JSON.parse(s))).toEqual([
          {
            type: "error",
            code: "policy_account_deactivated",
            message: "Your account has been deactivated.",
          },
        ]);
        expect(clientWs.close).toHaveBeenCalledWith(
          ACCOUNT_DEACTIVATED_CLOSE_CODE,
          "Account deactivated"
        );
      }
    );

    it("does not start a run when the deactivation lands while the message is being prepared", async () => {
      // The top-of-handleMessage check passes, then the router awaits a
      // string of lookups before it registers the run. A deactivation in
      // that window finds no run to abort (abortRunsOfUser snapshots the
      // registry), so the router itself must notice before it registers.
      getUserSocketRegistry().restore("user-1");
      const activeRuns = new ActiveRuns();
      const parked = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        sessionCache,
        activeRuns
      );
      let releaseUserLookup!: (row: unknown) => void;
      mockUserFindFirst.mockImplementationOnce(
        () => new Promise((resolve) => (releaseUserLookup = resolve))
      );
      mockChat.mockImplementation(async function* () {
        yield { type: "text", text: "Exported." };
        yield { type: "done" };
      });
      const clientWs = createMockClientWs();

      const handling = parked.handleMessage(clientWs as any, {
        type: "message",
        content: "Run the payroll export",
        agentId: "agent-1",
      });
      await vi.waitFor(() => expect(mockUserFindFirst).toHaveBeenCalled());

      // What DELETE /api/users/:id does, in the same tick: revoke, then abort
      // whatever is registered — nothing is yet.
      getUserSocketRegistry().revoke("user-1");
      releaseUserLookup({ id: "user-1", context: null });
      await handling;

      expect(mockChat).not.toHaveBeenCalled();
      expect(activeRuns.size()).toBe(0);
      expect(clientWs.sent.map((s) => JSON.parse(s))).toContainEqual({
        type: "error",
        code: "policy_account_deactivated",
        message: "Your account has been deactivated.",
      });
      expect(clientWs.close).toHaveBeenCalledWith(
        ACCOUNT_DEACTIVATED_CLOSE_CODE,
        "Account deactivated"
      );
    });

    it("serves a different, active user as before", async () => {
      const other = new ClientRouter(mockOpenClawClient as any, "user-2", "member", sessionCache);
      const clientWs = createMockClientWs();

      await other.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" } as any);

      expect(mockFindFirst).toHaveBeenCalled();
    });
  });

  describe("an agent a blocking budget has stopped this month", () => {
    const exhausted = {
      id: "budget-1",
      agent: { id: "agent-1", name: "Smithers" },
      monthlyLimitUsd: 50,
      onExceeded: "block",
      spentUsd: 51.2,
      period: "2026-10",
      state: "exceeded",
    };

    it("refuses a send with a policy code instead of forwarding it to OpenClaw", async () => {
      mockGetExhaustedBlockingBudget.mockResolvedValue(exhausted);
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).not.toHaveBeenCalled();
      expect(mockGetExhaustedBlockingBudget).toHaveBeenCalledWith("agent-1");
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ type: "error", code: "policy_budget_exhausted" });
      expect(messages[0].message).toMatch(/monthly budget/i);
    });

    it("says so when it is the whole instance's budget, not this agent's", async () => {
      mockGetExhaustedBlockingBudget.mockResolvedValue({ ...exhausted, agent: null });
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const [frame] = clientWs.sent.map((s) => JSON.parse(s));
      expect(frame.message).toMatch(/this Pinchy/i);
    });

    it("audits the refused send with the budget it hit", async () => {
      mockGetExhaustedBlockingBudget.mockResolvedValue(exhausted);
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith({
        actorType: "user",
        actorId: "user-1",
        eventType: "chat.policy_refused",
        resource: "agent:agent-1",
        detail: {
          reason: "budget_exhausted",
          agent: { id: "agent-1", name: "Smithers" },
          budget: { id: "budget-1", period: "2026-10" },
        },
        outcome: "failure",
      });
    });

    it("still serves history — reading what was said costs nothing", async () => {
      mockGetExhaustedBlockingBudget.mockResolvedValue(exhausted);
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

      expect(mockSessionsHistory).toHaveBeenCalled();
      expect(mockGetExhaustedBlockingBudget).not.toHaveBeenCalled();
    });
  });

  describe("a member's personal agent while members may not use one", () => {
    const ownSmithers = {
      id: "agent-1",
      name: "Smithers",
      ownerId: "user-1",
      isPersonal: true,
      greetingMessage: "Hello.",
    };

    beforeEach(() => {
      mockGetInstancePolicy.mockResolvedValue({
        memberPersonalAgents: false,
        memberAutomations: true,
      });
      mockFindFirst.mockResolvedValue(ownSmithers);
    });

    it("refuses the send with a policy code instead of forwarding it to OpenClaw", async () => {
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).not.toHaveBeenCalled();
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages).toHaveLength(1);
      // `policy_` is the family the client renders without a Retry button —
      // retrying cannot succeed until an admin changes the setting.
      expect(messages[0]).toMatchObject({
        type: "error",
        code: "policy_personal_agent_disabled",
      });
      expect(messages[0].message).toMatch(/turned off/i);
    });

    it("audits the refused send with the agent snapshotted by name", async () => {
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith({
        actorType: "user",
        actorId: "user-1",
        eventType: "chat.policy_refused",
        resource: "agent:agent-1",
        detail: { reason: "personal_agent_disabled", agent: { id: "agent-1", name: "Smithers" } },
        outcome: "failure",
      });
    });

    it("refuses history as well, without an audit row per reconnect", async () => {
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

      expect(mockSessionsHistory).not.toHaveBeenCalled();
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages[0]).toMatchObject({ type: "error", code: "policy_personal_agent_disabled" });
      expect(mockAppendAuditLog).not.toHaveBeenCalled();
    });

    it("still lets the member stop a run that is already going — stopping is never what the policy is against", async () => {
      const chatAbort = vi.fn().mockResolvedValue({ ok: true, aborted: true });
      Object.assign(mockOpenClawClient, { chatAbort });
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, { type: "abort", agentId: "agent-1" });

      // The admin switched personal agents off mid-run. Refusing the stop
      // would leave the run spending until it finished on its own.
      expect(chatAbort).toHaveBeenCalledTimes(1);
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m) => m.code === "policy_personal_agent_disabled")).toBe(false);
    });

    it("lets an admin keep using their own Smithers", async () => {
      const adminRouter = new ClientRouter(
        mockOpenClawClient as any,
        "admin-1",
        "admin",
        sessionCache
      );
      mockFindFirst.mockResolvedValue({ ...ownSmithers, ownerId: "admin-1" });
      const clientWs = createMockClientWs();

      await adminRouter.handleMessage(clientWs as any, { type: "history", agentId: "agent-1" });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m) => m.code === "policy_personal_agent_disabled")).toBe(false);
    });
  });

  it("should log audit event when agent access is denied", async () => {
    const clientWs = createMockClientWs();
    mockFindFirst.mockResolvedValue({
      id: "agent-1",
      name: "Personal Agent",
      ownerId: "other-user",
      isPersonal: true,
    });

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    expect(mockAppendAuditLog).toHaveBeenCalledWith({
      actorType: "user",
      actorId: "user-1",
      eventType: "tool.denied",
      resource: "agent:agent-1",
      detail: { reason: "access_denied" },
      outcome: "failure",
    });
  });

  it("should not write tool.execute audit events in client router", async () => {
    const clientWs = createMockClientWs();
    async function* fakeStream() {
      yield { type: "tool_use" as const, text: "search_web" };
      yield { type: "tool_result" as const, text: "search_web: Found 10 results" };
      yield { type: "text" as const, text: "Here are the results." };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Search for something",
      agentId: "agent-1",
    });

    expect(mockAppendAuditLog).not.toHaveBeenCalled();
  });

  it("should not derive tool usage from session history in client router", async () => {
    const clientWs = createMockClientWs();
    const now = Date.now();

    async function* fakeStream() {
      yield { type: "text" as const, text: "Answer text only" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());
    mockSessionsHistory.mockResolvedValue({
      messages: [
        {
          role: "assistant",
          timestamp: now,
          content: [
            {
              type: "toolCall",
              id: "tool-call-1",
              name: "pinchy_read",
              arguments: { path: "/data/sample-docs/vacation-policy.md" },
            },
          ],
        },
        {
          role: "toolResult",
          timestamp: now,
          toolCallId: "tool-call-1",
          toolName: "pinchy_read",
          isError: false,
          content: [{ type: "text", text: "Vacation policy content" }],
        },
      ],
    });

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Question",
      agentId: "agent-1",
    });

    expect(mockAppendAuditLog).not.toHaveBeenCalled();
    expect(mockSessionsHistory).not.toHaveBeenCalled();
  });

  it("should allow admin to access personal agents of other users", async () => {
    const adminRouter = new ClientRouter(
      mockOpenClawClient as any,
      "admin-user",
      "admin",
      sessionCache
    );
    mockFindFirst.mockResolvedValue({
      id: "agent-1",
      name: "Personal Agent",
      ownerId: "other-user",
      isPersonal: true,
    });

    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    const clientWs = createMockClientWs();
    await adminRouter.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    expect(messages.some((m: any) => m.type === "chunk")).toBe(true);
  });

  it("should fetch history directly without calling sessions.list", async () => {
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);
    mockSessionsHistory.mockResolvedValue({
      messages: [{ role: "user", content: "Hi", timestamp: "2025-01-01T00:00:00Z" }],
    });

    const clientWs = createMockClientWs();
    await freshRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    expect(mockSessionsList).not.toHaveBeenCalled();
    expect(mockSessionsHistory).toHaveBeenCalledWith("agent:agent-1:direct:user-1");
  });

  it("should use session key format agent:<agentId>:direct:<userId> for per-user scoping", async () => {
    // This test ensures the session key includes both agentId and userId.
    // The agentId segment must match OpenClaw's validation (agentId param == agentId in key).
    // The user scope ensures each user gets their own session per agent.
    async function* fakeStream() {
      yield { type: "text" as const, text: "Hello!" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(createMockClientWs() as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const sessionKey = mockChat.mock.calls[0][1].sessionKey;
    expect(sessionKey).toMatch(/^agent:.+:direct:.+$/);
    expect(sessionKey).toBe("agent:agent-1:direct:user-1");
  });

  it("should find session when sessions.list returns user-scoped keys", async () => {
    // Sessions in OpenClaw use the format agent:<id>:direct:<userId>.
    // The router must generate keys in the same format to find existing sessions.
    const freshCache = new SessionCache();
    const freshRouter = new ClientRouter(mockOpenClawClient as any, "user-1", "member", freshCache);

    // OpenClaw returns sessions with its native key format
    mockSessionsList.mockResolvedValue({
      sessions: [{ key: "agent:agent-1:direct:user-1" }],
    });
    mockSessionsHistory.mockResolvedValue({
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: [{ type: "text", text: "Hi there!" }] },
      ],
    });

    const clientWs = createMockClientWs();
    await freshRouter.handleMessage(clientWs as any, {
      type: "history",
      agentId: "agent-1",
    });

    // Must have called sessions.history (not fallen back to greeting/empty)
    expect(mockSessionsHistory).toHaveBeenCalled();
    const sent = clientWs.sent.map((s) => JSON.parse(s));
    expect(sent[0].messages).toHaveLength(2);
  });

  it("should forward provider error text from error chunk with agent name", async () => {
    const clientWs = createMockClientWs();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    async function* fakeStream() {
      yield {
        type: "error" as const,
        text: "Your credit balance is too low to access the API",
      };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const errorMsg = messages.find((m: any) => m.type === "error");
    expect(errorMsg).toBeDefined();
    expect(errorMsg.agentName).toBe("Smithers");
    expect(errorMsg.providerError).toContain("Your credit balance is too low");
    expect(errorMsg.hint).toBe("Please contact your administrator.");
    expect(errorMsg.messageId).toBeTruthy();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining("OpenClaw error chunk"),
      expect.stringContaining("credit balance")
    );

    consoleSpy.mockRestore();
    logSpy.mockRestore();
  });

  it("should return admin hint for provider errors when user is admin", async () => {
    const adminRouter = new ClientRouter(
      mockOpenClawClient as any,
      "admin-user",
      "admin",
      sessionCache
    );
    const clientWs = createMockClientWs();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    async function* fakeStream() {
      yield { type: "error" as const, text: "Invalid API key provided" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await adminRouter.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const errorMsg = messages.find((m: any) => m.type === "error");
    expect(errorMsg).toBeDefined();
    expect(errorMsg.hint).toBe("Go to Settings > AI Provider to check your API configuration.");

    consoleSpy.mockRestore();
  });

  it("should return try-again hint for transient errors", async () => {
    const clientWs = createMockClientWs();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    async function* fakeStream() {
      yield { type: "error" as const, text: "Rate limit exceeded, please try again later" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const errorMsg = messages.find((m: any) => m.type === "error");
    expect(errorMsg).toBeDefined();
    expect(errorMsg.hint).toBe("Try again in a moment.");

    consoleSpy.mockRestore();
  });

  it("should return null hint for unrecognized errors", async () => {
    const clientWs = createMockClientWs();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    async function* fakeStream() {
      yield { type: "error" as const, text: "Something completely unexpected happened" };
      yield { type: "done" as const, text: "" };
    }
    mockChat.mockReturnValue(fakeStream());

    await router.handleMessage(clientWs as any, {
      type: "message",
      content: "Hi",
      agentId: "agent-1",
    });

    const messages = clientWs.sent.map((s) => JSON.parse(s));
    const errorMsg = messages.find((m: any) => m.type === "error");
    expect(errorMsg).toBeDefined();
    expect(errorMsg.agentName).toBe("Smithers");
    expect(errorMsg.providerError).toContain("Something completely unexpected happened");
    expect(errorMsg.hint).toBeNull();

    consoleSpy.mockRestore();
  });

  // Defensive safety-net for issue #320: OpenClaw's embedded runner silently
  // falls through to `continue_normal` when `surface_error` fires with
  // `params.timedOut === true` (see pi-embedded-runner/run/assistant-failover.ts).
  // No `lifecycle.phase=error` event reaches openclaw-node, so Pinchy's
  // forwarder never sees an error chunk. From the user's perspective the
  // stream ends silently — no error bubble, no retry button. We detect this
  // server-side by tracking whether any consumer-visible output (text or
  // error chunk) reached the client, and emit a synthetic error frame when
  // the stream ends with nothing visible.
  describe("silent stream-end safety net (issue #320)", () => {
    it("emits a retry-able error frame with the standard transient hint when stream ends without any text or error chunk", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      // Mimics the OC surface_error+timedOut path: no text, no error chunk,
      // run just terminates with a bare `done`.
      async function* fakeStream() {
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      const errorMsg = messages.find((m: any) => m.type === "error");
      expect(errorMsg).toBeDefined();
      expect(errorMsg.agentName).toBe("Smithers");
      expect(errorMsg.providerError).toBe(
        "The model did not produce a response. It may have timed out."
      );
      // The "timed out" phrasing must match TRANSIENT_PATTERN in error-hints.ts
      // so the user gets the standard retry suggestion. If the message phrasing
      // drifts away from a transient-matching word, the hint silently goes
      // null — locking it down here so future copy edits stay in sync.
      expect(errorMsg.hint).toBe("Try again in a moment.");
      expect(errorMsg.messageId).toBeTruthy();

      // The synthetic error must precede `complete` so the client's
      // error handler runs before the spinner is cleared.
      const errorIdx = messages.findIndex((m: any) => m.type === "error");
      const completeIdx = messages.findIndex((m: any) => m.type === "complete");
      expect(errorIdx).toBeGreaterThanOrEqual(0);
      expect(completeIdx).toBeGreaterThan(errorIdx);

      consoleSpy.mockRestore();
    });

    it("writes a chat.silent_stream audit log with outcome failure when stream ends silently", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/deepseek-v4-pro",
      });
      mockShouldEmitSilentStreamAudit.mockReturnValue(true);

      async function* fakeStream() {
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: "user",
          actorId: "user-1",
          eventType: "chat.silent_stream",
          resource: "agent:agent-1",
          outcome: "failure",
          detail: expect.objectContaining({
            agent: { id: "agent-1", name: "Smithers" },
            model: "ollama-cloud/deepseek-v4-pro",
            providerError: "The model did not produce a response. It may have timed out.",
            reason: "silent_stream_end",
          }),
        })
      );

      consoleSpy.mockRestore();
    });

    it("does NOT write a silent-stream audit when the throttle suppresses it", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockShouldEmitSilentStreamAudit.mockReturnValue(false);

      async function* fakeStream() {
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // The retry-able error frame must still reach the client — only the
      // audit-log write is throttled.
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m: any) => m.type === "error")).toBe(true);
      expect(mockAppendAuditLog).not.toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "chat.silent_stream" })
      );

      consoleSpy.mockRestore();
    });

    it("does NOT emit a synthetic error when the stream produced any text", async () => {
      const clientWs = createMockClientWs();

      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m: any) => m.type === "error")).toBe(false);
      expect(messages.some((m: any) => m.type === "chunk")).toBe(true);
    });

    it("does NOT emit a synthetic error for an intentional silent reply", async () => {
      const clientWs = createMockClientWs();

      // SILENT_REPLY_TOKEN = "NO_REPLY" is a legitimate "agent chose silence"
      // signal — text chunks did arrive, they're just suppressed at flush time.
      async function* fakeStream() {
        yield { type: "text" as const, text: "NO_REPLY" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m: any) => m.type === "error")).toBe(false);
    });

    it("does NOT emit a second error frame when the stream already emitted an error chunk", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      async function* fakeStream() {
        yield { type: "error" as const, text: "Rate limit exceeded" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      const errorMessages = messages.filter((m: any) => m.type === "error");
      expect(errorMessages).toHaveLength(1);
      expect(errorMessages[0].providerError).toContain("Rate limit exceeded");

      consoleSpy.mockRestore();
    });
  });

  describe("per-user context injection for shared agents", () => {
    it("should include user context in extraSystemPrompt for shared agents", async () => {
      mockUserFindFirst.mockResolvedValue({
        id: "user-1",
        context: "I'm a designer who prefers visual examples.",
      });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        isPersonal: false,
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith(
        "Hi",
        expect.objectContaining({
          extraSystemPrompt: expect.stringContaining("I'm a designer who prefers visual examples."),
        })
      );
    });

    it("should NOT include user context for personal agents", async () => {
      mockUserFindFirst.mockResolvedValue({
        id: "user-1",
        context: "I'm a designer who prefers visual examples.",
      });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        isPersonal: true,
        ownerId: "user-1",
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith("Hi", {
        agentId: "agent-1",
        sessionKey: "agent:agent-1:direct:user-1",
        channel: "webchat",
      });
      // User IS fetched (for name injection), but context is not injected for personal agents
      expect(mockUserFindFirst).toHaveBeenCalled();
    });

    it("should NOT include user context when user has no context set", async () => {
      mockUserFindFirst.mockResolvedValue({ id: "user-1", context: null });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith("Hi", {
        agentId: "agent-1",
        sessionKey: "agent:agent-1:direct:user-1",
        channel: "webchat",
      });
    });

    it("should combine user context and greeting on first message to shared agent", async () => {
      const freshCache = new SessionCache();
      const freshRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );
      mockUserFindFirst.mockResolvedValue({
        id: "user-1",
        context: "I'm a backend engineer.",
      });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        isPersonal: false,
        greetingMessage: "Hello! How can I help?",
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Sure!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await freshRouter.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Help me debug",
        agentId: "agent-1",
      });

      const callArgs = mockChat.mock.calls[0][1];
      expect(callArgs.extraSystemPrompt).toContain("I'm a backend engineer.");
      expect(callArgs.extraSystemPrompt).toContain("Hello! How can I help?");
    });

    it("should include user context on every message, not just the first", async () => {
      mockUserFindFirst.mockResolvedValue({
        id: "user-1",
        context: "I'm a designer.",
      });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        isPersonal: false,
      });

      // First message
      async function* fakeStream1() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream1());
      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Second message (session is now in cache)
      async function* fakeStream2() {
        yield { type: "text" as const, text: "Sure!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream2());
      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Follow up",
        agentId: "agent-1",
      });

      // Both calls should include user context
      expect(mockChat).toHaveBeenCalledTimes(2);
      expect(mockChat.mock.calls[0][1].extraSystemPrompt).toContain("I'm a designer.");
      expect(mockChat.mock.calls[1][1].extraSystemPrompt).toContain("I'm a designer.");
    });
  });

  describe("user name injection", () => {
    it("should inject user name in extraSystemPrompt for personal agents", async () => {
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: "Alice", context: null });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        isPersonal: true,
        ownerId: "user-1",
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith(
        "Hi",
        expect.objectContaining({
          extraSystemPrompt: expect.stringContaining("Alice"),
        })
      );
    });

    it("should inject user name in extraSystemPrompt for shared agents", async () => {
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: "Bob", context: null });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        isPersonal: false,
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith(
        "Hi",
        expect.objectContaining({
          extraSystemPrompt: expect.stringContaining("Bob"),
        })
      );
    });

    it("leaves the ## Memory block to pinchy-files, so a memory agent's turn carries it once", async () => {
      // pinchy-files' before_prompt_build hook adds the block to every turn of a
      // memory agent, this one included (memory-prompt-entry-points.test.ts). A
      // second copy here would put it into the web chat's prompt twice.
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: "Alice", context: null });
      mockFindFirst.mockResolvedValue({ ...defaultAgent, allowedTools: ["pinchy_memory"] });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const callArgs = mockChat.mock.calls[0][1];
      expect(callArgs.extraSystemPrompt).toContain("Alice");
      expect(callArgs.extraSystemPrompt).not.toContain("## Memory");
    });

    it("does NOT inject the memory block when the agent cannot write (no pinchy_write)", async () => {
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: "Alice", context: null });
      mockFindFirst.mockResolvedValue({ ...defaultAgent, allowedTools: [] });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const callArgs = mockChat.mock.calls[0][1];
      expect(callArgs.extraSystemPrompt ?? "").not.toContain("## Memory");
    });

    it("should NOT inject name when user has no name set", async () => {
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: null, context: null });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith("Hi", {
        agentId: "agent-1",
        sessionKey: "agent:agent-1:direct:user-1",
        channel: "webchat",
      });
    });
  });

  describe("{user} placeholder in greeting messages", () => {
    it("should resolve {user} in greeting with user's name when showing history", async () => {
      const freshCache = new SessionCache();
      const freshRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: "Clemens", context: null });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Good day, {user}. I'm Smithers. How may I help?",
      });
      mockSessionsList.mockResolvedValue({ sessions: [] });

      const clientWs = createMockClientWs();
      await freshRouter.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });

      const sent = clientWs.sent.map((s) => JSON.parse(s));
      expect(sent[0].messages[0].content).toBe("Good day, Clemens. I'm Smithers. How may I help?");
    });

    it("should resolve {user} in extraSystemPrompt greeting context on first message", async () => {
      const freshCache = new SessionCache();
      const freshRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: "Clemens", context: null });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Good day, {user}. I'm Smithers. How may I help?",
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Of course!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await freshRouter.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const callArgs = mockChat.mock.calls[0][1];
      expect(callArgs.extraSystemPrompt).toContain("Good day, Clemens.");
      expect(callArgs.extraSystemPrompt).not.toContain("{user}");
    });

    it("should gracefully remove {user} from greeting when user has no name", async () => {
      const freshCache = new SessionCache();
      const freshRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );
      mockUserFindFirst.mockResolvedValue({ id: "user-1", name: null, context: null });
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        greetingMessage: "Good day, {user}. I'm Smithers. How may I help?",
      });
      mockSessionsList.mockResolvedValue({ sessions: [] });

      const clientWs = createMockClientWs();
      await freshRouter.handleMessage(clientWs as any, {
        type: "history",
        agentId: "agent-1",
      });

      const sent = clientWs.sent.map((s) => JSON.parse(s));
      const greeting = sent[0].messages[0].content;
      expect(greeting).not.toContain("{user}");
      expect(greeting).toContain("I'm Smithers");
    });
  });

  describe("userMessagePersisted ack", () => {
    it("sends { type: 'ack', clientMessageId } to browser when stream yields userMessagePersisted", async () => {
      const clientWs = createMockClientWs();
      async function* fakeStream() {
        yield { type: "userMessagePersisted" as const, clientMessageId: "k1" };
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
        clientMessageId: "k1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      const ackMsg = messages.find((m: any) => m.type === "ack");
      expect(ackMsg).toBeDefined();
      expect(ackMsg).toEqual({ type: "ack", clientMessageId: "k1" });
    });

    it("does NOT forward the raw userMessagePersisted chunk to the browser", async () => {
      const clientWs = createMockClientWs();
      async function* fakeStream() {
        yield { type: "userMessagePersisted" as const, clientMessageId: "k1" };
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
        clientMessageId: "k1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m: any) => m.type === "userMessagePersisted")).toBe(false);
    });
  });

  describe("agent model override forwarded to openclaw.chat()", () => {
    // Why: OpenClaw's `agent` RPC resolves the session model via
    // `resolveSessionModelRef(cfg, entry, undefined)` — `agentId` is hard-coded
    // to `undefined` inside server-methods, so the lookup falls back to the
    // gateway-wide default model rather than the agent's configured one. That
    // breaks the vision-capability check for image attachments on per-agent
    // vision-capable models. Passing `provider` + `model` through
    // openclaw-node ≥ 0.9 forces the Gateway to use the right pair.
    it("splits agent.model on '/' and forwards as provider+model overrides", async () => {
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/gemini-3-flash-preview",
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith(
        "Hi",
        expect.objectContaining({
          provider: "ollama-cloud",
          model: "gemini-3-flash-preview",
        })
      );
    });

    it("omits provider/model when agent.model is missing", async () => {
      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: null });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const callArgs = mockChat.mock.calls[0][1] as Record<string, unknown>;
      expect(callArgs).not.toHaveProperty("provider");
      expect(callArgs).not.toHaveProperty("model");
    });

    it("omits provider/model when agent.model has no '/' (defensive — db invariant violated)", async () => {
      // Legacy or hand-edited rows that store just the model id without a
      // provider prefix would otherwise produce a malformed RPC call (empty
      // provider). Treat as "no override" instead.
      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: "gpt-5-2025-08-07" });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const callArgs = mockChat.mock.calls[0][1] as Record<string, unknown>;
      expect(callArgs).not.toHaveProperty("provider");
      expect(callArgs).not.toHaveProperty("model");
    });

    it("handles model ids that contain slashes themselves (e.g. 'huggingface/microsoft/phi-3:mini')", async () => {
      // The provider is everything before the FIRST slash; the model is
      // everything after. Models with slashes in their id (HuggingFace,
      // OpenRouter, ...) need this contract.
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "huggingface/microsoft/phi-3:mini",
      });
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hi" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledWith(
        "Hi",
        expect.objectContaining({
          provider: "huggingface",
          model: "microsoft/phi-3:mini",
        })
      );
    });
  });

  describe("clientMessageId forwarding", () => {
    it("forwards clientMessageId from browser WS frame to openclaw.chat()", async () => {
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
        clientMessageId: "uuid-123",
      });

      expect(mockChat).toHaveBeenCalledWith(
        "Hi",
        expect.objectContaining({ clientMessageId: "uuid-123" })
      );
    });

    it("omits clientMessageId from openclaw.chat() when not provided by browser", async () => {
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const callArgs = mockChat.mock.calls[0][1] as Record<string, unknown>;
      expect(callArgs).not.toHaveProperty("clientMessageId");
    });
  });

  describe("chat.retry_triggered audit log", () => {
    it("appends audit log on retry-resend with implicit fallback reason 'send_failure'", async () => {
      async function* fakeStream() {
        yield { type: "userMessagePersisted" as const, clientMessageId: "msg-id-1" };
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
        clientMessageId: "msg-id-1",
        isRetry: true,
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: "user",
          actorId: "user-1",
          eventType: "chat.retry_triggered",
          resource: "agent:agent-1",
          outcome: "success",
          detail: expect.objectContaining({
            agent: { id: "agent-1", name: "Smithers" },
            chatId: null,
            reason: "send_failure",
          }),
        })
      );
      // #824: no raw users.id in the verbatim detail (the session key embeds it).
      const retryEntry = mockAppendAuditLog.mock.calls
        .map((c) => c[0])
        .find((e) => e.eventType === "chat.retry_triggered");
      expect(retryEntry.detail).not.toHaveProperty("sessionKey");
      expect(JSON.stringify(retryEntry.detail)).not.toContain("user-1");
    });

    it("appends audit log with explicit reason 'orphan'", async () => {
      async function* fakeStream() {
        yield { type: "userMessagePersisted" as const, clientMessageId: "msg-id-1" };
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
        clientMessageId: "msg-id-1",
        isRetry: true,
        retryReason: "orphan",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.retry_triggered",
          detail: expect.objectContaining({ reason: "orphan" }),
        })
      );
    });

    it("appends audit log with explicit reason 'partial_stream_failure'", async () => {
      async function* fakeStream() {
        yield { type: "userMessagePersisted" as const, clientMessageId: "msg-id-1" };
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
        clientMessageId: "msg-id-1",
        isRetry: true,
        retryReason: "partial_stream_failure",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.retry_triggered",
          detail: expect.objectContaining({ reason: "partial_stream_failure" }),
        })
      );
    });

    // Trust-boundary guard: TypeScript's union (`"orphan" | "partial_stream_failure"
    // | "send_failure"`) is erased at runtime, so a malicious or buggy client could
    // POST arbitrary strings as retryReason. Without server-side validation, those
    // would land in HMAC-signed audit rows.
    it("rejects unknown retryReason and falls back to 'send_failure' in audit log", async () => {
      async function* fakeStream() {
        yield { type: "userMessagePersisted" as const, clientMessageId: "msg-id-1" };
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
        clientMessageId: "msg-id-1",
        isRetry: true,
        retryReason: "<script>alert(1)</script>" as any,
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.retry_triggered",
          detail: expect.objectContaining({ reason: "send_failure" }),
        })
      );
    });

    it("does NOT append audit log for normal (non-retry) message sends", async () => {
      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).not.toHaveBeenCalled();
    });
  });

  describe("error chunk handling", () => {
    it("should send error to client on error chunk (no retry)", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield { type: "error" as const, text: "JSON parse error" };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      const errorMsg = messages.find((m: any) => m.type === "error");
      expect(errorMsg).toBeDefined();
      expect(errorMsg.agentName).toBe("Smithers");
      expect(errorMsg.providerError).toBe("JSON parse error");
      // No retry — single attempt only
      expect(mockChat).toHaveBeenCalledTimes(1);

      consoleSpy.mockRestore();
    });

    it("should not send error on successful stream", async () => {
      const clientWs = createMockClientWs();

      async function* fakeStream() {
        yield { type: "text" as const, text: "Hello!" };
        yield { type: "done" as const, text: "" };
      }
      mockChat.mockReturnValue(fakeStream());

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledTimes(1);
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m: any) => m.type === "done")).toBe(true);
      expect(messages.some((m: any) => m.type === "error")).toBe(false);
    });

    it("should stop streaming when browser disconnects", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockChat.mockImplementation(() => {
        return (async function* () {
          // Close the WS during the stream
          clientWs.readyState = 3; // CLOSED
          yield { type: "error" as const, text: "JSON parse error" };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Should only call chat once (no retries)
      expect(mockChat).toHaveBeenCalledTimes(1);

      consoleSpy.mockRestore();
    });

    it("should send error on thrown exceptions", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockChat.mockImplementation(async function* () {
        throw new Error("ECONNREFUSED");
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledTimes(1);
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      expect(messages.some((m: any) => m.type === "error")).toBe(true);

      consoleSpy.mockRestore();
    });

    it("should include modelUnavailable in error frame when error chunk signals HTTP 5xx", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/deepseek-v4-pro",
      });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: 'HTTP 500: "Internal Server Error (ref: x-1)"',
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      const errorMsg = messages.find((m: any) => m.type === "error");
      expect(errorMsg).toBeDefined();
      expect(errorMsg.modelUnavailable).toEqual({
        kind: "model_unavailable",
        model: "ollama-cloud/deepseek-v4-pro",
        httpStatus: 500,
        ref: "x-1",
      });

      consoleSpy.mockRestore();
    });

    it("should NOT include modelUnavailable in error frame when error is not HTTP 5xx", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/deepseek-v4-pro",
      });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: "Your credit balance is too low to access the API",
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const messages = clientWs.sent.map((s) => JSON.parse(s));
      const errorMsg = messages.find((m: any) => m.type === "error");
      expect(errorMsg).toBeDefined();
      expect(errorMsg).not.toHaveProperty("modelUnavailable");

      consoleSpy.mockRestore();
    });
  });

  describe("pipeStream — consumer disconnect", () => {
    it("keeps draining the OpenClaw stream after the browser WS closes, so sessionCache records the completed turn", async () => {
      // This is the upstream half of the #199 Layer A regression guard pair:
      // Layer B (this test) populates the cache on disconnect; Layer A
      // (handleHistory regression-guards block below) consumes it on reload.
      // Together they prevent the "user message gone after reload" symptom.
      // Fresh cache so the test proves the add() actually happens here, not
      // pre-seeded by beforeEach.
      const freshCache = new SessionCache();
      const localRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );

      const clientWs = createMockClientWs();
      mockChat.mockReturnValue(
        steppedStream([
          { type: "text" as const, text: "tok-1" },
          { type: "text" as const, text: "tok-2" },
          { type: "done" as const, text: "" },
        ])
      );

      const handlePromise = localRouter.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Let at least one chunk be consumed, then "the browser navigates away"
      await new Promise((r) => setImmediate(r));
      clientWs.readyState = 3; // CLOSED

      await handlePromise;

      expect(freshCache.has("agent:agent-1:direct:user-1")).toBe(true);
    });

    it("does not send any frames to the browser WS after it has closed", async () => {
      const clientWs = createMockClientWs();
      mockChat.mockReturnValue(
        steppedStream([
          { type: "text" as const, text: "before-close" },
          { type: "text" as const, text: "after-close-1" },
          { type: "text" as const, text: "after-close-2" },
          { type: "done" as const, text: "" },
        ])
      );

      const handlePromise = router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Allow the first chunk to be forwarded
      await new Promise((r) => setImmediate(r));
      const sendCallsBeforeClose = clientWs.send.mock.calls.length;
      clientWs.readyState = 3; // CLOSED

      await handlePromise;

      expect(clientWs.send.mock.calls.length).toBe(sendCallsBeforeClose);
    });

    it("logs OpenClaw error chunks even when the consumer has already disconnected", async () => {
      // Observability invariant: with the drain-always loop, error chunks
      // arriving after the browser navigates away are exactly the chunks an
      // operator most needs to see — there's no UI to surface them. The
      // server-side console.error must therefore be unconditional, not
      // gated by readyState.
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        const clientWs = createMockClientWs();
        mockChat.mockReturnValue(
          steppedStream([
            { type: "text" as const, text: "before-close" },
            { type: "error" as const, text: "upstream provider exploded" },
          ])
        );

        const handlePromise = router.handleMessage(clientWs as any, {
          type: "message",
          content: "Hi",
          agentId: "agent-1",
        });

        // Allow the first chunk to be consumed, then close the WS before the
        // error chunk arrives.
        await new Promise((r) => setImmediate(r));
        clientWs.readyState = 3; // CLOSED

        await handlePromise;

        const errorLogged = consoleSpy.mock.calls.some(
          (call) =>
            typeof call[0] === "string" &&
            call[0].includes("OpenClaw error chunk:") &&
            call[1] === "upstream provider exploded"
        );
        expect(errorLogged).toBe(true);
      } finally {
        consoleSpy.mockRestore();
      }
    });

    it("does not record the session in cache when the turn errors without a done chunk", async () => {
      // Errored turns are not "completed" from Pinchy's perspective —
      // sessionCache only tracks turns that reached a done chunk. This
      // test pins the behavior so a future drain-loop refactor can't
      // accidentally cache failed turns.
      const freshCache = new SessionCache();
      const localRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );

      const clientWs = createMockClientWs();
      mockChat.mockReturnValue(
        steppedStream([
          { type: "text" as const, text: "partial" },
          { type: "error" as const, text: "upstream blew up" },
        ])
      );

      // Suppress the now-unconditional console.error for cleanliness.
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      try {
        await localRouter.handleMessage(clientWs as any, {
          type: "message",
          content: "Hi",
          agentId: "agent-1",
        });

        expect(freshCache.has("agent:agent-1:direct:user-1")).toBe(false);
      } finally {
        consoleSpy.mockRestore();
      }
    });

    it("clears the keep-alive heartbeat interval even when the consumer disconnects mid-stream", async () => {
      // setInterval/clearInterval are called from inside pipeStream; we
      // observe via vi.useFakeTimers + getTimerCount(). When the heartbeat
      // is cleared, the active timer count returns to zero.
      // Only fake setInterval/clearInterval so that steppedStream's
      // setImmediate calls remain real and can be awaited normally.
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

      try {
        const clientWs = createMockClientWs();
        mockChat.mockReturnValue(
          steppedStream([
            { type: "text" as const, text: "first" },
            { type: "done" as const, text: "" },
          ])
        );

        const handlePromise = router.handleMessage(clientWs as any, {
          type: "message",
          content: "Hi",
          agentId: "agent-1",
        });

        // Consume the first chunk under fake timers
        await new Promise((r) => setImmediate(r));
        clientWs.readyState = 3; // CLOSED
        await handlePromise;

        // After pipeStream's finally, no leftover intervals
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe("handleHistory — Layer A regression guards (#199)", () => {
    it("returns messages (not greeting) when sessionCache.has=true and history populates on the 2s retry", async () => {
      // Layer A symptom: after a mid-stream disconnect (handled by Layer B's
      // drain-always loop), the next reload calls handleHistory. If
      // sessions.history is briefly empty (OpenClaw hasn't re-indexed yet),
      // the cache hit must trigger the 2s retry — NOT a greeting fallback.
      // Without this branch, the user message visibly disappears on reload.
      //
      // Note: the cold-cache path (cache miss within 30s TTL after Pinchy
      // restart, sessions.list() falls back to live OpenClaw state) is
      // already covered by the existing "should retry history via
      // sessions.list fallback when cache is empty but session exists in
      // OpenClaw" test above. This test pins the *hot-cache* path, which is
      // the one Layer B's drain-always primes.
      const freshCache = new SessionCache();
      const sessionKey = "agent:agent-1:direct:user-1";
      freshCache.add(sessionKey); // simulate Layer-B's done-chunk effect

      const localRouter = new ClientRouter(
        mockOpenClawClient as any,
        "user-1",
        "member",
        freshCache
      );

      const clientWs = createMockClientWs();
      const agentWithGreeting = { ...defaultAgent, greetingMessage: "Hello." };
      mockFindFirst.mockResolvedValue(agentWithGreeting);

      // First call: empty (race window). Second call (after 2s retry): populated.
      mockSessionsHistory.mockResolvedValueOnce({ messages: [] }).mockResolvedValueOnce({
        messages: [
          { role: "user", content: "Hi", timestamp: 1 },
          { role: "assistant", content: "Hello!", timestamp: 2 },
        ],
      });

      // Speed up the 2s setTimeout in handleHistory.
      vi.useFakeTimers({ toFake: ["setTimeout"] });
      try {
        const handlePromise = localRouter.handleMessage(clientWs as any, {
          type: "history",
          agentId: "agent-1",
        });
        await vi.advanceTimersByTimeAsync(2100);
        await handlePromise;
      } finally {
        vi.useRealTimers();
      }

      const sent = clientWs.sent.map((s) => JSON.parse(s));
      const historyFrames = sent.filter((m) => m.type === "history");
      expect(historyFrames).toHaveLength(1);

      // Strict shape assertion — pins both messages by role and content so a
      // future regression where the greeting is two frames (e.g. system primer
      // + greeting text) can't silently match a length-2 array.
      expect(historyFrames[0].messages).toEqual([
        { role: "user", content: "Hi", timestamp: 1 },
        { role: "assistant", content: "Hello!", timestamp: 2 },
      ]);

      // Belt-and-braces: the agent's greeting text must NOT appear on the wire,
      // proving sendGreeting() was not called as a fallback.
      const greetingFrames = sent.filter(
        (m) =>
          m.type === "history" &&
          m.messages.length === 1 &&
          m.messages[0].content === agentWithGreeting.greetingMessage
      );
      expect(greetingFrames).toHaveLength(0);

      // sessions.list() must NOT be called — the cache hit is supposed to
      // short-circuit the live fallback. (If it's called anyway, the test
      // would still pass on outcome, but the test would no longer be pinning
      // the cache-hit branch specifically.)
      expect(mockSessionsList).not.toHaveBeenCalled();
    });
  });

  describe("agent.model_unavailable audit log", () => {
    it("writes audit log with eventType agent.model_unavailable and outcome failure when HTTP 5xx error chunk arrives", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/deepseek-v4-pro",
      });
      mockShouldEmitModelUnavailableAudit.mockReturnValue(true);

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: 'HTTP 503: "Service Unavailable (ref: err-42)"',
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          actorType: "user",
          actorId: "user-1",
          eventType: "agent.model_unavailable",
          resource: "agent:agent-1",
          outcome: "failure",
          detail: expect.objectContaining({
            agent: { id: "agent-1", name: "Smithers" },
            model: "ollama-cloud/deepseek-v4-pro",
            providerError: expect.stringContaining("HTTP 503"),
            httpStatus: 503,
            ref: "err-42",
          }),
        })
      );

      consoleSpy.mockRestore();
    });

    it("does NOT write audit log when throttle suppresses the event", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/deepseek-v4-pro",
      });
      mockShouldEmitModelUnavailableAudit.mockReturnValue(false);

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: 'HTTP 500: "Internal Server Error"',
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).not.toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "agent.model_unavailable" })
      );

      consoleSpy.mockRestore();
    });

    it("does NOT write audit log when error chunk is not HTTP 5xx (no modelUnavailable)", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/deepseek-v4-pro",
      });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: "Your credit balance is too low to access the API",
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).not.toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "agent.model_unavailable" })
      );

      consoleSpy.mockRestore();
    });

    it("truncates providerError to 1024 chars in audit detail", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/x",
      });
      mockShouldEmitModelUnavailableAudit.mockReturnValue(true);

      const longError = `HTTP 500: "${"x".repeat(2000)}"`;
      mockChat.mockImplementation(() => {
        return (async function* () {
          yield { type: "error" as const, text: longError };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "agent.model_unavailable",
          detail: expect.objectContaining({
            providerError: expect.stringMatching(/^.{1,1024}$/),
          }),
        })
      );
      const call = mockAppendAuditLog.mock.calls.find(
        (c: any[]) => c[0]?.eventType === "agent.model_unavailable"
      );
      expect(call![0].detail.providerError.length).toBeLessThanOrEqual(1024);

      consoleSpy.mockRestore();
    });

    it("scrubs emails out of providerError in agent.model_unavailable audit detail", async () => {
      // Defence-in-depth: HTTP 5xx envelopes from some providers echo back
      // the offending request body or identity hints — e.g.
      // "HTTP 500: user user@example.com hit internal error". The audit log
      // is append-only and HMAC-signed, so once an email lands in detail
      // GDPR Art. 17 erasure is impossible by design. Same protection the
      // chat.agent_error umbrella applies (#355) — consistency across every
      // providerError audit field.
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/x",
      });
      mockShouldEmitModelUnavailableAudit.mockReturnValue(true);

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: "HTTP 500: internal error for user user.name@example.com",
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const call = mockAppendAuditLog.mock.calls.find(
        (c: any[]) => c[0]?.eventType === "agent.model_unavailable"
      );
      expect(call).toBeDefined();
      const providerError = call![0].detail.providerError as string;
      expect(providerError).not.toContain("user.name@example.com");
      expect(providerError).not.toContain("user.name");
      expect(providerError).toContain("<email-redacted>");

      consoleSpy.mockRestore();
    });

    it("does NOT include modelUnavailable and does NOT audit when agent.model is null even on HTTP 5xx", async () => {
      // Edge case: an agent in the DB with model=null falls through to the
      // provider's default at runtime. classifyModelError requires a non-empty
      // model identifier (we can't tell the user *which* model failed if we
      // don't know it), so it returns null. As a result no modelUnavailable
      // payload is added to the error frame and no audit is written.
      // This pins the contract: null model + 5xx = legacy plain error path.
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: null,
      });
      mockShouldEmitModelUnavailableAudit.mockReturnValue(true);

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: 'HTTP 500: "Internal Server Error (ref: x-2)"',
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Error frame is sent, but without a modelUnavailable payload
      const messages = clientWs.sent.map((s) => JSON.parse(s));
      const errorMsg = messages.find((m: any) => m.type === "error");
      expect(errorMsg).toBeDefined();
      expect(errorMsg).not.toHaveProperty("modelUnavailable");

      // No audit entry of this type
      expect(mockAppendAuditLog).not.toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "agent.model_unavailable" })
      );

      consoleSpy.mockRestore();
    });
  });

  describe("chat.agent_error audit log (issue #355 — universal measurement)", () => {
    // The umbrella audit event fires for EVERY error chunk that reaches the
    // chat WS error surface, regardless of whether a more specialised event
    // (agent.model_unavailable, chat.silent_stream) also fires. Goal: a
    // single queryable signal that captures every
    // user-visible chat failure, classified by family. The specialised events
    // remain in their role as throttled operational signals with richer
    // per-class detail.

    it("writes chat.agent_error with errorClass 'failover_incomplete_stream' for the production FailoverError chunk", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/gemini-3-flash-preview",
      });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text:
              "FailoverError: ollama-cloud/gemini-3-flash-preview ended with " +
              "an incomplete terminal response",
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.agent_error",
          outcome: "failure",
          actorType: "user",
          resource: "agent:agent-1",
          detail: expect.objectContaining({
            agent: expect.objectContaining({ id: "agent-1", name: defaultAgent.name }),
            model: "ollama-cloud/gemini-3-flash-preview",
            errorClass: "failover_incomplete_stream",
          }),
        })
      );

      consoleSpy.mockRestore();
    });

    it("writes chat.agent_error with errorClass 'silent_stream_timeout' when the stream ends without text or error (#320 safety net)", async () => {
      // The synthesised timeout error from the no-chunks safety net at the
      // bottom of pipeStream must also be captured by the umbrella audit, so
      // a query for "all chat failures" doesn't miss the silent class.
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "openai/gpt-4o-mini",
      });

      // Stream completes with no text and no error — the #320 safety net
      // synthesises a "did not produce a response" error frame.
      mockChat.mockImplementation(() => {
        return (async function* () {
          // intentionally empty
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.agent_error",
          outcome: "failure",
          detail: expect.objectContaining({
            agent: expect.objectContaining({ id: "agent-1" }),
            errorClass: "silent_stream_timeout",
          }),
        })
      );

      consoleSpy.mockRestore();
    });

    it("writes chat.agent_error ALONGSIDE the specialised agent.model_unavailable event (universal logging)", async () => {
      // Regression guard for the universal-logging contract: the umbrella
      // audit must fire in addition to, not instead of, the specialised
      // operational events. If someone refactors the error handler into an
      // if/else chain by accident, this test catches it.
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "openai/gpt-4o-mini",
      });
      mockShouldEmitModelUnavailableAudit.mockReturnValue(true);

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield { type: "error" as const, text: "HTTP 500: upstream error" };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Both events fired for the same chunk
      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: "agent.model_unavailable" })
      );
      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.agent_error",
          detail: expect.objectContaining({ errorClass: "model_unavailable" }),
        })
      );

      consoleSpy.mockRestore();
    });

    it("classifies an unrecognised error as 'unknown' but still writes the audit row", async () => {
      // The whole point of the umbrella event is to capture the long tail of
      // errors that don't match any specialised classifier. Currently those
      // have no audit signal at all — the bug this issue exists to fix.
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: "openai/gpt-4o-mini" });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield { type: "error" as const, text: "Some weird unprecedented thing" };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.agent_error",
          detail: expect.objectContaining({ errorClass: "unknown" }),
        })
      );

      consoleSpy.mockRestore();
    });

    it("writes chat.agent_error with model:null when the agent has no model configured", async () => {
      // Specialised events skip null-model cases because they need to tell
      // the user *which* model failed. The umbrella has no such constraint —
      // it's pure measurement, so missing model context is recorded as null
      // rather than suppressing the row entirely.
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: null });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: "FailoverError: x ended with an incomplete terminal response",
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.agent_error",
          detail: expect.objectContaining({
            model: null,
            errorClass: "failover_incomplete_stream",
          }),
        })
      );

      consoleSpy.mockRestore();
    });

    it("truncates providerError to 1024 chars in chat.agent_error detail", async () => {
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: "openai/gpt-4o-mini" });

      const longError =
        "FailoverError: ended with an incomplete terminal response " + "x".repeat(2000);
      mockChat.mockImplementation(() => {
        return (async function* () {
          yield { type: "error" as const, text: longError };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const call = mockAppendAuditLog.mock.calls.find(
        (c: any[]) => c[0]?.eventType === "chat.agent_error"
      );
      expect(call).toBeDefined();
      expect(call![0].detail.providerError.length).toBeLessThanOrEqual(1024);

      consoleSpy.mockRestore();
    });

    it("scrubs emails out of providerError before writing the audit row", async () => {
      // The audit table is append-only and HMAC-signed — GDPR Art. 17
      // erasure on a signed row is impossible by design. The umbrella
      // `chat.agent_error` covers the long tail (errorClass=`unknown`)
      // where we can't pre-validate what the provider echoes back. If
      // an upstream validation error contains a user email — e.g.
      // "Invalid input: user@example.com is not a registered identity"
      // — we must redact it before storage. Mirrors the existing
      // `redactEmail()` PII rule from AGENTS.md for free-text fields.
      const clientWs = createMockClientWs();
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: "openai/gpt-4o-mini" });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: "Provider rejected request: user.name@example.com is not authorised",
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      const call = mockAppendAuditLog.mock.calls.find(
        (c: any[]) => c[0]?.eventType === "chat.agent_error"
      );
      expect(call).toBeDefined();
      const providerError = call![0].detail.providerError as string;
      expect(providerError).not.toContain("user.name@example.com");
      expect(providerError).not.toContain("user.name");
      expect(providerError).toContain("<email-redacted>");

      consoleSpy.mockRestore();
    });

    it("writes chat.agent_error even when the client WebSocket is already closed", async () => {
      // Pinning regression test for the universal-logging contract: the
      // umbrella audit must fire regardless of WS state. The inline
      // comment in client-router.ts ("operators most need these signals
      // during nav-aways") describes a property that's easy to break
      // accidentally by wrapping the audit call in an `if (clientWsOpen)`
      // block during a refactor. This test catches that.
      const clientWs = createMockClientWs();
      // Simulate the browser having navigated away: WS is in CLOSED state
      // before the error chunk arrives.
      clientWs.readyState = 3; // ws.CLOSED
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "openai/gpt-4o-mini",
      });

      mockChat.mockImplementation(() => {
        return (async function* () {
          yield {
            type: "error" as const,
            text: "FailoverError: ended with an incomplete terminal response",
          };
        })();
      });

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      // Audit row written despite the browser being gone.
      expect(mockAppendAuditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: "chat.agent_error",
          detail: expect.objectContaining({
            errorClass: "failover_incomplete_stream",
          }),
        })
      );

      consoleSpy.mockRestore();
    });
  });

  describe("refusal fallback (provider declined the turn)", () => {
    const REFUSAL =
      "The provider refused this request (category: bio). Revise the request and try again.";

    // Queue exactly the attempts a test consumes: an unused
    // mockImplementationOnce survives vi.clearAllMocks and leaks into the next
    // test.
    function refused() {
      mockChat.mockImplementationOnce(() =>
        (async function* () {
          yield { type: "error" as const, text: REFUSAL, runId: "run-1" };
          yield { type: "done" as const, text: "", runId: "run-1" };
        })()
      );
    }

    function refusedThenAnswered() {
      refused();
      mockChat.mockImplementationOnce(() =>
        (async function* () {
          yield { type: "text" as const, text: "Listeria grows at 4 °C.", runId: "run-2" };
          yield { type: "done" as const, text: "", runId: "run-2" };
        })()
      );
    }

    beforeEach(() => {
      mockFindFirst.mockResolvedValue({ ...defaultAgent, model: "anthropic/claude-haiku-5-5" });
      vi.spyOn(console, "error").mockImplementation(() => {});
    });

    it("sends a refused turn once more to the configured same-provider model and audits the switch", async () => {
      mockLoadRefusalFallbackConfig.mockResolvedValue({
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: false,
      });
      refusedThenAnswered();
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Does listeria grow in the fridge?",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledTimes(2);
      expect(mockChat.mock.calls[1][1]).toMatchObject({
        provider: "anthropic",
        model: "claude-sonnet-5",
      });

      const events = mockAppendAuditLog.mock.calls.map((c) => c[0]);
      const fallback = events.find((e) => e.eventType === "chat.refusal_fallback");
      expect(fallback).toMatchObject({
        actorType: "user",
        resource: "agent:agent-1",
        outcome: "success",
        detail: {
          agent: { id: "agent-1", name: "Smithers" },
          fromModel: "anthropic/claude-haiku-5-5",
          toModel: "anthropic/claude-sonnet-5",
          reason: "provider_refusal",
          category: "bio",
        },
      });
      // #824: no raw users.id in the verbatim detail (the session key embeds it).
      expect(JSON.stringify(fallback.detail)).not.toContain("user-1");
      // The refusal was handled, not surfaced: no failure row, no error frame.
      expect(events.some((e) => e.eventType === "chat.agent_error")).toBe(false);
      const sent = clientWs.sent.map((s: string) => JSON.parse(s));
      expect(sent.some((m: { type: string }) => m.type === "error")).toBe(false);
      expect(
        sent.some(
          (m: { type: string; content?: string }) =>
            m.type === "chunk" && m.content?.includes("Listeria grows")
        )
      ).toBe(true);
    });

    it("tells the chat, before the answer, which model answered instead", async () => {
      mockLoadRefusalFallbackConfig.mockResolvedValue({
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: false,
      });
      refusedThenAnswered();
      const clientWs = createMockClientWs();

      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "Does listeria grow in the fridge?",
        agentId: "agent-1",
      });

      const sent = clientWs.sent.map((s: string) => JSON.parse(s));
      const switchIdx = sent.findIndex((m: { type: string }) => m.type === "model_switch");
      const chunkIdx = sent.findIndex((m: { type: string }) => m.type === "chunk");
      expect(sent[switchIdx]).toMatchObject({
        type: "model_switch",
        messageId: sent[chunkIdx].messageId,
        fromModel: "anthropic/claude-haiku-5-5",
        toModel: "anthropic/claude-sonnet-5",
        reason: "provider_refusal",
      });
      expect(switchIdx).toBeLessThan(chunkIdx);
    });

    // Stop pressed while the switch is being recorded: the second attempt never
    // runs (the wrapper reads Stop again), so the chat must not be told that
    // another model answered. The audit row may stay; it records the decision.
    it("tells the chat nothing about a switch the user stopped while it was recorded", async () => {
      mockLoadRefusalFallbackConfig.mockResolvedValue({
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: false,
      });
      refused();
      Object.assign(mockOpenClawClient, {
        chatAbort: vi.fn().mockResolvedValue({ ok: true, aborted: true }),
      });
      const clientWs = createMockClientWs();
      mockAppendAuditLog.mockImplementation(async (entry: { eventType: string }) => {
        if (entry.eventType === "chat.refusal_fallback") {
          await router.handleMessage(clientWs as any, { type: "abort", agentId: "agent-1" });
        }
      });

      try {
        await router.handleMessage(clientWs as any, {
          type: "message",
          content: "Does listeria grow in the fridge?",
          agentId: "agent-1",
        });
      } finally {
        // vi.clearAllMocks keeps implementations: put the default back.
        mockAppendAuditLog.mockResolvedValue(undefined);
      }

      expect(mockChat).toHaveBeenCalledTimes(1);
      const sent = clientWs.sent.map((s: string) => JSON.parse(s));
      expect(sent.some((m: { type: string }) => m.type === "model_switch")).toBe(false);
    });

    it("keeps a refused turn on its provider when the fallback is elsewhere and crossing is not allowed", async () => {
      mockLoadRefusalFallbackConfig.mockResolvedValue({
        model: "openai/gpt-5",
        allowCrossProvider: false,
      });
      refused();

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledTimes(1);
      const events = mockAppendAuditLog.mock.calls.map((c) => c[0]);
      expect(events.some((e) => e.eventType === "chat.refusal_fallback")).toBe(false);
      expect(events.find((e) => e.eventType === "chat.agent_error")?.detail.errorClass).toBe(
        "provider_refusal"
      );
    });

    // OpenClaw delivers no tool_use chunk to Pinchy, so the stream cannot say
    // what the refused attempt ran: the audit trail is asked instead.
    describe("tools the refused attempt ran (read from the audit trail)", () => {
      beforeEach(() => {
        clearToolStartMarkers();
        mockLoadRefusalFallbackConfig.mockResolvedValue({
          model: "anthropic/claude-sonnet-5",
          allowCrossProvider: false,
        });
      });

      async function send() {
        const clientWs = createMockClientWs();
        await router.handleMessage(clientWs as any, {
          type: "message",
          content: "Mail the result to the lab",
          agentId: "agent-1",
        });
        return clientWs;
      }

      it("keeps the refusal when a tool that changes something ran", async () => {
        mockAgentToolNamesSince.mockResolvedValue(["knowledge_search", "email_send"]);
        refused();

        const clientWs = await send();

        expect(mockChat).toHaveBeenCalledTimes(1);
        const events = mockAppendAuditLog.mock.calls.map((c) => c[0]);
        expect(events.some((e) => e.eventType === "chat.refusal_fallback")).toBe(false);
        const sent = clientWs.sent.map((s: string) => JSON.parse(s));
        expect(sent.some((m: { type: string }) => m.type === "error")).toBe(true);
        expect(mockAgentToolNamesSince).toHaveBeenCalledWith("agent-1", "user-1", expect.any(Date));
      });

      // pinchy-audit's `after_tool_call` POST is not awaited by OpenClaw and
      // can land after the refusal; the awaited `before_tool_call` start POST
      // cannot. A start marker alone must be enough to block the fallback.
      it("keeps the refusal when only a start marker exists for a tool that changes something", async () => {
        mockAgentToolNamesSince.mockResolvedValue([]);
        mockChat.mockImplementationOnce(() =>
          (async function* () {
            recordToolStart({ agentId: "agent-1", userId: "user-1", toolName: "email_send" });
            yield { type: "error" as const, text: REFUSAL, runId: "run-1" };
            yield { type: "done" as const, text: "", runId: "run-1" };
          })()
        );

        await send();

        expect(mockChat).toHaveBeenCalledTimes(1);
        const events = mockAppendAuditLog.mock.calls.map((c) => c[0]);
        expect(events.some((e) => e.eventType === "chat.refusal_fallback")).toBe(false);
      });

      it("sends the turn again when only a read-only tool started", async () => {
        mockAgentToolNamesSince.mockResolvedValue([]);
        recordToolStart({ agentId: "agent-1", userId: "user-1", toolName: "knowledge_search" });
        refusedThenAnswered();

        await send();

        expect(mockChat).toHaveBeenCalledTimes(2);
      });

      it("ignores start markers of another user or agent", async () => {
        mockAgentToolNamesSince.mockResolvedValue([]);
        recordToolStart({ agentId: "agent-1", userId: "user-2", toolName: "email_send" });
        recordToolStart({ agentId: "agent-2", userId: "user-1", toolName: "email_send" });
        refusedThenAnswered();

        await send();

        expect(mockChat).toHaveBeenCalledTimes(2);
      });

      it("sends the turn again when the agent only ran read-only tools", async () => {
        mockAgentToolNamesSince.mockResolvedValue(["knowledge_search"]);
        refusedThenAnswered();

        await send();

        expect(mockChat).toHaveBeenCalledTimes(2);
      });

      it("keeps the refusal when the audit trail cannot be read", async () => {
        mockAgentToolNamesSince.mockRejectedValue(new Error("db down"));
        refused();

        await send();

        expect(mockChat).toHaveBeenCalledTimes(1);
        const events = mockAppendAuditLog.mock.calls.map((c) => c[0]);
        expect(events.some((e) => e.eventType === "chat.refusal_fallback")).toBe(false);
      });
    });

    it("passes the refusal through when the fallback model can no longer be used", async () => {
      mockLoadRefusalFallbackConfig.mockResolvedValue({
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: false,
      });
      mockValidateAgentModel.mockResolvedValue(
        "Model anthropic/claude-sonnet-5 is not available — its provider is not configured"
      );
      refused();

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockValidateAgentModel).toHaveBeenCalledWith("anthropic/claude-sonnet-5");
      expect(mockChat).toHaveBeenCalledTimes(1);
      const events = mockAppendAuditLog.mock.calls.map((c) => c[0]);
      expect(events.some((e) => e.eventType === "chat.refusal_fallback")).toBe(false);
      expect(events.find((e) => e.eventType === "chat.agent_error")?.detail.errorClass).toBe(
        "provider_refusal"
      );
    });

    it("reads the fallback setting only when a turn is refused", async () => {
      mockChat.mockImplementationOnce(() =>
        (async function* () {
          yield { type: "text" as const, text: "Hello", runId: "run-1" };
          yield { type: "done" as const, text: "", runId: "run-1" };
        })()
      );

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockLoadRefusalFallbackConfig).not.toHaveBeenCalled();
      expect(mockValidateAgentModel).not.toHaveBeenCalled();
    });

    it("does nothing extra when no fallback is configured", async () => {
      refused();

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Hi",
        agentId: "agent-1",
      });

      expect(mockChat).toHaveBeenCalledTimes(1);
    });
  });

  describe("image-model fallback (text-only agent + image)", () => {
    const ATTACHMENT_ID = "550e8400-e29b-41d4-a716-446655440000";
    const TEXT_ONLY_AGENT = { ...defaultAgent, model: "zhipu/glm-5.1", allowedTools: [] };

    function imageAttachment() {
      return {
        chatAttachments: [
          { type: "image", fileName: "shot.png", mimeType: "image/png", content: "AAAA" },
        ],
        workspaceRefs: [],
      };
    }

    async function* okStream() {
      yield { type: "text" as const, text: "ok" };
      yield { type: "done" as const, text: "" };
    }

    it("routes an image turn on a text-only agent to the same-provider vision fallback, leaving the agent's model untouched", async () => {
      mockFindFirst.mockResolvedValue(TEXT_ONLY_AGENT);
      mockIsModelVisionCapable.mockReturnValue(false);
      mockMaterializeAttachments.mockResolvedValue(imageAttachment());
      mockListVisionModels.mockResolvedValue([
        { provider: "zhipu", modelId: "glm-4v", vision: true, tools: true },
      ]);
      mockChat.mockReturnValue(okStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "What is in this image?",
        attachmentIds: [ATTACHMENT_ID],
        agentId: "agent-1",
      });

      // The turn is forwarded on the vision fallback, NOT the agent's text-only model.
      const [, options] = mockChat.mock.calls[0];
      expect(options.provider).toBe("zhipu");
      expect(options.model).toBe("glm-4v");

      // Governance: the per-turn switch is audited with both models snapshotted.
      const audit = mockAppendAuditLog.mock.calls
        .map((c) => c[0])
        .find((e) => e.eventType === "chat.image_model_fallback");
      expect(audit).toBeDefined();
      expect(audit.detail.agentModel).toBe("zhipu/glm-5.1");
      expect(audit.detail.fallbackModel).toBe("zhipu/glm-4v");
      expect(audit.outcome).toBe("success");
      // #824: no raw users.id in the verbatim detail (the session key embeds it).
      expect(audit.detail).not.toHaveProperty("sessionKey");
      expect(JSON.stringify(audit.detail)).not.toContain("user-1");
    });

    it("does not route a tool-using agent's image turn to a tools-blocked preview model — picks the next usable same-provider vision model", async () => {
      // Piper's exact shape: a text-only agent (GLM 5.2) that uses tools (Odoo),
      // on an ollama-cloud stack. The seeder marks every ollama-cloud model
      // tools:true, so the catalog hands back gemini-3-flash-preview first —
      // but it is on the tools blocklist (-preview drops thought_signature →
      // provider rejects the tool payload with a 400, pinchy#344/#338). The
      // fallback must skip it and take the next usable vision+tools model.
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/glm-5.2",
        allowedTools: ["odoo_search_read"],
      });
      mockIsModelVisionCapable.mockReturnValue(false);
      mockMaterializeAttachments.mockResolvedValue(imageAttachment());
      mockListVisionModels.mockResolvedValue([
        { provider: "ollama-cloud", modelId: "gemini-3-flash-preview", vision: true, tools: true },
        { provider: "ollama-cloud", modelId: "gemma4:31b", vision: true, tools: true },
      ]);
      mockChat.mockReturnValue(okStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "What is in this image?",
        attachmentIds: [ATTACHMENT_ID],
        agentId: "agent-1",
      });

      const [, options] = mockChat.mock.calls[0];
      expect(options.provider).toBe("ollama-cloud");
      expect(options.model).toBe("gemma4:31b");

      const audit = mockAppendAuditLog.mock.calls
        .map((c) => c[0])
        .find((e) => e.eventType === "chat.image_model_fallback");
      expect(audit).toBeDefined();
      expect(audit.detail.fallbackModel).toBe("ollama-cloud/gemma4:31b");
    });

    it("routes Penny's image turn to kimi-k2.6 — skips tool-mangling minimax-m3 AND long-ref-corrupting gemma4:31b", async () => {
      // Penny's exact shape, 2026-07-15: a text-only agent (deepseek-v4-pro)
      // using Odoo tools received a receipt photo. minimax-m3 is seeded
      // tools:true AND outranked gemma4:31b in OLLAMA_CLOUD_IMAGE_PREFERENCE, so
      // it won the fallback — then mangled every nested tool argument (Odoo
      // domains arrived as {'item': [...]}, invoice_line_ids commands rejected).
      // It must be skipped whenever the turn needs tools, even though it is the
      // better pure-vision model.
      //
      // Blocking minimax alone is NOT enough: that leaves gemma4:31b as the only
      // curated ollama-cloud vision model, and gemma4:31b corrupts long
      // identifiers across turns (~150-char Graph message ID, balanced-tier note
      // in providers/ollama-cloud.ts). Pinchy's opaque refs are ~230 chars, so
      // Penny would just swap one failure mode for another. kimi-k2.6 is listed
      // last here on purpose: before it was curated it ranked BEHIND every
      // curated model (intraProviderVisionRank), so a kimi-k2.6 result proves it
      // is now curated ahead of gemma4:31b rather than winning by row order.
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/deepseek-v4-pro",
        allowedTools: ["odoo_read", "odoo_create"],
      });
      mockIsModelVisionCapable.mockReturnValue(false);
      mockMaterializeAttachments.mockResolvedValue(imageAttachment());
      mockListVisionModels.mockResolvedValue([
        { provider: "ollama-cloud", modelId: "minimax-m3", vision: true, tools: true },
        { provider: "ollama-cloud", modelId: "gemma4:31b", vision: true, tools: true },
        { provider: "ollama-cloud", modelId: "kimi-k2.6", vision: true, tools: true },
      ]);
      mockChat.mockReturnValue(okStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "Book this receipt",
        attachmentIds: [ATTACHMENT_ID],
        agentId: "agent-1",
      });

      const [, options] = mockChat.mock.calls[0];
      expect(options.provider).toBe("ollama-cloud");
      expect(options.model).toBe("kimi-k2.6");

      const audit = mockAppendAuditLog.mock.calls
        .map((c) => c[0])
        .find((e) => e.eventType === "chat.image_model_fallback");
      expect(audit).toBeDefined();
      expect(audit.detail.fallbackModel).toBe("ollama-cloud/kimi-k2.6");
    });

    it("picks the highest-quality vision fallback, independent of catalog row order and alphabetical order", async () => {
      // listVisionCandidates queries the models table without an ORDER BY, so
      // Postgres can return rows in any order. The fallback must resolve by
      // QUALITY (OLLAMA_CLOUD_IMAGE_PREFERENCE ranks minimax-m3 above gemma4:31b)
      // — not by DB row order, and not alphabetically. The rows here are ordered
      // so that both "first row" (gemma4:31b) and "alphabetically first"
      // (gemma4:31b < minimax-m3) would pick the WRONG model if quality were
      // ignored, so a minimax-m3 result proves the preference sort.
      //
      // The agent deliberately has no admin-configured tools: minimax-m3 is
      // tools-blocked (it mangles nested tool arguments), so a tool-using agent
      // would skip it and land on a different model for the wrong reason,
      // proving nothing about sorting. Image description with built-ins only is
      // where minimax-m3 is still preferred.
      //
      // Note `allowedTools: []` means "built-ins only" — session_status, plus
      // the Pinchy plugin tools the allowlist always names — NOT "no tools at
      // all". The memory built-ins are no longer among them: they follow the
      // `pinchy_memory` grant, which this agent does not have. Those schemas are
      // flat, which minimax-m3 handles; see the proxy caveat at the
      // resolveImageTurnModel call site.
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "ollama-cloud/glm-5.2",
        allowedTools: [],
      });
      mockIsModelVisionCapable.mockReturnValue(false);
      mockMaterializeAttachments.mockResolvedValue(imageAttachment());
      mockListVisionModels.mockResolvedValue([
        { provider: "ollama-cloud", modelId: "gemma4:31b", vision: true, tools: true },
        { provider: "ollama-cloud", modelId: "minimax-m3", vision: true, tools: true },
      ]);
      mockChat.mockReturnValue(okStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "What is in this image?",
        attachmentIds: [ATTACHMENT_ID],
        agentId: "agent-1",
      });

      const [, options] = mockChat.mock.calls[0];
      expect(options.provider).toBe("ollama-cloud");
      expect(options.model).toBe("minimax-m3");
    });

    it("sends a vision_unavailable error and does not dispatch when no vision model is configured anywhere", async () => {
      mockFindFirst.mockResolvedValue(TEXT_ONLY_AGENT);
      mockIsModelVisionCapable.mockReturnValue(false);
      mockMaterializeAttachments.mockResolvedValue(imageAttachment());
      mockListVisionModels.mockResolvedValue([]);
      mockReadExistingConfig.mockReturnValue({});
      mockChat.mockReturnValue(okStream());

      const clientWs = createMockClientWs();
      await router.handleMessage(clientWs as any, {
        type: "message",
        content: "What is in this image?",
        attachmentIds: [ATTACHMENT_ID],
        agentId: "agent-1",
      });

      const errors = clientWs.sent.map((s) => JSON.parse(s)).filter((m) => m.type === "error");
      expect(errors.some((e) => e.code === "vision_unavailable")).toBe(true);
      expect(mockChat).not.toHaveBeenCalled();
    });

    it("does not switch models or query the catalog when the agent's own model is vision-capable", async () => {
      mockFindFirst.mockResolvedValue({
        ...defaultAgent,
        model: "openai/gpt-5.5",
        allowedTools: [],
      });
      mockIsModelVisionCapable.mockReturnValue(true);
      mockMaterializeAttachments.mockResolvedValue(imageAttachment());
      mockChat.mockReturnValue(okStream());

      await router.handleMessage(createMockClientWs() as any, {
        type: "message",
        content: "What is in this image?",
        attachmentIds: [ATTACHMENT_ID],
        agentId: "agent-1",
      });

      const [, options] = mockChat.mock.calls[0];
      expect(options.provider).toBe("openai");
      expect(options.model).toBe("gpt-5.5");
      const audit = mockAppendAuditLog.mock.calls
        .map((c) => c[0])
        .find((e) => e.eventType === "chat.image_model_fallback");
      expect(audit).toBeUndefined();
      // Vision-capable agent model short-circuits before any catalog I/O.
      expect(mockListVisionModels).not.toHaveBeenCalled();
    });
  });
});
