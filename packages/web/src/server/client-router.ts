import type {
  OpenClawClient,
  ChatAttachment,
  ChatChunk,
  ChatOptions,
  AgentWaitResult,
} from "openclaw-node";
import { listAgentSessions } from "@/lib/chats/list-agent-sessions";
import { chatWithDispatchRaceRetry } from "@/server/chat-dispatch-retry";
import { chatWithRefusalFallback } from "@/server/chat-refusal-fallback";
import {
  fileOnlyFollowUpPending,
  getPendingConfigPushCount,
} from "@/lib/openclaw-config/push-state";
import { agentToolNamesSince } from "@/server/chat-session-errors";
import { toolNamesStartedSince } from "@/lib/tool-start-markers";
import { getReplaySafePinchyToolNames } from "@/lib/openclaw-config/plugin-manifest-loader";
import {
  loadRefusalFallbackConfig,
  resolveRefusalFallback,
} from "@/lib/model-resolver/refusal-fallback";
import { requiredCapabilityForFile } from "@/lib/attachment-capability";
import { validateAgentModel } from "@/lib/agent-model-validation";
import { dispatchableAgentIds, waitForAgentInRuntime } from "@/server/agent-readiness";
import type { WebSocket } from "ws";
import {
  assertAgentAccess,
  effectiveVisibility,
  isPersonalAgentPausedFor,
  PERSONAL_AGENT_DISABLED,
} from "@/lib/agent-access";
import { auditChatId, directSessionKey } from "@/lib/session-key";
import { getUserGroupIds, getAgentGroupIds } from "@/lib/groups";
import { getLicenseState } from "@/lib/enterprise";
import { budgetExhaustedMessage, getExhaustedBlockingBudget } from "@/lib/budgets";
import { appendAuditLog } from "@/lib/audit";
import { recordAuditFailure } from "@/lib/audit-deferred";
import { ActiveRuns, type ActiveRun } from "@/server/active-runs";
import { stripMediaDirectives } from "@/server/media-directive";
import { NEVER_DISCONNECTS, type DisconnectSignal } from "@/server/openclaw-disconnect-signal";
import type { SessionPokeBridge } from "@/server/session-poke-bridge";
import {
  QUEUED_RETRY_PREFIX,
  CHAT_HISTORY_OVERSIZED_PLACEHOLDER,
  OVERSIZED_HISTORY_MESSAGE_TEXT,
} from "@/lib/openclaw-history";
import { SessionCache } from "@/server/session-cache";
import { resolveUserPlaceholder } from "@/server/user-placeholder";
import { classifyAgentError } from "@/server/agent-error-classifier";
import { db } from "@/db";
import { agents, users, models, agentDeliveredFiles, uploadedFiles } from "@/db/schema";
import { attachDeliveredFilesToHistory } from "@/server/delivered-file-history";
import {
  type HistoryFileMeta,
  collectAttachmentFilenames,
  indexUploadIdsByFilename,
  attachUploadIdsToHistory,
} from "@/server/history-upload-ids";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { isModelVisionCapable } from "@/lib/model-vision";
import { resolveImageTurnModel, type VisionCandidate } from "@/lib/image-fallback";
import { readExistingConfig } from "@/lib/openclaw-config/write";
import { compareVisionFallbackPreference } from "@/lib/openclaw-config/default-media-models";
import {
  type ProcessedWorkspaceRef,
  buildAttachmentBlock,
  parseAttachmentBlock,
  materializeAttachments,
  AttachmentNotFoundError,
  AttachmentExpiredError,
  AttachmentAlreadyAttachedError,
  AttachmentFileMissingError,
} from "@/server/attachment-pipeline";
import { attachmentIdsSchema } from "@/lib/schemas/uploads";
import { chatIdSchema } from "@/lib/schemas/sessions";
import { StreamPipe, GENERIC_RUN_FAILURE_MESSAGE } from "@/server/stream-pipe";
import type { AgentForErrorHint } from "@/server/stream-pipe";
import { getUserSocketRegistry, refuseDeactivatedSocket } from "@/server/user-sockets";
import {
  abortSessionRun,
  auditStoppedBeforeDispatch,
  followUpDepsFor,
  watchDispatchRejections,
} from "@/server/abort-runs";

const WS_OPEN = 1;
const CONNECTION_TIMEOUT_MS = 10_000;

// How long the reconnect path waits on the gateway's authoritative
// run-liveness oracle (`agentWait`) before giving up on a verdict. Short by
// design: a reconnect must resolve quickly, and `agentWait` returns a
// `pending`/`timeout` result (still alive) rather than throwing when the run
// outlives the window — that's already the "responding" verdict. A throw is an
// infra hiccup, which we deliberately do NOT turn into a `failed` verdict.
const RECONNECT_LIVENESS_TIMEOUT_MS = 5_000;

// What a reconnect `failed` verdict says. `agentWait` carries no text meant
// for a user — its `stopReason` is a code — so the verdict carries this.
export const RUN_ENDED_WITHOUT_RESPONSE = "The agent run ended without a response.";

// The `agentWait` stop reasons that mean "stopped", not "failed". `restart`
// (the gateway restarted under the run) is deliberately not one of them.
const STOP_REASONS: ReadonlySet<string> = new Set(["rpc", "stop", "aborted"]);

type RetryReason = "orphan" | "partial_stream_failure" | "send_failure";
const ALLOWED_RETRY_REASONS: ReadonlySet<string> = new Set([
  "orphan",
  "partial_stream_failure",
  "send_failure",
]);

interface ContentPart {
  type: string;
  text?: string;
  image_url?: { url: string };
}

interface ChatMessage {
  type: "message";
  content: string | ContentPart[];
  agentId: string;
  clientMessageId?: string;
  isRetry?: boolean;
  /** Recovery scenario behind a retry — surfaced in the audit log. */
  retryReason?: RetryReason;
  /** Two-phase upload IDs from the staged-upload flow. */
  attachmentIds?: string[];
  /**
   * Opaque per-chat identifier (#508). Selects which OpenClaw session within
   * this (user, agent) pair the message routes to. Omitted → the legacy
   * per-user session key.
   */
  chatId?: string;
}

interface HistoryRequestMessage {
  type: "history";
  agentId: string;
  /** Per-chat identifier (#508). See ChatMessage.chatId. */
  chatId?: string;
}

/**
 * User-triggered abort of the in-flight run (#550). Sent by the chat
 * composer's stop button. Carries the same `agentId` (+ optional `chatId`)
 * the chat/history frames use so the server derives the identical session
 * key and applies the identical access check before aborting.
 */
interface AbortRequestMessage {
  type: "abort";
  agentId: string;
  /** Per-chat identifier (#508). See ChatMessage.chatId. */
  chatId?: string;
}

type BrowserMessage = ChatMessage | HistoryRequestMessage | AbortRequestMessage;

interface HistoryMessage {
  role: string;
  content?: unknown;
  timestamp?: number;
}

/**
 * Part types OpenClaw stores in place of a reply's `MEDIA:` line in a web chat
 * run. `attachment_error` stands for a file it could not prepare.
 */
const MEDIA_PART_TYPES = new Set(["attachment", "attachment_error", "image", "audio", "video"]);

function hasMediaPart(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some((part: { type?: string } | null | undefined) =>
      MEDIA_PART_TYPES.has(part?.type ?? "")
    )
  );
}

export class ClientRouter {
  /**
   * Streaming-loop collaborator (pinchy#1073 step 1). Constructed once here,
   * sharing the SAME activeRuns/disconnectSignal/sessionCache/userId/userRole/
   * openclawClient this router holds, plus this router's own broadcastForRun —
   * no new sharing semantics, just an explicit seam around `pipeStream` and
   * the private helpers only it drives. See stream-pipe.ts.
   */
  private readonly streamPipe: StreamPipe;

