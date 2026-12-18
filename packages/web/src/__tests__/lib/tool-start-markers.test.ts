import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_TOOL_START_MARKERS,
  clearToolStartMarkers,
  recordToolStart,
  toolNamesStartedSince,
} from "@/lib/tool-start-markers";

describe("tool start markers", () => {
  beforeEach(() => clearToolStartMarkers());

  it("returns the tools one agent started for one user since a time, each once", () => {
    const now = Date.now();
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "email_send", at: now });
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "email_send", at: now });
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "pinchy_read", at: now - 60_000 });
    expect(toolNamesStartedSince("a1", "u1", new Date(now - 2000))).toEqual(["email_send"]);
  });

  it("ignores other users and other agents", () => {
    const now = Date.now();
    recordToolStart({ agentId: "a2", userId: "u1", toolName: "email_send", at: now });
    recordToolStart({ agentId: "a1", userId: "u2", toolName: "email_send", at: now });
    expect(toolNamesStartedSince("a1", "u1", new Date(now - 2000))).toEqual([]);
  });

  it("matches the user id case-insensitively (session keys are lowercased)", () => {
    const now = Date.now();
    recordToolStart({ agentId: "a1", userId: "AbC123", toolName: "email_send", at: now });
    expect(toolNamesStartedSince("a1", "abc123", new Date(now - 1000))).toEqual(["email_send"]);
    expect(toolNamesStartedSince("a1", "ABC123", new Date(now - 1000))).toEqual(["email_send"]);
  });

  it("drops old entries on write and caps the size", () => {
    const now = Date.now();
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "old", at: now - 60 * 60_000 });
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "new", at: now });
    expect(toolNamesStartedSince("a1", "u1", new Date(0))).toEqual(["new"]);
    for (let i = 0; i < MAX_TOOL_START_MARKERS + 50; i++) {
      recordToolStart({ agentId: "a1", userId: "u1", toolName: `t${i}`, at: now });
    }
    expect(toolNamesStartedSince("a1", "u1", new Date(0)).length).toBe(MAX_TOOL_START_MARKERS);
  });

  it("shares one registry through globalThis", async () => {
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "email_send" });
    expect((globalThis as Record<string, unknown>).__pinchyToolStartMarkers).toBeDefined();
  });
});
