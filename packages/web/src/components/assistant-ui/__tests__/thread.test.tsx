// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import React from "react";
import "@testing-library/jest-dom";
import { sendingOpacityClass } from "@/components/assistant-ui/thread";
import { holdResults } from "@/test-helpers/hold-results";

// Mutable AuiIf state — lets individual tests flip thread.isRunning so we can
// exercise the Send/Cancel mutual-exclusion path covered by issue #207.
const auiState = vi.hoisted(() => ({ isRunning: false }));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <div {...props}>{children}</div>
    ),
    Parts: () => null,
    Error: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  },
  ComposerPrimitive: {
    Root: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <form {...props}>{children}</form>
    ),
    AttachmentDropzone: ({
      children,
      ...props
    }: {
      children?: React.ReactNode;
      [key: string]: unknown;
    }) => <div {...props}>{children}</div>,
    Input: ({ disabled, ...props }: { disabled?: boolean; [key: string]: unknown }) => {
      // These configure the primitive; the DOM element must not receive them.
      delete props.cancelOnEscape;
      delete props.addAttachmentOnPaste;
      return <textarea disabled={disabled} aria-label="Message input" {...props} />;
    },
    Send: ({
      children,
      disabled,
      asChild,
      ...props
    }: {
      children?: React.ReactNode;
      disabled?: boolean;
      asChild?: boolean;
      [key: string]: unknown;
    }) => {
      if (asChild && React.isValidElement(children)) {
        return React.cloneElement(children as React.ReactElement<{ disabled?: boolean }>, {
          disabled:
            disabled ?? (children as React.ReactElement<{ disabled?: boolean }>).props.disabled,
        });
      }
      return (
        <button disabled={disabled} {...props}>
          {children}
        </button>
      );
    },
    Cancel: ({
      children,
      asChild,
      ...props
    }: {
      children?: React.ReactNode;
      asChild?: boolean;
      [key: string]: unknown;
    }) => {
      if (asChild && React.isValidElement(children)) {
        return React.cloneElement(children as React.ReactElement);
      }
      return <button {...props}>{children}</button>;
    },
    Attachments: () => null,
    AddAttachment: () => null,
  },
  ThreadPrimitive: {
    Root: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <div data-testid="thread-root" {...props}>
        {children}
      </div>
    ),
    Viewport: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <div data-testid="thread-viewport" {...props}>
        {children}
      </div>
    ),
    Messages: () => <div data-testid="thread-messages" />,
    ViewportFooter: ({
      children,
      ...props
    }: {
      children?: React.ReactNode;
      [key: string]: unknown;
    }) => <div {...props}>{children}</div>,
    ScrollToBottom: ({
      children,
      asChild: _asChild,
    }: {
      children?: React.ReactNode;
      asChild?: boolean;
    }) => <>{children}</>,
  },
  AuiIf: ({
    children,
    condition,
  }: {
    children?: React.ReactNode;
    condition: (s: Record<string, unknown>) => boolean;
  }) => {
    // For tests, we evaluate condition with a mock state. Tests can flip
    // `auiState.isRunning` to exercise the running/stopped branches.
    const show = condition({
      thread: { isRunning: auiState.isRunning },
      message: { isCopied: false },
    });
    return show ? <>{children}</> : null;
  },
  ErrorPrimitive: {
    Root: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <div {...props}>{children}</div>
    ),
    Message: () => null,
  },
  ActionBarPrimitive: {
    // NOTE: the real Root returns null while the bar is hidden and only renders
    // in flow on the last message. This mock always renders it, so no jsdom test
    // can observe the mount/unmount layout shift — see e2e/19-message-hover-layout-shift.
    Root: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <div {...props}>{children}</div>
    ),
    Copy: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    ExportMarkdown: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  },
  ActionBarMorePrimitive: {
    Root: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Trigger: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Content: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    Item: ({ children, ...props }: { children?: React.ReactNode; [key: string]: unknown }) => (
      <div {...props}>{children}</div>
    ),
  },
  useAuiState: vi.fn(),
  useAui: vi.fn(() => ({})),
  useMessagePartFile: vi.fn(() => ({
    type: "file" as const,
    filename: "test.pdf",
    mimeType: "application/pdf",
    status: { type: "complete" },
  })),
}));