  constructor(
    private openclawClient: OpenClawClient,
    private userId: string,
    private userRole: string,
    private sessionCache: SessionCache,
    /**
     * Server-wide registry of in-flight chat runs (#310 Tier 2). Optional
     * for backward compatibility with tests that pre-date Tier 2a — those
     * get a per-router instance, which is fine because they don't run the
     * watchdog and don't share state across ClientRouter instances anyway.
     * Production wires the singleton from `active-runs-singleton.ts`.
     */
    private activeRuns: ActiveRuns = new ActiveRuns(),
    /**
     * Shared "OpenClaw socket dropped" signal (#7). When OpenClaw disconnects
     * mid-stream, openclaw-node's chat() generator hangs forever, so the drain
     * loop in `pipeStream` races each chunk against this signal to break out
     * and run its cleanup instead of leaking the heartbeat + ActiveRuns entry.
     * Defaults to a never-firing signal so tests keep the prior drain-to-end
     * behavior; production wires the real one in `server.ts`.
     */
    private disconnectSignal: DisconnectSignal = NEVER_DISCONNECTS,
    /**
     * Multi-device live-sync bridge (Lane B). Optional so legacy tests that
     * predate it get no sync wiring; production passes the process singleton.
     * When present, `handleHistory` registers this socket as a session
     * subscriber behind the SAME access gate that already guards history.
     */
    private pokeBridge?: SessionPokeBridge
  ) {
    this.streamPipe = new StreamPipe({
      openclawClient: this.openclawClient,
      userId: this.userId,
      userRole: this.userRole,
      sessionCache: this.sessionCache,
      activeRuns: this.activeRuns,
      disconnectSignal: this.disconnectSignal,
      broadcastForRun: (sessionKey, fallbackWs, data) =>
        this.broadcastForRun(sessionKey, fallbackWs, data),
    });
  }

  private computeSessionKey(agentId: string, chatId?: string): string {
    return directSessionKey(agentId, this.userId, chatId);
  }

  /**
   * Resolve the client-supplied chatId (#508) into the value passed to
   * computeSessionKey, validating it at the WS trust boundary.
   *
   * - No chatId → `{ ok: true, chatId: undefined }` (legacy per-user key).
   * - Valid chatId → `{ ok: true, chatId }`.
   * - Invalid chatId → an `INVALID_CHAT_ID` error frame is sent to the client
   *   and `{ ok: false }` is returned. We do NOT silently fall back to the
   *   legacy key: a malformed chatId must never route a message (or a history
   *   read) into the wrong or default conversation.
   */
  private resolveChatId(
    clientWs: WebSocket,
    chatId: string | undefined
  ): { ok: true; chatId: string | undefined } | { ok: false } {
    if (chatId === undefined) {
      return { ok: true, chatId: undefined };
    }
    const parsed = chatIdSchema.safeParse(chatId);
    if (!parsed.success) {
      this.sendToClient(clientWs, { type: "error", code: "INVALID_CHAT_ID" });
      return { ok: false };
    }
    return { ok: true, chatId: parsed.data };
  }

  /**
   * Abort the in-flight run for this (user, agent[, chat]) session (#550).
   * The mechanics — runId gating, the #978 mark, reading the gateway's answer
   * — live in `abortSessionRun`, which deactivation reuses.
   *
   * Emits `chat.run_aborted` (reserved by #441, first emitted here) only when
   * there was a run to abort, with `outcome` reflecting the RPC result so an
   * operator sees a failed abort too. A stop click with nothing in flight still
   * reaches `chatAbort` (a safe no-op on the gateway, so the button is never a
   * silent no-op) but is deliberately not audited — there is no run to
   * attribute it to, and an unbounded "aborted nothing" write is just noise a
   * buggy or hostile client could spam.
   *
   * An abort that stopped nothing is followed up by runId after this returns
   * (`abort-runs.ts`), and a follow-up that takes effect writes its own row as
   * this user.
   */
  private async handleAbort(
    agent: { id: string; name: string },
    chatId: string | undefined
  ): Promise<void> {
    const sessionKey = this.computeSessionKey(agent.id, chatId);
    const { run, runId, outcome } = await abortSessionRun(
      this.activeRuns,
      (key, id) => this.openclawClient.chatAbort(key, id),
      sessionKey,
      {
        request: { actorId: this.userId, reason: "user_request" },
        followUp: followUpDepsFor(() => this.openclawClient),
      }
    );

    if (!run) return;

    const auditEntry = {
      actorType: "user" as const,
      actorId: this.userId,
      eventType: "chat.run_aborted" as const,
      resource: `agent:${agent.id}`,
      detail: {
        agent: { id: agent.id, name: agent.name },
        // Not the session key: it embeds the acting user's raw id, and `detail`
        // is out of crypto-erasure's reach (#824). The user is the actor.
        chatId: auditChatId(sessionKey),
        // Null while pending: the trail must not point at a runId the gateway
        // never issued.
        runId: runId ?? null,
        reason: "user_request",
      },
      outcome,
    };
    try {
      await appendAuditLog(auditEntry);
    } catch (err) {
      recordAuditFailure(err, auditEntry);
    }
  }

  /**
   * A send refused by an instance policy rather than by access: the member may
   * see the agent, the admin has switched its use off. `chat.policy_refused`
   * names which rule answered, with the agent snapshotted by name.
   */
  private async auditPolicyRefusal(
    agent: { id: string; name: string },
    reason: "personal_agent_disabled" | "budget_exhausted",
    extra: Record<string, unknown> = {}
  ): Promise<void> {
    const auditEntry = {
      actorType: "user" as const,
      actorId: this.userId,
      eventType: "chat.policy_refused" as const,
      resource: `agent:${agent.id}`,
      detail: { reason, agent: { id: agent.id, name: agent.name }, ...extra },
      outcome: "failure" as const,
    };
    try {
      await appendAuditLog(auditEntry);
    } catch (err) {
      recordAuditFailure(err, auditEntry);
    }
  }

  async handleMessage(clientWs: WebSocket, message: BrowserMessage): Promise<void> {
    // The upgrade authenticated this socket once. If the account was
    // deactivated since, DELETE /api/users/:id has closed the socket — but a
    // frame already on its way still lands here, and must not reach an agent.
    if (getUserSocketRegistry().isRevoked(this.userId)) {
      refuseDeactivatedSocket(clientWs);
      return;
    }

    // A new message moves this tab onto a new turn now, before any await below.
    // Whatever run still holds the session (a reply just stopped, still winding
    // down) must stop reaching this tab from here on — its `complete` would end
    // the new turn instead (#1301). Marked before the agent and access checks
    // on purpose: the key embeds this user's own id, so the only entry it can
    // touch is one of their own runs.
    let prior: ActiveRun | undefined;
    if (message.type === "message") {
      const chat = chatIdSchema.safeParse(message.chatId);
      const chatId = message.chatId === undefined ? undefined : chat.success ? chat.data : null;
      if (chatId !== null) {
        prior = this.activeRuns.get(this.computeSessionKey(message.agentId, chatId));
        if (prior) (prior.handedOverTo ??= new Set()).add(clientWs);
      }
    }
    try {
      await this.routeMessage(clientWs, message);
    } finally {
      // The new turn is over: refused before it started (budget, a paused
      // agent, no gateway…) or run to its end. Either way this tab is no
      // longer on it, and must hear the earlier run again if it still goes.
      prior?.handedOverTo?.delete(clientWs);
    }
  }

