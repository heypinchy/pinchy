import { describe, it, expect } from "vitest";
import { classifyUsageSource } from "@/lib/usage-source";

describe("classifyUsageSource", () => {
  it("classifies direct chat sessions as 'chat'", () => {
    expect(classifyUsageSource("agent:smithers:direct:user-1")).toBe("chat");
  });

  it("classifies direct chat sessions with complex userIds as 'chat'", () => {
    expect(classifyUsageSource("agent:abc123:direct:user-with-dashes-42")).toBe("chat");
  });

  it("classifies 5-segment chat sessions with a chatId as 'chat' (#508)", () => {
    // The chats feature appends a chatId segment:
    // agent:<agentId>:direct:<userId>:<chatId>. The prefix match must keep
    // bucketing these as chat usage rather than falling through to system.
    expect(classifyUsageSource("agent:smithers:direct:user-1:chat-abc")).toBe("chat");
  });

  it("classifies plugin sessions as 'plugin'", () => {
    expect(classifyUsageSource("plugin:pinchy-files")).toBe("plugin");
  });

  it("classifies other plugin namespaces as 'plugin'", () => {
    expect(classifyUsageSource("plugin:pinchy-audit")).toBe("plugin");
  });

  it("classifies knowledge-base indexing runs as 'indexing'", () => {
    // The OCR a full index spends is the dominant cost of a corpus of scans;
    // lumped into "system" with onboarding and cron it could not be told apart.
    expect(classifyUsageSource("kb-index:0f6c2f4e-5d52-4b6a-9d4d-2f0c3b1a7e11")).toBe("indexing");
  });

  it("does not mistake a chat session that merely mentions kb-index for indexing", () => {
    expect(classifyUsageSource("agent:smithers:direct:kb-index:x")).toBe("chat");
    expect(classifyUsageSource("agent:smithers:cron:kb-index:x")).toBe("system");
  });

  it("classifies main sessions as 'system'", () => {
    expect(classifyUsageSource("agent:smithers:main")).toBe("system");
  });

  it("classifies cron sessions as 'system'", () => {
    expect(classifyUsageSource("agent:smithers:cron:job-1")).toBe("system");
  });

  it("classifies hook sessions as 'system'", () => {
    expect(classifyUsageSource("agent:smithers:hook:webhook-1")).toBe("system");
  });

  it("classifies unknown formats as 'system'", () => {
    expect(classifyUsageSource("something-else")).toBe("system");
  });

  it("classifies empty string as 'system'", () => {
    expect(classifyUsageSource("")).toBe("system");
  });

  it("does not match partial 'direct' segment in the middle of another word", () => {
    // e.g. a cron session whose job name happens to contain 'direct'
    expect(classifyUsageSource("agent:smithers:cron:direct-deposit")).toBe("system");
  });
});
