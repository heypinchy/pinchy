import { UserMessageAttachments, ComposerAttachments } from "@/components/assistant-ui/attachment";
import { PinchyAttachmentButton } from "@/components/assistant-ui/pinchy-attachment-button";
import { PinchyDropZone } from "@/components/assistant-ui/pinchy-drop-zone";
import { PinchyComposerInput } from "@/components/assistant-ui/pinchy-composer-input";
import {
  useSlashCommandMenu,
  SlashCommandMenuList,
} from "@/components/assistant-ui/slash-command-menu";
import { ChatErrorMessage, type ChatError } from "@/components/assistant-ui/chat-error-message";
import { AttachmentPreview } from "@/components/assistant-ui/attachment-preview";
import { ChatImage } from "@/components/assistant-ui/chat-image";
import { MarkdownText } from "@/components/assistant-ui/markdown-text";
import { ToolFallback } from "@/components/assistant-ui/tool-fallback";
import { ThreadApprovals } from "@/components/thread-approvals";
import { TooltipIconButton } from "@/components/assistant-ui/tooltip-icon-button";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  ActionBarMorePrimitive,
  ActionBarPrimitive,
  AuiIf,
  ComposerPrimitive,
  ErrorPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import {
  AlertCircle,
  ArrowDownIcon,
  ArrowUpIcon,
  BookmarkIcon,
  BugIcon,
  CheckCircle,
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  FileText,
  Loader2,
  MoreHorizontalIcon,
  RotateCw,
  SquareIcon,
  X,
} from "lucide-react";
import { type FC, useState, useEffect, useRef, useContext } from "react";
import {
  AgentIdContext,
  ChatIdContext,
  AgentNameContext,
  CanEditAgentContext,
  RetryResendContext,
  RetryContinueContext,
  ChatStatusContext,
  PendingUploadsContext,
  AddPendingUploadContext,
  RemovePendingUploadContext,
  RetryPendingUploadContext,
  FileSourceContext,
} from "@/components/chat";
import { useChatSessionRetryHistory } from "@/components/chat-session-provider";
import { DiagnosticsExportDialog } from "@/components/diagnostics-export-dialog";
import { useAgentsContext } from "@/components/agents-provider";
import { normalizeStarterPrompts } from "@/lib/schemas/starter-prompts";
import {
  NewConversationPrompts,
  StarterPromptChips,
} from "@/components/assistant-ui/new-conversation";
import { Progress } from "@/components/ui/progress";
import type { PendingUpload } from "@/hooks/use-ws-runtime";
import { RetryButton } from "@/components/chat/retry-button";
import { GatedRetry } from "@/components/chat/gated-retry";
import { getDraft, saveDraft, draftKey, type Draft } from "@/lib/draft-store";
import { useShareIntake } from "@/components/share/use-share-intake";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { canOfferInstructionHandoff, stashInstructionDraft } from "@/lib/instruction-handoff";
import { KnowledgeFirstIndexNotice } from "@/components/chat/knowledge-first-index-notice";
import { AnsweredByNote } from "@/components/chat/answered-by-note";
import type { AnsweredBy } from "@/hooks/mark-answered-by";

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  const now = new Date();
  const isToday =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  if (isToday) {
    return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }
  return date.toLocaleDateString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const MessageTimestamp: FC = () => {
  const timestamp = useAuiState(
    ({ message: s }) => s.metadata?.custom?.timestamp as string | undefined
  );
  if (!timestamp) return null;
  return <span className="text-xs text-muted-foreground">{formatTimestamp(timestamp)}</span>;
};

const ThreadInner: FC<{ isReconcilingMessages: boolean }> = ({ isReconcilingMessages }) => {
  const agentId = useContext(AgentIdContext);
  return (
    <ThreadPrimitive.Viewport className="aui-thread-viewport relative flex flex-1 flex-col overflow-x-auto overflow-y-scroll scroll-smooth px-4 pt-4">
      {!isReconcilingMessages && (
        <>
          <AuiIf condition={(s) => s.thread.isEmpty}>
            <ThreadWelcome />
          </AuiIf>

          <ThreadPrimitive.Messages
            components={{
              UserMessage,
              AssistantMessage,
            }}
          />

          <NewConversationPrompts />

          {/* At the end of the conversation, because that is where the parked
              run stands (#1132). Inside the viewport rather than the sticky
              footer, so it scrolls with the thread like any other turn. */}
          <ThreadApprovals />
        </>
      )}

      <ThreadPrimitive.ViewportFooter className="aui-thread-viewport-footer sticky bottom-0 mx-auto mt-auto flex w-full max-w-(--thread-max-width) flex-col gap-4 overflow-visible rounded-t-3xl bg-background pb-4 md:pb-6">
        <ThreadScrollToBottom />
        {/* Above the composer, where it is read before the question it would
            otherwise answer "nothing found" to (#1280). */}
        {agentId && <KnowledgeFirstIndexNotice agentId={agentId} />}
        <Composer />
      </ThreadPrimitive.ViewportFooter>
    </ThreadPrimitive.Viewport>
  );
};

