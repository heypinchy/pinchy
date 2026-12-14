// @vitest-environment node
//
// OpenClaw 2026.12 sends the turn's runtime context as a SEPARATE user message
// after the user's own prompt ("OpenClaw runtime context:\n…"), where earlier
// releases folded it into the prompt. The fake picks its scripted reply from
// the latest user message, so it has to look past that carrier to the prompt
// the person typed — otherwise every trigger (slow stream, tool calls, …)
// falls through to the default reply and the E2E specs that drive them fail
// with a plain "Integration test response.".

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as http from "http";
import type { AddressInfo } from "net";
import {
  handleRequest,
  FAKE_OLLAMA_FILES_LS_TOOL_TRIGGER,
  FAKE_OLLAMA_RESPONSE,
  FAKE_OLLAMA_SLOW_STREAM_RESPONSE,
  FAKE_OLLAMA_SLOW_STREAM_TRIGGER,
} from "../../../e2e/shared/fake-ollama/fake-ollama-server";

let server: http.Server;
let baseUrl: string;
let previousDelay: string | undefined;

beforeEach(async () => {
  previousDelay = process.env.FAKE_OLLAMA_SLOW_STREAM_DELAY_MS_OVERRIDE;
  process.env.FAKE_OLLAMA_SLOW_STREAM_DELAY_MS_OVERRIDE = "0";
  server = http.createServer(handleRequest);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  if (previousDelay === undefined) delete process.env.FAKE_OLLAMA_SLOW_STREAM_DELAY_MS_OVERRIDE;
  else process.env.FAKE_OLLAMA_SLOW_STREAM_DELAY_MS_OVERRIDE = previousDelay;
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve()))
  );
});

const RUNTIME_CONTEXT = {
  role: "user",
  content:
    "OpenClaw runtime context:\nCurrent turn instructions (apply only to this turn):\n\n### Message Context",
};

async function replyText(messages: unknown[]): Promise<string> {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ stream: true, messages }),
  });
  const raw = await res.text();
  return raw
    .split("\n\n")
    .map((line) => line.replace(/^data: /, "").trim())
    .filter((p) => p && p !== "[DONE]")
    .map((p) => JSON.parse(p) as { choices?: Array<{ delta?: { content?: string } }> })
    .map((c) => c.choices?.[0]?.delta?.content ?? "")
    .join("");
}

describe("fake-ollama with OpenClaw's separate runtime-context user message", () => {
  it("answers a slow-stream prompt that is followed by the runtime-context message", async () => {
    const text = await replyText([
      { role: "system", content: "You are an assistant." },
      { role: "user", content: `${FAKE_OLLAMA_SLOW_STREAM_TRIGGER}: list one..ten` },
      RUNTIME_CONTEXT,
    ]);
    expect(text).toBe(FAKE_OLLAMA_SLOW_STREAM_RESPONSE);
  });

  it("calls the scripted tool for a prompt followed by the runtime-context message", async () => {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        stream: true,
        messages: [
          { role: "user", content: `${FAKE_OLLAMA_FILES_LS_TOOL_TRIGGER} please` },
          RUNTIME_CONTEXT,
        ],
      }),
    });
    expect(await res.text()).toContain("tool_calls");
  });

  it("does not take the second round of a tool call for a new prompt", async () => {
    const text = await replyText([
      { role: "user", content: `${FAKE_OLLAMA_FILES_LS_TOOL_TRIGGER} please` },
      RUNTIME_CONTEXT,
      {
        role: "assistant",
        content: null,
        tool_calls: [
          { id: "c1", type: "function", function: { name: "pinchy_ls", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: "file.txt" },
    ]);
    expect(text).not.toBe("");
    expect(text).not.toContain("tool_calls");
  });

  // OpenClaw 2026.12 also appends its own "System prompt update." as a user
  // message once a session's prompt sections change (the first turn after an
  // agent's identity or permissions were edited). It trails the runtime
  // context, and it is not something the person typed either.
  const SYSTEM_PROMPT_UPDATE = {
    role: "user",
    content:
      "System prompt update. The sections below replace their earlier versions; everything else in the system prompt is unchanged.\n\n## Current user\nName: Integration Admin\n",
  };

  it("answers a slow-stream prompt that is followed by a system prompt update", async () => {
    const text = await replyText([
      { role: "system", content: "You are an assistant." },
      { role: "user", content: `${FAKE_OLLAMA_SLOW_STREAM_TRIGGER}: list one..ten` },
      RUNTIME_CONTEXT,
      SYSTEM_PROMPT_UPDATE,
    ]);
    expect(text).toBe(FAKE_OLLAMA_SLOW_STREAM_RESPONSE);
  });

  it("answers a repeated prompt whose history holds a system prompt update", async () => {
    const text = await replyText([
      { role: "user", content: `${FAKE_OLLAMA_SLOW_STREAM_TRIGGER}: list one..ten` },
      RUNTIME_CONTEXT,
      { role: "assistant", content: "one two three four five six seven eight nine ten" },
      { role: "user", content: `${FAKE_OLLAMA_SLOW_STREAM_TRIGGER}: list one..ten` },
      RUNTIME_CONTEXT,
      SYSTEM_PROMPT_UPDATE,
    ]);
    expect(text).toBe(FAKE_OLLAMA_SLOW_STREAM_RESPONSE);
  });

  // When a model call fails after part of a reply has arrived, OpenClaw 2026.12
  // asks the model to carry on in a new, time-stamped user message. That is
  // still the same turn: a provider scripted to fail must not recover just
  // because the request now ends in OpenClaw's words.
  it("keeps to the prompt's script when OpenClaw asks to continue the task", async () => {
    const text = await replyText([
      { role: "user", content: `${FAKE_OLLAMA_SLOW_STREAM_TRIGGER}: list one..ten` },
      RUNTIME_CONTEXT,
      { role: "assistant", content: "one two" },
      {
        role: "user",
        content:
          "[Mon 2026-12-14 07:46 UTC] Continue the current task from the existing transcript, preserving completed work. Check recorded tool results to determine what completed.",
      },
      RUNTIME_CONTEXT,
    ]);
    expect(text).toBe(FAKE_OLLAMA_SLOW_STREAM_RESPONSE);
  });

  it("still answers a plain prompt with the default reply", async () => {
    expect(await replyText([{ role: "user", content: "hello" }, RUNTIME_CONTEXT])).toBe(
      FAKE_OLLAMA_RESPONSE
    );
  });
});
