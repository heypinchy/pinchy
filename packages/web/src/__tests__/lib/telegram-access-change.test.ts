import { describe, it, expect, vi, beforeEach } from "vitest";

const calls: string[] = [];
const { regenerate, recalculate } = vi.hoisted(() => ({
  regenerate: vi.fn(),
  recalculate: vi.fn(),
}));
vi.mock("@/lib/openclaw-config", () => ({ regenerateOpenClawConfig: regenerate }));
vi.mock("@/lib/telegram-allow-store", () => ({ recalculateTelegramAllowStores: recalculate }));

import { applyTelegramAccessChange } from "@/lib/telegram-access-change";

describe("applyTelegramAccessChange", () => {
  beforeEach(() => {
    calls.length = 0;
    regenerate.mockReset().mockImplementation(async () => void calls.push("regenerate"));
    recalculate.mockReset().mockImplementation(async () => void calls.push("recalculate"));
  });

  it("rebuilds the bindings before it lets anyone in", async () => {
    await applyTelegramAccessChange();
    expect(calls).toEqual(["regenerate", "recalculate"]);
  });

  it("rewrites the allow lists when the config fails, then reports that failure", async () => {
    regenerate.mockRejectedValueOnce(new Error("config"));
    await expect(applyTelegramAccessChange()).rejects.toThrow("config");
    expect(calls).toEqual(["recalculate"]);
  });

  it("reports a failed rewrite of the allow lists", async () => {
    recalculate.mockRejectedValueOnce(new Error("lists"));
    await expect(applyTelegramAccessChange()).rejects.toThrow("lists");
  });

  it("throws the config's error and logs the lists' when both fail", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const listsError = new Error("lists");
    regenerate.mockRejectedValueOnce(new Error("config"));
    recalculate.mockRejectedValueOnce(listsError);

    await expect(applyTelegramAccessChange()).rejects.toThrow("config");
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("allow lists"), listsError);
  });
});
