import { describe, expect, it } from "vitest";
import { resolveGoogle } from "../providers/google";

describe("resolveGoogle", () => {
  it("maps tier=fast to gemini-2.5-flash-lite (Google's fastest stable)", () => {
    const r = resolveGoogle({ tier: "fast" });
    expect(r.model).toBe("google/gemini-2.5-flash-lite");
    expect(r.fallbackUsed).toBe(false);
  });

  it("maps tier=balanced to gemini-3.8-flash (stable; gemini-2.5-pro is deprecated and routed there by Google, 2026-12-18)", () => {
    const r = resolveGoogle({ tier: "balanced" });
    expect(r.model).toBe("google/gemini-3.8-flash");
  });

  it("maps tier=reasoning to gemini-3.8-flash (no stable Pro exists; only gemini-3.1-pro-preview, which is never a default)", () => {
    const r = resolveGoogle({ tier: "reasoning" });
    expect(r.model).toBe("google/gemini-3.8-flash");
  });

  it("ignores taskType — cloud providers cover all tasks within a tier", () => {
    const a = resolveGoogle({ tier: "balanced", taskType: "coder" });
    const b = resolveGoogle({ tier: "balanced", taskType: "general" });
    expect(a.model).toBe(b.model);
  });

  it("capabilities: vision + long-context + tools are satisfied by all tiers", () => {
    const r = resolveGoogle({
      tier: "fast",
      capabilities: ["vision", "long-context", "tools"],
    });
    expect(r.model).toBeDefined();
  });

  it("includes human-readable reason", () => {
    const r = resolveGoogle({ tier: "reasoning" });
    expect(r.reason).toContain("reasoning");
  });
});
