"use client";

import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { toast } from "sonner";
import { useRestart } from "@/components/restart-provider";
import { uuid } from "@/lib/uuid";
import { dedupeById } from "@/lib/dedupe-by-id";
import {
  replaceTrailingPlaceholder,
  stripTrailingPlaceholder,
} from "@/hooks/in-flight-placeholder";
import { DELAY_HINT_MS } from "@/lib/chat-liveness";
import {
  ACCOUNT_DEACTIVATED_CLOSE_CODE,
  SESSION_CHECK_AFTER_FAILED_RECONNECTS,
  leaveDeactivatedAccount,
  sessionIsGone,
} from "@/lib/account-deactivated";
import { mergeOrAppendChunk } from "@/hooks/merge-chunk";
import { attachDeliveredFile } from "@/hooks/attach-delivered-file";
import { markAnsweredBy, type AnsweredBy } from "@/hooks/mark-answered-by";
import {
  ensureTrailingAssistant,
  resumeInflightReplyInLocal,
} from "@/hooks/ensure-trailing-assistant";
import { uploadAttachment } from "@/lib/upload-attachment";
import { oversizeAttachmentError } from "@/lib/attachment-size-check";
import { useDraftId } from "@/hooks/use-draft-id";
import {
  useExternalStoreRuntime,
  type ThreadMessageLike,
  type AppendMessage,
  type AssistantRuntime,
} from "@assistant-ui/react";
import type { ChatError } from "@/components/assistant-ui/chat-error-message";
import { modelUnavailableErrorSchema } from "@/lib/schemas/chat-frames";
import { reduceMessages, type Action } from "./message-status-reducer";
import type { MessageStatus } from "./message-status-reducer";
import {
  livenessReducer,
  INITIAL_LIVENESS,
  type LivenessState,
  type LivenessEvent,
} from "./liveness-state";
import { CLIENT_IMAGE_COMPRESSION_TARGET_BYTES } from "@/lib/limits";
import { MAX_ATTACHMENTS_PER_MESSAGE } from "@/lib/schemas/uploads";
import { compressImageForChat } from "@/lib/image-compression";
import { parseSlashCommand, type SlashCommand } from "@/lib/slash-commands";
import { attachmentAdapter } from "@/lib/attachment-adapters";

/** Lightweight metadata for binary file attachments shown next to user messages. */
export interface WsFileMeta {
  filename: string;
  mimeType: string;
  /**
   * Server-side upload id, present only on user turns rebuilt from history
   * (#1195) — the server recovers it from `uploaded_files` so a retry after a
   * reload can still name the files. Display code ignores it; the hook lifts it
   * into the message's `attachmentIds`.
   */
  uploadId?: string;
}

/** Tracks a file dropped in the composer while it uploads to the server. */
export interface PendingUpload {
  localId: string; // crypto.randomUUID() — client-side stable key
  file: File;
  objectUrl: string; // URL.createObjectURL — local preview, revoked on remove/send
  state: "uploading" | "ready" | "failed";
  uploadId?: string; // server-assigned, set when state = "ready"
  /**
   * Name the file was actually stored under, set when state = "ready" (#1199).
   *
   * NOT `file.name`: the route renames a file the browser did not name, so a
   * pasted screenshot lands in `uploads/` as `upload-<stamp>.png` while
   * `file.name` still says `image.png`. The chip builds
   * `/api/agents/<id>/uploads/<filename>` from the name in the message, so
   * sending the local one probes a path that does not exist — five HEAD
   * retries, then a chip with no preview and the wrong label, until a history
   * frame swaps the name under the user.
   */
  storedFilename?: string;
  progress: number; // 0-100
  error?: string; // set when state = "failed"
}

export interface WsMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  /**
   * Non-image attachments shown as chips next to the user message. Only the
   * filename + mimeType are kept here — the actual bytes already live in the
   * agent's workspace and don't need to be replayed in client memory.
   */
  files?: WsFileMeta[];
  /**
   * Server-side upload ids for this message's attachments, kept so a retry can
   * re-send them (#1195). `files` above is display metadata and cannot stand in
   * — without the ids, a retry delivered the text with the attachments silently
   * dropped, and the agent answered about files it had never been given.
   *
   * Set both on user messages this client sent and on user turns rebuilt from
   * history, where the server recovers the ids from `uploaded_files` — the
   * retry affordance outlives a reload (ChatErrorBanner), so the ids have to
   * as well.
   */
  attachmentIds?: string[];
  timestamp?: string;
  error?: ChatError;
  /** Delivery status — only set for user messages managed by the reducer */
  status?: MessageStatus;
  /** When true, the UI shows a Retry button to re-trigger the agent */
  retryable?: boolean;
  /** Which retry action to invoke — only set when retryable is true */
  retryReason?: "orphan" | "partial_stream_failure" | "send_failure";
  /**
   * Server-flagged: OpenClaw's `chat.history` RPC replaced this message with
   * its oversized-message placeholder (its 128 KB single-message cap — an
   * inline image routinely trips this) because the original content exceeded
   * OpenClaw's internal size cap. See client-router.ts's fetchAndParseHistory
   * and `preserveRicherLocalOverOversizedHistory` below.
   */
  oversized?: boolean;
  /**
   * Set when the agent's model refused this turn and the admin's refusal
   * fallback model wrote the answer instead (`model_switch` frame). The chat
   * shows it on the answer, so nobody takes it for the agent's usual model.
   */
  answeredBy?: AnsweredBy;
}

/**
 * Cap on the Tier 2b pre-history frame buffer. The buffer holds chunks
 * that arrive on a fresh ws between `addListener` (server-side) and the
 * history response. Typical drain time is ~100ms; entries beyond the cap
 * indicate a broken server response and we log + drop the oldest rather
 * than risk OOM-ing the tab.
 */
const FRAME_BUFFER_MAX = 1000;

function convertMessage(msg: WsMessage): ThreadMessageLike {
  const parts: Array<
    | { type: "text"; text: string }
    | { type: "file"; data: string; mimeType: string; filename: string }
  > = [{ type: "text", text: msg.content }];

  if (msg.files) {
    for (const file of msg.files) {
      // `data` is required by the assistant-ui FileMessagePart shape but the
      // FilePart renderer only reads `mimeType` + `filename`. Pass an empty
      // string — the actual bytes live in the agent's workspace, not in
      // client memory.
      parts.push({ type: "file", data: "", mimeType: file.mimeType, filename: file.filename });
    }
  }

  const custom: Record<string, unknown> = {};
  if (msg.timestamp) custom.timestamp = msg.timestamp;
  if (msg.error) custom.error = msg.error;
  if (msg.status) custom.status = msg.status;
  if (msg.retryable) custom.retryable = msg.retryable;
  if (msg.retryReason) custom.retryReason = msg.retryReason;
  if (msg.answeredBy) custom.answeredBy = msg.answeredBy;

  return {
    role: msg.role,
    content: parts,
    id: msg.id,
    metadata: Object.keys(custom).length > 0 ? { custom } : undefined,
  };
}

const MAX_BUNDLED_MESSAGES = 200;

/**
 * Reconnect backoff (#1422). There is no attempt budget: while the tab is
 * visible the chat keeps dialing for as long as it takes, because the only
 * thing an exhausted budget ever bought a user was a dead end that a reload
 * fixed. Delay doubles from 1 s up to the cap; jitter only ever shortens it, so
 * the nominal delay is always enough to see the next attempt.
 */
const RECONNECT_BASE_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 15_000;
const RECONNECT_MIN_JITTER = 0.8;

function reconnectDelay(attempt: number): number {
  const nominal = Math.min(RECONNECT_BASE_DELAY_MS * Math.pow(2, attempt), RECONNECT_MAX_DELAY_MS);
  return Math.round(nominal * (RECONNECT_MIN_JITTER + (1 - RECONNECT_MIN_JITTER) * Math.random()));
}

/**
 * A handshake that has not finished by now is not going to (a proxy holding
 * the upgrade, a slow session lookup, a route that died with the old network).
 * The browser's own timeout is minutes away, if it exists at all.
 */
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * How often the safety net looks for "visible, online, not connected, nothing
 * scheduled" (#1422 cases 5 and 6). Recovery must not depend on any single
 * platform event having fired; this is what runs when none of them did.
 */
const WATCHDOG_INTERVAL_MS = 5_000;

/**
 * Application heartbeat (#1422 case 8). A browser cannot send a protocol ping
 * and cannot see one, so a half-open socket reports OPEN while everything sent
 * goes nowhere. We send `{ "type": "ping" }`; a server that supports it answers
 * `{ "type": "pong" }`. The deadline is only enforced on a connection that has
 * already ponged once, so a server without the heartbeat is never cut.
 */
const HEARTBEAT_INTERVAL_MS = 25_000;
const PONG_DEADLINE_MS = 10_000;

/** Application close code for a handshake the server accepted and then refused. */
const REJECTED_CLOSE_CODE = 4429;

export type ConnectionRejection = "too_many_connections" | "rate_limited";

/**
 * The reason sits in the close frame so the browser can read it (a raw HTTP 429
 * on the upgrade surfaces only as 1006). Anything unreadable means the account
 * limit, the common cause.
 */
function parseRejection(reason: string | undefined): ConnectionRejection {
  return reason === "rate_limited" ? "rate_limited" : "too_many_connections";
}

/** What a server without the heartbeat answers a frame it does not know with. */
const UNKNOWN_FRAME_ERROR_MESSAGE = "OpenClaw not configured";

/**
 * Deadline for the server's answer to a `history` request (#956).
 *
 * The server answers on every branch of `ClientRouter.handleHistory` — with
 * messages, with the authoritative `sessionKnown: true` empty signal, or with a
 * greeting — so silence past this point means the request or the response was
 * lost in transit, not that the server declined. Sized off that handler's own
 * worst case: `waitForConnection` gives up after 10s, the catch path then sleeps
 * 2s and refetches. 20s leaves room for that plus the RPC round trips, so a slow
 * server is never mistaken for a dead socket.
 */
const HISTORY_TIMEOUT_MS = 20_000;

/**
 * How many times an expired deadline may drop the socket and reconnect by
 * itself. One is usually enough — the reported failure is a socket the OS tore
 * down without a `close` event, which a fresh connection cures. The cap keeps a
 * server that genuinely never answers from turning into an endless reconnect
 * loop; past it the user's Retry is the way forward.
 */
const MAX_HISTORY_SELF_HEALS = 2;

/**
 * How long a tab may stay hidden before the WebSocket is deliberately closed
 * (#895). Shorter background gaps (a quick tab switch) keep the connection
 * open so the tab doesn't pay a full reconnect+history-reload round trip for
 * every brief glance away; longer gaps free the server-side connection since
 * nobody is looking.
 */
const HIDDEN_CLOSE_GRACE_MS = 5 * 60 * 1000;

function capMessages<T>(messages: T[]): T[] {
  if (messages.length <= MAX_BUNDLED_MESSAGES) return messages;
  return messages.slice(messages.length - MAX_BUNDLED_MESSAGES);
}

/**
 * Sanitize a server-provided identifier before embedding it in a log
 * message. Defends against log injection (CodeQL js/log-injection): if a
 * malicious Pinchy server (or a buggy one round-tripping unsanitized user
 * input) put control characters or newlines into a `runId`, the raw
 * value flowing into `console.warn` could fake new log lines or break
 * structured-log parsers.
 *
 * Allowed alphabet matches what OpenClaw actually emits for runIds
 * (UUID-like alphanumeric + dashes + underscores). Anything else
 * collapses to `<invalid>` so the warning still tells operators "something
 * unexpected" without leaking the unsafe value verbatim.
 */
export function safeLogId(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/.test(value) ? value : "<invalid>";
}

/**
 * Decide whether the local message list should be wholly replaced with the
 * server's history frame after a disconnect+reconnect cycle.
 *
 * The flag `shouldRecoverFromHistory` is set when the WS closed or a page-
 * lifecycle event suspended us — i.e. we may have missed frames while the
 * client wasn't listening. Server history is the canonical record in that
 * case, so we adopt it.
 *
 * Conditions:
 *   - Recovery flag is set (otherwise this is an ordinary initial load —
 *     the status reducer handles in-flight reconciliation).
 *   - History is non-empty (an empty frame can mean "upstream OpenClaw is
 *     unreachable", which is never canonical when we already have content).
 *   - The last non-error local message either is an assistant turn
 *     (mid-stream disconnect — server is canonical), OR is a user turn the
 *     server has (acked, or itself loaded from history) AND server history is
 *     strictly longer than what we have locally.
 *
 * The second clause is the fix for issue #310: when the WS drops between
 * `ack` and the first chunk, the local list ends with an acked user
 * message. OpenClaw still completes the turn and persists the reply, so
 * server history has [..., user, assistant] while local has [..., user].
 * Without this clause the reconcile gate fires `false`, the synthetic
 * "The agent didn't respond." orphan bubble surfaces, and retries pile up
 * duplicate user turns.
 *
 * Why the status guard: a "sending" user message is one we queued during the
 * disconnect (see `pendingMessagesRef` handling), and a "failed" one carries a
 * retry affordance. The server has neither, so a longer history must be from a
 * previous turn — replacing would silently drop the message.
 *
 * A user message without a `status` came from a history frame, so the server
 * has it. A list ends on one whenever the last turn failed: OpenClaw records
 * the failure as a `custom` entry, which the server filters out.
 */
export function shouldReplaceLocalWithServerHistory(
  prevMessages: WsMessage[],
  historyMessages: WsMessage[],
  shouldRecoverFromHistory: boolean
): boolean {
  if (!shouldRecoverFromHistory) return false;
  if (historyMessages.length === 0) return false;

  // The in-flight placeholder is a client-only artifact (appended at send time
  // so the list always ends in an assistant while running — the tab-refocus
  // crash fix). The server never knows it; the gate must behave exactly as if
  // it weren't there, or the trailing-assistant rule below would bypass the
  // #310 strictly-longer guard.
  const prev = stripTrailingPlaceholder(prevMessages);

  const lastNonError = [...prev].reverse().find((m) => !m.error);
  if (!lastNonError) return true;

  if (lastNonError.role === "assistant") return true;

  // lastNonError.role === "user"
  // Adopt the server history only when it holds MORE real turns than we do —
  // i.e. our acked user turn's reply has landed there. The bare strictly-longer
  // check (#310) is defeated by the client-only leading GREETING (an assistant
  // message at index 0 that the server omits once the session has real turns):
  // it pads prev.length by one, so an equal-length server history [user,
  // assistant] fails `> prev.length` even though the completed reply landed and
  // the agent looks silent.
  //
  // Discount that greeting instead of widening the gate to "server ends in an
  // assistant". A persisted OpenClaw history ALWAYS begins with a user turn
  // (system turns are filtered out server-side in client-router's
  // fetchAndParseHistory, and users open every conversation), so a leading
  // assistant in the LOCAL list can only be the client-only greeting — subtract
  // it from the comparison. This surfaces the landed reply for the greeting case
  // WITHOUT adopting a SHORTER server history: a "server ends in assistant" rule
  // would also fire on the pending-follow-up reload window, where the server
  // returns the PREVIOUS turn's [user, assistant] (ending in an assistant) with
  // NO activeRun signal — client-router withholds it until the first chunk
  // (`firstChunkAt !== null`) — and that shorter frame would route through the
  // UN-guarded staged reconcile and silently drop the just-sent follow-up.
  // Mirrors the tail-anchored greeting handling in
  // preserveRicherLocalOverOversizedHistory. The status guard below still
  // protects a queued ("sending") message from being wiped.
  const leadingGreetingOffset = prev[0]?.role === "assistant" ? 1 : 0;
  const serverHasIt = lastNonError.status === "sent" || lastNonError.status === undefined;
  return serverHasIt && historyMessages.length > prev.length - leadingGreetingOffset;
}

