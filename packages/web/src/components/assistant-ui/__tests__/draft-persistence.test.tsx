// @vitest-environment jsdom
// Behavioural guard for the composer draft cache, rendered against the REAL
// assistant-ui composer (no mock) and the REAL in-memory draft store.
//
// Bug history: the composer draft was keyed by agentId alone, so a draft typed
// in one chat surfaced in a sibling chat of the same agent ("bleed"), survived a
// send, and reappeared after being deleted (the "resurrection"). The fix keys
// the draft per (agentId, chatId), persists on every composer change, and lets
// the empty-auto-clear in saveDraft handle both send and manual deletion.
//
// Why a real-dependency test and not a mock: the sibling thread.test.tsx mocks
// @assistant-ui/react wholesale, so DraftPersistence's reliance on the live
// composer runtime (subscribe / setText / getState) is invisible there. This
// file renders the real ComposerPrimitive against a real useExternalStoreRuntime
// so a dependency change that breaks the draft contract shows up HERE.

import { describe, it, expect, beforeEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { useEffect, type FC } from "react";
import {
  AssistantRuntimeProvider,
  ComposerPrimitive,
  useAui,
  useExternalStoreRuntime,
  type ThreadMessageLike,
  type AssistantClient,
  type AttachmentAdapter,
  type PendingAttachment,
  type CompleteAttachment,
} from "@assistant-ui/react";
import { DraftPersistence } from "@/components/assistant-ui/thread";
import { AgentIdContext, ChatIdContext } from "@/components/chat";
import { getDraft, saveDraft, clearDraft, draftKey } from "@/lib/draft-store";

const AGENT = "agent-1";

// Minimal attachment adapter so the runtime accepts addAttachment during restore.
// Mirrors the shape of Pinchy's real adapter: a composer attachment that carries
// the original File and is ready to send.
const testAttachmentAdapter: AttachmentAdapter = {
  accept: "*",
  async add({ file }: { file: File }): Promise<PendingAttachment> {
    return {
      id: file.name,
      type: "document" as const,
      name: file.name,
      contentType: file.type,
      file,
      status: { type: "requires-action" as const, reason: "composer-send" as const },
    };
  },
  async send(attachment: PendingAttachment): Promise<CompleteAttachment> {
    // No test in this file inspects the sent content, only name/text — an
    // empty part list is a valid, minimal CompleteAttachment.
    return { ...attachment, status: { type: "complete" as const }, content: [] };
  },
  async remove() {},
};

const NO_MESSAGES: ThreadMessageLike[] = [];
const INCOMING_MESSAGE: ThreadMessageLike[] = [
  { id: "m1", role: "assistant", content: [{ type: "text", text: "hi" }] },
];

let composerApi: AssistantClient | null = null;
const CaptureComposer: FC = () => {
  const composer = useAui();
  useEffect(() => {
    composerApi = composer;
  }, [composer]);
  return null;
};

// Mirrors the production tree: DraftPersistence lives inside the composer of a
// runtime created per (agent, chat). Each mount gets its OWN runtime, exactly
// like production where switching chats remounts <Chat> against that chat's
// background runtime.
const Harness: FC<{
  chatId: string | null;
  messages?: ThreadMessageLike[];
  attachments?: AttachmentAdapter;
}> = ({ chatId, messages = NO_MESSAGES, attachments = testAttachmentAdapter }) => {
  const runtime = useExternalStoreRuntime({
    messages,
    isRunning: false,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async () => {},
    adapters: { attachments },
  });
  return (
    <AgentIdContext.Provider value={AGENT}>
      <ChatIdContext.Provider value={chatId}>
        <AssistantRuntimeProvider runtime={runtime}>
          <ComposerPrimitive.Root>
            <CaptureComposer />
            <DraftPersistence />
            <ComposerPrimitive.Input aria-label="Message input" />
          </ComposerPrimitive.Root>
        </AssistantRuntimeProvider>
      </ChatIdContext.Provider>
    </AgentIdContext.Provider>
  );
};

function type(text: string) {
  const textarea = screen.getByRole("textbox") as HTMLTextAreaElement;
  act(() => {
    fireEvent.change(textarea, { target: { value: text } });
  });
}

describe("DraftPersistence (per-chat composer draft)", () => {
  beforeEach(() => {
    clearDraft(draftKey(AGENT));
    clearDraft(draftKey(AGENT, "chat-a"));
    clearDraft(draftKey(AGENT, "chat-b"));
    composerApi = null;
  });

  it("saves the draft under the (agent, chat) key as the user types", () => {
    render(<Harness chatId="chat-a" />);
    type("hello from A");

    expect(getDraft(draftKey(AGENT, "chat-a"))?.text).toBe("hello from A");
    // No bleed onto the agent-level or sibling keys.
    expect(getDraft(draftKey(AGENT))).toBeUndefined();
    expect(getDraft(draftKey(AGENT, "chat-b"))).toBeUndefined();
  });

  it("does NOT bleed a draft into a sibling chat of the same agent", () => {
    const { unmount } = render(<Harness chatId="chat-a" />);
    type("hello from A");
    unmount();

    // Switch to a different chat of the SAME agent — its composer must be empty.
    render(<Harness chatId="chat-b" />);
    expect(composerApi!.composer.getState().text).toBe("");
    expect(getDraft(draftKey(AGENT, "chat-b"))).toBeUndefined();
    // Chat A's draft is untouched.
    expect(getDraft(draftKey(AGENT, "chat-a"))?.text).toBe("hello from A");
  });

  it("restores the draft when returning to the same chat", () => {
    const first = render(<Harness chatId="chat-a" />);
    type("draft to keep");
    first.unmount();

    render(<Harness chatId="chat-a" />);
    expect(composerApi!.composer.getState().text).toBe("draft to keep");
  });

  it("clears the draft when the composer is emptied (manual delete sticks)", () => {
    render(<Harness chatId="chat-a" />);
    type("oops");
    expect(getDraft(draftKey(AGENT, "chat-a"))?.text).toBe("oops");

    // Delete the text — the cleared state must persist, not resurrect.
    type("");
    expect(getDraft(draftKey(AGENT, "chat-a"))).toBeUndefined();
  });

  it("clears the draft on send", async () => {
    render(<Harness chatId="chat-a" />);
    type("send me");
    expect(getDraft(draftKey(AGENT, "chat-a"))?.text).toBe("send me");

    await act(async () => {
      await composerApi!.composer.send();
    });

    expect(composerApi!.composer.getState().text).toBe("");
    expect(getDraft(draftKey(AGENT, "chat-a"))).toBeUndefined();
  });

  // localStorage is shared between tabs, so a tab may only write a chat's draft
  // when its OWN composer changed. Saving through the store stands in for a
  // second tab of the same chat.
  it("leaves another tab's draft alone when a message arrives", async () => {
    const { rerender } = render(<Harness chatId="chat-a" />);
    saveDraft(draftKey(AGENT, "chat-a"), { text: "typed in another tab", files: [] });

    await act(async () => {
      rerender(<Harness chatId="chat-a" messages={INCOMING_MESSAGE} />);
    });

    expect(composerApi!.thread.getState().messages).toHaveLength(1);
    expect(getDraft(draftKey(AGENT, "chat-a"))?.text).toBe("typed in another tab");
  });

  it("leaves another tab's draft alone when this chat closes untouched", () => {
    const { unmount } = render(<Harness chatId="chat-a" />);
    saveDraft(draftKey(AGENT, "chat-a"), { text: "typed in another tab", files: [] });

    unmount();

    expect(getDraft(draftKey(AGENT, "chat-a"))?.text).toBe("typed in another tab");
  });

  it("saves a change made right before the chat closes", () => {
    const { unmount } = render(<Harness chatId="chat-a" />);

    act(() => {
      composerApi!.composer.setText("last words");
      unmount();
    });

    expect(getDraft(draftKey(AGENT, "chat-a"))?.text).toBe("last words");
  });

  it("saves attachments as they are added and removed", async () => {
    render(<Harness chatId="chat-a" />);

    await act(async () => {
      await composerApi!.composer.addAttachment(
        new File(["data"], "report.pdf", { type: "application/pdf" })
      );
    });
    expect(getDraft(draftKey(AGENT, "chat-a"))?.files).toHaveLength(1);

    await act(async () => {
      await composerApi!.composer.clearAttachments();
    });
    expect(getDraft(draftKey(AGENT, "chat-a"))).toBeUndefined();
  });

  it("saves what was typed while attachments were still being restored", async () => {
    const file = new File(["data"], "report.pdf", { type: "application/pdf" });
    saveDraft(draftKey(AGENT, "chat-a"), { text: "see attached", files: [file] });
    let finishAdd!: () => void;
    const addFinished = new Promise<void>((resolve) => {
      finishAdd = resolve;
    });
    const slowAdapter: AttachmentAdapter = {
      ...testAttachmentAdapter,
      async add({ file }) {
        await addFinished;
        return (await testAttachmentAdapter.add({ file })) as PendingAttachment;
      },
    };
    const { unmount } = render(<Harness chatId="chat-a" attachments={slowAdapter} />);

    type("see attached, page 2");
    await act(async () => {
      finishAdd();
    });
    await waitFor(() => {
      expect(composerApi!.composer.getState().attachments).toHaveLength(1);
    });
    unmount();

    const stored = getDraft(draftKey(AGENT, "chat-a"));
    expect(stored?.text).toBe("see attached, page 2");
    expect(stored?.files).toHaveLength(1);
  });

  it("restores a file attachment without clobbering the stored draft mid-restore", async () => {
    const file = new File(["data"], "report.pdf", { type: "application/pdf" });
    saveDraft(draftKey(AGENT, "chat-a"), { text: "see attached", files: [file] });

    render(<Harness chatId="chat-a" />);

    // Attachment restore is async — wait for the file to land in the composer.
    await waitFor(() => {
      expect(composerApi!.composer.getState().attachments).toHaveLength(1);
    });
    expect(composerApi!.composer.getState().attachments[0].name).toBe("report.pdf");
    expect(composerApi!.composer.getState().text).toBe("see attached");

    // A persist firing while attachments were still being re-added must NOT have
    // written a partial (text-only) set over the complete stored draft.
    const stored = getDraft(draftKey(AGENT, "chat-a"));
    expect(stored?.files).toHaveLength(1);
    expect(stored?.text).toBe("see attached");
  });
});
