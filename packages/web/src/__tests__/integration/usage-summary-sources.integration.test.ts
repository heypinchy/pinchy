/**
 * The summary route buckets usage rows by session key in SQL, because SQL
 * cannot call the TypeScript classifier. The unit test of that route mocks the
 * database, so it can never notice the CASE expression and the classifier
 * disagreeing — this one runs both against a real PostgreSQL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/db";
import { usageRecords } from "@/db/schema";
import { classifyUsageSource, type UsageSource } from "@/lib/usage-source";

vi.mock("@/lib/api-auth", () => ({
  requireAdmin: vi.fn(async () => ({ user: { id: "admin-1", role: "admin" } })),
}));

const { GET } = await import("@/app/api/usage/summary/route");

const KEYS: Record<UsageSource, string> = {
  chat: "agent:smithers:direct:user-1",
  system: "agent:smithers:cron:job-1",
  plugin: "plugin:pinchy-files",
  indexing: "kb-index:job-1",
};

beforeEach(async () => {
  await db.delete(usageRecords);
});
afterEach(async () => {
  await db.delete(usageRecords);
});

describe("usage summary — source buckets against a real database", () => {
  it("puts every row in the bucket the TypeScript classifier names", async () => {
    const sources = Object.keys(KEYS) as UsageSource[];
    let tokens = 100;
    for (const source of sources) {
      expect(classifyUsageSource(KEYS[source])).toBe(source);
      await db.insert(usageRecords).values({
        userId: "system",
        agentId: "agent-1",
        agentName: "Smithers",
        sessionKey: KEYS[source],
        model: "anthropic/claude-sonnet-5",
        inputTokens: tokens,
        outputTokens: 1,
        estimatedCostUsd: source === "indexing" ? "29.500000" : null,
      });
      tokens += 100;
    }

    const res = await GET(new NextRequest("http://localhost/api/usage/summary"));
    const { totals } = await res.json();

    expect(Object.keys(totals).sort()).toEqual([...sources].sort());
    expect(totals.chat.inputTokens).toBe("100");
    expect(totals.system.inputTokens).toBe("200");
    expect(totals.plugin.inputTokens).toBe("300");
    expect(totals.indexing.inputTokens).toBe("400");
    expect(Number(totals.indexing.cost)).toBe(29.5);
  });
});