// Composer now also mounts ShareIntake (use-share-intake.ts), which reads
// next/navigation directly. None of these tests exercise a `?share=` URL, so
// a bare "no params" stub keeps the intake a no-op here, exactly like a real
// chat visited without a share id.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => "/chat/test-agent",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/draft-store", () => ({
  getDraft: vi.fn(() => null),
  saveDraft: vi.fn(),
  draftKey: (agentId: string, chatId?: string | null) =>
    chatId ? `${agentId}:${chatId}` : agentId,
}));

vi.mock("@/lib/api-client", () => ({
  apiPatch: vi.fn().mockResolvedValue({}),
  apiPost: vi.fn().mockResolvedValue({}),
  apiPut: vi.fn().mockResolvedValue({}),
  apiDelete: vi.fn().mockResolvedValue({}),
  apiGet: vi.fn().mockResolvedValue({}),
}));

vi.mock("@/hooks/use-model-capabilities", () => ({
  useModelCapabilities: vi.fn(() => ({
    data: undefined,
    isLoading: false,
    error: undefined,
    refetch: vi.fn(),
  })),
}));

vi.mock("@/components/agents-provider", () => ({
  useAgentsContext: vi.fn(() => ({
    agents: [],
    sortedAgents: [],
    getAgent: vi.fn(() => undefined),
  })),
}));

vi.mock("@/components/assistant-ui/tooltip-icon-button", () => ({
  TooltipIconButton: ({
    children,
    disabled,
    "aria-label": ariaLabel,
    ...props
  }: {
    children?: React.ReactNode;
    disabled?: boolean;
    "aria-label"?: string;
    [key: string]: unknown;
  }) => (
    <button disabled={disabled} aria-label={ariaLabel} {...props}>
      {children}
    </button>
  ),
}));

vi.mock("@/components/assistant-ui/attachment", () => ({
  UserMessageAttachments: () => null,
  ComposerAttachments: () => null,
  ComposerAddAttachment: () => null,
}));

vi.mock("@/components/diagnostics-export-dialog", () => ({
  DiagnosticsExportDialog: () => null,
}));

vi.mock("@/components/assistant-ui/chat-error-message", () => ({
  ChatErrorMessage: ({ actionSlot }: { actionSlot?: React.ReactNode }) => (
    <div data-testid="chat-error-message">{actionSlot}</div>
  ),
}));

vi.mock("@/components/chat", async () => {
  const React = await import("react");
  return {
    AgentAvatarContext: React.createContext<string | null>(null),
    AgentIdContext: React.createContext<string | null>(null),
    AgentNameContext: React.createContext<string | null>(null),
    CanEditAgentContext: React.createContext<boolean>(false),
    ChatIdContext: React.createContext<string | null>(null),
    AgentModelContext: React.createContext<string | null>(null),
    RetryResendContext: React.createContext<(messageId: string) => void>(() => {}),
    RetryContinueContext: React.createContext<() => void>(() => {}),
    ChatStatusContext: React.createContext<{ kind: string; reason?: string }>({ kind: "ready" }),
    PendingUploadsContext: React.createContext([]),
    RemovePendingUploadContext: React.createContext<(localId: string) => void>(() => {}),
    RetryPendingUploadContext: React.createContext<(localId: string) => void>(() => {}),
    AddPendingUploadContext: React.createContext<(file: File) => void>(() => {}),
    FileSourceContext: React.createContext<"uploads" | "artifacts">("uploads"),
  };
});

type MockedUseAuiState = typeof import("@assistant-ui/react").useAuiState;

/**
 * Configures the mocked `useAuiState` to run whatever selector `thread.tsx`
 * passes it against `{ message: fixture, optional: {} }` (no composer scope,
 * so DraftPersistence/ShareIntake stay inert). `fixture` intentionally models
 * only the message fields each test reads, not the whole message state —
 * hence the one boundary cast, isolated here instead of scattered across every
 * call site.
 */
function stubUseMessage(useAuiState: MockedUseAuiState, fixture: Record<string, unknown>): void {
  vi.mocked(useAuiState).mockImplementation(((selector: (state: unknown) => unknown) =>
    selector({ message: fixture, optional: {} })) as MockedUseAuiState);
}

