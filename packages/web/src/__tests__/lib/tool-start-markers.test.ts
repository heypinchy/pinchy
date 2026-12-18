import { boundIdForAudit } from "@/lib/audit-sanitize";
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearToolStartMarkers,
  recordToolStart,
  toolStartMarkerCount,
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

  it("drops markers older than the TTL on write", () => {
    const now = Date.now();
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "old", at: now - 50 * 3_600_000 });
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "new", at: now });
    expect(toolNamesStartedSince("a1", "u1", new Date(0))).toEqual(["new"]);
    // A stale key of another agent is pruned by any later write, too.
    recordToolStart({ agentId: "a9", userId: "u9", toolName: "stale", at: now - 50 * 3_600_000 });
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "new2", at: now });
    expect(toolNamesStartedSince("a9", "u9", new Date(0))).toEqual([]);
    expect(toolStartMarkerCount()).toBe(2);
  });

  it("keeps a marker older than 10 minutes through another tenant's write", () => {
    const now = Date.now();
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "email_send", at: now - 12 * 60_000 });
    recordToolStart({ agentId: "a2", userId: "u2", toolName: "read", at: now });
    expect(toolNamesStartedSince("a1", "u1", new Date(now - 13 * 60_000))).toEqual(["email_send"]);
  });

  it("matches an over-long agent id through the same normalisation as the writer", () => {
    const long = "x".repeat(500);
    recordToolStart({ agentId: boundIdForAudit(long), userId: "u1", toolName: "email_send" });
    expect(toolNamesStartedSince(long, "u1", new Date(Date.now() - 1000))).toEqual(["email_send"]);
  });

  it("stores an over-long tool name bounded, and the reader gets the bounded name back", () => {
    const long = "t".repeat(5000);
    recordToolStart({ agentId: "a1", userId: "u1", toolName: long });
    const names = toolNamesStartedSince("a1", "u1", new Date(Date.now() - 1000));
    expect(names).toEqual([boundIdForAudit(long)]);
    expect(names[0].length).toBeLessThan(long.length);
  });

  it("keeps a marker aged 48h30m and drops one aged 49h01m, on another write", () => {
    const now = Date.now();
    recordToolStart({
      agentId: "a1",
      userId: "u1",
      toolName: "inside",
      at: now - (48 * 60 + 30) * 60_000,
    });
    recordToolStart({
      agentId: "a2",
      userId: "u2",
      toolName: "outside",
      at: now - (49 * 60 + 1) * 60_000,
    });
    recordToolStart({ agentId: "a3", userId: "u3", toolName: "trigger", at: now });
    expect(toolNamesStartedSince("a1", "u1", new Date(0))).toEqual(["inside"]);
    expect(toolNamesStartedSince("a2", "u2", new Date(0))).toEqual([]);
  });

  it("keeps a turn's email_send start no matter how many starts happen elsewhere", () => {
    const now = Date.now();
    recordToolStart({ agentId: "A", userId: "U", toolName: "email_send", at: now });
    for (let i = 0; i < 1200; i++) {
      recordToolStart({
        agentId: `other-${i}`,
        userId: `user-${i}`,
        toolName: "email_send",
        at: now,
      });
      recordToolStart({ agentId: "A", userId: "U", toolName: `read_${i}`, at: now });
    }
    expect(toolNamesStartedSince("A", "U", new Date(now - 1000))).toContain("email_send");
  });

  it("updates the time of a repeated start instead of growing storage", () => {
    const now = Date.now();
    for (let i = 0; i < 1000; i++) {
      recordToolStart({ agentId: "a1", userId: "u1", toolName: "email_send", at: now - 5000 + i });
    }
    expect(toolStartMarkerCount()).toBe(1);
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "email_send", at: now });
    expect(toolStartMarkerCount()).toBe(1);
    // The latest time wins: a window opened after the early starts still sees it.
    expect(toolNamesStartedSince("a1", "u1", new Date(now - 1))).toEqual(["email_send"]);
  });

  it("shares one registry through globalThis", async () => {
    recordToolStart({ agentId: "a1", userId: "u1", toolName: "email_send" });
    expect((globalThis as Record<string, unknown>).__pinchyToolStartMarkers).toBeDefined();
  });
});
