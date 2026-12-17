// The refusal fallback: when the model provider declines a turn (Anthropic's
// `stop_reason: "refusal"`), send the same turn once more to the fallback model
// an admin configured. OpenClaw's own model failover does not fire on a refusal
// (2026.12.1: refusal is a terminal outcome, not a failover reason), so Pinchy
// re-dispatches. These tests pin when it may do that, and when it must not.

import { describe, it, expect, vi } from "vitest";
import type { ChatChunk, ChatOptions } from "openclaw-node";
import { chatWithRefusalFallback } from "@/server/chat-refusal-fallback";

const REFUSAL =
  "The provider refused this request (category: bio). Revise the request and try again.";
const REFUSAL_AFTER_SIDE_EFFECTS =
  REFUSAL +
  "\n\nNote: some tool actions may have already been executed — please verify before retrying.";
const FALLBACK = { provider: "anthropic", model: "claude-sonnet-5" };

function stream(chunks: ChatChunk[]) {
  return async function* (): AsyncGenerator<ChatChunk> {
    for (const c of chunks) yield c;
  };
}

async function collect(gen: AsyncGenerator<ChatChunk>): Promise<ChatChunk[]> {
  const out: ChatChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

const refusedAttempt: ChatChunk[] = [
  { type: "userMessagePersisted", clientMessageId: "cm-1", runId: "r1" } as ChatChunk,
  { type: "error", text: REFUSAL, runId: "r1" },
  { type: "done", text: "", runId: "r1" },
];
const answeredAttempt: ChatChunk[] = [
  { type: "text", text: "Listeria grows at 4 °C.", runId: "r2" },
  { type: "done", text: "", runId: "r2" },
];

const baseOptions: ChatOptions = {
  agentId: "agent-1",
  sessionKey: "agent:agent-1:direct:user-1",
  provider: "anthropic",
  model: "claude-haiku-5-5",
  clientMessageId: "cm-1",
} as ChatOptions;

describe("chatWithRefusalFallback", () => {
  it("swallows the refusal and sends the turn again to the fallback model", async () => {
    const chat = vi
      .fn()
      .mockImplementationOnce(stream(refusedAttempt))
      .mockImplementationOnce(stream(answeredAttempt));
    const onFallback = vi.fn();

    const out = await collect(
      chatWithRefusalFallback("Does listeria grow in the fridge?", baseOptions, {
        chat,
        resolveFallback: async () => FALLBACK,
        onFallback,
      })
    );

    expect(out).toEqual([refusedAttempt[0], ...answeredAttempt]);
    expect(chat).toHaveBeenCalledTimes(2);
    const [message, options] = chat.mock.calls[1];
    expect(message).toBe("Does listeria grow in the fridge?");
    expect(options).toMatchObject({
      agentId: "agent-1",
      sessionKey: "agent:agent-1:direct:user-1",
      provider: "anthropic",
      model: "claude-sonnet-5",
    });
    // The first attempt already acknowledged the user's message; a second ack
    // for the same id is noise at best.
    expect(options).not.toHaveProperty("clientMessageId");
    expect(onFallback).toHaveBeenCalledWith({
      providerError: REFUSAL,
      category: "bio",
      fallback: FALLBACK,
    });
  });

  it("awaits the fallback callback before it dispatches again", async () => {
    const order: string[] = [];
    const chat = vi
      .fn()
      .mockImplementationOnce(stream(refusedAttempt))
      .mockImplementationOnce(async function* () {
        order.push("dispatch");
        yield* stream(answeredAttempt)();
      });
    const onFallback = vi.fn(async () => {
      await Promise.resolve();
      order.push("audit");
    });

    await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback: async () => FALLBACK,
        onFallback,
      })
    );

    expect(order).toEqual(["audit", "dispatch"]);
  });

  it("falls back at most once: a refusal from the fallback model reaches the caller", async () => {
    const secondRefusal: ChatChunk[] = [
      { type: "error", text: REFUSAL, runId: "r2" },
      { type: "done", text: "", runId: "r2" },
    ];
    const chat = vi
      .fn()
      .mockImplementationOnce(stream(refusedAttempt))
      .mockImplementationOnce(stream(secondRefusal));

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback: async () => FALLBACK })
    );

    expect(chat).toHaveBeenCalledTimes(2);
    expect(out.slice(1)).toEqual(secondRefusal);
  });

  it("passes the refusal through when no fallback applies to this turn", async () => {
    const chat = vi.fn().mockImplementationOnce(stream(refusedAttempt));
    const onFallback = vi.fn();

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback: async () => null,
        onFallback,
      })
    );

    expect(out).toEqual(refusedAttempt);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("looks for a fallback only once the provider has refused", async () => {
    const chat = vi.fn().mockImplementationOnce(stream(answeredAttempt));
    const resolveFallback = vi.fn(async () => FALLBACK);

    const out = await collect(chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback }));

    expect(out).toEqual(answeredAttempt);
    expect(resolveFallback).not.toHaveBeenCalled();
  });

  it("passes the refusal through when looking up the fallback fails", async () => {
    const chat = vi.fn().mockImplementationOnce(stream(refusedAttempt));
    const onFallback = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback: async () => {
          throw new Error("database unavailable");
        },
        onFallback,
      })
    );

    expect(out).toEqual(refusedAttempt);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("does not fall back once answer text has streamed", async () => {
    const partial: ChatChunk[] = [
      { type: "text", text: "Listeria is", runId: "r1" },
      { type: "error", text: REFUSAL, runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi.fn().mockImplementationOnce(stream(partial));

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback: async () => FALLBACK })
    );

    expect(out).toEqual(partial);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("does not fall back when OpenClaw says a tool may already have acted", async () => {
    const afterWrite: ChatChunk[] = [
      { type: "tool_use", text: "pinchy_write", runId: "r1" },
      { type: "tool_result", text: "pinchy_write: ok", runId: "r1" },
      { type: "error", text: REFUSAL_AFTER_SIDE_EFFECTS, runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi.fn().mockImplementationOnce(stream(afterWrite));

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback: async () => FALLBACK })
    );

    expect(out).toEqual(afterWrite);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  // openclaw-node turns OpenClaw's lifecycle error into the error chunk, and
  // that text never carries the side-effects note: OpenClaw appends the note
  // only to the reply payload. So the wrapper has to see the tools itself.
  it("does not fall back after a tool that is not replay-safe, even without OpenClaw's note", async () => {
    const afterSend: ChatChunk[] = [
      { type: "tool_use", text: "email_send", runId: "r1" },
      { type: "tool_result", text: "email_send: sent", runId: "r1" },
      { type: "error", text: REFUSAL, runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi.fn().mockImplementationOnce(stream(afterSend));
    const resolveFallback = vi.fn(async () => FALLBACK);

    const out = await collect(chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback }));

    expect(out).toEqual(afterSend);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(resolveFallback).not.toHaveBeenCalled();
  });

  it("does not fall back after a tool it cannot name", async () => {
    // openclaw-node reports a tool event without a name as "unknown".
    const afterUnknown: ChatChunk[] = [
      { type: "tool_use", text: "knowledge_search", runId: "r1" },
      { type: "tool_use", text: "unknown", runId: "r1" },
      { type: "error", text: REFUSAL, runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi.fn().mockImplementationOnce(stream(afterUnknown));
    const resolveFallback = vi.fn(async () => FALLBACK);

    const out = await collect(chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback }));

    expect(out).toEqual(afterUnknown);
    expect(resolveFallback).not.toHaveBeenCalled();
  });

  it("falls back after replay-safe tool calls, which OpenClaw does not flag", async () => {
    const afterSearch: ChatChunk[] = [
      { type: "tool_use", text: "knowledge_search", runId: "r1" },
      { type: "tool_result", text: "knowledge_search: 3 hits", runId: "r1" },
      { type: "error", text: REFUSAL, runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi
      .fn()
      .mockImplementationOnce(stream(afterSearch))
      .mockImplementationOnce(stream(answeredAttempt));

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback: async () => FALLBACK })
    );

    expect(out).toEqual([afterSearch[0], afterSearch[1], ...answeredAttempt]);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  // OpenAI's misalignment stop is a deliberate safeguard on the provider's
  // side. PROVIDER_REFUSAL_PATTERN matches it (users get the refusal message
  // and hints), but a second model would route around it.
  it.each([
    "Chat stopped as a precaution. Review the findings in chat before continuing.",
    "The provider stopped this request as a safety precaution (misalignment).",
    "The provider refused this request (category: misalignment). Revise the request and try again.",
  ])("never sends a misalignment stop to another model: %s", async (text) => {
    const stopped: ChatChunk[] = [
      { type: "error", text, runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi.fn().mockImplementationOnce(stream(stopped));
    const resolveFallback = vi.fn(async () => FALLBACK);
    const onFallback = vi.fn();

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback, onFallback })
    );

    expect(out).toEqual(stopped);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(resolveFallback).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("leaves other errors alone", async () => {
    const rateLimited: ChatChunk[] = [
      { type: "error", text: "429 rate limit exceeded", runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi.fn().mockImplementationOnce(stream(rateLimited));

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, { chat, resolveFallback: async () => FALLBACK })
    );

    expect(out).toEqual(rateLimited);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("does not send a stopped turn again", async () => {
    const chat = vi.fn().mockImplementationOnce(stream(refusedAttempt));
    const onFallback = vi.fn();

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback: async () => FALLBACK,
        onFallback,
        shouldStop: () => true,
      })
    );

    expect(out).toEqual(refusedAttempt);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
  });

  // Stop can land while the wrapper waits: for the rest of the refused
  // attempt, for the fallback lookup, or for the audit write. Each wait ends
  // with a fresh look at Stop before anything goes to the second model.
  it("does not send the turn again when Stop lands after the refusal, before the attempt ends", async () => {
    let stopped = false;
    const chat = vi.fn().mockImplementationOnce(async function* () {
      yield refusedAttempt[0]!;
      yield refusedAttempt[1]!;
      stopped = true;
      yield refusedAttempt[2]!;
    });
    const resolveFallback = vi.fn(async () => FALLBACK);
    const onFallback = vi.fn();

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback,
        onFallback,
        shouldStop: () => stopped,
      })
    );

    expect(out).toEqual(refusedAttempt);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("does not send the turn again when Stop lands during the fallback lookup", async () => {
    let stopped = false;
    const chat = vi.fn().mockImplementationOnce(stream(refusedAttempt));
    const resolveFallback = vi.fn(async () => {
      stopped = true;
      return FALLBACK;
    });
    const onFallback = vi.fn();

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback,
        onFallback,
        shouldStop: () => stopped,
      })
    );

    expect(out).toEqual(refusedAttempt);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("does not send the turn again when Stop lands while the switch is recorded", async () => {
    let stopped = false;
    const chat = vi.fn().mockImplementationOnce(stream(refusedAttempt));
    const onFallback = vi.fn(async () => {
      stopped = true;
    });

    const out = await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback: async () => FALLBACK,
        onFallback,
        shouldStop: () => stopped,
      })
    );

    expect(out).toEqual(refusedAttempt);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it("reports a refusal without a category as null", async () => {
    const bare: ChatChunk[] = [
      { type: "error", text: "Unhandled stop reason: refusal", runId: "r1" },
      { type: "done", text: "", runId: "r1" },
    ];
    const chat = vi
      .fn()
      .mockImplementationOnce(stream(bare))
      .mockImplementationOnce(stream(answeredAttempt));
    const onFallback = vi.fn();

    await collect(
      chatWithRefusalFallback("q", baseOptions, {
        chat,
        resolveFallback: async () => FALLBACK,
        onFallback,
      })
    );

    expect(onFallback).toHaveBeenCalledWith({
      providerError: "Unhandled stop reason: refusal",
      category: null,
      fallback: FALLBACK,
    });
  });
});