describe("sendingOpacityClass", () => {
  it("returns 'opacity-60' when status is 'sending'", () => {
    expect(sendingOpacityClass("sending")).toBe("opacity-60");
  });

  it("returns empty string when status is 'sent'", () => {
    expect(sendingOpacityClass("sent")).toBe("");
  });

  it("returns empty string when status is 'failed'", () => {
    expect(sendingOpacityClass("failed")).toBe("");
  });

  it("returns empty string when status is undefined", () => {
    expect(sendingOpacityClass(undefined)).toBe("");
  });
});

describe("UserMessage component", () => {
  it("applies opacity-60 to the content wrapper when status is 'sending'", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { status: "sending" } },
      isLast: false,
      id: "msg-1",
    });

    const { UserMessage } = await import("@/components/assistant-ui/thread");
    const { container } = render(<UserMessage />);

    const wrapper = container.querySelector(".aui-user-message-content-wrapper");
    expect(wrapper).toBeInTheDocument();
    expect(wrapper).toHaveClass("opacity-60");
  });
});

describe("UserMessage failed state", () => {
  it("shows 'Couldn't deliver' and Retry button for the last failed user message", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { status: "failed" } },
      isLast: true,
      id: "msg-1",
    });

    const { UserMessage } = await import("@/components/assistant-ui/thread");
    render(<UserMessage />);

    expect(screen.getByText("Couldn't deliver")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("does NOT show Retry on a non-last failed message", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { status: "failed" } },
      isLast: false,
      id: "msg-1",
    });

    const { UserMessage } = await import("@/components/assistant-ui/thread");
    render(<UserMessage />);

    expect(screen.queryByText("Couldn't deliver")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("calls onRetryResend with the message id when Retry is clicked", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { status: "failed" } },
      isLast: true,
      id: "msg-1",
    });

    const mockRetryResend = vi.fn();
    const { RetryResendContext } = await import("@/components/chat");
    const { UserMessage } = await import("@/components/assistant-ui/thread");
    render(
      <RetryResendContext.Provider value={mockRetryResend}>
        <UserMessage />
      </RetryResendContext.Provider>
    );

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(mockRetryResend).toHaveBeenCalledWith("msg-1");
  });

  it("disables Retry button when ChatStatusContext is responding", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { status: "failed" } },
      isLast: true,
      id: "msg-1",
    });

    const { ChatStatusContext } = await import("@/components/chat");
    const { UserMessage } = await import("@/components/assistant-ui/thread");
    render(
      <ChatStatusContext.Provider value={{ kind: "responding" }}>
        <UserMessage />
      </ChatStatusContext.Provider>
    );

    const retryButton = screen.getByRole("button", { name: /retry/i });
    expect(retryButton).toBeDisabled();
  });

  it("disables Retry button and sets tooltip when ChatStatusContext is unavailable", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { status: "failed" } },
      isLast: true,
      id: "msg-1",
    });

    const { ChatStatusContext } = await import("@/components/chat");
    const { UserMessage } = await import("@/components/assistant-ui/thread");
    render(
      <ChatStatusContext.Provider value={{ kind: "unavailable", reason: "disconnected" }}>
        <UserMessage />
      </ChatStatusContext.Provider>
    );

    const retryButton = screen.getByRole("button", { name: /retry/i });
    expect(retryButton).toBeDisabled();
    expect(retryButton).toHaveAttribute("title");
    expect(retryButton.getAttribute("title")).toMatch(/agent/i);
  });
});