export const Thread: FC<{ isReconcilingMessages?: boolean }> = ({
  isReconcilingMessages = false,
}) => {
  return (
    <ThreadPrimitive.Root
      className="aui-root aui-thread-root @container flex h-full flex-col bg-background"
      style={{
        ["--thread-max-width" as string]: "44rem",
      }}
    >
      <ThreadInner isReconcilingMessages={isReconcilingMessages} />
    </ThreadPrimitive.Root>
  );
};

const ThreadScrollToBottom: FC = () => {
  return (
    <ThreadPrimitive.ScrollToBottom asChild>
      <TooltipIconButton
        tooltip="Scroll to bottom"
        variant="outline"
        className="aui-thread-scroll-to-bottom absolute -top-12 z-10 self-center rounded-full p-4 disabled:invisible dark:bg-background dark:hover:bg-accent"
      >
        <ArrowDownIcon />
      </TooltipIconButton>
    </ThreadPrimitive.ScrollToBottom>
  );
};

export const STARTUP_MESSAGES = [
  "Sharpening the claws...",
  "Polishing the shell...",
  "Stretching the antennae...",
  "Emerging from the deep...",
  "Checking the tide...",
  "Adjusting the pincers...",
  "Scanning the seabed...",
  "Snapping into action...",
  "Warming up...",
  "Waving hello...",
];

const ROTATION_INTERVAL_MS = 3000;