/**
 * Positional merge applied to every history frame BEFORE it's used for the
 * shrink-length comparisons and (potential) destructive replace below.
 *
 * OpenClaw's `chat.history` RPC caps single-message size (128 KB — an inline
 * image routinely trips this) and replaces an oversized message with a
 * placeholder; client-router.ts's fetchAndParseHistory translates that into a
 * friendly, non-empty message flagged `oversized: true`. Without this merge, a
 * tab refocus after such a turn would replace the rich local bubble (the
 * user's own text + file chip, already rendered in THIS tab) with that
 * degraded placeholder — the vanishing/degraded-message bug found in v0.8.0
 * staging.
 *
 * Alignment is TAIL-anchored (`offset = prev.length - history.length`), not
 * head-anchored: the local list carries client-only messages the server never
 * persists — most commonly the agent GREETING (an assistant message at index 0)
 * — which make it longer than the server history and would shift a head-indexed
 * pairing by one, pairing the oversized user turn with the greeting (role
 * mismatch → the rich message silently lost). The persisted turns line up at
 * the TAIL, so anchoring there pairs them correctly regardless of a leading
 * greeting. When the server history is instead LONGER than the local list, the
 * offset goes negative and the leading server messages simply keep their
 * placeholder (nothing local to prefer).
 *
 * Only ever substitutes at a position the SERVER explicitly flagged
 * `oversized`, and only with a like-for-like local message that has real
 * content and is NOT a synthetic error bubble — so a genuine shrink (real
 * deletion/compaction, never flagged `oversized`) is untouched, and a
 * disconnect-error bubble can never masquerade as the user's lost message.
 */
export function preserveRicherLocalOverOversizedHistory(
  historyMessages: WsMessage[],
  prevMessages: WsMessage[]
): WsMessage[] {
  if (!historyMessages.some((m) => m.oversized)) return historyMessages;

  // Same rationale as shouldReplaceLocalWithServerHistory: the trailing
  // in-flight placeholder is a client-only artifact the server never knows
  // about, and must not shift the tail-anchored alignment used below.
  const prev = stripTrailingPlaceholder(prevMessages);
  const offset = prev.length - historyMessages.length;

  return historyMessages.map((serverMsg, i) => {
    if (!serverMsg.oversized) return serverMsg;
    const local = prev[i + offset];
    if (!local || local.role !== serverMsg.role || local.error) return serverMsg;
    const localHasContent = local.content.length > 0 || (local.files?.length ?? 0) > 0;
    return localHasContent ? local : serverMsg;
  });
}

/**
 * Carry the "Answered by …" note (#1558) over to the adopted server history.
 *
 * The server never stores which model wrote an answer — the `model_switch`
 * frame is live-only — so every history adoption (window focus, poke,
 * reconnect) would drop it. Same TAIL-anchored pairing as
 * preserveRicherLocalOverOversizedHistory, for the same reason (a client-only
 * greeting at index 0). A local note moves only onto an assistant message with
 * the same text, so a misaligned pairing loses the note rather than putting it
 * on an answer another model wrote. The audit trail stays the lasting record;
 * a full page reload starts without it.
 */
export function carryAnsweredByOverHistory(
  historyMessages: WsMessage[],
  prevMessages: WsMessage[]
): WsMessage[] {
  if (!prevMessages.some((m) => m.answeredBy)) return historyMessages;

  const prev = stripTrailingPlaceholder(prevMessages);
  const offset = prev.length - historyMessages.length;

  return historyMessages.map((serverMsg, i) => {
    if (serverMsg.role !== "assistant" || serverMsg.answeredBy) return serverMsg;
    const local = prev[i + offset];
    if (!local?.answeredBy || local.role !== "assistant" || local.error) return serverMsg;
    if (local.content.trim() !== serverMsg.content.trim()) return serverMsg;
    return { ...serverMsg, answeredBy: local.answeredBy };
  });
}

/**
 * Lift the upload ids the server recovered for a history-rebuilt user turn
 * (#1195) into the message's `attachmentIds`, so the retry affordance that
 * survives a reload can re-send the files with the text.
 *
 * All-or-nothing on purpose. A partially-resolved set would send a manifest
 * naming SOME of the user's files — the agent then answers about three of five
 * invoices with nothing to say which two are missing, which is worse than the
 * old behaviour of sending none and leaving the first attempt's block in the
 * transcript as the only reference. An id goes unresolved when the row is gone
 * (an operator cleaned the workspace) or the filename is ambiguous, and neither
 * is something to paper over.
 */
export function historyAttachmentIds(msg: { role: string; files?: WsFileMeta[] }): {
  attachmentIds?: string[];
} {
  if (msg.role !== "user" || !msg.files || msg.files.length === 0) return {};
  const ids = msg.files.map((f) => f.uploadId);
  if (ids.some((id) => id === undefined)) return {};
  return { attachmentIds: ids as string[] };
}