describe("ThreadWelcome", () => {
  async function renderWith(status: { kind: string; reason?: string }) {
    const { ChatStatusContext } = await import("@/components/chat");
    const { ThreadWelcome } = await import("@/components/assistant-ui/thread");
    return render(
      <ChatStatusContext.Provider value={status as never}>
        <ThreadWelcome />
      </ChatStatusContext.Provider>
    );
  }

  it("renders a skeleton when starting", async () => {
    await renderWith({ kind: "starting" });
    expect(screen.getByTestId("welcome-skeleton")).toBeInTheDocument();
  });

  it("renders nothing when ready (the agent's own greeting is the welcome)", async () => {
    const { container } = await renderWith({ kind: "ready" });
    // ThreadWelcome's ready branch returns null — every agent ships a
    // greetingMessage and the server's opening assistant bubble is the welcome.
    expect(container.querySelector('[data-testid="welcome-skeleton"]')).toBeNull();
    expect(container.textContent).not.toMatch(/how can i help you/i);
  });

  it("renders 'Reconnecting...' when unavailable/disconnected", async () => {
    await renderWith({ kind: "unavailable", reason: "disconnected" });
    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
  });

  it("renders 'Just a moment...' when unavailable/configuring", async () => {
    await renderWith({ kind: "unavailable", reason: "configuring" });
    expect(screen.getByText(/just a moment/i)).toBeInTheDocument();
  });

  it.each([
    ["offline", /you're offline/i],
    ["rejected", /waiting for a free connection/i],
    ["upstreamDown", /waiting for the agent/i],
    ["unreachable", /still trying to reach pinchy/i],
  ])("renders its own message when unavailable/%s, never a reload demand", async (reason, text) => {
    await renderWith({ kind: "unavailable", reason });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(/please reload/i)).not.toBeInTheDocument();
  });

  it("renders the image-too-large prompt when payloadRejected", async () => {
    await renderWith({ kind: "payloadRejected" });
    expect(screen.getByText(/image too large/i)).toBeInTheDocument();
    expect(screen.queryByTestId("loading-spinner")).not.toBeInTheDocument();
  });
});

describe("Thread first-index notice (#1280)", () => {
  it("tells whoever opens the chat that the agent's documents are still being read", async () => {
    const { apiGet } = await import("@/lib/api-client");
    vi.mocked(apiGet).mockImplementation(async (url: string) =>
      url.endsWith("/knowledge/first-index")
        ? { state: "indexing", processed: 120, total: 505 }
        : {}
    );
    const { AgentIdContext } = await import("@/components/chat");
    const { Thread } = await import("@/components/assistant-ui/thread");

    // The notice sits in the footer beside the composer, which renders even
    // while the messages are held back — so the message list (and the mock
    // state it would need) stays out of this test.
    render(
      <AgentIdContext.Provider value="agent-1">
        <Thread isReconcilingMessages />
      </AgentIdContext.Provider>
    );

    expect(await screen.findByRole("status")).toHaveTextContent("120 of 505");
    expect(apiGet).toHaveBeenCalledWith(
      "/api/agents/agent-1/knowledge/first-index",
      expect.anything()
    );
  });
});