  private async routeMessage(clientWs: WebSocket, message: BrowserMessage): Promise<void> {
    // Look up agent and check access. A soft-deleted agent is treated as
    // missing for history and sends, matching the REST routes (which read the
    // `activeAgents` view). An abort is exempt: it only acts on the caller's
    // own active run under their own session key, so a run that was already
    // streaming when the agent was deleted must stay stoppable. It still goes
    // through assertAgentAccess below.
    const agent = await db.query.agents.findFirst({
      where:
        message.type === "abort"
          ? eq(agents.id, message.agentId)
          : and(eq(agents.id, message.agentId), isNull(agents.deletedAt)),
    });

    if (!agent) {
      this.sendToClient(clientWs, { type: "error", message: "Agent not found" });
      return;
    }

    const licenseState = await getLicenseState();
    const effVis = effectiveVisibility(agent.visibility, licenseState);
    const needsGroups = this.userRole !== "admin" && effVis === "restricted";

    const [userGroupIds, agentGroupIds] = await Promise.all([
      needsGroups ? getUserGroupIds(this.userId) : Promise.resolve([]),
      needsGroups ? getAgentGroupIds(message.agentId) : Promise.resolve([]),
    ]);

    try {
      assertAgentAccess(
        agent,
        this.userId,
        this.userRole,
        userGroupIds,
        agentGroupIds,
        licenseState
      );
    } catch {
      // Same message as the missing-agent branch above, for the reason spelled
      // out on getAgentWithAccess: the HTTP routes stopped distinguishing the
      // two, and a socket that still says "Access denied" hands back the exact
      // fact they withhold. The audit row below keeps the distinction where it
      // belongs — on the server, not in the answer.
      this.sendToClient(clientWs, { type: "error", message: "Agent not found" });
      const auditEntry = {
        actorType: "user" as const,
        actorId: this.userId,
        eventType: "tool.denied" as const,
        resource: `agent:${message.agentId}`,
        detail: { reason: "access_denied" },
        outcome: "failure" as const,
      };
      try {
        await appendAuditLog(auditEntry);
      } catch (err) {
        recordAuditFailure(err, auditEntry);
      }
      return;
    }

    // The caller's own personal agent while members may not use one. Answered
    // for history and sends, so an open tab can neither read nor send; audited
    // only for a send, because a tab re-requests history on every reconnect and
    // those rows would say nothing the first one did not. An abort goes
    // through: a run that was already going when the switch flipped must stay
    // stoppable — stopping is never what the policy is against.
    if (message.type !== "abort" && (await isPersonalAgentPausedFor(agent, this.userRole))) {
      this.sendToClient(clientWs, {
        type: "error",
        code: "policy_personal_agent_disabled",
        message: PERSONAL_AGENT_DISABLED.error,
      });
      if (message.type === "message") {
        await this.auditPolicyRefusal(agent, "personal_agent_disabled");
      }
      return;
    }

    if (message.type === "history") {
      const resolved = this.resolveChatId(clientWs, message.chatId);
      if (!resolved.ok) return;
      return this.handleHistory(clientWs, agent, resolved.chatId);
    }

    if (message.type === "abort") {
      const resolved = this.resolveChatId(clientWs, message.chatId);
      if (!resolved.ok) return;
      return this.handleAbort(agent, resolved.chatId);
    }

    // Reject legacy attachment shape: clients that still send structured content
    // parts with image_url base64 payloads are running outdated code. Do NOT
    // forward to OpenClaw and do NOT write an audit entry — this is a client-side
    // protocol bug, not a state change.
    if (
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === "image_url")
    ) {
      this.sendToClient(clientWs, { type: "error", code: "PROTOCOL_OUTDATED" });
      return;
    }

    // A blocking cost budget (#36) used up for this month — the agent's own or
    // the instance's. Checked for sends only: history and abort cost nothing.
    // Spend is recorded after a turn, so the turn that crossed the line has
    // finished; this is the next one.
    const budget = await getExhaustedBlockingBudget(agent.id);
    if (budget) {
      this.sendToClient(clientWs, {
        type: "error",
        code: "policy_budget_exhausted",
        message: budgetExhaustedMessage(agent.name, budget),
      });
      await this.auditPolicyRefusal(agent, "budget_exhausted", {
        budget: { id: budget.id, period: budget.period },
      });
      return;
    }

    const resolvedChat = this.resolveChatId(clientWs, message.chatId);
    if (!resolvedChat.ok) return;
    const sessionKey = this.computeSessionKey(message.agentId, resolvedChat.chatId);

    const messageId = crypto.randomUUID();