export const ThreadWelcome: FC = () => {
  const chatStatus = useContext(ChatStatusContext);
  const agentId = useContext(AgentIdContext);
  const chatId = useContext(ChatIdContext);
  const retryHistory = useChatSessionRetryHistory(agentId ?? "", chatId ?? undefined);
  const { getAgent } = useAgentsContext();
  const agent = agentId ? getAgent(agentId) : undefined;
  // Normalize (trim, drop blanks, de-duplicate) so `key={prompt}` chips never
  // collide — including for agents whose rows predate save-side dedup (#570).
  const starterPrompts = normalizeStarterPrompts(agent?.starterPrompts ?? []);
  const [messageIndex, setMessageIndex] = useState(0);
  const indexRef = useRef(0);

  const isStarting = chatStatus.kind === "starting";

  useEffect(() => {
    if (!isStarting) return;
    // Pick a random starting message on mount (avoids hydration mismatch)
    const initial = Math.floor(Math.random() * STARTUP_MESSAGES.length);
    indexRef.current = initial;
    setMessageIndex(initial);

    const timer = setInterval(() => {
      let next: number;
      do {
        next = Math.floor(Math.random() * STARTUP_MESSAGES.length);
      } while (next === indexRef.current && STARTUP_MESSAGES.length > 1);
      indexRef.current = next;
      setMessageIndex(next);
    }, ROTATION_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isStarting]);

  if (chatStatus.kind === "ready" || chatStatus.kind === "responding") {
    // Every agent has a greetingMessage at the schema level, so the server
    // always sends an opening assistant bubble — that's the welcome. A second
    // hardcoded "How can I help you today?" would be redundant and would flash
    // briefly during the React-state ↔ assistant-ui store sync window.
    // Normally the greeting lands, the thread is no longer empty, and the
    // starter prompts render below it (NewConversationPrompts, #1275). This
    // branch only covers a ready thread with no greeting at all.
    if (starterPrompts.length === 0) return null;
    return (
      <div className="aui-thread-welcome-root mx-auto my-auto flex w-full max-w-(--thread-max-width) grow flex-col items-center justify-center gap-4">
        <StarterPromptChips prompts={starterPrompts} />
      </div>
    );
  }

  if (chatStatus.kind === "payloadRejected") {
    return (
      <div className="aui-thread-welcome-root mx-auto my-auto flex w-full max-w-(--thread-max-width) grow flex-col">
        <div className="aui-thread-welcome-center flex w-full grow flex-col items-center justify-center">
          <p className="text-sm font-medium text-muted-foreground">
            Image too large. Send a smaller file to keep chatting.
          </p>
        </div>
      </div>
    );
  }

  if (chatStatus.kind === "unavailable" && chatStatus.reason === "historyTimeout") {
    // Issue #956: the wait for the initial history frame ran out. Say so and
    // offer the way out — the chat used to sit on the loading indicator
    // indefinitely, and only a page reload got the user unstuck.
    return (
      <div
        data-testid="history-timeout"
        className="aui-thread-welcome-root mx-auto my-auto flex w-full max-w-(--thread-max-width) grow flex-col"
      >
        <div className="aui-thread-welcome-center flex w-full grow flex-col items-center justify-center">
          <div className="flex flex-col items-center gap-3 px-4 text-center">
            <p className="text-sm font-medium text-muted-foreground">
              This chat didn&apos;t load. The connection may have dropped.
            </p>
            <Button variant="outline" size="sm" onClick={retryHistory}>
              <RotateCw className="size-4" />
              Try again
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (chatStatus.kind === "unavailable") {
    const { reason } = chatStatus;
    // The banner under the thread carries the detail and the buttons; this is
    // the headline for an empty thread. Nothing here asks for a reload — we
    // keep retrying (#1422).
    const message =
      reason === "disconnected"
        ? "Reconnecting to the agent..."
        : reason === "offline"
          ? "You're offline."
          : reason === "rejected"
            ? "Waiting for a free connection..."
            : reason === "upstreamDown"
              ? "Waiting for the agent to come back..."
              : reason === "unreachable"
                ? "Still trying to reach Pinchy..."
                : "Just a moment — getting things ready...";

    return (
      <div className="aui-thread-welcome-root mx-auto my-auto flex w-full max-w-(--thread-max-width) grow flex-col">
        <div className="aui-thread-welcome-center flex w-full grow flex-col items-center justify-center">
          <div className="flex flex-col items-center gap-3">
            {reason !== "configuring" && reason !== "offline" && (
              <div
                data-testid="loading-spinner"
                className="size-8 animate-spin rounded-full border-2 border-muted-foreground/20 border-t-muted-foreground"
              />
            )}
            <p className="text-sm font-medium text-muted-foreground">{message}</p>
          </div>
        </div>
      </div>
    );
  }

  // starting state: connecting or loading history
  return (
    <div
      data-testid="welcome-skeleton"
      className="aui-thread-welcome-root mx-auto my-auto flex w-full max-w-(--thread-max-width) grow flex-col"
    >
      <div className="aui-thread-welcome-center flex w-full grow flex-col items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div
            data-testid="loading-spinner"
            className="size-8 animate-spin rounded-full border-2 border-muted-foreground/20 border-t-muted-foreground"
          />
          <p className="text-sm font-medium text-muted-foreground">Starting agent...</p>
          <p
            data-testid="startup-message"
            className="text-xs text-muted-foreground transition-opacity duration-300"
          >
            {STARTUP_MESSAGES[messageIndex]}
          </p>
        </div>
      </div>
    </div>
  );
};

/**
 * Persists the composer draft (text + attachments) per chat (#508), scoped to the
 * current (agentId, chatId) so a draft never bleeds into a sibling chat of the
 * same agent. It saves on every composer change rather than only on unmount: an
 * unmount-only save closes over stale state and races the next chat's restore
 * during navigation (the deleted-draft resurrection). Because `saveDraft`
 * auto-clears an empty composer, both a send (assistant-ui empties the composer)
 * and a manual delete clear the draft with no extra special case.
 *
 * `addAttachment` is async, so attachment restore completes after a tick. We gate
 * `persist` behind a `restored` flag and only subscribe once restore has settled,
 * so a notification fired while attachments are still being re-added can never
 * write a partial file set back over the complete stored draft.
 *
 * `aui.subscribe` is a root subscription: it fires on ANY runtime state change (a
 * run starting, a message arriving), not just on composer edits. The stored text is
 * shared by every tab on this chat, so `persist` writes only when this composer
 * differs from what it last restored or saved. Without that, a tab nobody is typing
 * in would replace, or delete, the draft being typed in another one.
 */
export const DraftPersistence: FC = () => {
  const agentId = useContext(AgentIdContext);
  const chatId = useContext(ChatIdContext);
  const aui = useAui();
  const hasComposer = useAuiState((s) => s.optional.composer !== undefined);

  useEffect(() => {
    if (!agentId || !hasComposer) return;
    const composerRuntime = aui.composer;
    const key = draftKey(agentId, chatId);

    let cancelled = false;
    let restored = false;
    let unsubscribe: (() => void) | undefined;

    // What this composer last restored or saved, i.e. the state that needs no write.
    let known: Draft = { text: "", files: [] };

    const persist = () => {
      if (!restored) return; // never clobber the stored draft mid-restore
      const state = composerRuntime.getState();
      const files = state.attachments
        .filter((a): a is typeof a & { file: File } => "file" in a && a.file instanceof File)
        .map((a) => a.file);
      const unchanged =
        state.text === known.text &&
        files.length === known.files.length &&
        files.every((file, i) => file === known.files[i]);
      if (unchanged) return;
      known = { text: state.text, files };
      saveDraft(key, known);
    };

    // Restore this chat's draft, then start persisting. With no attachments this
    // runs synchronously, so the common text-only path subscribes before the user
    // can type; attachments add a short async window during which persist stays a
    // no-op (guarded above).
    const restore = async () => {
      const draft = getDraft(key);
      if (draft) {
        known = draft;
        composerRuntime.setText(draft.text);
        for (const file of draft.files) {
          await composerRuntime.addAttachment(file);
          if (cancelled) return;
        }
      }
      restored = true;
      unsubscribe = aui.subscribe(persist);
    };
    void restore();

    return () => {
      cancelled = true;
      persist(); // flush the latest state (no-op if restore hasn't settled)
      unsubscribe?.();
    };
  }, [agentId, chatId, aui, hasComposer]);

  return null;
};

/**
 * Mounts the /share hand-off (use-share-intake.ts) inside the composer so it
 * can reach both the two-phase upload pipeline (`AddPendingUploadContext`,
 * provided higher up by chat.tsx) and the live composer runtime (`setText`,
 * only resolvable here — `aui.composer` needs to be inside
 * `ComposerPrimitive.Root`, which chat.tsx sits above). Text prefill is
 * best-effort: `composerRuntime` is `null` until assistant-ui's composer
 * context mounts, in which case the shared files still attach and only the
 * text/url prefill is skipped for that render.
 *
 * The prefill MERGES rather than overwrites: DraftPersistence restores a
 * saved draft into the same composer (synchronously in the no-attachment
 * case), so a plain `setText(prefill)` would silently clobber whatever the
 * user had already typed. We append instead. (Residual known edge: if the
 * saved draft carries file attachments, its async restore can still land
 * after this read — a narrow case we deliberately don't try to fully
 * coordinate here.)
 */
export const ShareIntake: FC = () => {
  const addPendingUpload = useContext(AddPendingUploadContext);
  const aui = useAui();
  const hasComposer = useAuiState((s) => s.optional.composer !== undefined);
  const composerRuntime = hasComposer ? aui.composer : null;

  useShareIntake({
    addPendingUpload,
    setComposerText: composerRuntime
      ? (prefill) => {
          const existing = composerRuntime.getState().text;
          composerRuntime.setText(existing ? `${existing}\n${prefill}` : prefill);
        }
      : undefined,
  });

  return null;
};

function UploadChip({ upload }: { upload: PendingUpload }) {
  const removePendingUpload = useContext(RemovePendingUploadContext);
  const retryPendingUpload = useContext(RetryPendingUploadContext);
  const isImage = upload.file.type.startsWith("image/");
  const previewSrc = upload.objectUrl;

  return (
    // The composer form turns a mousedown on plain content into focusing the
    // textarea, which would block selecting the filename.
    <div
      onMouseDown={(e) => e.stopPropagation()}
      className="relative flex items-start gap-1.5 rounded-lg border bg-muted/40 p-1.5 text-xs w-28 shrink-0"
    >
      <div className="flex flex-col gap-1 w-full min-w-0">
        <div className="flex items-center justify-between gap-1">
          <div className="flex items-center gap-1 min-w-0">
            {upload.state === "uploading" && (
              <Loader2 className="size-3 shrink-0 animate-spin text-muted-foreground" />
            )}
            {upload.state === "ready" && <CheckCircle className="size-3 shrink-0 text-green-600" />}
            {upload.state === "failed" && (
              <AlertCircle className="size-3 shrink-0 text-destructive" />
            )}
            <span className="truncate text-muted-foreground">{upload.file.name}</span>
          </div>
          <button
            type="button"
            aria-label="Remove upload"
            onClick={() => removePendingUpload(upload.localId)}
            className="shrink-0 rounded p-0.5 hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
          >
            <X className="size-3" />
          </button>
        </div>
        {isImage ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={previewSrc}
            alt={upload.file.name}
            // Dragged onto the chat, it would reach the drop zone.
            draggable={false}
            className="h-14 w-full rounded object-cover"
          />
        ) : (
          <div className="flex h-14 w-full items-center justify-center rounded bg-muted">
            <FileText className="size-6 text-muted-foreground" />
          </div>
        )}
        {upload.state === "uploading" && (
          <Progress
            role="progressbar"
            aria-valuenow={upload.progress}
            aria-valuemin={0}
            aria-valuemax={100}
            value={upload.progress}
            className="h-1"
          />
        )}
        {upload.state === "failed" && (
          <div className="flex items-center justify-between gap-1">
            <span className="truncate text-destructive">{upload.error}</span>
            <button
              type="button"
              aria-label="Retry upload"
              onClick={() => retryPendingUpload(upload.localId)}
              className="shrink-0 rounded p-0.5 hover:bg-muted text-muted-foreground hover:text-foreground transition-colors"
            >
              <RotateCw className="size-3" />
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function PendingUploadChips() {
  const pendingUploads = useContext(PendingUploadsContext);

  if (pendingUploads.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2 px-2 pt-1 pb-1">
      {pendingUploads.map((upload) => (
        <UploadChip key={upload.localId} upload={upload} />
      ))}
    </div>
  );
}

/**
 * True when the device's primary input is a pointing device (mouse, trackpad).
 *
 * Read once, lazily, rather than tracked: React only honours `autoFocus` when
 * the DOM node first mounts, so a value arriving later from an effect would
 * never focus anything.
 *
 * `pointer`, not `any-pointer`: the latter matches a phone with a stylus (an
 * S-Pen counts as a fine pointer), which is the device this exists to spare.
 * Measured in Playwright's Chromium: a default context reports `fine`, a
 * `hasTouch` or device-emulated one reports `coarse` — so the e2e suite keeps
 * the autofocus it has always had, and a future mobile-emulating project would
 * legitimately not.
 */
function useFinePointer(): boolean {
  const [finePointer] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(pointer: fine)").matches
  );
  return finePointer;
}

export const Composer: FC = () => {
  // Capability gating used to live here: a text-only model would block an image
  // send and pop the recovery dialog. That's gone — the WebSocket chat router
  // now routes an image-bearing turn to a vision-capable fallback model (or
  // returns an actionable error when none is configured), so the composer just
  // sends and lets the server decide. Typing is always allowed; only the send
  // button reflects connection state.
  //
  // Slash-command menu (#611): the `/` autocomplete popover. Its capture-phase
  // key handler sits on the Root form element so it can intercept Enter/↑/↓
  // before the form submits when the menu is open.
  const slashMenu = useSlashCommandMenu();
  // Autofocus is a desktop convenience and a mobile annoyance: on a touch
  // device it forces the on-screen keyboard open on every chat entry, before
  // the user has decided to type — hiding the composer, and with it whatever a
  // share just pre-filled into it (#955).
  const autoFocus = useFinePointer();
  return (
    <ComposerPrimitive.Root
      className="aui-composer-root relative flex w-full flex-col"
      onKeyDownCapture={slashMenu.onKeyDownCapture}
      method="post"
    >
      <DraftPersistence />
      <ShareIntake />
      <SlashCommandMenuList menu={slashMenu} />
      <PinchyDropZone className="aui-composer-attachment-dropzone flex w-full flex-col rounded-2xl border border-input bg-background px-1 pt-2 outline-none transition-shadow has-[textarea:focus-visible]:border-ring has-[textarea:focus-visible]:ring-2 has-[textarea:focus-visible]:ring-ring/20">
        <PendingUploadChips />
        <ComposerAttachments />
        <PinchyComposerInput
          placeholder="Send a message, or type / for commands"
          className="aui-composer-input mb-0.5 md:mb-1 max-h-32 min-h-10 md:min-h-14 w-full resize-none bg-transparent px-4 pt-2 pb-1 md:pb-3 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-0"
          rows={1}
          autoFocus={autoFocus}
          aria-label="Message input"
          {...slashMenu.inputAriaProps}
        />
        <ComposerAction />
      </PinchyDropZone>
    </ComposerPrimitive.Root>
  );
};

const ComposerAction: FC<{ onSendClick?: (e: React.MouseEvent<HTMLButtonElement>) => void }> = ({
  onSendClick,
}) => {
  const chatStatus = useContext(ChatStatusContext);
  const sendAllowed = chatStatus.kind === "ready" || chatStatus.kind === "payloadRejected";

  return (
    <div className="aui-composer-action-wrapper relative mx-2 mb-1 md:mb-2 flex items-center justify-between">
      <PinchyAttachmentButton />
      {/* Send and Stop are mutually exclusive: rendering both at once
          (one disabled, the other inert) produces the dead-end UI from #207. */}
      <AuiIf condition={(s) => !s.thread.isRunning}>
        <ComposerPrimitive.Send asChild disabled={!sendAllowed} onClick={onSendClick}>
          <TooltipIconButton
            tooltip="Send message"
            side="bottom"
            type="submit"
            variant="default"
            size="icon"
            className="aui-composer-send size-8 rounded-full"
            aria-label="Send message"
          >
            <ArrowUpIcon className="aui-composer-send-icon size-4" />
          </TooltipIconButton>
        </ComposerPrimitive.Send>
      </AuiIf>
      <AuiIf condition={(s) => s.thread.isRunning}>
        <ComposerPrimitive.Cancel asChild>
          <Button
            type="button"
            variant="default"
            size="icon"
            className="aui-composer-cancel size-8 rounded-full"
            aria-label="Stop generating"
          >
            <SquareIcon className="aui-composer-cancel-icon size-3 fill-current" />
          </Button>
        </ComposerPrimitive.Cancel>
      </AuiIf>
    </div>
  );
};

const MessageError: FC = () => {
  return (
    <MessagePrimitive.Error>
      <ErrorPrimitive.Root className="aui-message-error-root mt-2 rounded-md border border-destructive bg-destructive/10 p-3 text-destructive text-sm dark:bg-destructive/5 dark:text-red-200">
        <ErrorPrimitive.Message className="aui-message-error-message line-clamp-2" />
      </ErrorPrimitive.Root>
    </MessagePrimitive.Error>
  );
};

const AssistantErrorOrContent: FC<{ actionSlot?: React.ReactNode }> = ({ actionSlot }) => {
  const error = useAuiState(({ message: s }) => s.metadata?.custom?.error as ChatError | undefined);
  const agentId = useContext(AgentIdContext) ?? "";

  if (error) {
    return <ChatErrorMessage error={error} agentId={agentId} actionSlot={actionSlot} />;
  }

  return (
    <>
      {/* Agent-delivered files (#703) render with the same chip/preview
          component as user uploads, but fetch from the grant-authorized
          `artifacts` route instead of `uploads`. */}
      <FileSourceContext.Provider value="artifacts">
        <MessagePrimitive.Parts
          components={{
            Text: MarkdownText,
            Image: ChatImage,
            File: AttachmentPreview,
            tools: { Fallback: ToolFallback },
          }}
        />
      </FileSourceContext.Provider>
      <MessageError />
    </>
  );
};

const AssistantFooter: FC = () => {
  const isError = useAuiState(({ message: s }) => !!s.metadata?.custom?.error);

  if (isError) return null;

  return (
    // min-h-6 reserves the height of the action bar's size-6 buttons. assistant-ui
    // mounts the bar in flow on the LAST message only (autohide="not-last"), and
    // unmounts it entirely elsewhere, so without a reserved height a message is
    // 8px taller while it is last and shrinks the moment the next reply arrives.
    // Keep in sync with TooltipIconButton's size-6; e2e/19-message-hover-layout-shift
    // measures this in a real browser.
    <div className="aui-assistant-message-footer mt-1 ml-2 flex min-h-6 items-center gap-2">
      <MessageTimestamp />
      <AssistantActionBar />
    </div>
  );
};

export const AssistantMessage: FC = () => {
  const isRetryable = useAuiState(({ message: s }) => !!s.metadata?.custom?.retryable);
  const hasError = useAuiState(({ message: s }) => !!s.metadata?.custom?.error);
  const retryReason = useAuiState(
    ({ message: s }) =>
      (s.metadata?.custom?.retryReason as
        "orphan" | "partial_stream_failure" | "send_failure" | undefined) ??
      "partial_stream_failure"
  );
  const isLast = useAuiState(({ message: s }) => s.isLast);
  const answeredBy = useAuiState(
    ({ message: s }) => s.metadata?.custom?.answeredBy as AnsweredBy | undefined
  );
  // What the error frame claimed about tool use. Provisional: the flag is
  // derived from an audit row that OpenClaw's unawaited `after_tool_call` hook
  // may not have written yet (#1013), so `false` here means "not proven", not
  // "read-only". GatedRetry re-asks the server on click, where the answer has
  // had time to settle. `true` short-circuits — the gate never re-opens.
  const sideEffects = useAuiState(
    ({ message: s }) => !!(s.metadata?.custom?.error as ChatError | undefined)?.sideEffects
  );
  const errorAgentName = useAuiState(
    ({ message: s }) => (s.metadata?.custom?.error as ChatError | undefined)?.agentName
  );
  const onRetryContinue = useContext(RetryContinueContext);
  const retryAgentId = useContext(AgentIdContext);
  const retryChatId = useContext(ChatIdContext);

  const showRetry = isRetryable && isLast;
  const retryButton = showRetry ? (
    <GatedRetry
      agentId={retryAgentId ?? undefined}
      chatId={retryChatId}
      agentName={errorAgentName}
      sideEffects={sideEffects}
      onRetry={() => onRetryContinue(retryReason)}
    >
      {(start, pending) => <RetryButton onClick={start} checking={pending} />}
    </GatedRetry>
  ) : null;

  return (
    <MessagePrimitive.Root
      className="aui-assistant-message-root fade-in slide-in-from-bottom-1 relative mx-auto w-full max-w-(--thread-max-width) animate-in py-3 duration-150"
      data-role="assistant"
    >
      <div className="aui-assistant-message-content wrap-break-word px-2 text-foreground leading-relaxed">
        <AssistantErrorOrContent actionSlot={hasError ? retryButton : null} />
      </div>

      {answeredBy && !hasError && <AnsweredByNote answeredBy={answeredBy} />}

      {showRetry && !hasError && <div className="mt-2 flex justify-end px-2">{retryButton}</div>}

      <AssistantFooter />
    </MessagePrimitive.Root>
  );
};

const AssistantActionBar: FC = () => {
  const messageId = useAuiState(({ message: s }) => s.id);
  const agentId = useContext(AgentIdContext) ?? "";
  const agentName = useContext(AgentNameContext) ?? "Unknown";
  // Only offered to someone who may actually save it — `canWriteAgent`,
  // resolved server-side. The route enforces the same rule; this keeps the menu
  // from advertising an action that would come back 403.
  const canEditAgent = useContext(CanEditAgentContext);
  // `?? []` rather than trusting the type: this selector runs inside the action
  // bar of every assistant message, so throwing here blanks the whole message
  // for a field it only ever reads to decide whether to show a menu item. A
  // message with no text parts is a tool-call or image turn — nothing to
  // promote, which `canOfferInstructionHandoff` already treats as "don't offer".
  const messageText = useAuiState(({ message: s }) =>
    (s.content ?? [])
      .filter((part): part is { type: "text"; text: string } => part.type === "text")
      .map((part) => part.text)
      .join("\n\n")
  );
  const router = useRouter();
  // The active chat (null = default/legacy) so the export dialog preselects the
  // chat the user is actually looking at, not the default one (#639).
  const chatId = useContext(ChatIdContext);
  const [reportIssueOpen, setReportIssueOpen] = useState(false);

  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      autohide="not-last"
      autohideFloat="single-branch"
      className="aui-assistant-action-bar-root col-start-3 row-start-2 -ml-1 flex gap-1 text-muted-foreground data-floating:absolute data-floating:rounded-md data-floating:border data-floating:bg-background data-floating:p-1 data-floating:shadow-sm"
    >
      <ActionBarPrimitive.Copy asChild>
        <TooltipIconButton tooltip="Copy">
          <AuiIf condition={(s) => s.message.isCopied}>
            <CheckIcon />
          </AuiIf>
          <AuiIf condition={(s) => !s.message.isCopied}>
            <CopyIcon />
          </AuiIf>
        </TooltipIconButton>
      </ActionBarPrimitive.Copy>
      <ActionBarMorePrimitive.Root>
        <ActionBarMorePrimitive.Trigger asChild>
          <TooltipIconButton
            tooltip="More"
            className="data-[state=open]:bg-accent"
            data-testid="assistant-action-bar-more-trigger"
          >
            <MoreHorizontalIcon />
          </TooltipIconButton>
        </ActionBarMorePrimitive.Trigger>
        <ActionBarMorePrimitive.Content
          side="bottom"
          align="start"
          className="aui-action-bar-more-content z-50 min-w-32 overflow-hidden rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
        >
          <ActionBarPrimitive.ExportMarkdown asChild>
            <ActionBarMorePrimitive.Item className="aui-action-bar-more-item flex cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground">
              <DownloadIcon className="size-4" />
              Export as Markdown
            </ActionBarMorePrimitive.Item>
          </ActionBarPrimitive.ExportMarkdown>
          {canOfferInstructionHandoff(canEditAgent, agentId, messageText) && (
            <ActionBarMorePrimitive.Item
              onSelect={() => {
                // Stash first, navigate second: a browser that refuses storage
                // must not drop the user on a settings page with nothing in it.
                if (!stashInstructionDraft(agentId, messageText)) {
                  toast.error("Couldn't carry the draft over — copy the message instead.");
                  return;
                }
                // `/chat/<id>/settings` — the same page the header's gear icon
                // opens. It shipped as `/agents/<id>/settings`, a route this app
                // has never served, and every test agreed with the typo.
                router.push(`/chat/${agentId}/settings?tab=instructions`);
              }}
              data-testid="save-as-instruction-menu-item"
              className="aui-action-bar-more-item flex cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground"
            >
              <BookmarkIcon className="size-4" />
              Save as instruction
            </ActionBarMorePrimitive.Item>
          )}
          <ActionBarMorePrimitive.Item
            onSelect={() => setReportIssueOpen(true)}
            data-testid="report-issue-menu-item"
            className="aui-action-bar-more-item flex cursor-pointer select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent hover:text-accent-foreground focus:bg-accent focus:text-accent-foreground"
          >
            <BugIcon className="size-4" />
            Report issue to support
          </ActionBarMorePrimitive.Item>
        </ActionBarMorePrimitive.Content>
      </ActionBarMorePrimitive.Root>
      <DiagnosticsExportDialog
        open={reportIssueOpen}
        agentId={agentId}
        agentName={agentName}
        anchorMessageId={messageId}
        chatId={chatId}
        onClose={() => setReportIssueOpen(false)}
      />
    </ActionBarPrimitive.Root>
  );
};

export function sendingOpacityClass(status: string | undefined): string {
  return status === "sending" ? "opacity-60" : "";
}

// Re-exported as FilePart for backward compatibility and stable test imports.
export { AttachmentPreview as FilePart };

export const UserMessage: FC = () => {
  const status = useAuiState(({ message: s }) => s.metadata?.custom?.status as string | undefined);
  const isLast = useAuiState(({ message: s }) => s.isLast);
  const messageId = useAuiState(({ message: s }) => s.id);
  const onRetryResend = useContext(RetryResendContext);

  const isFailed = status === "failed";

  return (
    <MessagePrimitive.Root
      className="aui-user-message-root fade-in slide-in-from-bottom-1 mx-auto flex w-full max-w-(--thread-max-width) animate-in flex-col items-end gap-1 px-2 py-3 duration-150"
      data-role="user"
    >
      <UserMessageAttachments />

      <div
        className={cn(
          "aui-user-message-content-wrapper min-w-0 max-w-[85%]",
          sendingOpacityClass(status)
        )}
      >
        <div className="aui-user-message-content wrap-break-word rounded-2xl bg-muted px-4 py-2.5 text-foreground">
          <MessagePrimitive.Parts
            components={{
              Image: ChatImage,
              File: AttachmentPreview,
            }}
          />
        </div>
      </div>

      {isFailed && isLast && (
        <div className="flex items-center gap-2 text-sm text-destructive mr-1 mt-0.5">
          <span>Couldn&apos;t deliver</span>
          <RetryButton onClick={() => onRetryResend(messageId)} />
        </div>
      )}

      <div className="flex mr-1">
        <MessageTimestamp />
      </div>
    </MessagePrimitive.Root>
  );
};