describe("Thread reconciling state", () => {
  it("unmounts messages while keeping the composer visible during guarded reconcile", async () => {
    const { Thread } = await import("@/components/assistant-ui/thread");
    render(<Thread isReconcilingMessages />);

    expect(screen.queryByTestId("thread-messages")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Message input")).toBeInTheDocument();
  });
});

describe("AssistantMessage retryable error bubble", () => {
  it("shows Retry button on last assistant error bubble with retryable: true", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { error: { disconnected: true }, retryable: true } },
      isLast: true,
      id: "msg-err-1",
    });

    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(<AssistantMessage />);

    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });

  it("does NOT show Retry button on non-last assistant error bubble", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { error: { disconnected: true }, retryable: true } },
      isLast: false,
      id: "msg-err-2",
    });

    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(<AssistantMessage />);

    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("disables Retry button when ChatStatusContext is responding", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { error: { disconnected: true }, retryable: true } },
      isLast: true,
      id: "msg-err-3",
    });

    const { ChatStatusContext } = await import("@/components/chat");
    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(
      <ChatStatusContext.Provider value={{ kind: "responding" }}>
        <AssistantMessage />
      </ChatStatusContext.Provider>
    );

    expect(screen.getByRole("button", { name: /retry/i })).toBeDisabled();
  });

  it("gates the live Retry behind a duplicate-write confirm when the error has sideEffects", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: {
        custom: {
          error: { providerError: "rate limit", agentName: "Penny", sideEffects: true },
          retryable: true,
        },
      },
      isLast: true,
      id: "msg-err-se",
    });

    const mockRetryContinue = vi.fn();
    const { RetryContinueContext } = await import("@/components/chat");
    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(
      <RetryContinueContext.Provider value={mockRetryContinue}>
        <AssistantMessage />
      </RetryContinueContext.Provider>
    );

    // Clicking Retry opens a confirm instead of retrying immediately.
    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));
    expect(mockRetryContinue).not.toHaveBeenCalled();
    const confirm = await screen.findByRole("alertdialog");
    expect(confirm).toHaveTextContent(/duplicate/i);

    fireEvent.click(screen.getByRole("button", { name: /retry anyway/i }));
    expect(mockRetryContinue).toHaveBeenCalledTimes(1);
  });

  it("retries directly (no confirm) when the error has no sideEffects", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: {
        custom: {
          error: { providerError: "rate limit", agentName: "Penny" },
          retryable: true,
        },
      },
      isLast: true,
      id: "msg-err-nose",
    });

    // The gate is re-checked at click time (#1013), so this needs a real agent
    // in context and a server that answers "no tool ran". Without the provider
    // the component takes its no-agent shortcut and the test would pass while
    // proving nothing about the read-only case.
    const { apiGet } = await import("@/lib/api-client");
    const gate = holdResults();
    vi.mocked(apiGet).mockImplementation(() => gate.resolveWith({ sideEffects: false }));

    const mockRetryContinue = vi.fn();
    const { RetryContinueContext, AgentIdContext } = await import("@/components/chat");
    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(
      <AgentIdContext.Provider value="agent-1">
        <RetryContinueContext.Provider value={mockRetryContinue}>
          <AssistantMessage />
        </RetryContinueContext.Provider>
      </AgentIdContext.Provider>
    );

    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));
    // The retry fires inside the gate's handler, before React has committed
    // what that handler set — so wait until the gate's answer is fully applied.
    await gate.release();
    expect(mockRetryContinue).toHaveBeenCalledTimes(1);
    expect(apiGet).toHaveBeenCalledWith("/api/agents/agent-1/retry-gate");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("gates the live Retry when the frame said no but the server knows better (#1013)", async () => {
    // The failure that made this a bug: OpenClaw fires `after_tool_call`
    // without awaiting it, so the frame's flag was derived before the audit row
    // landed. The bubble says "no tool ran" and the run had already booked.
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: {
        custom: {
          error: { providerError: "rate limit", agentName: "Penny", sideEffects: false },
          retryable: true,
        },
      },
      isLast: true,
      id: "msg-err-race",
    });

    const { apiGet } = await import("@/lib/api-client");
    vi.mocked(apiGet).mockResolvedValue({ sideEffects: true });

    const mockRetryContinue = vi.fn();
    const { RetryContinueContext, AgentIdContext } = await import("@/components/chat");
    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(
      <AgentIdContext.Provider value="agent-1">
        <RetryContinueContext.Provider value={mockRetryContinue}>
          <AssistantMessage />
        </RetryContinueContext.Provider>
      </AgentIdContext.Provider>
    );

    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));

    expect(await screen.findByRole("alertdialog")).toHaveTextContent(/duplicate/i);
    expect(mockRetryContinue).not.toHaveBeenCalled();
  });

  it("warns rather than retrying when the gate check fails (#1013)", async () => {
    // Fail closed: an unreachable gate is not evidence the run was read-only.
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: {
        custom: {
          error: { providerError: "rate limit", agentName: "Penny", sideEffects: false },
          retryable: true,
        },
      },
      isLast: true,
      id: "msg-err-gate-down",
    });

    const { apiGet } = await import("@/lib/api-client");
    vi.mocked(apiGet).mockRejectedValue(new Error("offline"));

    const mockRetryContinue = vi.fn();
    const { RetryContinueContext, AgentIdContext } = await import("@/components/chat");
    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(
      <AgentIdContext.Provider value="agent-1">
        <RetryContinueContext.Provider value={mockRetryContinue}>
          <AssistantMessage />
        </RetryContinueContext.Provider>
      </AgentIdContext.Provider>
    );

    fireEvent.click(screen.getByRole("button", { name: /^retry$/i }));

    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(mockRetryContinue).not.toHaveBeenCalled();
  });

  it("disables Retry button and sets tooltip when ChatStatusContext is unavailable", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { error: { disconnected: true }, retryable: true } },
      isLast: true,
      id: "msg-err-5",
    });

    const { ChatStatusContext } = await import("@/components/chat");
    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(
      <ChatStatusContext.Provider value={{ kind: "unavailable", reason: "disconnected" }}>
        <AssistantMessage />
      </ChatStatusContext.Provider>
    );

    const retryButton = screen.getByRole("button", { name: /retry/i });
    expect(retryButton).toBeDisabled();
    expect(retryButton).toHaveAttribute("title");
    expect(retryButton.getAttribute("title")).toMatch(/agent/i);
  });

  it("calls onRetryContinue when Retry is clicked", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { error: { disconnected: true }, retryable: true } },
      isLast: true,
      id: "msg-err-4",
    });

    const mockRetryContinue = vi.fn();
    const { RetryContinueContext } = await import("@/components/chat");
    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(
      <RetryContinueContext.Provider value={mockRetryContinue}>
        <AssistantMessage />
      </RetryContinueContext.Provider>
    );

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    expect(mockRetryContinue).toHaveBeenCalledOnce();
  });
});