    try {
      await this.waitForConnection();

      // Extract text from structured content
      let text: string;

      if (Array.isArray(message.content)) {
        text = message.content
          .filter((part) => part.type === "text" && part.text)
          .map((part) => part.text!)
          .join(" ");
      } else {
        text = message.content;
      }

      // Materialize staged uploads via the two-phase upload flow.
      let chatAttachments: ChatAttachment[] = [];
      let workspaceRefs: ProcessedWorkspaceRef[] = [];
      if (message.attachmentIds && message.attachmentIds.length > 0) {
        // Validate at the WS trust boundary — clients are bounded to UUIDs and
        // at most 10 attachments per message by attachmentIdsSchema. A frame
        // that breaks either is rejected without touching the DB.
        const parsedIds = attachmentIdsSchema.safeParse(message.attachmentIds);
        if (!parsedIds.success) {
          this.sendToClient(clientWs, {
            type: "error",
            code: "attachment_invalid",
            message: parsedIds.error.issues[0]?.message ?? "Invalid attachmentIds",
          });
          return;
        }
        try {
          const result = await materializeAttachments({
            agentId: message.agentId,
            userId: this.userId,
            attachmentIds: parsedIds.data,
            messageId,
            agentName: agent.name,
            // A retry carries the original message's attachment ids (#1195).
            // Whether the first attempt already promoted them decides between
            // attaching and re-referencing, and only the pipeline can tell.
            isRetry: message.isRetry === true,
          });
          chatAttachments = result.chatAttachments;
          workspaceRefs = result.workspaceRefs;
        } catch (err) {
          if (err instanceof AttachmentNotFoundError) {
            this.sendToClient(clientWs, {
              type: "error",
              code: "attachment_not_found",
              message: err.message,
            });
          } else if (err instanceof AttachmentExpiredError) {
            this.sendToClient(clientWs, {
              type: "error",
              code: "attachment_expired",
              message: err.message,
            });
          } else if (err instanceof AttachmentAlreadyAttachedError) {
            this.sendToClient(clientWs, {
              type: "error",
              code: "attachment_already_attached",
              message: err.message,
            });
          } else if (err instanceof AttachmentFileMissingError) {
            // Distinct from the generic branch below on purpose: that one says
            // "Please try again", and nothing about a file that is not on disk
            // changes between attempts (#1195).
            this.sendToClient(clientWs, {
              type: "error",
              code: "attachment_file_missing",
              message: err.message,
            });
          } else {
            console.error("[client-router] attachment materialization failed:", err);
            this.sendToClient(clientWs, {
              type: "error",
              code: "attachment_invalid",
              message: "Could not process attachment. Please try again.",
            });
          }
          return;
        }
      }

      const chatOptions: Record<string, unknown> = {
        agentId: message.agentId,
        sessionKey,
        // OpenClaw hands this to plugins as `messageChannel`. Left out, it
        // reports none for these sessions, and the file tools then tell the
        // model that this is not the web chat (see isWebChatRun in
        // pinchy-files).
        channel: "webchat",
      };

      // Decide which model runs THIS turn. Normally the agent's own model, but an
      // image sent to a text-only agent model is routed to a vision-capable
      // fallback for this turn only — the agent's stored model is untouched and
      // the next text turn resolves straight back to it. We do this because
      // OpenClaw's `agent` RPC throws on image+text-only instead of offloading
      // (the offload path lives only on `chat.send`, which can't carry the
      // `extraSystemPrompt`/`provider`/`model` params Pinchy depends on). Routing
      // the turn keeps per-user context intact and avoids permanently swapping
      // the agent's model the way the old recovery dialog did.
      const turnModel = await resolveImageTurnModel({
        agentModel: agent.model,
        // PROXY, not ground truth: this is "has admin-configured tools", which is
        // narrower than "will make tool calls this turn". `computeAllowedTools()`
        // takes no agent argument — every agent, including one with an empty
        // `allowedTools`, is emitted the read-only built-ins (memory_search,
        // memory_get, session_status). So `false` here does NOT mean the turn is
        // tool-free; it means the turn only has built-ins.
        //
        // That is why the false branch may still route to a tools-blocked model
        // (gemini-3-flash-preview, minimax-m3) and is accepted for now: those
        // built-ins have flat, few-property schemas, which is exactly the shape
        // both models get right — the flat tool probe in
        // scripts/lib/ollama-cloud-tool-probe.mjs passes on minimax-m3. The
        // defects bite nested arrays (and, for minimax, positional args in
        // multi-property schemas). If a built-in ever gains a nested-array
        // argument, this proxy becomes wrong and the required capabilities have
        // to be derived from the tools actually registered for the agent.
        agentUsesTools: ((agent.allowedTools as string[] | null) ?? []).length > 0,
        attachmentMimeTypes: chatAttachments.map((a) => a.mimeType ?? ""),
        deps: {
          modelSupportsVision: isModelVisionCapable,
          listVisionCandidates,
          getGlobalImageModel: getConfiguredImageModel,
        },
      });

      if (turnModel.kind === "blocked") {
        // Image needs vision, the agent's model can't read images, and no
        // image-capable model is configured anywhere to fall back to. Surface a
        // clear, actionable error instead of letting OpenClaw reject the turn —
        // the fix is an admin configuring a vision model, not swapping this
        // agent's model.
        this.sendToClient(clientWs, {
          type: "error",
          code: "vision_unavailable",
          message:
            "This agent's model can't read images, and no image-capable model is configured to handle them. Ask an admin to configure one in Settings.",
        });
        return;
      }

      // Forward the resolved provider/model so OpenClaw's `agent` RPC resolves
      // capability checks (notably image-input support) against the right model.
      // Without this, server-methods falls back to the gateway-wide default model
      // — see #324 / openclaw-node 0.9.0. Split on the FIRST '/' only: provider is
      // before, model is the rest (model ids can themselves contain '/').
      const turnModelRef = turnModel.kind === "fallback" ? turnModel.model : agent.model;
      if (turnModelRef) {
        const slashIdx = turnModelRef.indexOf("/");
        if (slashIdx > 0 && slashIdx < turnModelRef.length - 1) {
          chatOptions.provider = turnModelRef.slice(0, slashIdx);
          chatOptions.model = turnModelRef.slice(slashIdx + 1);
        }
      }

      if (turnModel.kind === "fallback") {
        // Governance: a CISO needs to see that this turn's image went to a model
        // other than the agent's configured one. Non-request (WS) context, so
        // record-on-failure rather than rollback.
        const fallbackAudit = {
          actorType: "user" as const,
          actorId: this.userId,
          eventType: "chat.image_model_fallback" as const,
          resource: `agent:${message.agentId}`,
          detail: {
            agent: { id: agent.id, name: agent.name },
            chatId: auditChatId(sessionKey),
            agentModel: agent.model,
            fallbackModel: turnModel.model,
            reason: "text_only_model_received_image",
          },
          outcome: "success" as const,
        };
        try {
          await appendAuditLog(fallbackAudit);
        } catch (err) {
          recordAuditFailure(err, fallbackAudit);
        }
      }

      // Where this turn goes once if the provider refuses it
      // (chat-refusal-fallback.ts). Asked only after a refusal, against the
      // model the turn actually ran on — an image turn may already be on a
      // vision fallback. A saved model whose provider is gone, or that can no
      // longer run agents, is skipped: the user then sees the refusal, not an
      // unrelated model error.
      const turnNeedsVision = chatAttachments.some(
        (a) => requiredCapabilityForFile(a.mimeType ?? "") === "vision"
      );
      // OpenClaw delivers no tool_use chunk to Pinchy (it needs the
      // `tool-events` cap), so what the refused attempt ran comes from two
      // places, over the same window stream-pipe uses for `sideEffects`: the
      // start markers (written by the awaited before-tool hook, so present
      // before the next model call can refuse) and the audit trail (the end
      // hook's row, which can land late).
      const turnStartedAt = new Date(Date.now() - 2000);
      const resolveTurnRefusalFallback = async () => {
        if (!turnModelRef) return null;
        // Fail closed: a tool that is not read-only, or a trail that cannot be
        // read, means the user sees the refusal rather than a second run.
        const ranTools = [
          ...toolNamesStartedSince(agent.id, this.userId, turnStartedAt),
          ...(await agentToolNamesSince(agent.id, this.userId, turnStartedAt)),
        ];
        const replaySafe = getReplaySafePinchyToolNames();
        if (ranTools.some((name) => !replaySafe.has(name))) return null;
        const decision = resolveRefusalFallback({
          turnModel: turnModelRef,
          config: await loadRefusalFallbackConfig(),
          turnNeedsVision,
          modelSupportsVision: isModelVisionCapable,
        });
        if (decision.kind !== "use") return null;
        if (await validateAgentModel(`${decision.provider}/${decision.model}`)) return null;
        return decision;
      };

      if (chatAttachments.length > 0) {
        chatOptions.attachments = chatAttachments;
      }
      if (message.clientMessageId) {
        chatOptions.clientMessageId = message.clientMessageId;
      }

      // Build extraSystemPrompt from user name + context + greeting: what this
      // web turn knows that OpenClaw doesn't. The `## Memory` block is not
      // here: pinchy-files adds it to every turn of a memory agent, whichever
      // channel started it (pinchy-files/memory-prompt.ts).
      const extraPromptParts: string[] = [];
      const user = await db.query.users.findFirst({
        where: eq(users.id, this.userId),
      });
      if (user?.name) {
        extraPromptParts.push(`## Current user\nName: ${user.name}`);
      }
      if (!agent.isPersonal && user?.context) {
        extraPromptParts.push(`## About the current user\n${user.context}`);
      }
      if (!this.sessionCache.has(sessionKey) && agent.greetingMessage) {
        const personalizedGreeting = resolveUserPlaceholder(agent.greetingMessage, user?.name);
        extraPromptParts.push(
          `The user just opened this chat for the first time. You already greeted them with this message: "${personalizedGreeting}". Do not introduce yourself again. Continue the conversation naturally.`
        );
      }
      if (extraPromptParts.length > 0) {
        chatOptions.extraSystemPrompt = extraPromptParts.join("\n\n");
      }

      // Embed the attachment block in the *user message text*, not the system
      // prompt. OpenClaw persists the user message into its session JSONL but
      // rebuilds the system prompt on every turn, so a system-prompt-side hint
      // is invisible when the agent reads its own history. Embedding the file
      // ↔ turn mapping in the message itself keeps it visible per-turn AND
      // lets the history-load path round-trip the metadata into chip rendering
      // (see parseAttachmentBlock + handleHistory below).
      const attachmentBlock = buildAttachmentBlock(workspaceRefs);
      if (attachmentBlock) {
        text = text.length > 0 ? `${text}\n\n${attachmentBlock}` : attachmentBlock;
      }

      // Note: materializeAttachments already writes per-file file.upload.attached
      // audit events. No additional attachment audit call is needed here.

      if (message.isRetry) {
        // Validate retryReason at the trust boundary. The TypeScript union is
        // erased at runtime, so a malicious or buggy client could otherwise
        // write arbitrary strings into HMAC-signed audit rows.
        const reason: RetryReason = ALLOWED_RETRY_REASONS.has(message.retryReason ?? "")
          ? (message.retryReason as RetryReason)
          : "send_failure";
        // Best-effort audit: a transient DB failure must not fail the chat
        // retry the user explicitly asked for. recordAuditFailure() emits
        // the structured signal so the gap stays observable.
        const auditEntry = {
          actorType: "user" as const,
          actorId: this.userId,
          eventType: "chat.retry_triggered" as const,
          resource: `agent:${message.agentId}`,
          detail: {
            agent: { id: agent.id, name: agent.name },
            chatId: auditChatId(sessionKey),
            reason,
          },
          outcome: "success" as const,
        };
        try {
          await appendAuditLog(auditEntry);
        } catch (err) {
          recordAuditFailure(err, auditEntry);
        }
      }

      // Diagnostic for #310 / PR #442 Domain Lock investigation. Gated
      // behind PINCHY_E2E_CHAT_TRACE so it doesn't ship to production logs.
      // The integration test stack sets this env in docker-compose.integration.yml.
      if (process.env.PINCHY_E2E_CHAT_TRACE === "1") {
        console.log(
          `[trace:chat] dispatch agent=${agent.id} session=${sessionKey} ` +
            `text-len=${text.length} attachments=${chatAttachments.length}`
        );
      }

      // Wrap the raw `openclawClient.chat()` stream in a single-shot retry
      // for OpenClaw 2026.5.x's `config.get` vs agent-RPC dispatch race:
      // immediately after a `config.apply` that adds an agent, OC's
      // dispatch handler can still reject the same id with
      // `unknown agent id` while `config.get` already reports it as
      // present. The wrapper swallows the transient first-chunk error,
      // waits 500 ms, and restarts the chat once — transparently to the
      // rest of `pipeStream`. See `chat-dispatch-retry.ts` for the full
      // rationale (and PR #442 CI runs 26505503327 / 26511658136 for the
      // observed failure mode that motivated this).
      // Keep-alive for the resilient dispatch-race retry. Started ONLY when a
      // dispatch-race is actually observed (see onDispatchRaceObserved below) —
      // a known transient apply-lag, NOT a generic hang — so the deliberate
      // "no heartbeats before first chunk" contract (let the client stuck-timer
      // surface real OC hangs) is preserved for the hang case.
      let dispatchRaceKeepAlive: ReturnType<typeof setInterval> | null = null;
      // This turn's registry entry, filled in by `registerPending` below.
      // `stream` is lazy, so the retry reads it only after it is set. Held by
      // identity, not looked up by sessionKey: a newer turn on the same session
      // replaces the entry, and its stop must not end this one's retry (or the
      // reverse).
      const thisTurn: { run?: ActiveRun } = {};

      const stream = chatWithDispatchRaceRetry(text, chatOptions as ChatOptions, {
        configDeliveryPending: () => getPendingConfigPushCount() > 0 || fileOnlyFollowUpPending(),
        chat: (m, o) =>
          chatWithRefusalFallback(m, o, {
            chat: (m2, o2) => {
              // Before the dispatch goes out: should this turn be stopped while
              // OpenClaw prepares it, the follow-up must learn that OpenClaw turned
              // it away — an answer the stopped stream no longer reads.
              watchDispatchRejections(this.openclawClient);
              return this.openclawClient.chat(m2, o2);
            },
            resolveFallback: resolveTurnRefusalFallback,
            shouldStop: () => thisTurn.run?.abortedByUser === true,
            // Governance: the turn went to a model other than the agent's. A
            // CISO reads the switch here, and usage prices the second attempt
            // at the fallback model's rate (per-turn model, usage-per-turn.ts).
            // The swallowed refusal writes no `chat.agent_error`: this row is
            // its record. Non-request (WS) context: record-on-failure.
            onFallback: async ({ category, fallback }) => {
              const entry = {
                actorType: "user" as const,
                actorId: this.userId,
                eventType: "chat.refusal_fallback" as const,
                resource: `agent:${message.agentId}`,
                detail: {
                  agent: { id: agent.id, name: agent.name },
                  chatId: auditChatId(sessionKey),
                  fromModel: turnModelRef,
                  toModel: `${fallback.provider}/${fallback.model}`,
                  reason: "provider_refusal",
                  category,
                },
                outcome: "success" as const,
              };
              try {
                await appendAuditLog(entry);
              } catch (err) {
                recordAuditFailure(err, entry);
              }
              // …and the user reads it in the chat: the answer that follows
              // came from another model than the one this agent runs on. Sent
              // before the second attempt, so it precedes the answer's chunks.
              // Stopped during the audit write: the wrapper skips the second
              // attempt, so there is no answer to label. The row stays; it
              // records the decision, not an answer.
              if (thisTurn.run?.abortedByUser) return;
              this.broadcastForRun(sessionKey, clientWs, {
                type: "model_switch",
                messageId,
                fromModel: turnModelRef,
                toModel: entry.detail.toModel,
                reason: "provider_refusal",
              });
            },
          }),
        // Stopped (stop button or deactivation) while the dispatch race keeps
        // it pending: the session-only abort found nothing running, so the
        // retry must not dispatch it again.
        shouldStop: () => thisTurn.run?.abortedByUser === true,
        // …and the trail says the stop took effect: its abort, sent while
        // nothing was running, answered "stopped nothing".
        onStopped: async () => {
          if (thisTurn.run) await auditStoppedBeforeDispatch(thisTurn.run);
        },
        // Deterministic readiness gate: on a dispatch-race, poll OC's RUNTIME
        // `agents.list` (the same `getRuntimeConfig()` view the dispatch handler
        // checks, filtered by `dispatchableAgentIds` to the ids that handler
        // accepts) until this agent is present, instead of blind-sleeping a
        // backoff window. Reading the runtime list — not `config.get` (the FILE,
        // which leads the runtime) — is what makes this reliable. Bounded by the
        // remaining retry budget and never throws. A gate that never confirms
        // therefore spends that whole budget and the chat surfaces the race
        // error; a "ready" the next dispatch contradicts is trusted only once
        // (see chat-dispatch-retry.ts). Requires
        // openclaw-node >= 0.12.0; `hasMethod` guards older Gateways.
        awaitAgentReady: (budgetMs) =>
          waitForAgentInRuntime(
            message.agentId,
            {
              hasAgentsListRpc: () => this.openclawClient.hasMethod("agents.list"),
              listRuntimeAgentIds: async () =>
                dispatchableAgentIds(await this.openclawClient.agents.list()),
              onWaitObserved: ({ waitedMs, ready, polls }) => {
                if (process.env.PINCHY_E2E_CHAT_TRACE === "1") {
                  console.log(
                    `[trace:chat] readiness-gate agent=${message.agentId} ` +
                      `ready=${ready} waitedMs=${waitedMs} polls=${polls}`
                  );
                }
              },
            },
            { deadlineMs: budgetMs }
          ),
        onDispatchRaceObserved: async ({ providerError }) => {
          // The resilient retry (chat-dispatch-retry.ts) can stay silent for up
          // to ~150 s while OpenClaw applies the agent into its runtime. The
          // browser's stuck-timer (STUCK_TIMEOUT_MS, use-ws-runtime.ts) fires
          // after 60 s of silence and falsely times the run out — so once we
          // KNOW we're in a dispatch-race, re-emit `thinking` every 20 s to keep
          // the UI waiting through the OC restart. The first real chunk also
          // resets that timer, making this redundant-but-harmless once the
          // reply streams. Cleared in the finally below.
          if (!dispatchRaceKeepAlive) {
            dispatchRaceKeepAlive = setInterval(() => {
              this.sendToClient(clientWs, { type: "thinking", messageId });
            }, 20000);
          }
          // Audit the transient observation so we can measure how often
          // the dispatch race fires in production without relying on
          // anecdotal log-grep. Using `chat.agent_error` with the
          // existing `provider_config` class would muddy the per-class
          // dashboards built off issue #355; instead we route through
          // the umbrella event with a `retried: true` flag so a follow-up
          // dedicated event type (e.g. `chat.agent_dispatch_race`) can be
          // added later without rewriting historical rows.
          await this.streamPipe.writeAgentErrorAudit({
            agent,
            errorClass: classifyAgentError(providerError),
            providerError,
            retried: true,
          });
        },
      });

      // Tell the client immediately that the request is in flight so the UI
      // can render a thinking indicator. Without this, slow backends (e.g.
      // local Ollama with tool-use loops) leave the user staring at a blank
      // chat for tens of seconds.
      this.sendToClient(clientWs, {
        type: "thinking",
        messageId,
      });

      // B-1: register the run at DISPATCH time, before any chunk streams, so a
      // backend that accepts the request but never responds (a wedged or
      // rate-limited lane) is visible to the watchdog. The watchdog tears such
      // a run down after the first-chunk timeout with a RETRYABLE error instead
      // of leaving the user on an indefinitely blank thread. The provisional
      // runId (the per-turn messageId) is reconciled to the real runId by
      // `markFirstChunk` on the first chunk in pipeStream.
      //
      // Deactivation re-check. The check at the top of handleMessage is many
      // awaits ago (agent, licence, budget, connection, attachments, model,
      // user). DELETE /api/users/:id revokes and then snapshots the registered
      // runs to abort them in the same tick, so a deactivation that landed in
      // between found nothing to abort. Checking here, with NO await between
      // this check and registerPending, closes that window: either the revoke
      // happened first and we refuse, or the run is registered first and
      // abortRunsOfUser sees it. `stream` is a lazy generator — nothing has
      // reached OpenClaw yet.
      if (getUserSocketRegistry().isRevoked(this.userId)) {
        refuseDeactivatedSocket(clientWs);
        return;
      }
      thisTurn.run = this.activeRuns.registerPending({
        runId: messageId,
        sessionKey,
        agentId: agent.id,
        userId: this.userId,
        agentName: agent.name,
        currentMessageId: messageId,
        submittedAt: Date.now(),
        ws: clientWs,
      });

      try {
        await this.pipeStream(clientWs, stream, agent, sessionKey, messageId);
      } finally {
        if (dispatchRaceKeepAlive) clearInterval(dispatchRaceKeepAlive);
      }
    } catch (err) {
      this.sendToClient(clientWs, {
        type: "error",
        message: this.sanitizeError(err),
        messageId,
      });
    }
  }

  private async handleHistory(
    clientWs: WebSocket,
    agent: { id: string; greetingMessage: string },
    chatId?: string
  ): Promise<void> {
    const sessionKey = this.computeSessionKey(agent.id, chatId);

    // #310 Tier 2b: re-attach this ws to the appropriate listener set
    // BEFORE the history send so any chunks arriving during the await
    // below still reach the reconnecting browser. Detach from every
    // prior chat first — a single tab that switches agents must NOT
    // keep receiving the old chat's stream.
    this.activeRuns.removeListenerFromAll(clientWs);
    const activeRun = this.activeRuns.get(sessionKey);
    if (activeRun) {
      this.activeRuns.addListener(sessionKey, clientWs);
      // Re-attaching to the run is asking for its frames again (#1301).
      activeRun.handedOverTo?.delete(clientWs);
    }

    // Signal embedded in every history response variant so the client
    // can preserve `isRunning=true` and anchor incoming chunks to the
    // right message id after reconcile.
    //
    // It is snapshotted in the SAME synchronous block as `addListener` above —
    // no await may sit between them. From `addListener` on, every chunk reaches
    // this ws as a live delta, so `partialContent` must hold exactly the chunks
    // emitted before it. With an await in between (say, the `view()` below), a
    // chunk landing during the await is in both, and the resumed bubble repeats
    // a word: "one two two three…".
    //
    // B-1: only signal a run that has actually STARTED streaming
    // (firstChunkAt !== null). A dispatch-time pending run must NOT flip a
    // reconnecting UI into "responding" — there is nothing to anchor yet, and
    // the watchdog will either reconcile it (first chunk) or tear it down with
    // a retryable error. Either way the frame reaches this ws via the listener
    // set joined above; we just withhold the false "running" signal.
    const activeRunSignal =
      activeRun && activeRun.firstChunkAt !== null
        ? {
            runId: activeRun.runId,
            messageId: activeRun.currentMessageId,
            startedAt: activeRun.startedAt,
            // Tier 2b resume completeness (#470): the text emitted for the
            // in-flight message so far. The client seeds the anchored assistant
            // bubble with this, then appends every live delta it receives.
            partialContent: activeRun.currentContent,
          }
        : undefined;

    // Multi-device live-sync (Lane B): this socket now EXCLUSIVELY views this
    // session, so register it as a persistent session subscriber. Done here —
    // after the access gate in handleMessage that guards every path into
    // handleHistory — so a socket can only ever subscribe to a session its user
    // is allowed to see (the structural half of the no-cross-user-leak story).
    // A failed subscribe RPC degrades to "no live push"; history still serves
    // and the client re-pulls on its next lifecycle trigger. The `await` is
    // deliberate: by the time the history response is sent the upstream
    // subscription is open, so no `session.message` between history-load and
    // subscribe slips through unseen. Only the first join per session pays the
    // RPC — repeat view()s for the same key are churn-free (see `view()`).
    if (this.pokeBridge) {
      try {
        await this.pokeBridge.view(sessionKey, clientWs);
      } catch (err) {
        console.error("poke-bridge view failed:", err instanceof Error ? err.message : err);
      }
    }

    const fetchAndParseHistory = async () => {
      const result = (await this.openclawClient.sessions.history(sessionKey)) as {
        messages?: HistoryMessage[];
      };
      const rawMessages = result?.messages ?? [];

      // QUEUED_RETRY_PREFIX, CHAT_HISTORY_OVERSIZED_PLACEHOLDER, and
      // OVERSIZED_HISTORY_MESSAGE_TEXT are shared with the Telegram mirror and
      // the tests via @/lib/openclaw-history so an OpenClaw-side string change
      // can't diverge between production and fixtures. See that module's docs
      // for what each one is. The oversized placeholder is detected BEFORE the
      // timestamp-strip regex below, which would otherwise reduce it to ""
      // (there's no other `]` in the string) and let the content-or-files
      // filter silently drop the whole row — the vanishing-user-message bug
      // found in v0.8.0 staging.

      const mapped = rawMessages
        .filter((msg) => msg.role === "user" || msg.role === "assistant")
        .map((msg) => {
          let content: string;
          if (Array.isArray(msg.content)) {
            content = msg.content
              .filter(
                (
                  part: { type?: string; text?: string } | null | undefined
                ): part is { text: string } =>
                  part != null &&
                  part.type === "text" &&
                  typeof part.text === "string" &&
                  part.text.length > 0
              )
              .map((part) => part.text)
              .join(" ");
          } else {
            content = typeof msg.content === "string" ? msg.content : "";
          }

          // Strip protocol tags from assistant responses
          content = content.replace(/<\/?final>/g, "");

          // OpenClaw's `MEDIA:<path>` attachment lines (#1298) — the delivered
          // chip stands for the file. A reply that was nothing BUT a directive
          // is kept for now, empty: it is the turn its chip belongs to, and
          // dropping it would move the chip onto an earlier answer. OpenClaw may
          // already have replaced the line with a media part, which leaves no
          // text to strip.
          let mediaOnly = false;
          if (msg.role === "assistant") {
            const stripped = stripMediaDirectives(content);
            mediaOnly =
              stripped.trim() === "" && (stripped !== content || hasMediaPart(msg.content));
            content = stripped;
          }

          // Match the placeholder both bare and behind OpenClaw's optional
          // leading `[timestamp]` prefix (which it stamps on user messages —
          // see the timestamp-strip below). Without the second form, a
          // timestamped oversized turn would slip past this check and its
          // raw internal string would leak to the user, unflagged.
          const isOversizedPlaceholder =
            content === CHAT_HISTORY_OVERSIZED_PLACEHOLDER ||
            content.replace(/^\[.*?\]\s*/, "") === CHAT_HISTORY_OVERSIZED_PLACEHOLDER;

          // For user messages: strip OpenClaw's timestamp prefix AND extract
          // the per-message <pinchy:attachments> block (see buildAttachmentBlock
          // in attachment-pipeline.ts). The block lives in the message text in
          // OpenClaw's session JSONL — we round-trip its metadata into the
          // wire-level `files` field so the browser can render the chip
          // without ever seeing the markup.
          // `HistoryFileMeta`, not an inline pair: the upload id is stamped on
          // below (#1195) and an inline type would drop it from the frame's
          // static shape while it rode along at runtime.
          let files: HistoryFileMeta[] | undefined;
          if (isOversizedPlaceholder) {
            // The original content (and any attachment block it carried) is
            // gone for good — OpenClaw already discarded it server-side.
            // Surface a friendly, non-empty placeholder instead of dropping
            // the row, and flag it so the client's history-reconcile can
            // prefer a richer LOCAL copy of this same message when one
            // exists (use-ws-runtime.ts).
            content = OVERSIZED_HISTORY_MESSAGE_TEXT;
          } else if (msg.role === "user") {
            content = content.replace(/^\[.*?\]\s*/, "");
            const parsed = parseAttachmentBlock(content);
            content = parsed.cleanText;
            if (parsed.attachments.length > 0) {
              files = parsed.attachments.map((a) => ({
                filename: a.filename,
                mimeType: a.mimeType,
              }));
            }
          }

          return {
            role: msg.role as "user" | "assistant",
            content,
            files,
            oversized: isOversizedPlaceholder,
            mediaOnly,
            rawContent:
              typeof msg.content === "string"
                ? msg.content
                : Array.isArray(msg.content)
                  ? msg.content
                      .filter(
                        (part: { type: string; text?: string }) => part.type === "text" && part.text
                      )
                      .map((part: { text?: string }) => part.text!)
                      .join(" ")
                  : "",
            timestamp: msg.timestamp,
          };
        })
        // Keep messages that have either text content OR a non-empty `files`
        // chip list. Attachment-only user messages (PDF dropped without any
        // accompanying prose) round-trip to `content === ""` after the block
        // is stripped — dropping them here would silently delete the user's
        // own upload from history. The chip's `files` metadata is the carrier
        // of meaning in that case, so it must be enough on its own.
        .filter((msg) => msg.content || msg.mediaOnly || (msg.files && msg.files.length > 0))
        .filter((msg) => !(msg.role === "user" && msg.rawContent.startsWith(QUEUED_RETRY_PREFIX)))
        .map(({ role, content, files, timestamp, oversized, mediaOnly }) => ({
          role,
          content,
          files,
          timestamp,
          mediaOnly,
          ...(oversized ? { oversized: true as const } : {}),
        }));

      // Recover the upload id behind each user chip (#1195). The client keeps
      // `attachmentIds` in message state so a retry can re-send the files, and
      // that state dies on reload — while the retry affordance does not
      // (ChatErrorBanner re-surfaces the session's last agent error on mount).
      // Without this, a retry clicked after a reload sends the text alone,
      // which is the very symptom #1195 exists to fix.
      //
      // Runs BEFORE attachDeliveredFilesToHistory: that one adds chips to
      // ASSISTANT turns from the delivery grant table, and those have no upload
      // row to name.
      const attachmentFilenames = collectAttachmentFilenames(mapped);
      let uploadIdsByFilename = new Map<string, string>();
      if (attachmentFilenames.length > 0) {
        const uploadRows = await db
          .select({ id: uploadedFiles.id, filename: uploadedFiles.filename })
          .from(uploadedFiles)
          .where(
            and(
              eq(uploadedFiles.agentId, agent.id),
              eq(uploadedFiles.userId, this.userId),
              eq(uploadedFiles.status, "attached"),
              inArray(uploadedFiles.filename, attachmentFilenames)
            )
          );
        uploadIdsByFilename = indexUploadIdsByFilename(uploadRows);
      }
      const withUploadIds = attachUploadIdsToHistory(mapped, uploadIdsByFilename);

      // Re-attach agent-delivered files (#703). Delivered-file chips are not
      // recoverable from the transcript on reload (chat.history drops the
      // tool_result that carried the marker), so we read them from the durable
      // grant table and map each back onto the assistant turn it was delivered
      // during. Grants are session-scoped (`agent:{id}:direct:{userId}`), so
      // this only ever surfaces the caller's own deliveries.
      const grants = await db
        .select({
          filename: agentDeliveredFiles.filename,
          mimeType: agentDeliveredFiles.mimeType,
          createdAt: agentDeliveredFiles.createdAt,
        })
        .from(agentDeliveredFiles)
        .where(eq(agentDeliveredFiles.sessionKey, sessionKey));

      return (
        attachDeliveredFilesToHistory(
          withUploadIds,
          grants.map((g) => ({
            filename: g.filename,
            mimeType: g.mimeType,
            createdAt: g.createdAt.getTime(),
          }))
        )
          // A directive-only reply that got no chip (the grant is gone) has
          // nothing left to show.
          .filter((msg) => !msg.mediaOnly || (msg.files && msg.files.length > 0))
          .map(({ role, content, files, timestamp, oversized }) => ({
            role,
            content,
            files,
            timestamp,
            ...(oversized ? { oversized } : {}),
          }))
      );
    };

    const sendGreeting = async () => {
      const greeting = await this.getPersonalizedGreeting(agent.greetingMessage);
      this.sendToClient(clientWs, {
        type: "history",
        messages: [{ role: "assistant", content: greeting }],
      });
    };

    // Tracks whether this session is known to exist (from cache or live check).
    // When true and history is temporarily unavailable (e.g. during an OpenClaw
    // restart), we send an empty history instead of a greeting so the client
    // preserves its existing messages rather than replacing them with a greeting.
    let sessionKnown = false;

    // Authoritative reconnect verdict (chat-liveness-observer Task 2A, Part 2).
    // When there is a STARTED in-flight run for this session, the gateway's
    // `agentWait` oracle is the source of truth for whether the run is still
    // alive, has completed, or has failed — replacing the old client-side
    // silence guess. The runId comes from `activeRunSignal` (a started run,
    // decided at the same moment as the snapshot) and the verdict goes out in
    // the `finally` below so it always follows the history frame the client
    // is about to reconcile against. A pending run has no meaningful runId yet,
    // so it is intentionally excluded.
    const livenessRunId = activeRunSignal?.runId;

    try {
      await this.waitForConnection();

      // Always fetch history directly from OpenClaw — the session cache
      // can miss sessions (e.g. after agent switching or timing gaps)
      let messages = await fetchAndParseHistory();

      if (messages.length === 0) {
        // Determine whether to retry. The cache may be empty after a Pinchy restart
        // (seedSessionCache races with this request), so fall back to a live check
        // via listAgentSessions() when the cache is cold.
        sessionKnown = this.sessionCache.has(sessionKey);

        if (!sessionKnown) {
          try {
            this.sessionCache.refresh(await listAgentSessions(this.openclawClient, agent.id));
            sessionKnown = this.sessionCache.has(sessionKey);
          } catch {
            // sessions.list() failed — proceed without retry
          }
        }

        // If session is confirmed (via cache or live check), retry once after a
        // brief delay in case OpenClaw just restarted and hasn't re-indexed yet.
        if (sessionKnown) {
          await new Promise((r) => setTimeout(r, 2000));
          messages = await fetchAndParseHistory();
        }
      }

      if (messages.length > 0) {
        this.sessionCache.add(sessionKey);
        this.sendToClient(clientWs, {
          type: "history",
          messages,
          ...(activeRunSignal ? { activeRun: activeRunSignal } : {}),
        });
      } else if (sessionKnown) {
        // Session exists but history is temporarily unavailable (e.g. during an
        // OpenClaw restart). Signal the client so it can retry rather than
        // showing a blank chat or replacing existing messages with a greeting.
        this.sendToClient(clientWs, {
          type: "history",
          messages: [],
          sessionKnown: true,
          ...(activeRunSignal ? { activeRun: activeRunSignal } : {}),
        });
      } else if (activeRunSignal) {
        // A started run is authoritative proof the session exists even though
        // OpenClaw hasn't yet indexed it into history/sessions.list — the
        // first-message-on-a-fresh-chat reload window. Carry the activeRun
        // anchor so the reconnecting client seeds the in-flight assistant bubble
        // (and the trailing liveness verdict has a message to anchor to) instead
        // of replacing the live run with a bare greeting.
        this.sendToClient(clientWs, {
          type: "history",
          messages: [],
          sessionKnown: true,
          activeRun: activeRunSignal,
        });
      } else {
        // No session known — show greeting for new conversations
        await sendGreeting();
      }
    } catch {
      // If session was previously known, the error is likely a restart race —
      // retry once, then send empty history (not greeting) so the client keeps
      // its existing messages.
      if (this.sessionCache.has(sessionKey)) {
        let retryMessages: Awaited<ReturnType<typeof fetchAndParseHistory>> = [];
        try {
          await new Promise((r) => setTimeout(r, 2000));
          retryMessages = await fetchAndParseHistory();
        } catch {
          // Retry also failed — session known but history unavailable
        }
        if (retryMessages.length > 0) {
          this.sendToClient(clientWs, {
            type: "history",
            messages: retryMessages,
            ...(activeRunSignal ? { activeRun: activeRunSignal } : {}),
          });
        } else {
          // History unavailable for known session — don't send greeting.
          // Signal the client so it can retry rather than showing a blank chat.
          this.sendToClient(clientWs, {
            type: "history",
            messages: [],
            sessionKnown: true,
            ...(activeRunSignal ? { activeRun: activeRunSignal } : {}),
          });
        }
        return;
      }
      if (!this.openclawClient.isConnected) {
        this.sendToClient(clientWs, { type: "history", messages: [] });
        return;
      }
      await sendGreeting();
    } finally {
      // Emit the authoritative reconnect liveness verdict AFTER the history has
      // been sent (whatever branch produced it, including the early `return`s in
      // the catch above). The history is what `completed` refers to ("the reply
      // is/should be in the history just sent"), so the verdict must come last.
      if (livenessRunId !== undefined) {
        await this.emitReconnectLivenessVerdict(clientWs, sessionKey, livenessRunId);
      }
    }
  }

  /**
   * Ask the gateway's authoritative run-liveness oracle (`agentWait`) whether
   * the in-flight run for a reconnecting session is still alive, completed, or
   * failed, and emit a single `liveness` frame with the verdict. This is the
   * core of "only fail when we are sure": Pinchy never guesses failure from
   * silence anymore.
   *
   * Mapping:
   *   - ended (status "ok" with `endedAt`, OR no `livenessState` and ended) and
   *     NOT abandoned → `completed` (the reply is/should be in the history we
   *     just sent).
   *   - still alive (`status` pending/timeout with `livenessState` working /
   *     paused / blocked) → `responding` (keep the UI on "responding"; NEVER
   *     fail a run that is still going).
   *   - `livenessState: "abandoned"`, or `status: "error"` → `failed` with a
   *     readable reason — never `stopReason`, which is a code.
   *   - a stop (the user's, or a cancellation `stopReason`) → `completed`:
   *     OpenClaw reports a stopped run as `status: "error"` too.
   *   - the session moved on to another run (or the run's pipe finished)
   *     while `agentWait` was in flight → no verdict at all (#1301).
   *
   * Infra hiccups (a thrown `agentWait`) are deliberately NOT turned into a
   * `failed` verdict — we log and skip, letting the existing flow continue.
   */
  private async emitReconnectLivenessVerdict(
    clientWs: WebSocket,
    sessionKey: string,
    runId: string
  ): Promise<void> {
    let result: AgentWaitResult;
    try {
      result = await this.openclawClient.agentWait(runId, {
        timeoutMs: RECONNECT_LIVENESS_TIMEOUT_MS,
      });
    } catch (err) {
      // A gateway hiccup must never manufacture a failure. Log and skip the
      // verdict; the history flow already completed.
      console.warn(
        `[client-router] agentWait failed for run ${runId} on reconnect; skipping liveness verdict:`,
        err instanceof Error ? err.message : err
      );
      return;
    }

    // The verdict is about `runId`, and `broadcastForRun` reaches whichever run
    // holds the session NOW. The `agentWait` above (and the history fetch
    // before it) gave the session time to move on: the user stopped this run
    // and sent the next message, so the listeners are that newer turn's. A
    // verdict about the stopped run would end the turn that is still running
    // (#1301). And once the run's pipe has finished, its own terminal frames
    // already reached this socket, which joined the run's listeners at the
    // start of `handleHistory`.
    const current = this.activeRuns.get(sessionKey);
    if (!current || current.runId !== runId) return;

    const abandoned = result.livenessState === "abandoned";
    const ended = result.status === "ok" || result.endedAt !== undefined;
    // OpenClaw answers a stopped run like a failed one — `status: "error"` —
    // and only `stopReason` says it was a stop: `rpc` for `chat.abort` and
    // `stop` for a stop command (OpenClaw's `isCancellationStopReason`),
    // `aborted` for any other abort of the run's signal (`isAbortedAgentStopReason`
    // — not only the user's; none of them is a failure to show).
    // A run the user stopped ended the way they asked; the stop click already
    // showed it as a clean end of turn.
    const stopped = current.abortedByUser || STOP_REASONS.has(result.stopReason ?? "");

    if (!stopped && (result.status === "error" || abandoned)) {
      this.broadcastVerdict(current, sessionKey, clientWs, {
        type: "liveness",
        state: "failed",
        // Never `stopReason`: it is a machine code ("rpc", "timeout"), not
        // something to show a user.
        reason: RUN_ENDED_WITHOUT_RESPONSE,
      });
      return;
    }

    if (ended) {
      this.broadcastVerdict(current, sessionKey, clientWs, {
        type: "liveness",
        state: "completed",
      });
      return;
    }

    // Still alive (pending/timeout with a non-terminal livenessState, or no
    // terminal signal at all). Keep the UI on "responding" — never fail a run
    // that is still going.
    this.broadcastVerdict(current, sessionKey, clientWs, {
      type: "liveness",
      state: "responding",
    });
  }

  /**
   * `broadcastForRun`, minus the sockets that already sent the next message
   * (`handedOverTo`): the verdict is about this run, and those tabs are on a
   * turn that has not reached the registry yet (#1301). Everyone else still
   * watching the run — a second device — hears it.
   */
  private broadcastVerdict(
    run: ActiveRun,
    sessionKey: string,
    clientWs: WebSocket,
    data: Record<string, unknown>
  ): void {
    const skip = run.handedOverTo;
    if (!skip?.size) {
      this.broadcastForRun(sessionKey, clientWs, data);
      return;
    }
    const payload = JSON.stringify(data);
    for (const ws of new Set([...run.listeners, clientWs])) {
      if (!skip.has(ws) && ws.readyState === WS_OPEN) ws.send(payload);
    }
  }

  // Delegates to StreamPipe (pinchy#1073 step 1 of the ClientRouter
  // breakup). See stream-pipe.ts for the full streaming loop — heartbeat,
  // chunk routing (text/error/done/userMessagePersisted), the terminal
  // "complete" frame, artifact delivery, durable error persistence, and the
  // `chat.agent_error` umbrella audit. `streamPipe` is constructed once per
  // ClientRouter (see the constructor) sharing the SAME activeRuns,
  // disconnectSignal, sessionCache, userId, userRole, and openclawClient this
  // router holds, and the SAME broadcastForRun below — no new state, no
  // behavior change, just an explicit seam.
  private async pipeStream(
    clientWs: WebSocket,
    stream: AsyncIterable<ChatChunk>,
    agent: AgentForErrorHint,
    sessionKey: string,
    initialMessageId: string
  ): Promise<void> {
    return this.streamPipe.pipe(clientWs, stream, agent, sessionKey, initialMessageId);
  }

  private waitForConnection(): Promise<void> {
    if (this.openclawClient.isConnected) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.openclawClient.removeListener("connected", onConnected);
        reject(
          new Error("Agent runtime is not available right now. Please try again in a moment.")
        );
      }, CONNECTION_TIMEOUT_MS);

      const onConnected = () => {
        clearTimeout(timeout);
        resolve();
      };
      this.openclawClient.once("connected", onConnected);
    });
  }

  private async getPersonalizedGreeting(rawGreeting: string): Promise<string> {
    if (!rawGreeting.includes("{user}")) return rawGreeting;
    const user = await db.query.users.findFirst({ where: eq(users.id, this.userId) });
    return resolveUserPlaceholder(rawGreeting, user?.name);
  }

  private sanitizeError(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    // Pass through user-facing messages from waitForConnection
    if (message.includes("not available")) {
      return message;
    }
    console.error("ClientRouter error:", message);
    if (err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    return GENERIC_RUN_FAILURE_MESSAGE;
  }

  private sendToClient(ws: WebSocket, data: Record<string, unknown>): void {
    if (ws.readyState === WS_OPEN) {
      ws.send(JSON.stringify(data));
    }
  }

  /**
   * Tier 2b broadcast: send a frame to every ws currently listening on the
   * given run. If no run is registered for `sessionKey` (e.g. pre-first-
   * chunk frames like the initial "thinking" or a complete frame after the
   * run was already cleaned up in the finally block), fall back to the
   * originating ws — that preserves backward compatibility with the
   * pre-Tier-2b single-ws flow without leaving any path silently dropped.
   *
   * Each listener is independently readyState-gated so a half-closed
   * socket can't poison the broadcast for the others.
   */
  private broadcastForRun(
    sessionKey: string,
    fallbackWs: WebSocket,
    data: Record<string, unknown>
  ): void {
    const run = this.activeRuns.get(sessionKey);
    if (!run || run.listeners.size === 0) {
      this.sendToClient(fallbackWs, data);
      return;
    }
    const payload = JSON.stringify(data);
    for (const ws of run.listeners) {
      if (ws.readyState === WS_OPEN) ws.send(payload);
    }
  }
}

