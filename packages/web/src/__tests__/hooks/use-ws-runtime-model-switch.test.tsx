// @vitest-environment jsdom
/**
 * A refused turn that Pinchy re-sent to the admin's fallback model (#1558)
 * must say so in the chat: the server's `model_switch` frame marks the answer
 * that follows, and the mark survives the answer's chunks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useWsRuntime } from "@/hooks/use-ws-runtime";

vi.mock("@/lib/image-compression", () => ({
  compressImageForChat: vi.fn(async (file: File) => ({ ok: true, file, skipped: true })),
}));
vi.mock("@/lib/upload-attachment", () => ({ uploadAttachment: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/components/restart-provider", () => ({
  useRestart: () => ({ isRestarting: false, triggerRestart: vi.fn() }),
}));
vi.mock("@assistant-ui/react", () => ({
  useExternalStoreRuntime: (config: unknown) => config,
  SimpleImageAttachmentAdapter: class {
    accept = "image/*";
  },
  SimpleTextAttachmentAdapter: class {
    accept = "text/plain";
  },
  CompositeAttachmentAdapter: class {
    accept = "";
    constructor() {}
  },
}));

let wsInstances: MockWebSocket[] = [];
class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  onopen: ((e: Event) => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  onclose: ((e: CloseEvent) => void) | null = null;
  onerror: ((e: Event) => void) | null = null;
  readyState = 1;
  send = vi.fn();
  close = vi.fn();
  constructor() {
    wsInstances.push(this);
  }
  simulateOpen() {
    this.onopen?.(new Event("open"));
  }
  simulateMessage(data: unknown) {
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
  simulateClose(code = 1006) {
    this.readyState = 3;
    this.onclose?.(new CloseEvent("close", { code }));
  }
}
vi.stubGlobal("WebSocket", MockWebSocket);

type Converted = {
  id: string;
  role: string;
  content?: unknown;
  metadata?: { custom?: { answeredBy?: unknown } };
};

function messagesOf(runtime: unknown): Converted[] {
  return ((runtime as { messages?: Converted[] }).messages ?? []) as Converted[];
}

function sendText(result: { current: { runtime: unknown } }, text: string) {
  (
    result.current.runtime as {
      onNew: (m: { content: { type: string; text: string }[]; parentId: string }) => void;
    }
  ).onNew({ content: [{ type: "text", text }], parentId: "root" });
}

describe("useWsRuntime — model_switch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    wsInstances = [];
  });

  it("marks the answer with the model that wrote it instead of the agent's", () => {
    const hook = renderHook(() => useWsRuntime("agent-1"));
    const ws = wsInstances[0]!;
    act(() => ws.simulateOpen());
    act(() => sendText(hook.result, "Does listeria grow in the fridge?"));
    const countAfterSend = messagesOf(hook.result.current.runtime).length;

    act(() =>
      ws.simulateMessage({
        type: "model_switch",
        messageId: "srv-1",
        fromModel: "anthropic/claude-haiku-5-5",
        toModel: "anthropic/claude-sonnet-5",
        reason: "provider_refusal",
      })
    );
    act(() =>
      ws.simulateMessage({ type: "chunk", messageId: "srv-1", content: "Listeria grows at 4 °C." })
    );

    const msgs = messagesOf(hook.result.current.runtime);
    expect(msgs.length).toBe(countAfterSend); // the placeholder carries it, no extra bubble
    const answer = msgs[msgs.length - 1]!;
    expect(answer.id).toBe("srv-1");
    expect(JSON.stringify(answer.content)).toContain("Listeria grows");
    expect(answer.metadata?.custom?.answeredBy).toEqual({
      fromModel: "anthropic/claude-haiku-5-5",
      toModel: "anthropic/claude-sonnet-5",
      reason: "provider_refusal",
    });
  });
});