export function useWsRuntime(
  agentId: string,
  /**
   * Optional per-chat identifier (#508). When present it is threaded onto the
   * `message` and `history` WS frames so the server routes to a distinct
   * OpenClaw session within this (user, agent) pair. Omitted → the legacy
   * per-user session key (current/default chat).
   */
  chatId?: string,
  /**
   * Slash-command handler (#611). Invoked when the composer message is a
   * leading `/<command>` (parsed by `parseSlashCommand`) with no attachments.
   * The runtime consumes the command and does NOT dispatch it to the model.
   * Optional so callers that don't care about slash commands keep working.
   */
  onSlashCommand?: (command: SlashCommand) => void
): {
  runtime: AssistantRuntime;
  isRunning: boolean;
  isConnected: boolean;
  isDelayed: boolean;
  isHistoryLoaded: boolean;
  isReconcilingMessages: boolean;
  /**
   * Upstream OpenClaw connectivity. Independent from `isConnected` (which only
   * tracks the browser↔Pinchy WS). Defaults to false — green must be earned
   * via an `openclaw_status: true` frame from the server. Defaulting to true
   * caused issue #198 (indicator lied during the OpenClaw cold-start window
   * after a fresh deploy, when the server has no chance to push a status
   * frame because the broadcaster wasn't initialised yet).
   */
  isOpenClawConnected: boolean;
  /**
   * True once the chat has something renderable on screen — at least one
   * message OR an authoritative "session known but empty" signal from the
   * server. Drives the transition out of "starting" so the indicator can't
   * turn green before the initial greeting/history is committed (issue #197).
   */
  hasInitialContent: boolean;
  /**
   * The browser reports no network (`navigator.onLine`, `offline`/`online`).
   * Its own state: no reconnect is attempted until the network is back, and the
   * UI must not blame the server (#1422).
   */
  isOffline: boolean;
  /**
   * The server accepted the handshake and closed it with 4429 (#1422): the
   * account's connection cap or the address's upgrade rate. Cleared once a
   * later connection is actually served. Retrying continues in the background.
   */
  connectionRejection: ConnectionRejection | null;
  payloadRejected: boolean;
  /**
   * The client's deadline for the server's answer to a `history` request
   * expired (issue #956). Combined with `hasInitialContent === false` this is
   * the dead end users hit: a chat parked on the loading indicator forever.
   * Cleared the moment any history frame lands, including one produced by the
   * self-heal reconnect the expiry triggers.
   */
  historyTimedOut: boolean;
  /**
   * "Try again": drop the current socket, dial a fresh one right now and start
   * the backoff over (#956, #1422). Works from every unavailable state.
   */
  retryHistory: () => void;
  /**
   * True while an inline turn-failure bubble is in the thread (#583). Lets the
   * durable paused-error banner suppress itself as a fallback rather than
   * duplicate a failure that is already visible inline.
   */
  hasInlineError: boolean;
  onRetryContinue: (reason: "orphan" | "partial_stream_failure" | "send_failure") => void;
  onRetryResend: (messageId: string) => void;
  /** A message waits for the next connection; only this instance holds it (#957). */
  hasQueuedMessage: boolean;
  pendingUploads: PendingUpload[];
  addPendingUpload: (file: File) => void;
  removePendingUpload: (localId: string) => void;
  retryPendingUpload: (localId: string) => void;
} {
  const { triggerRestart } = useRestart();
  // Scope the draft id to (agent, chat) so server-side upload staging can't
  // bleed pending attachments between sibling chats of the same agent (#508).
  const draftId = useDraftId(agentId, chatId);
  const [messages, setMessages] = useState<WsMessage[]>([]);
  const [isRunning, setIsRunning] = useState(false);
  const [isConnected, setIsConnected] = useState(false);
  const [isDelayed, setIsDelayed] = useState(false);
  /**
   * Authoritative run-liveness, driven by the server's `liveness` frame
   * (responding / completed / failed) plus the local display-only `slowHint`
   * timer. This is the single source of truth for the terminal failure bubble
   * — replacing the old client-side guessing (orphan detector, 60s stuck timer,
   * disconnect-grace). The cardinal rule of `livenessReducer` makes it
   * structurally impossible for any timer to produce a `failed` status; only an
   * authoritative server `liveness: failed` frame can. See liveness-state.ts.
   *
   * Held in a ref (not React state) because every consumer is a synchronous WS
   * frame handler created inside the connection effect — they read/dispatch
   * without a stale closure, matching the `messagesRef`/`isRunningRef` pattern
   * used throughout. Renders that need to react to a verdict (the failure
   * bubble) go through `setMessages`, which re-renders on its own.
   */
  const livenessRef = useRef<LivenessState>(INITIAL_LIVENESS);
  const [isHistoryLoaded, setIsHistoryLoaded] = useState(false);
  const [isReconcilingMessages, setIsReconcilingMessages] = useState(false);
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  /**
   * Set when the server confirms a session exists but its history is
   * temporarily unavailable (e.g. during an OpenClaw restart). Lets the chat
   * leave "starting" with an empty thread instead of waiting forever for
   * messages that won't arrive. Reset on every reconnect/agent-switch.
   */
  const [knownEmptyHistory, setKnownEmptyHistory] = useState(false);
  /**
   * The deadline on an outstanding `history` request expired (#956). Before
   * this existed, a lost history frame parked the chat on the loading indicator
   * with no error, no retry and no way out but a manual reload — every other
   * timer in this hook covers SENDING, nothing covered the initial load.
   */
  const [historyTimedOut, setHistoryTimedOut] = useState(false);
  const historyWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Self-heal reconnects spent on the current stall; reset by an answer. */
  const historySelfHealsRef = useRef(0);
  const [isOpenClawConnected, setIsOpenClawConnected] = useState(false);
  const [isOffline, setIsOffline] = useState(
    () => typeof navigator !== "undefined" && navigator.onLine === false
  );
  const [connectionRejection, setConnectionRejection] = useState<ConnectionRejection | null>(null);
  const [payloadRejected, setPayloadRejected] = useState(false);
  const wsRef = useRef<WebSocket | null>(null);
  const connectRef = useRef<(() => void) | null>(null);
  /** Drop the current socket and dial a new one now, backoff restarted (#1422). */
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const delayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** When the current dial started, and the timer that aborts it if it hangs. */
  const connectStartedAtRef = useRef(0);
  const connectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const heartbeatTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pongDeadlineRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** This connection has been ponged at least once, so a missing pong is a verdict. */
  const connectionPongedRef = useRef(false);
  /** The first ping of a connection is a probe; an old server answers it with an error frame. */
  const probeOutstandingRef = useRef(false);
  const mountedRef = useRef(true);
  /** Backoff exponent. Reset by anything that earns a fresh start (open, return, Try again). */
  const reconnectAttemptRef = useRef(0);
  /**
   * Failures since the last successful open. Deliberately NOT the backoff
   * counter: focus, visibility and Try again all reset that one, and the
   * session check (below) must still trigger after N failures in a row (#1422).
   */
  const failedSinceOpenRef = useRef(0);
  /** Heartbeat capability, per hook: has any connection of ours ever been ponged? */
  const everPongedRef = useRef(false);
  /** A first ping went unanswered on a connection that never ponged: stop pinging. */
  const pingUnsupportedRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Session check after repeated failed reconnects (see
  // SESSION_CHECK_AFTER_FAILED_RECONNECTS): one request at a time, and once
  // the tab is leaving for /login nothing reconnects or asks again.
  const sessionCheckInFlightRef = useRef(false);
  const leavingForLoginRef = useRef(false);
  // #895: armed on every `visibilitychange` → hidden, cleared on visible or on
  // firing. Fires `suspendForPageLifecycle()` (the same deliberate-close path
  // pagehide/offline already use) once the tab has been hidden continuously
  // for HIDDEN_CLOSE_GRACE_MS.
  const hiddenGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileApplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileFinishTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const messagesRef = useRef<WsMessage[]>([]);
  const shouldRecoverFromHistoryRef = useRef(false);
  const lifecycleSuspendedRef = useRef(false);
  const pendingMessageRef = useRef<string | null>(null);
  // Mirrors `pendingMessageRef` for consumers (#957): a queued payload lives
  // only in this instance, so the chat must not be unmounted while one waits.
  const [hasQueuedMessage, setHasQueuedMessage] = useState(false);

  // The socket the server has answered on (#1422). `open` only means the
  // handshake finished; a refused connection is opened and then closed. Every
  // accepted connection gets a first frame, so only that frame makes a socket
  // count: it is what flushes the queued message and resets the backoff.
  const servedSocketRef = useRef<WebSocket | null>(null);
  // Latest slash-command handler (#611). Kept in a ref so `onNew` (memoized
  // without it in its deps) always calls the freshest version.
  const onSlashCommandRef = useRef<((command: SlashCommand) => void) | undefined>(onSlashCommand);
  useEffect(() => {
    onSlashCommandRef.current = onSlashCommand;
  }, [onSlashCommand]);
  const isRunningRef = useRef(false);
  /**
   * Tier 2b (#310): between sending a history request and receiving the
   * matching history frame, any non-history frame (chunk, done, error,
   * thinking, ack) is buffered into `frameBufferRef` and drained AFTER
   * the history reconcile. This closes the race where the server's
   * `addListener` makes the new ws receive in-flight chunks before the
   * history snapshot arrives — without the buffer, those chunks would
   * land on whatever stale local state existed pre-reconcile and then
   * be wiped by the reconcile itself.
   */
  const pendingHistoryRef = useRef(false);
  const frameBufferRef = useRef<unknown[]>([]);
  /**
   * How much of the in-flight message's text the bubble already shows, as of
   * the last history frame that seeded it with `activeRun.partialContent`.
   * Every chunk frame carries `offset` (the text emitted for its message before
   * it), so a delta that the seed already holds is dropped instead of appended
   * a second time. That happens whenever the history request goes out on a
   * socket that is already one of the run's listeners — a tab refocus, a
   * lifecycle recovery, a catch-up — where every word between the request and
   * the server's snapshot arrives both as a buffered delta and inside
   * `partialContent`.
   */
  const resumeCursorRef = useRef<{ messageId: string; length: number } | null>(null);
  // Multi-device live-sync: the messageId of the poke we last acted on, so a
  // duplicate poke for the same finished message does not trigger a redundant
  // history re-pull. Dedup is keyed on the globally-unique messageId rather than
  // a per-session seq counter — a seq high-water mark would falsely suppress a
  // poke for a newly-opened chat (whose per-session seq is lower) or after a
  // history compaction (which renumbers seq). Reset on a session switch below.
  const lastPokeMessageIdRef = useRef<string | null>(null);
  /**
   * Server-correlated runId for the in-flight chat turn (Tier 2b). Set
   * when a history frame includes the `activeRun` signal and used by
   * downstream UX (e.g. matching `chat.run_timed_out` error frames) so
   * the client knows which run timed out vs. which retry produced the
   * error.
   */
  const inflightRunIdRef = useRef<string | null>(null);
  /**
   * The partial reply the user pressed stop on, held only until the server's
   * history agrees (#978).
   *
   * OpenClaw does not persist an aborted run's assistant text, so every history
   * catch-up after a stop hands back a list that is one message SHORTER than
   * what is on screen — and the reconcile's job is to adopt the server's view.
   * Nothing distinguishes that from a genuine shrink (a compaction, a deletion
   * on another device) except knowing the stop happened, which is what this
   * ref is.
   *
   * Held in a ref rather than a message flag because it must survive the
   * destructive reconcile that would otherwise consume it. Cleared as soon as
   * it stops being needed — a new turn, or a history that carries the reply
   * itself — so it can never resurrect a message the user later deleted.
   */
  const stoppedReplyRef = useRef<{
    id: string;
    content: string;
    timestamp?: string;
  } | null>(null);
  /**
   * True from a stop click until the next turn starts (#978).
   *
   * The server no longer turns a user abort into an error frame, but it can
   * only do that once it KNOWS about the abort — and the error chunk may
   * already be on its way when the click arrives. That leftover frame would
   * put "The model provider timed out." on a turn the user ended deliberately,
   * which `onCancel` promises not to do.
   *
   * Deliberately not folded into `stoppedReplyRef`: a run stopped before its
   * first word has no partial to hold, and that is precisely the case where a
   * spurious error banner is the ONLY thing the user would be left with.
   */
  const cancelledTurnRef = useRef(false);
  /**
   * True iff at least one assistant chunk was received during the current turn.
   * Reset when a new turn starts (user sends or retry). Used to classify
   * incoming error frames: with chunks → partial_stream_failure, without
   * chunks → send_failure. Both reasons resend the original user message.
   */
  const hasReceivedChunkRef = useRef(false);
  /**
   * Set when a retry is triggered; cleared on the first chunk of the new turn.
   * Tells the chunk handler to drop any trailing partial assistant response
   * (left over from the interrupted previous turn) so the UI shows only the
   * fresh response, matching what survives in OpenClaw's persisted history.
   */
  const trimTrailingOnNextChunkRef = useRef(false);
  /** Tracks pending ack timers by clientMessageId. Cleared on ack or unmount. */
  const pendingAckTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  // Tracks the current agentId so stale WebSocket handlers (from before an
  // agent switch) can detect they belong to an old connection and bail out.
  // Updated at the start of the useEffect (before connecting), not during render,
  // so the new value is in place before any stale onclose/onmessage fires.
  const agentIdRef = useRef(agentId);

  // Reset state when switching agents — prevents stale messages from
  // one agent blocking history load for a different agent.
  // Uses "adjust state during render" pattern (React-recommended over useEffect).
  //
  // Timers MUST be cleared synchronously here, not in the [agentId] useEffect
  // cleanup: that cleanup runs after commit, leaving a race window where
  // a pending timer can fire between render and cleanup and write OLD-agent
  // data into NEW-agent state. The timer callbacks below (reconcileApply,
  // reconcileFinish, pendingDisconnectError) don't guard on agentIdRef.current,
  // so a single stale tick can corrupt the new agent's message list.
  // The react-hooks/purity rule warns against reading refs during render, but
  // here it's the only way to close the race — the timing requirement wins.
  // Reset on either an agentId OR chatId change (#508). Switching the chat
  // within the same agent must wipe stale messages and re-load the new chat's
  // history exactly like an agent switch does — otherwise the previous chat's
  // transcript would bleed into the new one before the history reconcile lands.
  const [prevSessionKey, setPrevSessionKey] = useState(`${agentId}\0${chatId ?? ""}`);
  const sessionKey = `${agentId}\0${chatId ?? ""}`;
  if (prevSessionKey !== sessionKey) {
    setPrevSessionKey(sessionKey);
    setMessages(capMessages([]));
    setIsRunning(false);
    setIsDelayed(false);
    // #978: a stopped reply belongs to the chat it was stopped in. Carrying it
    // across a switch would anchor it onto the next chat's history.
    cancelledTurnRef.current = false;
    stoppedReplyRef.current = null;
    // Reset the liveness machine for the new agent. Updating the ref
    // synchronously here (same rationale as the timer cleanup below) means any
    // frame handler that fires before the next commit sees the cleared state.
    livenessRef.current = INITIAL_LIVENESS;
    setIsHistoryLoaded(false);
    setIsReconcilingMessages(false);
    setKnownEmptyHistory(false);
    setHistoryTimedOut(false);
    setPayloadRejected(false);
    // Multi-device live-sync: drop the poke-dedup identity so the newly-opened
    // session's first poke always re-pulls — its messageIds are unrelated to the
    // previous chat's, and starting fresh avoids any chance of a stale match.
    // Plain ref write during render, exactly like `livenessRef` above.
    lastPokeMessageIdRef.current = null;
    // Synchronous timer cleanup is the entire point of doing this in render
    // (see comment above). Deferring it to useEffect would defeat the
    // race-prevention this block exists for.
    if (reconcileApplyTimerRef.current) {
      clearTimeout(reconcileApplyTimerRef.current);
      reconcileApplyTimerRef.current = null;
    }
    if (reconcileFinishTimerRef.current) {
      clearTimeout(reconcileFinishTimerRef.current);
      reconcileFinishTimerRef.current = null;
    }
    // The previous session's history deadline must not fire into the new one —
    // it would drop a healthy socket the new session just opened (#956).
    if (historyWatchdogRef.current) {
      clearTimeout(historyWatchdogRef.current);
      historyWatchdogRef.current = null;
    }
    historySelfHealsRef.current = 0;
    // Revoke object URLs from previous agent's pending uploads and clear the list.
    setPendingUploads((prev) => {
      for (const u of prev) {
        if (u.objectUrl) URL.revokeObjectURL(u.objectUrl);
      }
      return [];
    });
  }

  useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);

  // Mirror `pendingUploads` into a ref so `addPendingUpload` can read the
  // latest count synchronously (closure-stale `pendingUploads` would miss
  // very-fast double-picks). Matches the messagesRef pattern above.
  const pendingUploadsRef = useRef<PendingUpload[]>([]);
  useEffect(() => {
    pendingUploadsRef.current = pendingUploads;
  }, [pendingUploads]);

  // One AbortController per in-flight upload. `removePendingUpload` looks the
  // controller up by localId and calls `.abort()` so the in-flight XHR is
  // cancelled instead of consuming the user's upload bandwidth for a file
  // they no longer want. Map entries are deleted as soon as the XHR settles
  // (success, failure, or abort) so the map only ever holds live controllers.
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());

  const dispatchMessages = useCallback((action: Action) => {
    setMessages((prev) => capMessages(reduceMessages(prev, action)));
  }, []);

  /**
   * Advance the authoritative liveness machine held in `livenessRef`. The WS
   * frame handlers read it synchronously to decide whether a `failed` verdict
   * is in effect; nothing renders directly off the ref (the failure bubble is
   * injected via `setMessages`).
   */
  const dispatchLiveness = useCallback((event: LivenessEvent) => {
    livenessRef.current = livenessReducer(livenessRef.current, event);
  }, []);

  const clearHistoryWatchdog = useCallback(() => {
    if (historyWatchdogRef.current) {
      clearTimeout(historyWatchdogRef.current);
      historyWatchdogRef.current = null;
    }
  }, []);

  /**
   * Throw away the current socket and get a live one. Closing it ourselves is
   * the point: the socket we hold may be dead without having said so (a
   * backgrounded PWA torn down by the OS never fires `close`), so it still
   * reports OPEN while everything we send goes nowhere. `onclose` then drives
   * the normal reconnect, whose `onopen` re-requests history.
   */
  const forceReconnect = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    shouldRecoverFromHistoryRef.current = true;
    const ws = wsRef.current;
    if (ws && ws.readyState !== WebSocket.CLOSED) {
      ws.close();
    } else {
      connectRef.current?.();
    }
  }, []);

  /**
   * Start the clock on an outstanding history request (#956). Every path that
   * sends one arms this, so no request can wait without a deadline.
   */
  const armHistoryWatchdog = useCallback(() => {
    clearHistoryWatchdog();
    historyWatchdogRef.current = setTimeout(() => {
      historyWatchdogRef.current = null;
      // Surface the stall immediately rather than after the self-heal has had
      // its turn: the user has already been staring at a spinner for the whole
      // deadline. If the reconnect below works, the history frame clears this
      // again on its own and the retry affordance disappears unused.
      setHistoryTimedOut(true);
      if (historySelfHealsRef.current >= MAX_HISTORY_SELF_HEALS) return;
      historySelfHealsRef.current++;
      forceReconnect();
    }, HISTORY_TIMEOUT_MS);
  }, [clearHistoryWatchdog, forceReconnect]);

  /**
   * "Try again" (#956, #1422): the user's escape from every unavailable state.
   * Drops whatever socket we hold, dials a new one immediately — not after the
   * pending backoff — and restarts the backoff and the self-heal budget.
   */
  const retryHistory = useCallback(() => {
    setHistoryTimedOut(false);
    historySelfHealsRef.current = 0;
    if (reconnectNowRef.current) reconnectNowRef.current();
    else forceReconnect();
  }, [forceReconnect]);

  useEffect(() => {
    // Update before connect() so stale handlers from the previous agent see
    // the new agentId as soon as the cleanup's ws.close() fires asynchronously.
    agentIdRef.current = agentId;
    mountedRef.current = true;
    reconnectAttemptRef.current = 0;
    failedSinceOpenRef.current = 0;
    shouldRecoverFromHistoryRef.current = false;

    // Snapshot the ack-timers Map at effect start so the cleanup can iterate
    // it without ESLint flagging "ref value will likely have changed". The
    // ref's `.current` is never reassigned (only mutated via set/delete), so
    // `ackTimers` and `pendingAckTimers.current` always point to the same Map.
    const ackTimers = pendingAckTimers.current;

    function clearReconcileTimers() {
      if (reconcileApplyTimerRef.current) {
        clearTimeout(reconcileApplyTimerRef.current);
        reconcileApplyTimerRef.current = null;
      }
      if (reconcileFinishTimerRef.current) {
        clearTimeout(reconcileFinishTimerRef.current);
        reconcileFinishTimerRef.current = null;
      }
    }

    /**
     * How this hook asks for history when the answer is something the UI waits
     * on. Arms the pre-history frame buffer (Tier 2b) and the response deadline
     * (#956) together, so the two can't drift apart: anything that waits for a
     * history frame also has a clock on it.
     *
     * The one request that does NOT come through here is the OpenClaw
     * rising-edge catch-up below, which fires only once history is already
     * loaded — nothing is waiting on it, so it needs neither the buffer nor a
     * deadline.
     */
    function sendHistoryRequest(ws: WebSocket) {
      pendingHistoryRef.current = true;
      frameBufferRef.current = [];
      // #508: scope the history request to the active chat's session.
      ws.send(JSON.stringify({ type: "history", agentId, ...(chatId && { chatId }) }));
      armHistoryWatchdog();
    }

    function clearUiTimers() {
      clearReconcileTimers();
      setIsReconcilingMessages(false);
      // A suspended tab is not stalled — it closed its socket on purpose. Let
      // the deadline fire here and it would reconnect a backgrounded page.
      clearHistoryWatchdog();
      if (delayTimerRef.current) {
        clearTimeout(delayTimerRef.current);
        delayTimerRef.current = null;
      }
      for (const timer of pendingAckTimers.current.values()) {
        clearTimeout(timer);
      }
      pendingAckTimers.current.clear();
    }

    function stageDestructiveHistoryReconcile(historyMessages: WsMessage[]) {
      clearReconcileTimers();
      setIsReconcilingMessages(true);
      reconcileApplyTimerRef.current = setTimeout(() => {
        reconcileApplyTimerRef.current = null;
        setMessages(capMessages(historyMessages));
        reconcileFinishTimerRef.current = setTimeout(() => {
          reconcileFinishTimerRef.current = null;
          setIsReconcilingMessages(false);
        }, 16);
      }, 0);
    }

    function suspendForPageLifecycle() {
      lifecycleSuspendedRef.current = true;
      clearUiTimers();
      setIsDelayed(false);
      setIsConnected(false);
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      shouldRecoverFromHistoryRef.current = true;
      wsRef.current?.close();
    }

    function recoverFromPageLifecycle() {
      if (!lifecycleSuspendedRef.current) return;
      lifecycleSuspendedRef.current = false;
      shouldRecoverFromHistoryRef.current = true;
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        // Tier 2b: same buffer-then-drain protocol as ws.onopen — the
        // server may broadcast in-flight chunks between the addListener
        // (which runs in handleHistory) and the history-response send.
        sendHistoryRequest(ws);
      } else {
        connect();
      }
    }

    // Multi-device live-sync: a lightweight catch-up re-pull used by the poke
    // handler and the window-focus listener. Same buffer-then-drain protocol as
    // ws.onopen / recoverFromPageLifecycle — armed so an in-flight run's chunks
    // merge ONTO the reconciled history instead of building a competing bubble,
    // which makes it safe to call mid-stream. Unlike recoverFromPageLifecycle it
    // has no lifecycle-suspend gate: focus and poke are their own triggers.
    function requestHistoryCatchup() {
      // While THIS device is streaming a turn (its own, or one it joined by
      // re-pulling into an in-flight run), the live stream (Lane A) already
      // delivers the session's newest content. A catch-up re-pull now would race
      // the stream and double-render the in-flight message — the exact failure
      // the CI integration E2E caught. Skip; a poke/focus after the run completes
      // reconciles cleanly. (The reconnect/lifecycle recover path does NOT call
      // this helper, so a genuine reconnect mid-run still resumes.)
      if (isRunningRef.current) return;
      // Adopt the server's CANONICAL history on the reconcile that follows —
      // same as recoverFromPageLifecycle. Without this the reconcile keeps the
      // stale local view (shouldReplaceLocalWithServerHistory returns false when
      // the flag is unset): a turn written on another device never appears, and
      // the SENDING device double-renders its own just-streamed turn (the CI
      // integration E2E caught exactly this).
      shouldRecoverFromHistoryRef.current = true;
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        sendHistoryRequest(ws);
      } else {
        connect();
      }
    }

    function handleFocus() {
      // Returning to the window (another app was in front) fires `focus` but no
      // `visibilitychange`, so recoverFromPageLifecycle never ran — this is the
      // reported "stale until reload" bug. Re-pull to catch up; coalesce with an
      // already in-flight pull.
      if (!pendingHistoryRef.current) requestHistoryCatchup();
    }

    // #895: guard document access — this effect only runs client-side (the
    // hook is "use client"), but keep the check defensive/SSR-safe rather
    // than assuming.
    function isTabHidden() {
      return typeof document !== "undefined" && document.visibilityState === "hidden";
    }

    function clearHiddenGraceTimer() {
      if (hiddenGraceTimerRef.current) {
        clearTimeout(hiddenGraceTimerRef.current);
        hiddenGraceTimerRef.current = null;
      }
    }

    // #895: tab hidden → pause reconnecting, don't tear down the connection
    // yet. Only after HIDDEN_CLOSE_GRACE_MS of continuous hidden time do we
    // deliberately close it (reusing suspendForPageLifecycle, which already
    // makes onclose skip reconnect scheduling and marks the drop as
    // lifecycle-driven so recoverFromPageLifecycle knows to reopen it).
    function scheduleHiddenGraceClose() {
      clearHiddenGraceTimer();
      // The #956 history-answer watchdog also has to stand down here, not
      // only when the grace period eventually elapses and
      // suspendForPageLifecycle's clearUiTimers() runs. Nobody is watching a
      // stalled load on a hidden tab, so it must not fire its own
      // reconnect (forceReconnect) independently of — and bypassing — the
      // hidden-aware pause this function exists to provide. Whichever path
      // brings the tab back (handleTabVisible's OPEN-socket reconcile or a
      // post-grace-close recoverFromPageLifecycle) re-requests history and
      // re-arms a fresh deadline, so a genuine stall is still caught, just
      // not while nobody is looking.
      clearHistoryWatchdog();
      hiddenGraceTimerRef.current = setTimeout(() => {
        hiddenGraceTimerRef.current = null;
        suspendForPageLifecycle();
      }, HIDDEN_CLOSE_GRACE_MS);
    }

    // #895: tab visible → always reset the reconnect counter and reconnect
    // (or recover) immediately, so a returning user never waits out stale
    // backoff.
    function handleTabVisible() {
      clearHiddenGraceTimer();

      // Reset the BACKOFF unconditionally, before any branch below — including
      // the suspended one, which delegates to recoverFromPageLifecycle() and
      // never touches the counter itself. A returning user must not wait out
      // the delay a long absence left behind. This is only the backoff:
      // `failedSinceOpenRef` survives, so the session check still sees
      // consecutive failures however often the user comes back (#1422).
      reconnectAttemptRef.current = 0;

      if (lifecycleSuspendedRef.current) {
        // Connection was deliberately closed (grace-period close, pagehide,
        // or offline) — reopen it via the existing suspend/recover path.
        recoverFromPageLifecycle();
        return;
      }

      if (wsRef.current?.readyState === WebSocket.OPEN) {
        // Connection survived the entire hidden period (grace close never
        // fired) — no reconnect needed, but a refocus must still reconcile
        // against canonical server history exactly like a real reconnect
        // would. e2e/18-tab-refocus-shrink.spec.ts pins this: server-side
        // state (e.g. an in-flight run whose history has since shrunk) can
        // change while the tab wasn't listening even though the socket
        // itself never dropped. Same buffer-then-drain protocol as
        // ws.onopen / recoverFromPageLifecycle's OPEN branch — and the same
        // #956 deadline: a socket that "survived" the hidden spell is
        // exactly the one that may be half-dead (still reports OPEN, sends
        // go nowhere), so this request must not wait without a watchdog.
        shouldRecoverFromHistoryRef.current = true;
        sendHistoryRequest(wsRef.current);
        return;
      }

      if (wsRef.current?.readyState === WebSocket.CONNECTING) {
        // A dial is in flight: let it finish — unless it has outlived its
        // deadline. A frozen or throttled tab may never have run the timer that
        // aborts it, and "let it resolve naturally" is the hang of #1422 case 4.
        if (Date.now() - connectStartedAtRef.current < CONNECT_TIMEOUT_MS) return;
        // Overdue: count it as a failed attempt and fall through to dial again
        // right away — the tab is visible and the backoff was just reset.
        abortSocket(wsRef.current);
      }

      // Disconnected: either a backoff attempt was deferred while hidden (see
      // the reconnect timer below) or reconnect had fully exhausted.
      // Reconnect right away (the counter was already reset above).
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      shouldRecoverFromHistoryRef.current = true;
      connect();
    }

    function handleVisibilityChange() {
      if (document.visibilityState === "hidden") {
        scheduleHiddenGraceClose();
      } else if (document.visibilityState === "visible") {
        handleTabVisible();
      }
    }

    function handlePageHide() {
      suspendForPageLifecycle();
    }

    function handlePageShow() {
      recoverFromPageLifecycle();
    }

    function handleOffline() {
      setIsOffline(true);
      suspendForPageLifecycle();
    }

    function handleOnline() {
      setIsOffline(false);
      // `recoverFromPageLifecycle` only acts on a suspended tab; a network that
      // returns while a backoff is pending should not wait that backoff out.
      if (lifecycleSuspendedRef.current) {
        recoverFromPageLifecycle();
      } else if (!isSocketAlive(wsRef.current)) {
        reconnectNow();
      }
    }

    function isSocketAlive(ws: WebSocket | null) {
      return ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING;
    }

    /**
     * Give up on a socket without waiting for the browser to say so. A dial
     * that hangs, or a connection the OS tore down silently, may take minutes
     * to fire `onclose` — or never — so the close is driven by hand. The real
     * event, should it ever arrive, is ignored as stale (`wsRef` has moved on).
     */
    function abortSocket(ws: WebSocket | null) {
      if (!ws || wsRef.current !== ws) return;
      try {
        ws.close();
      } catch {
        // already closing
      }
      ws.onclose?.(new CloseEvent("close", { code: 1006 }));
    }

    /**
     * "Try again": drop the socket we hold, dial a new one immediately and
     * restart the backoff. Stands in for every platform event that may not have
     * fired, so it also lifts a lingering suspend.
     */
    function reconnectNow() {
      if (leavingForLoginRef.current) return;
      setIsOffline(typeof navigator !== "undefined" && navigator.onLine === false);
      reconnectAttemptRef.current = 0;
      shouldRecoverFromHistoryRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const current = wsRef.current;
      if (current) {
        // Not `abortSocket`: a deliberate drop is not a failed attempt.
        wsRef.current = null;
        try {
          current.close();
        } catch {
          // already closing
        }
        stopConnectionTimers();
        pendingHistoryRef.current = false;
        frameBufferRef.current = [];
        clearHistoryWatchdog();
        setIsConnected(false);
        setIsOpenClawConnected(false);
      }
      connect();
    }

    /**
     * Safety net (#1422 cases 5b and 6): recovery must not depend on one
     * platform event. Visible, online, and nothing connected, connecting or
     * scheduled — whatever left it that way — means nobody is going to dial.
     */
    function watchdogTick() {
      if (!mountedRef.current || leavingForLoginRef.current) return;
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      setIsOffline(offline);
      if (offline || isTabHidden()) return;
      if (lifecycleSuspendedRef.current) {
        recoverFromPageLifecycle();
        return;
      }
      if (isSocketAlive(wsRef.current) || reconnectTimerRef.current) return;
      shouldRecoverFromHistoryRef.current = true;
      connect();
    }

    function scheduleReconnect(delay: number) {
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        // #895: a tab hidden while this backoff was pending must not dial —
        // burning attempts in the background is what the grace-period close
        // exists to avoid. The watchdog and `handleTabVisible` dial once the tab
        // is visible again.
        if (isTabHidden()) return;
        connect();
      }, delay);
    }

    function stopConnectionTimers() {
      if (connectTimerRef.current) {
        clearTimeout(connectTimerRef.current);
        connectTimerRef.current = null;
      }
      if (heartbeatTimerRef.current) {
        clearInterval(heartbeatTimerRef.current);
        heartbeatTimerRef.current = null;
      }
      if (pongDeadlineRef.current) {
        clearTimeout(pongDeadlineRef.current);
        pongDeadlineRef.current = null;
      }
      connectionPongedRef.current = false;
      probeOutstandingRef.current = false;
    }

    /**
     * Application heartbeat: a browser cannot see a half-open socket (no FIN,
     * no RST), and a server older than the ping frame answers it with an error.
     * So the first ping is a probe — a connection is only cut for silence after
     * it has itself proven it can answer — and a server that never answers it is
     * simply not pinged again. Any inbound frame counts as alive.
     */
    function startHeartbeat(ws: WebSocket) {
      heartbeatTimerRef.current = setInterval(() => {
        if (wsRef.current !== ws || ws.readyState !== WebSocket.OPEN) return;
        if (pingUnsupportedRef.current) return;
        if (probeOutstandingRef.current) {
          // Last probe went unanswered on a connection that never ponged.
          pingUnsupportedRef.current = true;
          probeOutstandingRef.current = false;
          return;
        }
        if (!connectionPongedRef.current && !everPongedRef.current) {
          probeOutstandingRef.current = true;
        }
        try {
          ws.send(JSON.stringify({ type: "ping" }));
        } catch {
          return;
        }
        if (connectionPongedRef.current) {
          if (pongDeadlineRef.current) clearTimeout(pongDeadlineRef.current);
          pongDeadlineRef.current = setTimeout(() => {
            pongDeadlineRef.current = null;
            abortSocket(ws);
          }, PONG_DEADLINE_MS);
        }
      }, HEARTBEAT_INTERVAL_MS);
    }

    /** Stop everything and go to /login: this tab's account can't sign in any more. */
    function leaveForLogin() {
      if (leavingForLoginRef.current) return;
      leavingForLoginRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      isRunningRef.current = false;
      setIsRunning(false);
      leaveDeactivatedAccount();
    }

    /**
     * A tab whose socket was already closed when the account was deactivated
     * never got the 4403 — and its reconnects fail as a bare 1006, the same
     * as a server that is down. So after a few failed reconnects in a row,
     * ask: a positive "no session" leaves for /login; anything else keeps
     * the ordinary backoff running alongside.
     */
    function checkSessionAfterFailedReconnects() {
      if (sessionCheckInFlightRef.current || leavingForLoginRef.current) return;
      sessionCheckInFlightRef.current = true;
      void sessionIsGone().then((gone) => {
        sessionCheckInFlightRef.current = false;
        if (gone && mountedRef.current) leaveForLogin();
      });
    }

    function connect() {
      if (leavingForLoginRef.current) return;
      // One socket at a time (#1422). A live socket or a pending backoff
      // already owns the next connection; a second dial would hold a slot of
      // the per-user limit with no handler that ever closes it. A caller that
      // wants a fresh socket now drops the old one and the timer first.
      if (isSocketAlive(wsRef.current) || reconnectTimerRef.current) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${protocol}//${window.location.host}/api/ws?agentId=${agentId}`);
      // Snapshot the agentId at connection time. Handlers compare this against
      // agentIdRef.current to detect stale connections after an agent switch.
      const connectionAgentId = agentId;

      // An explicit dial is a decision to be connected: it may not run under a
      // suspend flag whose paired recover event never came (#1422 case 5a).
      lifecycleSuspendedRef.current = false;
      stopConnectionTimers();
      connectStartedAtRef.current = Date.now();
      // A dial that neither opens nor fails can sit in CONNECTING for minutes.
      connectTimerRef.current = setTimeout(() => {
        connectTimerRef.current = null;
        if (wsRef.current === ws && ws.readyState === WebSocket.CONNECTING) abortSocket(ws);
      }, CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        if (connectionAgentId !== agentIdRef.current || wsRef.current !== ws) return;
        if (connectTimerRef.current) {
          clearTimeout(connectTimerRef.current);
          connectTimerRef.current = null;
        }
        setIsConnected(true);
        setPayloadRejected(false);
        failedSinceOpenRef.current = 0;
        startHeartbeat(ws);
        // Tier 2b: arm the pre-history buffer on EVERY open, then drain it
        // when the history response lands. The server's handleHistory does
        // `addListener` and THEN async-fetches chat.history before replying,
        // so any in-flight run's chunks can be broadcast to this ws BEFORE the
        // history response carrying the resume buffer (`partialContent`). Those
        // chunks must wait so they merge ONTO the anchored prefix instead of
        // building a competing suffix-only bubble.
        //
        // This was previously gated on `shouldRecoverFromHistoryRef` (set only
        // by an in-context close/lifecycle resume). That missed the FULL page
        // reload: a reload starts a fresh hook with the flag false, yet the
        // server still has the in-flight run — so the pre-history deltas raced
        // ahead unbuffered, built a "two three…"-only bubble, and the already-
        // streamed first word was lost (the `18-chat-liveness:155` flake). It
        // also missed the multi-tab case. Arming unconditionally is safe: on a
        // genuinely fresh load nothing is streaming, so the buffer drains empty
        // on the (always-sent) history response — no stall, no benefit lost.
        sendHistoryRequest(ws);
        // The queued message and the backoff reset wait for the server's first
        // frame (see `servedSocketRef`).
      };

      ws.onclose = (event?: CloseEvent) => {
        if (connectionAgentId !== agentIdRef.current || wsRef.current !== ws) return;
        if (wsRef.current === ws) wsRef.current = null;
        stopConnectionTimers();
        setIsConnected(false);
        // The upstream flag belongs to the connection that carried it; kept, it
        // would flash "connected" on the next socket before that says anything.
        setIsOpenClawConnected(false);
        setIsDelayed(false);
        // Tier 2b: drop any pre-history buffer from the dying connection
        // so it can't bleed into the next ws's drain. The next onopen
        // re-arms pendingHistoryRef before sending its own history req.
        pendingHistoryRef.current = false;
        frameBufferRef.current = [];
        // Nothing is outstanding on a dead socket. The next onopen sends its
        // own request and arms its own deadline (#956); `historyTimedOut`
        // deliberately survives, so a stall stays visible across the reconnect
        // until a history frame actually lands.
        clearHistoryWatchdog();
        if (delayTimerRef.current) {
          clearTimeout(delayTimerRef.current);
          delayTimerRef.current = null;
        }

        // Close-code 4403: the account was deactivated (server/user-sockets.ts).
        // Its sessions are gone, so every reconnect would fail the upgrade —
        // ten tries behind a "reconnecting" status for something no retry can
        // fix. Leave for the login page instead, where an expired session ends
        // up too and where a deactivated account is told it can't sign in.
        if (event?.code === ACCOUNT_DEACTIVATED_CLOSE_CODE) {
          leaveForLogin();
          return;
        }
        if (leavingForLoginRef.current) return;

        if (lifecycleSuspendedRef.current) {
          isRunningRef.current = false;
          setIsRunning(false);
          setIsHistoryLoaded(false);
          setKnownEmptyHistory(false);
          return;
        }

        // Close-code 4429: the server refused this connection (too many open,
        // or the rate limit) and said why. Not a failed attempt — the session is
        // fine — and not a reason to hammer: retry at the capped interval until
        // the limit lets us in.
        if (event?.code === REJECTED_CLOSE_CODE) {
          isRunningRef.current = false;
          setIsRunning(false);
          setIsHistoryLoaded(false);
          setKnownEmptyHistory(false);
          setConnectionRejection(parseRejection(event.reason));
          if (mountedRef.current) {
            shouldRecoverFromHistoryRef.current = true;
            scheduleReconnect(reconnectDelay(Number.POSITIVE_INFINITY));
          }
          return;
        }

        // Close-code 1009: the incoming frame exceeded maxPayload. The frame
        // has already been dropped — retrying the same oversized frame would
        // hit the same limit, so this is NOT retryable.
        if (event?.code === 1009) {
          // Cancel any pending ack timers — the oversized frame was dropped, so
          // the ack will never arrive. Without this, the 10s timer fires after
          // the 1009 error bubble is already shown, producing a second error
          // signal for the same event.
          for (const timer of pendingAckTimers.current.values()) {
            clearTimeout(timer);
          }
          pendingAckTimers.current.clear();
          isRunningRef.current = false;
          setIsRunning(false);
          setIsHistoryLoaded(false);
          setKnownEmptyHistory(false);
          setPayloadRejected(true);
          setMessages((prev) =>
            capMessages(
              replaceTrailingPlaceholder(prev, {
                id: uuid(),
                role: "assistant",
                content: "",
                error: {
                  payloadTooLarge: true,
                  message: "Message too large to send. Try a shorter message or fewer attachments.",
                },
              })
            )
          );
          return;
        }

        // Stop the spinner for the disconnected gap, but do NOT inject a
        // failure bubble. A mid-stream disconnect is no longer guessed to be a
        // failure: the reconnect below refetches history and the server's
        // authoritative `agentWait` verdict arrives as a `liveness` frame after
        // the reconcile (responding → keep going, completed → reply landed,
        // failed → the only path that shows the failure bubble). The
        // `activeRun` history signal re-arms the spinner if the run is still
        // in flight. This is the core of the chat-liveness fix: silence is
        // never failure.
        isRunningRef.current = false;
        setIsRunning(false);

        setIsHistoryLoaded(false);
        setKnownEmptyHistory(false);
        setPayloadRejected(false);

        if (!mountedRef.current) return;
        // Counted apart from the backoff: focus, visibility and Try again all
        // reset that, and the check must still see failures in a row (#1422).
        if (failedSinceOpenRef.current >= SESSION_CHECK_AFTER_FAILED_RECONNECTS) {
          checkSessionAfterFailedReconnects();
        }
        failedSinceOpenRef.current++;

        // Never give up while the tab is visible: the delay is capped, not the
        // number of attempts.
        shouldRecoverFromHistoryRef.current = true;
        const delay = reconnectDelay(reconnectAttemptRef.current);
        reconnectAttemptRef.current++;
        scheduleReconnect(delay);
      };

      ws.onerror = () => {
        if (connectionAgentId !== agentIdRef.current || wsRef.current !== ws) return;
        // onclose always fires after onerror — let onclose handle isRunning so
        // the reconnect + authoritative liveness verdict drive the UI.
        setIsConnected(false);
      };

      // Tier 2b: extracted so the buffered-frame drain after history
      // reconcile can reuse the same dispatch logic that live frames
      // travel through. Keeping the dispatch surface single-sourced
      // means a future chunk-type addition can't accidentally diverge
      // between the live and replay paths. `any` matches the implicit
      // return type of `JSON.parse` — the same permissiveness the prior
      // inline handler relied on for `data.messageId`, `data.content`,
      // etc. Tightening this would cascade dozens of `as string` casts
      // for marginal type safety on a shape the server fully controls.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const processFrame = (data: any) => {
        if (data.type === "openclaw:restarting") {
          triggerRestart();
          return;
        }

        if (data.type === "openclaw_status") {
          setIsOpenClawConnected(!!data.connected);
          return;
        }

        // Multi-device live-sync (Lane B): a BODY-FREE signal that this session
        // changed (another device of this user, or a Telegram message). Handled
        // BEFORE the pre-history buffer so it is never queued/replayed. We hold
        // no content — we re-pull authoritative state through the normal
        // authorized history path. Dedup is on the globally-unique `messageId`:
        // it only SUPPRESSES a repeat poke for a message we already caught up on,
        // never a genuine new one. An absent id can't be deduped, so we re-pull
        // (safe — the reconcile is idempotent).
        if (data.type === "poke") {
          const messageId = typeof data.messageId === "string" ? data.messageId : undefined;
          if (messageId !== undefined && messageId === lastPokeMessageIdRef.current) return;
          if (messageId !== undefined) lastPokeMessageIdRef.current = messageId;
          if (!pendingHistoryRef.current) requestHistoryCatchup();
          return;
        }

        // Tier 2b: between the moment we requested history and the moment
        // the history frame arrives, the server may broadcast in-flight
        // chunks to us via the listener set. Buffer those so they apply
        // ON TOP of the reconciled history rather than to whatever stale
        // local state existed pre-reconcile (which would be wiped by the
        // reconcile itself). Control frames above are processed
        // immediately; everything else is held.
        //
        // Defensive cap: in practice the buffer drains within ~100ms
        // (history fetch latency). A buffer that exceeds the cap means
        // either a server bug (history frame never arrives) or an
        // adversarial server flooding chunks. Log + drop oldest so we
        // don't OOM the tab.
        // A policy refusal can be the server's answer to the history request
        // itself (an open tab reconnecting after the admin switched personal
        // agents off). No history is coming, so end the wait here instead of
        // buffering the refusal behind a history frame that never arrives —
        // that would end in the history timeout, which reads as a network
        // fault. Nothing buffered can be applied without history either.
        if (
          pendingHistoryRef.current &&
          data.type === "error" &&
          typeof data.code === "string" &&
          data.code.startsWith("policy_")
        ) {
          clearHistoryWatchdog();
          pendingHistoryRef.current = false;
          frameBufferRef.current = [];
          setIsHistoryLoaded(true);
        }

        if (pendingHistoryRef.current && data.type !== "history") {
          if (frameBufferRef.current.length >= FRAME_BUFFER_MAX) {
            console.warn(
              `[use-ws-runtime] pre-history frame buffer hit ${FRAME_BUFFER_MAX} entries — dropping oldest. ` +
                "This indicates the server's history response is delayed; investigate handleHistory latency."
            );
            frameBufferRef.current.shift();
          }
          frameBufferRef.current.push(data);
          return;
        }

        if (data.type === "history") {
          // The wait is over: disarm the deadline and clear any stall it
          // already surfaced (#956). A frame that arrives late — on this
          // socket or on a self-healed one — recovers the chat on its own,
          // and the retry affordance disappears unused.
          clearHistoryWatchdog();
          historySelfHealsRef.current = 0;
          setHistoryTimedOut(false);
          const serverMessages: Array<{
            role: string;
            content: string;
            timestamp?: string;
            files?: WsFileMeta[];
            oversized?: boolean;
          }> = data.messages ?? [];
          const sessionKnown: boolean = data.sessionKnown === true;
          // Server tells us the session exists but its history is currently
          // unavailable (e.g. OpenClaw restart race). Without this flag the
          // chat would sit in "starting" forever waiting for messages that
          // aren't coming — see issue #197.
          setKnownEmptyHistory(sessionKnown && serverMessages.length === 0);
          const historyMessages: WsMessage[] = serverMessages.map((msg) => ({
            id: uuid(),
            role: (msg.role === "system" ? "assistant" : msg.role) as "user" | "assistant",
            content: msg.content ?? "",
            timestamp: msg.timestamp,
            // Round-tripped from the server's parseAttachmentBlock — server
            // strips the in-message markup and surfaces the file metadata
            // here so the file chip renders on reload.
            ...(msg.files && msg.files.length > 0 ? { files: msg.files } : {}),
            ...(msg.oversized ? { oversized: true } : {}),
            ...historyAttachmentIds(msg),
          }));

          // Prefer a richer LOCAL copy over an oversized-history placeholder
          // (see preserveRicherLocalOverOversizedHistory's doc). Applied
          // before the shrink-length comparisons below so a turn that would
          // otherwise look like a shrink (the row is still present, just
          // degraded) doesn't trigger the destructive-reconcile path at all.
          //
          // The common case (no oversized message) returns the SAME array
          // reference for zero-allocation — guard the in-place mutation on
          // reference inequality, or `.length = 0` would wipe `preserved` too
          // (same object) before the push reads from it, silently emptying
          // history on every normal reconnect.
          const preserved = preserveRicherLocalOverOversizedHistory(
            historyMessages,
            messagesRef.current
          );
          if (preserved !== historyMessages) {
            historyMessages.length = 0;
            historyMessages.push(...preserved);
          }
          // Same reference-inequality guard as above.
          const annotated = carryAnsweredByOverHistory(historyMessages, messagesRef.current);
          if (annotated !== historyMessages) {
            historyMessages.length = 0;
            historyMessages.push(...annotated);
          }

          // Read BEFORE the two anchoring blocks below, both of which APPEND an
          // assistant to `historyMessages`. `bufferIsStale` (further down) asks
          // whether the SERVER already holds this turn's reply; an anchored copy
          // of a reply the server does NOT hold answers that question `true` and
          // throws away every frame buffered during the catch-up — including the
          // pipe's post-`done` flush, which for a stopped run carries the tail of
          // the very reply the anchor exists to keep.
          const serverHistoryEndsInAssistant =
            historyMessages[historyMessages.length - 1]?.role === "assistant";

          // Tier 2b: if the server reports an in-flight run for this
          // session, anchor the last assistant message in the reconciled
          // history to the server-side `currentMessageId`. Subsequent
          // chunks (already buffered or arriving live on the new ws)
          // merge into THIS message by id-equality, so the user sees a
          // single continuous bubble instead of an orphan + a fresh
          // duplicate. Also preserve isRunning across the reconnect so
          // the spinner doesn't flicker.
          const activeRun = (
            data as {
              activeRun?: {
                runId: string;
                messageId: string;
                startedAt: number;
                partialContent?: string;
              };
            }
          ).activeRun;
          const resumeAnchor: WsMessage | null = activeRun
            ? {
                id: activeRun.messageId,
                role: "assistant",
                content: activeRun.partialContent ?? "",
                timestamp: new Date().toISOString(),
              }
            : null;
          resumeCursorRef.current = resumeAnchor
            ? { messageId: resumeAnchor.id, length: resumeAnchor.content.length }
            : null;
          if (activeRun && resumeAnchor) {
            // Anchor the in-flight reply as the TRAILING assistant message, seeded
            // with the server's resume buffer (`partialContent`) — the text
            // already streamed before this reload, which the server won't replay
            // as deltas and OpenClaw may not have persisted into history yet. If
            // the reply isn't in history, this appends a bubble for it; if it is,
            // it adopts whichever content is more complete. Keeping the list
            // ending in an assistant while isRunning also stops assistant-ui from
            // injecting its own optimistic message, which would lead its message
            // count past its per-message resource list and crash
            // ThreadPrimitive.Messages (tapClientLookup index out of bounds).
            // Future chunks merge into this id via mergeOrAppendChunk. See
            // ensure-trailing-assistant.ts (#470).
            const anchored = ensureTrailingAssistant(historyMessages, resumeAnchor);
            historyMessages.length = 0;
            historyMessages.push(...anchored);
            isRunningRef.current = true;
            setIsRunning(true);
            inflightRunIdRef.current = activeRun.runId;
            // A live run means a NEW turn is streaming; whatever the user
            // stopped before it is no longer the trailing reply.
            stoppedReplyRef.current = null;
          } else if (stoppedReplyRef.current && historyMessages.length > 0) {
            // The empty list is client-router's "the session exists but OpenClaw
            // cannot answer right now" frame (`messages: [], sessionKnown: true`
            // — a restart race, or two failed history RPCs). It is NOT a shorter
            // view of the conversation, and `shouldReplaceLocalWithServerHistory`
            // refuses to adopt it for exactly that reason. Anchoring into it
            // would hand that guard a list of ONE, which then reads as a genuine
            // shrink and stages the destructive reconcile: the whole
            // conversation replaced by the stopped reply alone. Hold the reply
            // and let the next catch-up, which has a real history, release it.
            //
            // #978: the user pressed stop and this catch-up is the first look at
            // the server's version of the turn. An aborted run's reply is not in
            // OpenClaw's transcript — the history therefore ends at the USER
            // turn, is shorter than the local list, and the reconcile below
            // adopts it wholesale. That silently deletes the words the stop was
            // pressed to keep.
            //
            // Anchor them back, exactly as the activeRun branch does for a run
            // that is still going. Same helper, same rule: if the server DOES
            // have the reply (it persisted after all, or another device
            // continued the conversation) it wins whenever it is longer, so this
            // can restore text but never shrink it.
            const stopped = stoppedReplyRef.current;
            const last = historyMessages[historyMessages.length - 1];
            if (last?.role === "assistant" && last.content.length >= stopped.content.length) {
              // The server caught up. Stop holding a private copy — keeping it
              // would resurrect this reply after a later /reset or a deletion.
              stoppedReplyRef.current = null;
            } else {
              const anchored = ensureTrailingAssistant(historyMessages, {
                id: stopped.id,
                role: "assistant",
                content: stopped.content,
                timestamp: stopped.timestamp ?? new Date().toISOString(),
              });
              historyMessages.length = 0;
              historyMessages.push(...anchored);
            }
          }
          const shouldRecoverFromHistory = shouldRecoverFromHistoryRef.current;
          const prevMessages = messagesRef.current;
          const shouldReplaceWithHistory = shouldReplaceLocalWithServerHistory(
            prevMessages,
            historyMessages,
            shouldRecoverFromHistory
          );
          // Tier 2b: skip the destructive staged remount when an activeRun
          // signal is in play. The staged path uses a setTimeout(0) to
          // remount, but drainBuffer fires synchronously — so buffered
          // chunks would land on stale state and then be wiped by the
          // deferred stage. activeRun semantically means "the in-flight
          // turn IS the truth, don't tear down state in a way that loses
          // the resume buffer", so we take the synchronous setMessages
          // path which keeps drain consistent with reconcile.
          const shouldStageReplace =
            shouldReplaceWithHistory &&
            prevMessages.length > 0 &&
            !activeRun &&
            (historyMessages.length < prevMessages.length || prevMessages.some((m) => m.error));

          // Tier 2b: drain helper — runs once history has been applied
          // (either branch below) so buffered chunks merge into the
          // freshly-reconciled message list, including the activeRun-
          // anchored assistant turn.
          const drainBuffer = (discardStale = false) => {
            pendingHistoryRef.current = false;
            const buffered = frameBufferRef.current;
            frameBufferRef.current = [];
            // When the run is no longer in-flight (no activeRun) AND the server
            // history already ends in the persisted assistant reply, the frames
            // we buffered for that turn are stale: replaying them would append a
            // second, suffix-only assistant bubble next to the persisted one
            // (the run completed during the history fetch — the complete-before-
            // history reload race). Drop them. A still-streaming run whose first
            // chunk hasn't landed also has no activeRun signal, but its history
            // ends in the USER turn (reply not persisted yet) — `discardStale`
            // is false there, so its buffered chunks still drain and build the
            // bubble.
            if (discardStale) return;
            for (const frame of buffered) {
              processFrame(frame);
            }
          };
          // Stale iff the turn is done server-side (no activeRun) and its reply
          // is already in history. Reads the snapshot taken before the anchoring
          // blocks: `!activeRun` used to short-circuit before the only mutation
          // there was, but the stopped-reply anchor (#978) runs on the
          // `!activeRun` side, so the mutated list is no longer a safe reading.
          const bufferIsStale = !activeRun && serverHistoryEndsInAssistant;

          if (shouldStageReplace) {
            stageDestructiveHistoryReconcile(historyMessages);
            shouldRecoverFromHistoryRef.current = false;
            setIsHistoryLoaded(true);
            drainBuffer(bufferIsStale);
            return;
          }

          setMessages((prev) => {
            if (prev.length === 0) {
              return capMessages(historyMessages);
            }
            // After reconnects, replace local messages with canonical history
            // from the server. The conditions are gathered in
            // shouldReplaceLocalWithServerHistory above — see that helper's
            // doc for the full rationale (esp. the issue #310 fix for an
            // acked-user-but-no-chunk window). We intentionally replace even
            // if the last local message is a synthetic disconnect-error
            // bubble, because the server's history is the ground truth.
            //
            // The helper is re-evaluated here against React's `prev` (not
            // `messagesRef.current` from the outer scope) because under
            // concurrent rendering the two snapshots can diverge — a stale
            // outer evaluation must never override what React holds as the
            // current authoritative state inside the setter.
            if (
              shouldReplaceLocalWithServerHistory(prev, historyMessages, shouldRecoverFromHistory)
            ) {
              const next = capMessages(historyMessages);
              // Never let this synchronous (un-gated) replace SHRINK the rendered
              // list. assistant-ui renders `thread.messages.length` message
              // components keyed by INDEX; if the array gets shorter while
              // <ThreadPrimitive.Messages> is mounted, a trailing-index child
              // re-renders (via its own store subscription) before React drops it
              // and reads `tapClientLookup.get({ index })` out of bounds — the
              // intermittent "Index N out of bounds (length: N)" tab-refocus
              // crash (#510) that survived the placeholder (#470) and anchor fixes.
              //
              // Genuine shrinks are supposed to go through
              // stageDestructiveHistoryReconcile (the isReconcilingMessages
              // unmount gate), but that staging is SKIPPED whenever an `activeRun`
              // is in play — and a mid-run refocus can legitimately hand us a
              // server history SHORTER than the rich local list (the in-flight
              // reply isn't persisted yet, or OpenClaw history is transiently
              // empty during a restart — see client-router.ts handleHistory's
              // `messages: [], sessionKnown: true, activeRun` branch). In every
              // such case the local list is the more-complete view, so keep it:
              // isRunning was already preserved by the activeRun block above and
              // future chunks still merge into the trailing assistant by id. This
              // also guards the concurrent-render case where `prev` is longer than
              // the messagesRef snapshot the staging decision used.
              //
              // Keeping `prev` must still resume the in-flight reply: the words
              // streamed while this tab was not listening exist only in the
              // anchor's `partialContent`, and the deltas still to come start
              // where it ends.
              if (next.length < prev.length) {
                return resumeAnchor ? resumeInflightReplyInLocal(prev, resumeAnchor) : prev;
              }
              return next;
            }
            return prev;
          });
          shouldRecoverFromHistoryRef.current = false;
          // Reconcile any in-flight "sending" messages against server history.
          // Route through the reducer so matching logic is centralised.
          dispatchMessages({
            type: "history-reconcile",
            history: serverMessages.map((m) => ({ role: m.role, content: m.content })),
          });
          setIsHistoryLoaded(true);
          drainBuffer(bufferIsStale);
          return;
        }

        if (data.type === "liveness") {
          // Authoritative run-liveness from the server (which gets it from the
          // OpenClaw gateway). This is the ONLY source of a terminal failure
          // verdict — the client no longer guesses failure from silence or a
          // timer. Map the wire state onto the liveness machine; the machine's
          // cardinal rule guarantees `failed` can only ever come from a
          // `failed` event (see liveness-state.ts).
          const state = data.state as "responding" | "completed" | "failed";
          if (state === "responding") {
            dispatchLiveness({ type: "started" });
          } else if (state === "completed") {
            dispatchLiveness({ type: "completed" });
          } else if (state === "failed") {
            const reason =
              typeof data.reason === "string" && data.reason.trim().length > 0
                ? data.reason
                : "The agent run ended without a response.";
            dispatchLiveness({ type: "failed", reason });
            // Surface the terminal failure bubble — but only if no richer
            // authoritative `error` bubble is already shown. The server emits
            // BOTH an `error` frame (rich provider/model/format detail) AND a
            // `liveness: failed` frame for a real provider error; the `error`
            // arrives first, so this guard keeps that detailed bubble instead
            // of clobbering it with a generic one. When the failure comes from
            // a path that emits ONLY a liveness verdict (the reconnect
            // `agentWait` oracle, an abandoned run), there is no error bubble
            // and this injects the generic one. The placeholder swap keeps the
            // isRunning flip below count-neutral (#470).
            isRunningRef.current = false;
            setIsRunning(false);
            inflightRunIdRef.current = null;
            if (delayTimerRef.current) {
              clearTimeout(delayTimerRef.current);
              delayTimerRef.current = null;
            }
            // Capture the retry classification synchronously — reading
            // hasReceivedChunkRef inside the (deferred) setMessages updater
            // would see whatever a later frame left it as. Like the `error`
            // handler, the flag itself is reset by the next turn's onNew/retry.
            const retryReason = hasReceivedChunkRef.current
              ? ("partial_stream_failure" as const)
              : ("send_failure" as const);
            setMessages((prev) => {
              if (prev.some((m) => m.error)) return prev;
              return capMessages(
                replaceTrailingPlaceholder(prev, {
                  id: uuid(),
                  role: "assistant",
                  content: "",
                  error: { message: reason },
                  retryable: true,
                  retryReason,
                })
              );
            });
          }
          return;
        }

        if (data.type === "ack") {
          // Cancel the pending timeout timer before dispatching the ack
          const clientMessageId = data.clientMessageId as string;
          const ackTimer = pendingAckTimers.current.get(clientMessageId);
          if (ackTimer !== undefined) {
            clearTimeout(ackTimer);
            pendingAckTimers.current.delete(clientMessageId);
          }
          // Transition user message sending → sent
          dispatchMessages({ type: "ack", clientMessageId });
          return;
        }

        if (data.type === "thinking") {
          // Server keep-alive: defeats browser/proxy WebSocket idle
          // timeouts during long pauses (e.g. local Ollama tool-use loops).
          // Also cancel any pending ack timers — OpenClaw is clearly processing
          // this session so the message was received.
          for (const timer of pendingAckTimers.current.values()) {
            clearTimeout(timer);
          }
          pendingAckTimers.current.clear();
          isRunningRef.current = true;
          setIsRunning(true);
          return;
        }

        if (data.type === "chunk") {
          // Cancel pending ack timers — receiving a chunk proves OpenClaw got the
          // message, so the ack timeout would be a false positive if it fired now.
          for (const timer of pendingAckTimers.current.values()) {
            clearTimeout(timer);
          }
          pendingAckTimers.current.clear();
          isRunningRef.current = true;
          hasReceivedChunkRef.current = true;
          setIsRunning(true);

          if (delayTimerRef.current) {
            clearTimeout(delayTimerRef.current);
            delayTimerRef.current = null;
          }
          setIsDelayed(false);

          // Drop whatever the resume seed already shows (see resumeCursorRef). A
          // frame without `offset` is applied whole, as before.
          let content: string = data.content;
          const cursor = resumeCursorRef.current;
          if (cursor && cursor.messageId === data.messageId && typeof data.offset === "number") {
            content = content.slice(Math.max(0, cursor.length - data.offset));
            cursor.length = Math.max(cursor.length, data.offset + data.content.length);
          }
          if (content === "") return;

          setMessages((prev) => {
            // A successful chunk auto-dismisses any prior error bubble — the
            // retry succeeded, so the previous failure no longer reflects state.
            let filtered = prev.filter((m) => !m.error);
            // Right after a retry, drop any trailing partial assistant from the
            // interrupted previous turn so the UI matches what OpenClaw actually
            // persisted. Only fires on the first chunk of the new turn.
            if (trimTrailingOnNextChunkRef.current) {
              trimTrailingOnNextChunkRef.current = false;
              const lastUserIdx = filtered.map((m) => m.role).lastIndexOf("user");
              if (lastUserIdx >= 0) {
                filtered = filtered.slice(0, lastUserIdx + 1);
              }
            }
            // Merge the chunk into the assistant message with this id wherever
            // it sits (not just the trailing one) — see merge-chunk.ts. On
            // streaming-resume the relabeled in-flight message can be non-last,
            // and appending a second message with the same id crashes
            // assistant-ui. This is the root-cause complement to the dedupeById
            // guard applied before the runtime.
            return capMessages(
              mergeOrAppendChunk(filtered, {
                id: data.messageId,
                role: "assistant",
                content,
                timestamp: new Date().toISOString(),
              })
            );
          });
        }

        if (data.type === "file") {
          // Agent → user file delivery (#703). A plugin handed the user a file
          // mid-run; attach the chip to the assistant message this run is
          // streaming into (creating a content-less bubble if the file lands
          // before any text). The bytes are fetched lazily from the artifacts
          // route by the chip component.
          setMessages((prev) =>
            capMessages(
              attachDeliveredFile(prev, {
                id: data.messageId,
                filename: data.filename,
                mimeType: data.mimeType,
              })
            )
          );
        }

        if (data.type === "model_switch") {
          setMessages((prev) =>
            capMessages(
              markAnsweredBy(prev, data.messageId, {
                fromModel: typeof data.fromModel === "string" ? data.fromModel : null,
                toModel: data.toModel,
                reason: data.reason,
              })
            )
          );
        }

        if (data.type === "done") {
          // Per-turn done: only marks the end of one assistant turn.
          // The spinner is NOT cleared here — only "complete" terminates
          // the entire stream. Tool-use loops produce one "done" per turn.
          // Intentionally a no-op for isRunning.
        }

        if (data.type === "complete") {
          if (delayTimerRef.current) {
            clearTimeout(delayTimerRef.current);
            delayTimerRef.current = null;
          }
          setIsDelayed(false);
          isRunningRef.current = false;
          hasReceivedChunkRef.current = false;
          setIsRunning(false);
          // Tier 2b: the run finished cleanly. Drop the in-flight runId
          // so the next turn's activeRun signal (if any) replaces it.
          inflightRunIdRef.current = null;
          // #978: the terminator BOUNDS the error suppression below. The frame
          // it guards against is the abort's own error racing the server's
          // knowledge of the click, and the server sends that error before this
          // `complete` — so anything arriving after it is about a different
          // event and must reach the user. Left unbounded, a tab that stopped a
          // reply and was then left open would silently drop every later error.
          cancelledTurnRef.current = false;
        }

        if (data.type === "error") {
          if (delayTimerRef.current) {
            clearTimeout(delayTimerRef.current);
            delayTimerRef.current = null;
          }
          setIsDelayed(false);

          // #978: this turn was stopped by the user. A terminal error for it is
          // the abort itself arriving the long way round — surfacing it would
          // blame the provider for the user's own click, and the error bubble
          // is also what flips the destructive-reconcile predicate that then
          // discards the partial reply. `PROTOCOL_OUTDATED` is deliberately
          // BELOW this: it is about the bundle, not about this turn, and it
          // stays actionable no matter what the user just pressed.
          if (cancelledTurnRef.current && data.code !== "PROTOCOL_OUTDATED") {
            isRunningRef.current = false;
            setIsRunning(false);
            inflightRunIdRef.current = null;
            return;
          }

          // PROTOCOL_OUTDATED: the server rejected a legacy frame shape.
          // Surface a persistent reload toast — the tab needs the new bundle
          // before the user can send anything. Resetting hasReceivedChunkRef
          // ensures a follow-up retry classifies as "send_failure", not
          // "partial_stream_failure" (issue #324).
          if (data.code === "PROTOCOL_OUTDATED") {
            toast("Protocol outdated. Please reload the page.", {
              description: "Your client is using an old message format.",
              action: { label: "Reload", onClick: () => window.location.reload() },
              duration: Infinity,
            });
            isRunningRef.current = false;
            hasReceivedChunkRef.current = false;
            setIsRunning(false);
            return;
          }

          // Defense-in-depth: validate the model-unavailable payload before it
          // reaches the dedicated bubble, so a stale or malformed frame can't
          // render garbage (undefined model / httpStatus). On parse failure
          // the bare providerError still surfaces via the generic bubble.
          const modelUnavailableParsed = data.modelUnavailable
            ? modelUnavailableErrorSchema.safeParse(data.modelUnavailable)
            : null;
          const modelUnavailable = modelUnavailableParsed?.success
            ? modelUnavailableParsed.data
            : undefined;

          // All attachment-related server error codes map onto the dedicated
          // "Invalid file" UI so the user sees the server's actionable message
          // instead of a generic "unknown error" fallback (issue #324).
          //
          // Matched by prefix rather than enumerated: the list was a
          // hand-maintained mirror of client-router's `code:` literals, and a
          // new one added there (`attachment_file_missing`, #1195) would
          // silently fall through to "An unknown error occurred." — the exact
          // fallback #324 removed. Every code Pinchy emits for this family is
          // namespaced `attachment_`, and nothing else in the protocol is.
          const isAttachmentErrorCode =
            typeof data.code === "string" && data.code.startsWith("attachment_");

          // `policy_` codes are refusals by an instance policy (a member's
          // personal agent switched off, a budget used up). Nothing the user
          // can retry will change the answer — only an admin can — so the
          // bubble carries the server's explanation and no Retry button.
          // Matched by prefix for the same reason as `attachment_` above.
          const isPolicyRefusal = typeof data.code === "string" && data.code.startsWith("policy_");

          const error: ChatError = data.providerError
            ? {
                agentName: data.agentName,
                providerError: data.providerError,
                hint: data.hint,
                modelUnavailable,
                sideEffects: data.sideEffects,
              }
            : isAttachmentErrorCode
              ? { attachmentInvalid: true, message: data.message }
              : { message: data.message || "An unknown error occurred." };

          setMessages((prev) =>
            capMessages(
              // Remove any existing error bubble — only one error is ever shown
              // at a time to avoid stacking after repeated retries. The new
              // bubble takes a trailing in-flight placeholder's slot so the
              // isRunning flip below stays count-neutral.
              replaceTrailingPlaceholder(
                prev.filter((m) => !m.error),
                {
                  id: uuid(),
                  role: "assistant",
                  content: "",
                  error,
                  ...(isPolicyRefusal
                    ? {}
                    : {
                        retryable: true,
                        retryReason: hasReceivedChunkRef.current
                          ? ("partial_stream_failure" as const)
                          : ("send_failure" as const),
                      }),
                }
              )
            )
          );
          isRunningRef.current = false;
          setIsRunning(false);
          // Clear the in-flight runId so a follow-up retry's activeRun
          // signal can replace it cleanly.
          inflightRunIdRef.current = null;
        }
      };

      ws.onmessage = (event) => {
        if (connectionAgentId !== agentIdRef.current || wsRef.current !== ws) return;
        if (servedSocketRef.current !== ws) {
          servedSocketRef.current = ws;
          reconnectAttemptRef.current = 0;
          // Flush any message that was queued while disconnected/connecting.
          if (pendingMessageRef.current) {
            ws.send(pendingMessageRef.current);
            pendingMessageRef.current = null;
            setHasQueuedMessage(false);
          }
        }
        try {
          const data = JSON.parse(event.data);
          // Any frame proves the connection is alive and being served.
          if (pongDeadlineRef.current) {
            clearTimeout(pongDeadlineRef.current);
            pongDeadlineRef.current = null;
          }
          if (data.type === "pong") {
            everPongedRef.current = true;
            connectionPongedRef.current = true;
            probeOutstandingRef.current = false;
            setConnectionRejection(null);
            return;
          }
          // A server that predates `ping` routes it like a chat message and
          // answers with one of these code-less errors. It answers the probe,
          // not the user: swallow it and stop pinging.
          if (
            probeOutstandingRef.current &&
            data.type === "error" &&
            data.code === undefined &&
            (data.message === UNKNOWN_FRAME_ERROR_MESSAGE || data.message === "Agent not found")
          ) {
            probeOutstandingRef.current = false;
            pingUnsupportedRef.current = true;
            return;
          }
          setConnectionRejection(null);
          processFrame(data);
        } catch {
          // Ignore unparseable messages
        }
      };

      wsRef.current = ws;
    }

    connectRef.current = connect;
    reconnectNowRef.current = reconnectNow;
    connect();
    const watchdogTimer = setInterval(watchdogTick, WATCHDOG_INTERVAL_MS);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", handlePageShow);
    document.addEventListener("freeze", handlePageHide);
    document.addEventListener("resume", handlePageShow);
    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    window.addEventListener("focus", handleFocus);

    return () => {
      mountedRef.current = false;
      if (connectRef.current === connect) {
        connectRef.current = null;
      }
      if (reconnectNowRef.current === reconnectNow) {
        reconnectNowRef.current = null;
      }
      clearInterval(watchdogTimer);
      stopConnectionTimers();
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", handlePageShow);
      document.removeEventListener("freeze", handlePageHide);
      document.removeEventListener("resume", handlePageShow);
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("focus", handleFocus);
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      if (hiddenGraceTimerRef.current) {
        clearTimeout(hiddenGraceTimerRef.current);
        hiddenGraceTimerRef.current = null;
      }
      clearReconcileTimers();
      clearHistoryWatchdog();
      if (delayTimerRef.current) {
        clearTimeout(delayTimerRef.current);
      }
      // Clear all pending ack timers to avoid memory leaks and stale dispatches.
      // Use the snapshot captured at effect start (see comment above) — the ref
      // is never reassigned, so the snapshot points to the same Map.
      for (const timer of ackTimers.values()) {
        clearTimeout(timer);
      }
      ackTimers.clear();
      // Released, not just closed: the next effect's connect() must not see it
      // as the live socket while its close is still in flight.
      const ws = wsRef.current;
      wsRef.current = null;
      ws?.close();
    };
    // chatId (#508) is intentionally in the deps: switching the chat must tear
    // down the old WS and reconnect so the fresh connect() sends a history
    // frame for the new chat's session key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, chatId]);

  // Auto-recovery: when OpenClaw becomes reachable again after being unavailable,
  // re-request history so the session is populated with any messages that arrived
  // while we were offline (e.g. OpenClaw cold-cache scenario from Task 1).
  // Only fires on the rising edge (false → true) and only after history has already
  // been loaded once — this prevents double-requesting on the initial connect where
  // ws.onopen already sends the history frame.
  const fullyConnected = isConnected && isOpenClawConnected;
  const prevFullyConnectedRef = useRef(fullyConnected);
  useEffect(() => {
    const wasConnected = prevFullyConnectedRef.current;
    prevFullyConnectedRef.current = fullyConnected;
    // Skip the initial render (no transition yet)
    if (wasConnected === fullyConnected) return;
    // Rising edge: was disconnected/unavailable, is now fully connected
    if (fullyConnected && !wasConnected && isHistoryLoaded) {
      wsRef.current?.send(JSON.stringify({ type: "history", agentId, ...(chatId && { chatId }) }));
    }
  }, [fullyConnected, isHistoryLoaded, agentId, chatId]);

  /**
   * Send a JSON-serialised payload over the WebSocket if it's open, otherwise
   * queue it for delivery on the first frame of the next connection the server
   * accepts (see `servedSocketRef`).
   */
  const sendOrQueue = useCallback(
    (payload: string) => {
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN) {
        // A user-initiated send proves the client is interactive — i.e. past the
        // initial history-load window (the composer is gated on isHistoryLoaded).
        // The pre-history buffer (armed on every open) must therefore be disarmed
        // now so THIS turn's chunks stream straight through instead of waiting for
        // a history response that won't come mid-turn. A resuming reload never
        // sends, so its buffer stays armed until the history response drains the
        // raced-ahead deltas onto the anchored prefix. Only disarm when nothing is
        // buffered — the gated composer can't produce a real pre-history backlog,
        // and this guarantees such a backlog is never silently dropped.
        if (pendingHistoryRef.current && frameBufferRef.current.length === 0) {
          pendingHistoryRef.current = false;
          // The deadline goes with the buffer (#956): nothing is waiting on a
          // history frame any more, and a watchdog left armed would tear down a
          // perfectly healthy socket in the middle of this turn.
          clearHistoryWatchdog();
        }
        ws.send(payload);
      } else {
        pendingMessageRef.current = payload;
        setHasQueuedMessage(true);
        if (
          ws?.readyState === WebSocket.CONNECTING ||
          ws?.readyState === WebSocket.CLOSING ||
          reconnectTimerRef.current
        ) {
          return;
        }
        connectRef.current?.();
      }
    },
    [clearHistoryWatchdog]
  );

  const onNew = useCallback(
    async (message: AppendMessage) => {
      const textParts = message.content.filter((part) => part.type === "text");
      const text = textParts.map((part) => ("text" in part ? part.text : "")).join("");

      // Image/PDF attachments come in via the two-phase upload pipeline
      // (`addPendingUpload`) — they are NOT carried in the message content.
      // The only attachments we look at here are text/code files that the
      // SimpleTextAttachmentAdapter inlines as additional text parts (already
      // concatenated into `text` above).
      const readyUploads = pendingUploads.filter((u) => u.state === "ready");
      const attachmentIds = readyUploads
        .map((u) => u.uploadId)
        .filter((id): id is string => Boolean(id));

      // Slash-command intercept (#611): a leading `/<command>` runs a handler
      // against capabilities Pinchy already has instead of dispatching to the
      // model. Only intercept standalone commands (no attachments) — a command
      // alongside a file is treated as a captioned message. Unknown
      // leading-slash text falls through (parseSlashCommand returns null) and
      // is sent normally.
      if (attachmentIds.length === 0) {
        const slash = parseSlashCommand(text);
        if (slash) {
          onSlashCommandRef.current?.(slash);
          return;
        }
      }

      if (!text.trim() && attachmentIds.length === 0) return;
      setPayloadRejected(false);

      const clientMessageId = uuid();

      // Add the user message directly with status: "sending" and an ISO timestamp
      // for display. The reducer is used only for status transitions (ack, timeout,
      // etc.) on already-added messages — not for the initial insertion, so we keep
      // the hook's string timestamp format intact.
      setMessages((prev) =>
        capMessages([
          ...prev,
          {
            id: clientMessageId,
            role: "user",
            content: text,
            timestamp: new Date().toISOString(),
            status: "sending",
            ...(readyUploads.length > 0 && {
              files: readyUploads.map((u) => ({
                // The name on disk (#1199) — see PendingUpload.storedFilename.
                // The fallback only covers a chip that reached "ready" before
                // this field existed; a live upload always carries it.
                filename: u.storedFilename ?? u.file.name,
                mimeType: u.file.type,
              })),
            }),
            ...(attachmentIds.length > 0 && { attachmentIds }),
          },
          // In-flight assistant placeholder: keeps the list ending in an
          // assistant for the whole run, so assistant-ui never injects its
          // optimistic message — whose removal on ANY isRunning→false flip
          // shrank the rendered count and crashed the view with
          // tapClientLookup (v0.5.7 tab-refocus production incident). The
          // first chunk adopts this message (id + content) via
          // mergeOrAppendChunk; terminal bubbles replace it via
          // replaceTrailingPlaceholder.
          {
            id: uuid(),
            role: "assistant",
            content: "",
            timestamp: new Date().toISOString(),
          },
        ])
      );

      isRunningRef.current = true;
      hasReceivedChunkRef.current = false;
      setIsRunning(true);
      // #978: the previous turn's stopped reply is now settled history as far
      // as this client is concerned — it sits in the local list, and the next
      // reconcile must be free to correct it like any other message.
      cancelledTurnRef.current = false;
      stoppedReplyRef.current = null;
      // A new turn starts — drive the liveness machine to `responding`. This
      // clears any prior failure/slow state so a fresh send always starts clean.
      dispatchLiveness({ type: "started" });

      // Start delay hint timer
      if (delayTimerRef.current) {
        clearTimeout(delayTimerRef.current);
      }
      delayTimerRef.current = setTimeout(() => {
        setIsDelayed(true);
        dispatchLiveness({ type: "slowHint" });
      }, DELAY_HINT_MS);

      const payload = JSON.stringify({
        type: "message",
        content: text,
        ...(attachmentIds.length > 0 && { attachmentIds }),
        agentId,
        ...(chatId && { chatId }),
        clientMessageId,
      });

      sendOrQueue(payload);

      // Clear sent uploads and revoke their object URLs
      if (readyUploads.length > 0) {
        const sentIds = new Set(readyUploads.map((u) => u.localId));
        setPendingUploads((prev) => {
          prev
            .filter((u) => sentIds.has(u.localId))
            .forEach((u) => {
              if (u.objectUrl) URL.revokeObjectURL(u.objectUrl);
            });
          return prev.filter((u) => !sentIds.has(u.localId));
        });
      }

      // Start a 10-second ack timeout. If no ack arrives before the timer
      // fires, dispatch a "timeout" action to transition the message to "failed".
      // Note: isRunning is NOT reset here — the ack timeout only covers message
      // delivery status. isRunning resets only on complete/error/disconnect/stuck.
      const ackTimer = setTimeout(() => {
        pendingAckTimers.current.delete(clientMessageId);
        dispatchMessages({ type: "timeout", clientMessageId });
      }, 10_000);
      pendingAckTimers.current.set(clientMessageId, ackTimer);
    },
    [agentId, chatId, dispatchMessages, dispatchLiveness, sendOrQueue, pendingUploads] // setPendingUploads is stable (useState setter)
  );

  // Stop button (#550). assistant-ui calls this when the user cancels an
  // in-flight run. We tell the server to abort the OpenClaw-side run (so it
  // stops generating and the session lane lock is released — upstream
  // openclaw#42172) and optimistically end the turn client-side.
  // `async` purely to satisfy assistant-ui's `onCancel: () => Promise<void>`
  // signature — the body is synchronous (the abort is fire-and-forget over the
  // WS and the state resets are immediate); there is nothing to await.
  const onCancel = useCallback(async () => {
    // Only meaningful while connected: if the socket is down there is no run
    // to reach, and the disconnect/watchdog path already tears it down. We do
    // NOT queue the abort — a deferred abort against a reconnected socket would
    // target whatever run exists later, which is not what the user asked to stop.
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "abort", agentId, ...(chatId && { chatId }) }));
    }
    // Optimistically end the turn so the stop button flips back to send
    // immediately. The server's terminal `complete` frame (emitted after the
    // synthetic post-abort `done`) confirms this and is idempotent with the
    // reset below.
    if (delayTimerRef.current) {
      clearTimeout(delayTimerRef.current);
      delayTimerRef.current = null;
    }
    setIsDelayed(false);
    // #978: remember the words already on screen BEFORE clearing isRunning.
    // Clearing it is what re-opens `requestHistoryCatchup`, and the server's
    // history for an aborted run does not contain this reply — so without a
    // local copy the next poke or window focus adopts a shorter history and the
    // partial disappears. That is the flake behind 19-chat-stop-button.
    const trailing = messagesRef.current[messagesRef.current.length - 1];
    stoppedReplyRef.current =
      trailing?.role === "assistant" && trailing.content.length > 0 && !trailing.error
        ? { id: trailing.id, content: trailing.content, timestamp: trailing.timestamp }
        : null;
    cancelledTurnRef.current = true;
    isRunningRef.current = false;
    hasReceivedChunkRef.current = false;
    setIsRunning(false);
    inflightRunIdRef.current = null;
    // A user stop is a clean end of turn (partial reply preserved), not a
    // failure — drive liveness to completed so no error UI shows.
    dispatchLiveness({ type: "completed" });
  }, [agentId, chatId, dispatchLiveness]);

  const onRetryContinue = useCallback(
    (reason: "orphan" | "partial_stream_failure" | "send_failure") => {
      // All retry reasons go through the resend path — the OpenClaw Gateway
      // requires `message: NonEmptyString` on every agent request, so there's
      // no "continue from session history without a new message" mode. The
      // reason is threaded through the message frame so the audit log
      // distinguishes orphan / partial_stream_failure / send_failure retries.
      const lastUserMsg = [...messages].reverse().find((m) => m.role === "user");
      if (!lastUserMsg) return;

      if (lastUserMsg.status === "failed") {
        dispatchMessages({ type: "retry-resend", clientMessageId: lastUserMsg.id });
      }

      isRunningRef.current = true;
      hasReceivedChunkRef.current = false;
      trimTrailingOnNextChunkRef.current = true;
      setIsRunning(true);
      // #978: a retry is a new turn, and it explicitly discards the trailing
      // partial (`trimTrailingOnNextChunkRef`). Holding either stop-related ref
      // past this point would re-anchor a reply the retry just replaced, and
      // swallow the retry's own errors.
      stoppedReplyRef.current = null;
      cancelledTurnRef.current = false;
      // A retry starts a fresh turn — clear any prior failed/slow liveness.
      dispatchLiveness({ type: "started" });

      const payload = JSON.stringify({
        type: "message",
        agentId,
        ...(chatId && { chatId }),
        content: lastUserMsg.content,
        // Re-send the attachments with the message they belong to (#1195).
        // Without this the retry delivered the text alone and the agent was
        // asked about files it had never been handed.
        ...((lastUserMsg.attachmentIds?.length ?? 0) > 0 && {
          attachmentIds: lastUserMsg.attachmentIds,
        }),
        clientMessageId: lastUserMsg.id,
        isRetry: true,
        retryReason: reason,
      });

      sendOrQueue(payload);
    },
    [agentId, chatId, messages, dispatchMessages, dispatchLiveness, sendOrQueue]
  );

  const onRetryResend = useCallback(
    (messageId: string) => {
      // Find the failed message — bail out if not found or not in failed state
      const failedMsg = messages.find((m) => m.id === messageId && m.status === "failed");
      if (!failedMsg) return;

      // Flip status back to "sending"
      dispatchMessages({ type: "retry-resend", clientMessageId: messageId });

      isRunningRef.current = true;
      setIsRunning(true);
      // A retry starts a fresh turn — clear any prior failed/slow liveness.
      dispatchLiveness({ type: "started" });

      // Start delay hint timer
      if (delayTimerRef.current) {
        clearTimeout(delayTimerRef.current);
      }
      delayTimerRef.current = setTimeout(() => {
        setIsDelayed(true);
        dispatchLiveness({ type: "slowHint" });
      }, DELAY_HINT_MS);

      // Re-send the WS frame with the SAME clientMessageId and original content
      const payload = JSON.stringify({
        type: "message",
        agentId,
        ...(chatId && { chatId }),
        content: failedMsg.content,
        // Same reason as onRetryContinue (#1195). This path matters more, not
        // less: the message never reached the server, so its uploads are still
        // `staged` and the agent has never seen them at all.
        ...((failedMsg.attachmentIds?.length ?? 0) > 0 && {
          attachmentIds: failedMsg.attachmentIds,
        }),
        clientMessageId: messageId,
        isRetry: true,
      });

      sendOrQueue(payload);

      // Restart the 10s ack timer
      const ackTimer = setTimeout(() => {
        pendingAckTimers.current.delete(messageId);
        dispatchMessages({ type: "timeout", clientMessageId: messageId });
      }, 10_000);
      pendingAckTimers.current.set(messageId, ackTimer);
    },
    [agentId, chatId, messages, dispatchMessages, dispatchLiveness, sendOrQueue]
  );

  // Fire-and-forget: the upload's outcome is driven entirely through the
  // `pendingUploads` state machine (uploading → ready / failed). Callers
  // (PinchyAttachmentButton for picked files, PinchyDropZone for dropped,
  // PinchyComposerInput for pasted, ShareIntake for the /share hand-off)
  // iterate over their files and never await — so the public signature is
  // `void`, not `Promise<void>`. All async work lives inside the IIFE below.
  const addPendingUpload = useCallback(
    (file: File): void => {
      // Refuse the 11th-and-beyond attachment client-side. Server-side
      // `attachmentIdsSchema` already enforces this on the WS frame, but
      // checking here saves the upload bandwidth and gives an inline toast
      // BEFORE the user spends seconds staging a file the server will reject.
      // Counts everything except `failed` rows — those are visible chips the
      // user can remove or retry, but they don't end up in the WS frame.
      const activeCount = pendingUploadsRef.current.filter((u) => u.state !== "failed").length;
      if (activeCount >= MAX_ATTACHMENTS_PER_MESSAGE) {
        toast.error(`Too many attachments (max ${MAX_ATTACHMENTS_PER_MESSAGE})`);
        return;
      }

      // Reject an oversize NON-image file up front — same rationale as the count
      // check above: a clear toast immediately, instead of uploading the whole
      // file just to surface a truncated 413 on a failed chip. Images are exempt
      // (compressed below the cap before upload), so they fall through.
      const sizeError = oversizeAttachmentError(file);
      if (sizeError) {
        toast.error(sizeError);
        return;
      }

      const localId = crypto.randomUUID();
      const objectUrl = URL.createObjectURL(file);

      const upload: PendingUpload = {
        localId,
        file,
        objectUrl,
        state: "uploading",
        progress: 0,
      };

      setPendingUploads((prev) => [...prev, upload]);

      void (async () => {
        // Images need to be shrunk client-side because OpenClaw silently
        // converts anything over its 2 MB inline threshold into a text-only
        // marker that the model can't actually read. PDFs (and any other
        // non-image MIME) go through untouched — they're served from disk to
        // the agent's built-in `pdf` tool, not inlined.
        let fileToUpload = file;
        if (file.type.startsWith("image/")) {
          const result = await compressImageForChat(file);
          if (!result.ok && result.file.size > CLIENT_IMAGE_COMPRESSION_TARGET_BYTES) {
            URL.revokeObjectURL(objectUrl);
            setPendingUploads((prev) =>
              prev.map((u) =>
                u.localId === localId
                  ? {
                      ...u,
                      state: "failed" as const,
                      objectUrl: "",
                      error:
                        "Couldn't process this image format. Please convert it to JPEG, PNG, or WebP and try again.",
                    }
                  : u
              )
            );
            return;
          }
          fileToUpload = result.file;
        }

        const controller = new AbortController();
        uploadControllersRef.current.set(localId, controller);

        try {
          const response = await uploadAttachment(
            agentId,
            draftId,
            fileToUpload,
            (progress) => {
              setPendingUploads((prev) =>
                prev.map((u) => (u.localId === localId ? { ...u, progress } : u))
              );
            },
            controller.signal
          );
          // Keep `objectUrl` alive: the file is only promoted from .staging/
          // to uploads/ on WS send, so a /api/agents/.../uploads/<name> URL
          // would 404 until then. The chip continues to render the blob URL
          // while the user composes. Revoke happens on remove or after send.
          setPendingUploads((prev) =>
            prev.map((u) =>
              u.localId === localId
                ? {
                    ...u,
                    state: "ready",
                    uploadId: response.id,
                    storedFilename: response.filename,
                    progress: 100,
                  }
                : u
            )
          );
        } catch (err: unknown) {
          // If the rejection is a cancellation triggered by `removePendingUpload`,
          // the row has already been spliced out of `pendingUploads` — the `map`
          // below becomes a no-op and we don't leak a stale "failed" chip.
          setPendingUploads((prev) =>
            prev.map((u) =>
              u.localId === localId
                ? {
                    ...u,
                    state: "failed",
                    error: err instanceof Error ? err.message : "Upload failed",
                  }
                : u
            )
          );
        } finally {
          uploadControllersRef.current.delete(localId);
        }
      })();
    },
    [agentId, draftId] // uploadAttachment is a stable import, not in deps
  );

  const removePendingUpload = useCallback((localId: string) => {
    // Abort the in-flight upload (if any) so the user's upstream bandwidth
    // isn't consumed for a chip they just dismissed. The server's staged row
    // is left behind — the upload-GC sweeps it at expiry. .abort() is a no-op
    // if the XHR has already settled, so this is safe for ready/failed rows
    // too.
    const controller = uploadControllersRef.current.get(localId);
    if (controller) {
      controller.abort();
      uploadControllersRef.current.delete(localId);
    }
    setPendingUploads((prev) => {
      const upload = prev.find((u) => u.localId === localId);
      // The image-compression-failure path clears `objectUrl` to "" to mark
      // it already-revoked; the truthy check skips re-revoking in that case.
      if (upload?.objectUrl) URL.revokeObjectURL(upload.objectUrl);
      return prev.filter((u) => u.localId !== localId);
    });
  }, []);

  const retryPendingUpload = useCallback(
    async (localId: string) => {
      const upload = pendingUploads.find((u) => u.localId === localId);
      if (!upload) return;

      setPendingUploads((prev) =>
        prev.map((u) =>
          u.localId === localId ? { ...u, state: "uploading", progress: 0, error: undefined } : u
        )
      );

      // Same compression dance as addPendingUpload — see notes there.
      let fileToUpload = upload.file;
      if (upload.file.type.startsWith("image/")) {
        const result = await compressImageForChat(upload.file);
        if (!result.ok && result.file.size > CLIENT_IMAGE_COMPRESSION_TARGET_BYTES) {
          if (upload.objectUrl) URL.revokeObjectURL(upload.objectUrl);
          setPendingUploads((prev) =>
            prev.map((u) =>
              u.localId === localId
                ? {
                    ...u,
                    state: "failed" as const,
                    objectUrl: "",
                    error:
                      "Couldn't process this image format. Please convert it to JPEG, PNG, or WebP and try again.",
                  }
                : u
            )
          );
          return;
        }
        fileToUpload = result.file;
      }

      const controller = new AbortController();
      uploadControllersRef.current.set(localId, controller);

      uploadAttachment(
        agentId,
        draftId,
        fileToUpload,
        (progress) => {
          setPendingUploads((prev) =>
            prev.map((u) => (u.localId === localId ? { ...u, progress } : u))
          );
        },
        controller.signal
      )
        .then((response) => {
          // See addPendingUpload — objectUrl stays alive so the chip preview
          // keeps working while the file is still staged on the server.
          setPendingUploads((prev) =>
            prev.map((u) =>
              u.localId === localId
                ? {
                    ...u,
                    state: "ready",
                    uploadId: response.id,
                    storedFilename: response.filename,
                    progress: 100,
                  }
                : u
            )
          );
        })
        .catch((err: unknown) => {
          setPendingUploads((prev) =>
            prev.map((u) =>
              u.localId === localId
                ? {
                    ...u,
                    state: "failed",
                    error: err instanceof Error ? err.message : "Upload failed",
                  }
                : u
            )
          );
        })
        .finally(() => {
          uploadControllersRef.current.delete(localId);
        });
    },
    [agentId, draftId, pendingUploads] // uploadAttachment is a stable import, not in deps
  );

  const hasInitialContent = messages.length > 0 || knownEmptyHistory;

  const convertedMessages = useMemo(() => {
    // Defense-in-depth: a duplicate message id crashes assistant-ui's
    // MessageRepository (and the whole chat view via the error boundary). The
    // streaming-resume reconcile can transiently produce one — never let it
    // reach assistant-ui. See dedupe-by-id.ts and the root-cause fix in the
    // history `activeRun` reconcile below.
    return dedupeById(messages.map(convertMessage));
  }, [messages]);

  const runtime = useExternalStoreRuntime({
    messages: convertedMessages,
    isRunning,
    convertMessage: (msg: ThreadMessageLike) => msg,
    onNew,
    onCancel,
    adapters: {
      attachments: attachmentAdapter,
    },
  });

  return {
    runtime,
    isRunning,
    isConnected,
    isDelayed,
    isHistoryLoaded,
    isReconcilingMessages,
    hasInitialContent,
    isOpenClawConnected,
    isOffline,
    connectionRejection,
    payloadRejected,
    historyTimedOut,
    retryHistory,
    // #583: whether an inline turn-failure bubble is currently in the thread.
    // The durable paused-error banner reads this (via the published bundle) to
    // suppress itself when the same failure is already shown inline.
    hasInlineError: messages.some((m) => m.error),
    onRetryContinue,
    onRetryResend,
    hasQueuedMessage,
    pendingUploads,
    addPendingUpload,
    removePendingUpload,
    retryPendingUpload,
  };
}