/**
 * Vision-capable models from the catalog, used as fallback candidates for an
 * image turn on a text-only agent. Sorted best-first by
 * `compareVisionFallbackPreference` so the resolver layers same-provider
 * preference on a QUALITY order — the same order `resolveDefaultImageModel`
 * uses — rather than Postgres' natural row order: the query has no `ORDER BY`
 * and `models.id` is a random UUID, so without this sort which usable model an
 * image turn lands on would be non-deterministic.
 */
async function listVisionCandidates(): Promise<VisionCandidate[]> {
  const rows = await db.select().from(models).where(eq(models.vision, true));
  return rows.sort(compareVisionFallbackPreference).map((m) => ({
    id: `${m.provider}/${m.modelId}`,
    provider: m.provider,
    tools: m.tools ?? false,
  }));
}

/**
 * The system-wide image model Pinchy already pinned into
 * `agents.defaults.imageModel` (resolveDefaultImageModel, at config-gen time) —
 * used as the cross-provider fallback when the agent's own provider has no
 * vision model. Returns null when the config can't be read; the same-provider
 * candidate path still applies.
 */
function getConfiguredImageModel(): string | null {
  try {
    const cfg = readExistingConfig();
    const agentsCfg = cfg.agents as
      { defaults?: { imageModel?: { primary?: unknown } } } | undefined;
    const primary = agentsCfg?.defaults?.imageModel?.primary;
    return typeof primary === "string" && primary.length > 0 ? primary : null;
  } catch {
    return null;
  }
}