describe("Composer input vs send disabled state", () => {
  async function renderComposerWith(status: { kind: string; reason?: string }) {
    const { ChatStatusContext } = await import("@/components/chat");
    const { Composer } = await import("@/components/assistant-ui/thread");
    return render(
      <ChatStatusContext.Provider value={status as never}>
        <Composer />
      </ChatStatusContext.Provider>
    );
  }

  it("keeps the input enabled during 'responding'", async () => {
    await renderComposerWith({ kind: "responding" });
    expect(screen.getByRole("textbox")).not.toBeDisabled();
  });

  it("disables the send button during 'responding'", async () => {
    await renderComposerWith({ kind: "responding" });
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  });

  it("keeps input enabled but disables send when 'unavailable'", async () => {
    // Typing must never be blocked: a user mid-sentence shouldn't lose
    // their thought just because the WebSocket reconnects. Only Send is
    // gated on connection state.
    await renderComposerWith({ kind: "unavailable", reason: "disconnected" });
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  });

  it("enables both input and send when 'ready'", async () => {
    await renderComposerWith({ kind: "ready" });
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).not.toBeDisabled();
  });

  it("enables send when the previous payload was rejected", async () => {
    await renderComposerWith({ kind: "payloadRejected" });
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).not.toBeDisabled();
  });

  it("keeps input enabled but disables send when 'starting'", async () => {
    // Same intent as the 'unavailable' case: let users start typing while
    // history loads; submission stays gated until the runtime is ready.
    await renderComposerWith({ kind: "starting" });
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  });

  it("keeps input enabled but disables send when 'unavailable/configuring'", async () => {
    await renderComposerWith({ kind: "unavailable", reason: "configuring" });
    expect(screen.getByRole("textbox")).not.toBeDisabled();
    expect(screen.getByRole("button", { name: /send message/i })).toBeDisabled();
  });

  // Note: two earlier tests in this describe block — the dead-key sync test
  // (#7044e12ea) and the cursor-preservation regression guard (#413) — were
  // removed when the bespoke `ComposerTextInput` wrapper was deleted. The
  // wrapper's onChange handler tried to defensively re-sync runtime text on
  // every non-composing keystroke, but assistant-ui's own
  // `ComposerPrimitive.Input` already does exactly that internally (see
  // composer/ComposerInput.tsx:296-313 in @assistant-ui/react). The extra
  // setText calls broke mid-text cursor preservation on staging; the
  // primitive's behaviour is correct on its own. If a dead-key sync bug
  // resurfaces in real-browser testing, the fix belongs upstream in
  // assistant-ui, not as a Pinchy wrapper.
});

