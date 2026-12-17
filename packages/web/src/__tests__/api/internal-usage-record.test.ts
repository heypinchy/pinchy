import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/gateway-auth", () => ({
  validateGatewayToken: vi.fn().mockReturnValue(true),
}));

vi.mock("@/lib/usage-record-rate-limiter", () => ({
  tryAcquireUsageRecordSlot: vi.fn().mockReturnValue(true),
}));

vi.mock("@/db", () => ({
  db: {
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    }),
  },
}));

vi.mock("@/db/schema", () => ({
  usageRecords: "usageRecords",
}));

vi.mock("@/lib/usage-pricing", () => ({ tryModelPricing: vi.fn(async () => null) }));

import { db } from "@/db";
import { validateGatewayToken } from "@/lib/gateway-auth";
import { tryModelPricing } from "@/lib/usage-pricing";
import { POST } from "@/app/api/internal/usage/record/route";

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/internal/usage/record", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer gw-token",
    },
    body: JSON.stringify(body),
  });
}

const validPayload = {
  agentId: "a1",
  agentName: "Bot",
  userId: "u1",
  sessionKey: "plugin:test",
  inputTokens: 100,
  outputTokens: 50,
};

describe("POST /api/internal/usage/record", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(validateGatewayToken).mockReturnValue(true);
  });

  it("accepts valid payload", async () => {
    const res = await POST(makeRequest(validPayload));
    expect(res.status).toBe(200);
  });

  describe("cost", () => {
    function insertedValues() {
      const values = vi.mocked(db.insert).mock.results[0].value.values as ReturnType<typeof vi.fn>;
      return values.mock.calls[0][0];
    }

    it("prices the call from the model's entry in the chat price table", async () => {
      vi.mocked(tryModelPricing).mockResolvedValueOnce({ input: 2, output: 10 });

      await POST(makeRequest({ ...validPayload, model: "anthropic/claude-sonnet-5" }));

      expect(tryModelPricing).toHaveBeenCalledWith("anthropic/claude-sonnet-5");
      // (100 * 2 + 50 * 10) / 1e6
      expect(insertedValues().estimatedCostUsd).toBe("0.000700");
    });

    it("leaves the cost empty for a model without a price", async () => {
      await POST(makeRequest({ ...validPayload, model: "qwen2.5-vision" }));

      expect(insertedValues().estimatedCostUsd).toBeNull();
    });

    it("leaves the cost empty, without a lookup, when the plugin reports no model", async () => {
      await POST(makeRequest(validPayload));

      expect(tryModelPricing).not.toHaveBeenCalled();
      expect(insertedValues().estimatedCostUsd).toBeNull();
    });
  });

  it("rejects negative inputTokens", async () => {
    const res = await POST(makeRequest({ ...validPayload, inputTokens: -100 }));
    expect(res.status).toBe(400);
  });

  it("rejects negative outputTokens", async () => {
    const res = await POST(makeRequest({ ...validPayload, outputTokens: -50 }));
    expect(res.status).toBe(400);
  });
});
