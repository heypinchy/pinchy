import { describe, it, expect, vi, beforeEach } from "vitest";

const getSetting = vi.fn();
vi.mock("@/lib/settings", () => ({ getSetting: (key: string) => getSetting(key) }));

import {
  REFUSAL_FALLBACK_CROSS_PROVIDER_SETTING,
  REFUSAL_FALLBACK_MODEL_SETTING,
  loadRefusalFallbackConfig,
  resolveRefusalFallback,
} from "@/lib/model-resolver/refusal-fallback";

const visionAll = () => true;
const visionNone = () => false;

describe("resolveRefusalFallback", () => {
  it("uses the configured model for a same-provider turn", () => {
    expect(
      resolveRefusalFallback({
        turnModel: "anthropic/claude-haiku-5-5",
        config: { model: "anthropic/claude-sonnet-5", allowCrossProvider: false },
        turnNeedsVision: false,
        modelSupportsVision: visionNone,
      })
    ).toEqual({ kind: "use", provider: "anthropic", model: "claude-sonnet-5" });
  });

  it("splits on the first slash only — model ids may contain one", () => {
    expect(
      resolveRefusalFallback({
        turnModel: "openrouter/anthropic/claude-haiku-5-5",
        config: { model: "openrouter/anthropic/claude-sonnet-5", allowCrossProvider: false },
        turnNeedsVision: false,
        modelSupportsVision: visionNone,
      })
    ).toEqual({ kind: "use", provider: "openrouter", model: "anthropic/claude-sonnet-5" });
  });

  it("skips when no fallback is configured", () => {
    expect(
      resolveRefusalFallback({
        turnModel: "anthropic/claude-haiku-5-5",
        config: { model: null, allowCrossProvider: false },
        turnNeedsVision: false,
        modelSupportsVision: visionAll,
      })
    ).toEqual({ kind: "skip", reason: "unset" });
  });

  it("skips when the turn already ran on the fallback model", () => {
    expect(
      resolveRefusalFallback({
        turnModel: "anthropic/claude-sonnet-5",
        config: { model: "anthropic/claude-sonnet-5", allowCrossProvider: false },
        turnNeedsVision: false,
        modelSupportsVision: visionAll,
      })
    ).toEqual({ kind: "skip", reason: "same_model" });
  });

  // Data residency: a turn on a provider the admin chose for where its data may
  // go must not leave for another provider unless the admin said so.
  it("never crosses providers unless the admin allowed it", () => {
    const params = {
      turnModel: "ollama-cloud/glm-5",
      turnNeedsVision: false,
      modelSupportsVision: visionAll,
    };
    expect(
      resolveRefusalFallback({
        ...params,
        config: { model: "anthropic/claude-sonnet-5", allowCrossProvider: false },
      })
    ).toEqual({ kind: "skip", reason: "cross_provider" });
    expect(
      resolveRefusalFallback({
        ...params,
        config: { model: "anthropic/claude-sonnet-5", allowCrossProvider: true },
      })
    ).toEqual({ kind: "use", provider: "anthropic", model: "claude-sonnet-5" });
  });

  it("skips an image turn when the fallback model cannot read images", () => {
    const params = {
      turnModel: "anthropic/claude-haiku-5-5",
      config: { model: "anthropic/claude-sonnet-5", allowCrossProvider: false },
      turnNeedsVision: true,
    };
    expect(resolveRefusalFallback({ ...params, modelSupportsVision: visionNone })).toEqual({
      kind: "skip",
      reason: "no_vision",
    });
    expect(resolveRefusalFallback({ ...params, modelSupportsVision: visionAll })).toEqual({
      kind: "use",
      provider: "anthropic",
      model: "claude-sonnet-5",
    });
  });

  it("skips a stored value that is not a provider/model ref", () => {
    expect(
      resolveRefusalFallback({
        turnModel: "anthropic/claude-haiku-5-5",
        config: { model: "claude-sonnet-5", allowCrossProvider: true },
        turnNeedsVision: false,
        modelSupportsVision: visionAll,
      })
    ).toEqual({ kind: "skip", reason: "unset" });
  });
});

describe("loadRefusalFallbackConfig", () => {
  beforeEach(() => getSetting.mockReset());

  it("reads both settings; cross-provider is off unless stored as true", async () => {
    getSetting.mockImplementation(async (key: string) =>
      key === REFUSAL_FALLBACK_MODEL_SETTING ? "anthropic/claude-sonnet-5" : null
    );
    expect(await loadRefusalFallbackConfig()).toEqual({
      model: "anthropic/claude-sonnet-5",
      allowCrossProvider: false,
    });

    getSetting.mockImplementation(async (key: string) =>
      key === REFUSAL_FALLBACK_CROSS_PROVIDER_SETTING ? "true" : null
    );
    expect(await loadRefusalFallbackConfig()).toEqual({ model: null, allowCrossProvider: true });
  });
});