describe("ComposerAction Send/Stop mutual exclusion (#207)", () => {
  beforeEach(() => {
    auiState.isRunning = false;
  });

  async function renderComposerWith(status: { kind: string; reason?: string }) {
    const { ChatStatusContext } = await import("@/components/chat");
    const { Composer } = await import("@/components/assistant-ui/thread");
    return render(
      <ChatStatusContext.Provider value={status as never}>
        <Composer />
      </ChatStatusContext.Provider>
    );
  }

  it("shows only Stop (not Send) while a generation is running", async () => {
    auiState.isRunning = true;
    // chat status is 'responding' mid-stream — the original bug rendered
    // both buttons disabled in this combination.
    await renderComposerWith({ kind: "responding" });

    expect(screen.queryByRole("button", { name: /send message/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /stop generating/i })).toBeInTheDocument();
  });

  it("shows only Send (not Stop) when no generation is running", async () => {
    auiState.isRunning = false;
    await renderComposerWith({ kind: "ready" });

    expect(screen.getByRole("button", { name: /send message/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /stop generating/i })).not.toBeInTheDocument();
  });

  it("never shows both Send and Stop together, even during stuck generation", async () => {
    // Repro of the dead-end state from the issue: running + chat status not
    // ready (e.g. orphaned generation after a navigation).
    auiState.isRunning = true;
    await renderComposerWith({ kind: "unavailable", reason: "disconnected" });

    const sendBtn = screen.queryByRole("button", { name: /send message/i });
    const stopBtn = screen.queryByRole("button", { name: /stop generating/i });

    expect(sendBtn === null && stopBtn !== null).toBe(true);
  });
});

describe("FilePart component (re-exported AttachmentPreview)", () => {
  it("renders a PDF preview with embed thumbnail when MIME is application/pdf", async () => {
    // AttachmentPreview HEAD-probes the upload URL before mounting <embed>;
    // mock fetch so the probe resolves to 200 and the embed is rendered.
    global.fetch = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 200 })) as unknown as typeof fetch;

    const { useMessagePartFile } = await import("@assistant-ui/react");
    vi.mocked(useMessagePartFile).mockReturnValue({
      mimeType: "application/pdf",
      filename: "report.pdf",
      data: "",
    } as never);
    const { FilePart } = await import("@/components/assistant-ui/thread");
    const { AgentIdContext } = await import("@/components/chat");
    const { container } = render(
      <AgentIdContext.Provider value="agent-1">
        <FilePart />
      </AgentIdContext.Provider>
    );
    await waitFor(() => {
      expect(container.querySelector("embed[type='application/pdf']")).toBeTruthy();
    });
  });

  it("renders a plain chip for an unknown MIME (regression: never silently drop the file)", async () => {
    const { useMessagePartFile } = await import("@assistant-ui/react");
    vi.mocked(useMessagePartFile).mockReturnValue({
      mimeType: "application/zip",
      filename: "archive.zip",
      data: "",
    } as never);
    const { FilePart } = await import("@/components/assistant-ui/thread");
    const { AgentIdContext } = await import("@/components/chat");
    render(
      <AgentIdContext.Provider value="agent-1">
        <FilePart />
      </AgentIdContext.Provider>
    );
    expect(screen.getByText("archive.zip")).toBeInTheDocument();
  });

  it("falls back to 'PDF document' label when filename is missing", async () => {
    const { useMessagePartFile } = await import("@assistant-ui/react");
    vi.mocked(useMessagePartFile).mockReturnValue({
      mimeType: "application/pdf",
      filename: undefined,
      data: "",
    } as never);
    const { FilePart } = await import("@/components/assistant-ui/thread");
    render(<FilePart />);
    expect(screen.getByText(/PDF document/i)).toBeInTheDocument();
  });
});

// The composer used to gate attachments client-side: an image on a text-only
// model would call preventDefault() and pop a model-swap recovery dialog. That
// gating is gone — the WebSocket chat router now routes an image-bearing turn to
// a vision-capable fallback model (or returns an actionable error), so the
// composer always sends and lets the server decide. These guard against the
// client block being reintroduced.
describe("Composer no longer gates attachments client-side", () => {
  beforeEach(() => {
    auiState.isRunning = false;
  });

  it("does not preventDefault on submit — image routing is decided server-side", async () => {
    const { ChatStatusContext, AgentIdContext } = await import("@/components/chat");
    const { Composer } = await import("@/components/assistant-ui/thread");

    render(
      <AgentIdContext.Provider value="agent-1">
        <ChatStatusContext.Provider value={{ kind: "ready" }}>
          <Composer />
        </ChatStatusContext.Provider>
      </AgentIdContext.Provider>
    );

    const form = document.querySelector("form")!;
    expect(form).toBeTruthy();
    const submitEvent = new Event("submit", { bubbles: true, cancelable: true });
    form.dispatchEvent(submitEvent);

    expect(submitEvent.defaultPrevented).toBe(false);
  });

  it("never renders a capability-recovery panel", async () => {
    const { ChatStatusContext, AgentIdContext } = await import("@/components/chat");
    const { Composer } = await import("@/components/assistant-ui/thread");

    render(
      <AgentIdContext.Provider value="agent-1">
        <ChatStatusContext.Provider value={{ kind: "ready" }}>
          <Composer />
        </ChatStatusContext.Provider>
      </AgentIdContext.Provider>
    );

    expect(screen.queryByRole("region", { name: /can't be sent/i })).not.toBeInTheDocument();
  });
});

// Autofocus is a desktop convenience and a mobile annoyance: on a touch device
// it forces the on-screen keyboard open the moment a chat is opened, before the
// user has decided to type — which is what made the composer disappear behind
// the keyboard in #955, share attachment and all. Gate it on a pointing device.
describe("Composer autofocus is pointer-gated (#955)", () => {
  const realMatchMedia = window.matchMedia;

  // Matches the EXACT query, not a substring: `(any-pointer: fine)` contains
  // `pointer: fine`, and that one is a different gate — it matches a phone with
  // a stylus, i.e. precisely the device this is supposed to spare. A loose
  // stub would let that swap through green.
  function stubPointer(fine: boolean) {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(pointer: fine)" ? fine : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;
  }

  afterEach(() => {
    window.matchMedia = realMatchMedia;
  });

  async function renderComposer() {
    const { ChatStatusContext } = await import("@/components/chat");
    const { Composer } = await import("@/components/assistant-ui/thread");
    return render(
      <ChatStatusContext.Provider value={{ kind: "ready" }}>
        <Composer />
      </ChatStatusContext.Provider>
    );
  }

  it("focuses the input on a device with a fine pointer", async () => {
    stubPointer(true);
    await renderComposer();

    expect(screen.getByRole("textbox")).toHaveFocus();
  });

  it("leaves the input unfocused on a touch device, so the keyboard stays closed", async () => {
    stubPointer(false);
    await renderComposer();

    expect(screen.getByRole("textbox")).not.toHaveFocus();
  });
});

// assistant-ui unmounts the action bar rather than hiding it, and mounts it in
// flow on the LAST message only (autohide="not-last"). The footer row therefore
// has to reserve the bar's height, or a message is 8px taller while it is last
// and shrinks as soon as the next reply arrives.
//
// This is a cheap smoke test for the class being present — it cannot prove the
// heights match, because jsdom has no layout engine (every element here reports
// height 0) and it would stay green if TooltipIconButton's size-6 grew. The real
// guard is e2e/19-message-hover-layout-shift.spec.ts, which measures both
// messages in Chromium.
describe("AssistantMessage footer height", () => {
  it("keeps the min-h-6 row that reserves the action bar's height", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: { custom: { timestamp: "2026-07-15T09:39:00.000Z" } },
      isLast: false,
      id: "msg-footer-1",
    });

    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    const { container } = render(<AssistantMessage />);

    const footer = container.querySelector(".aui-assistant-message-footer")!;
    expect(footer).toBeTruthy();

    // min-h-6 mirrors TooltipIconButton's size-6 (1.5rem).
    expect(footer.className).toContain("min-h-6");
  });
});

describe("AssistantMessage answered by the refusal fallback model", () => {
  it("says which model wrote the answer when the agent's model declined", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, {
      metadata: {
        custom: {
          answeredBy: {
            fromModel: "anthropic/claude-haiku-5-5",
            toModel: "anthropic/claude-sonnet-5",
            reason: "provider_refusal",
          },
        },
      },
      isLast: true,
      id: "msg-fallback-1",
    });

    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(<AssistantMessage />);

    expect(screen.getByRole("note")).toHaveTextContent("Answered by claude-sonnet-5");
  });

  it("shows no note on an answer the agent's own model wrote", async () => {
    const { useAuiState } = await import("@assistant-ui/react");
    stubUseMessage(useAuiState, { metadata: { custom: {} }, isLast: true, id: "msg-own-1" });

    const { AssistantMessage } = await import("@/components/assistant-ui/thread");
    render(<AssistantMessage />);

    expect(screen.queryByRole("note")).not.toBeInTheDocument();
  });
});
