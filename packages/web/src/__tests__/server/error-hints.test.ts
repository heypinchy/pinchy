import { describe, it, expect } from "vitest";
import {
  getErrorHint,
  presentProviderError,
  cannedProviderMessage,
  PROVIDER_SETTINGS_HINT,
  PROVIDER_REJECTED_GENERIC_MESSAGE,
  PROVIDER_REFUSAL_MESSAGE,
  PROVIDER_REFUSAL_HINT_ADMIN,
  PROVIDER_REFUSAL_HINT_MEMBER,
  PROVIDER_REFUSAL_HINT_OWNER,
  CONTEXT_OVERFLOW_HINT,
  CONTEXT_OVERFLOW_MESSAGE,
  MODEL_RETIRED_MESSAGE,
  MODEL_RETIRED_HINT_ADMIN,
  MODEL_RETIRED_HINT_MEMBER,
} from "@/server/error-hints";

describe("getErrorHint", () => {
  describe("provider/config errors → role-based hint", () => {
    const providerKeywords = [
      "Your credit balance is too low to access the Anthropic API",
      "Invalid API key provided",
      "authentication failed",
      "Unauthorized: invalid x-api-key",
      "You exceeded your current quota",
      "insufficient_quota",
    ];

    it.each(providerKeywords)("should return admin hint for provider error: %s", (errorText) => {
      const hint = getErrorHint(errorText, "admin");
      expect(hint).toBe(PROVIDER_SETTINGS_HINT);
    });

    it.each(providerKeywords)("should return member hint for provider error: %s", (errorText) => {
      const hint = getErrorHint(errorText, "member");
      expect(hint).toBe("Please contact your administrator.");
    });
  });

  describe("transient errors → try again hint", () => {
    const transientKeywords = [
      "Rate limit exceeded",
      "Too many requests",
      "Request timeout",
      "Request timed out",
      "The model did not produce a response. It may have timed out.",
      "The server is overloaded",
      "529 overloaded",
    ];

    it.each(transientKeywords)(
      "should return try-again hint for transient error: %s",
      (errorText) => {
        expect(getErrorHint(errorText, "admin")).toBe("Try again in a moment.");
        expect(getErrorHint(errorText, "member")).toBe("Try again in a moment.");
      }
    );
  });

  describe("generic OpenClaw provider-rejection envelope → role-based hint (#584)", () => {
    // Ground truth from staging audit (2026-06-24): when a provider rejects a
    // run for an account-side reason (e.g. depleted credit), OpenClaw collapses
    // the cause into this exact generic catch-all and emits it as the error
    // chunk text. The distinguishing reason never reaches Pinchy, so we can't
    // honestly classify it (audit class stays `unknown`) — but we CAN stop
    // showing it bare and point an admin at their provider configuration.
    const genericEnvelope =
      "LLM request failed: provider rejected the request schema or tool payload.";

    it("should return admin hint for the generic provider-rejection envelope", () => {
      expect(getErrorHint(genericEnvelope, "admin")).toBe(PROVIDER_SETTINGS_HINT);
    });

    it("should return member hint for the generic provider-rejection envelope", () => {
      expect(getErrorHint(genericEnvelope, "member")).toBe("Please contact your administrator.");
    });

    it("should match case-insensitively", () => {
      expect(getErrorHint("PROVIDER REJECTED THE REQUEST SCHEMA OR TOOL PAYLOAD", "admin")).toBe(
        PROVIDER_SETTINGS_HINT
      );
    });
  });

  describe("unrecognized errors → null", () => {
    it("should return null for unrecognized errors", () => {
      expect(getErrorHint("Something completely unexpected", "admin")).toBeNull();
      expect(getErrorHint("ECONNREFUSED 127.0.0.1", "member")).toBeNull();
    });
  });

  describe("case insensitivity", () => {
    it("should match keywords case-insensitively", () => {
      expect(getErrorHint("RATE LIMIT EXCEEDED", "admin")).toBe("Try again in a moment.");
      expect(getErrorHint("invalid api key", "admin")).toBe(PROVIDER_SETTINGS_HINT);
    });
  });

  describe("ambiguous keywords — ordering matters", () => {
    it("should classify 'Rate limit exceeded' as transient, not provider (exceeded appears in both)", () => {
      // "exceeded" matches the provider pattern, but "rate limit" is more
      // specific. Transient patterns are checked first to prevent misclassification.
      expect(getErrorHint("Rate limit exceeded", "admin")).toBe("Try again in a moment.");
    });

    it("should classify 'You exceeded your current quota' as provider", () => {
      // "quota" matches the provider pattern. Bare `exceeded` is deliberately
      // NOT in the pattern so e.g. "context window exceeded" doesn't get
      // misrouted to the provider-config admin hint.
      expect(getErrorHint("You exceeded your current quota", "admin")).toBe(PROVIDER_SETTINGS_HINT);
    });

    it("should NOT misroute 'context window exceeded' to the provider-config hint", () => {
      // Context-window overflow is a model-capability/length issue, not a
      // provider-config one — keeping bare `exceeded` out of
      // PROVIDER_CONFIG_PATTERN is what stops the misleading "check your API
      // configuration" hint. It now gets its own actionable hint (#611) instead
      // of falling through to null.
      expect(getErrorHint("context window exceeded for this prompt", "admin")).toBe(
        CONTEXT_OVERFLOW_HINT
      );
      expect(getErrorHint("context window exceeded for this prompt", "member")).toBe(
        CONTEXT_OVERFLOW_HINT
      );
    });
  });

  describe("context-overflow → compact/new-chat hint, not OpenClaw's /reset advice (#611)", () => {
    const overflowTexts = [
      "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.",
      "context window exceeded for this prompt",
      "The prompt is too large for the model's context length.",
      "Please use a larger-context model.",
    ];

    it.each(overflowTexts)("returns the compact hint (role-independent): %s", (text) => {
      expect(getErrorHint(text, "admin")).toBe(CONTEXT_OVERFLOW_HINT);
      expect(getErrorHint(text, "member")).toBe(CONTEXT_OVERFLOW_HINT);
    });

    it("presentProviderError replaces OpenClaw's /reset advice with a clean message", () => {
      const raw =
        "Context overflow: prompt too large for the model. Try /reset (or /new) to start a fresh session, or use a larger-context model.";
      const shown = presentProviderError(raw);
      expect(shown).toBe(CONTEXT_OVERFLOW_MESSAGE);
      expect(shown).not.toMatch(/\/reset|\/new/);
    });

    it("presentProviderError leaves non-overflow errors unchanged", () => {
      expect(presentProviderError("Invalid API key provided")).toBe("Invalid API key provided");
      expect(presentProviderError("Rate limit exceeded")).toBe("Rate limit exceeded");
    });
  });

  describe("retired model → names the model, admin/member hint, no unproven cause elsewhere", () => {
    // Real staging incident (2026-07-01): an agent pinned to
    // ollama-cloud/qwen3-vl:235b-instruct (retired by Ollama Cloud on 2026-06-16)
    // failed every turn. OpenClaw's OWN container log split the detail cleanly
    // (`error=LLM request failed. rawError=410 {"error":"...was retired..."}`),
    // but only the generic `error` half crosses the gateway RPC to Pinchy — the
    // `rawError` detail never reaches `chunk.text` (see error-patterns.ts's
    // PROVIDER_REJECTED_GENERIC_PATTERN note for the same upstream-collapsing
    // limitation, #584/openclaw#93741). A retirement text WITH a surviving
    // token (410/retired/unknown model/etc.) still gets the specific message
    // below when one happens to survive (e.g. a different error source, per
    // model-retirement.test.ts's PDF-model-resolution example, which DOES get
    // the full body via a direct HTTP call rather than the collapsed WS RPC).
    const retirementTexts = [
      '410 "qwen3-vl:235b-instruct was retired at 2026-06-16 00:00:00 -0700 PDT"',
      "Unknown model: ollama-cloud/gemini-2-preview-0514",
      "model_not_found",
      "the model was retired",
    ];

    it.each(retirementTexts)("presentProviderError names the model: %s", (text) => {
      const shown = presentProviderError(text, "ollama-cloud/qwen3-vl:235b-instruct");
      expect(shown).toBe(MODEL_RETIRED_MESSAGE("ollama-cloud/qwen3-vl:235b-instruct"));
      expect(shown).toContain("ollama-cloud/qwen3-vl:235b-instruct");
      expect(shown).not.toBe(text);
    });

    it("presentProviderError falls back to a generic (no-name) message when no model name is known", () => {
      expect(presentProviderError(retirementTexts[0]!)).toBe(MODEL_RETIRED_MESSAGE(undefined));
      expect(presentProviderError(retirementTexts[0]!)).not.toContain("qwen3-vl");
    });

    it.each(retirementTexts)("getErrorHint returns the admin/member hint: %s", (text) => {
      expect(getErrorHint(text, "admin")).toBe(MODEL_RETIRED_HINT_ADMIN);
      expect(getErrorHint(text, "member")).toBe(MODEL_RETIRED_HINT_MEMBER);
    });

    it("does not misroute a bare '410' into transient/provider-config/overflow", () => {
      // A bare 410 is deliberately broad (mirrors model-retirement.ts's own
      // RETIREMENT_PATTERNS reasoning) but must not collide with the other
      // specific patterns (529/rate-limit for transient, credit/key/quota for
      // provider-config, context/tokens for overflow) — none of them mention 410.
      expect(getErrorHint("410", "admin")).toBe(MODEL_RETIRED_HINT_ADMIN);
    });
  });

  describe("generic unclassified error → names the model without asserting a cause (#611 follow-up)", () => {
    // The ACTUAL staging incident's stored providerError was the bare OpenClaw
    // fallback string with ZERO retirement signal — ground truth, verified via
    // `select provider_error from chat_session_errors` on staging (2026-07-01):
    // `"LLM request failed."`. matchesRetirement (and every other pattern) can't
    // fire on this — there is nothing to pattern-match. This is the actual fix
    // for the reported bug: Pinchy already knows WHICH model it dispatched to
    // regardless of why the dispatch failed, so naming it turns a fully opaque
    // message into something actionable without asserting an unproven cause
    // (the honest constraint that already shapes PROVIDER_REJECTED_GENERIC_PATTERN).
    const bareFallback = "LLM request failed.";

    it("appends the model name to an otherwise-unclassified error", () => {
      expect(presentProviderError(bareFallback, "ollama-cloud/qwen3-vl:235b-instruct")).toBe(
        "LLM request failed. (model: ollama-cloud/qwen3-vl:235b-instruct)"
      );
    });

    it("leaves the text unchanged when no model name is known", () => {
      expect(presentProviderError(bareFallback)).toBe(bareFallback);
    });

    it("does not append a model name to a fully-replaced message (overflow/retirement)", () => {
      const overflow = presentProviderError(
        "context window exceeded for this prompt",
        "some-model"
      );
      expect(overflow).toBe(CONTEXT_OVERFLOW_MESSAGE);
      expect(overflow).not.toContain("some-model");
    });

    it("getErrorHint stays null for the unclassified bucket (unchanged pre-existing behavior)", () => {
      expect(getErrorHint(bareFallback, "admin")).toBeNull();
    });
  });

  describe("generic provider-rejection envelope → honest account-issue banner (#584)", () => {
    // OpenClaw collapses an account-side rejection (billing/key/quota) to this
    // exact string; the misleading "schema or tool payload" wording reads like
    // a malformed-request bug. getErrorHint already treats this string as a
    // provider-config pointer, so the banner must agree instead of showing the
    // raw contradiction. It's a full replacement (like overflow/retirement),
    // NOT the append-model fallback used for the neutral bare "LLM request
    // failed." string.
    const envelope = "LLM request failed: provider rejected the request schema or tool payload.";

    it("rewrites the bare envelope so the misleading wording never reaches the user", () => {
      const shown = presentProviderError(envelope);
      expect(shown).toBe(PROVIDER_REJECTED_GENERIC_MESSAGE);
      expect(shown).not.toMatch(/schema or tool payload/i);
      // Points at the provider-account cause family without asserting one.
      expect(shown).toMatch(/billing|quota|api key|provider/i);
    });

    it("keeps the banner role-neutral so it never contradicts the member hint", () => {
      // The banner text is role-independent (presentProviderError takes no
      // role), so it must NOT bake in the admin-only "go to Settings > AI
      // Provider" action — a member would then be told to visit a page they
      // can't reach, directly contradicting getErrorHint's member guidance
      // ("Please contact your administrator."). Same discipline as
      // MODEL_RETIRED_MESSAGE / CONTEXT_OVERFLOW_MESSAGE: banner describes,
      // hint carries the role-gated action.
      expect(PROVIDER_REJECTED_GENERIC_MESSAGE).not.toMatch(/settings/i);
      expect(getErrorHint(envelope, "admin")).toBe(PROVIDER_SETTINGS_HINT);
      expect(getErrorHint(envelope, "member")).toBe("Please contact your administrator.");
    });

    it("still rewrites (does not append-model) when the dispatched model is known", () => {
      // A full-replacement message doesn't get the trailing "(model: X)" — same
      // rule the overflow/retirement replacements follow.
      expect(presentProviderError(envelope, "ollama-cloud/kimi-k2.6")).toBe(
        PROVIDER_REJECTED_GENERIC_MESSAGE
      );
    });

    it("does NOT rewrite the thought_signature payload (schema_rejection stays distinct from #584)", () => {
      // The Gemini-3 schema-rejection text carries the generic envelope plus a
      // thought_signature marker, which distinguishes it from a plain #584
      // rejection; presentProviderError must not collapse it into the
      // account-issue message.
      const raw =
        "LLM request failed: provider rejected the request schema or tool payload. " +
        'rawError=400 "Function call is missing a thought_signature in functionCall parts."';
      const shown = presentProviderError(raw);
      expect(shown).not.toBe(PROVIDER_REJECTED_GENERIC_MESSAGE);
      expect(shown).toMatch(/thought_signature/);
    });
  });
});

describe("cannedProviderMessage", () => {
  // The security-relevant contract the thrown-error sink (client-router
  // surfaceRunFailure) relies on: a rewrite for errors it can present SAFELY,
  // and `null` for everything presentProviderError would echo verbatim. On
  // `null` the caller must fall back to a generic bubble rather than leak
  // untrusted thrown text (an internal Node/infra error) to the browser (#882).

  it("returns the canned rewrite for a retired model (names the model, no raw echo)", () => {
    const canned = cannedProviderMessage("HTTP 410: gpt-5-turbo was retired", "gpt-5-turbo");
    expect(canned).toBe(MODEL_RETIRED_MESSAGE("gpt-5-turbo"));
    expect(canned).not.toContain("410");
  });

  it("returns the canned rewrite for a context-window overflow", () => {
    expect(cannedProviderMessage("prompt is too large for context window")).toBe(
      CONTEXT_OVERFLOW_MESSAGE
    );
  });

  it("returns the canned rewrite for the #584 provider-rejection envelope", () => {
    expect(cannedProviderMessage("provider rejected the request schema or tool payload")).toBe(
      PROVIDER_REJECTED_GENERIC_MESSAGE
    );
  });

  it.each([
    [
      "a bare rate-limit (transient — echoed verbatim by presentProviderError)",
      "Rate limit exceeded",
    ],
    ["a provider-config error (echoed verbatim)", "Invalid API key provided"],
    [
      "an internal infra error that merely classifies as transient",
      "connect ETIMEDOUT 10.0.0.42:8443",
    ],
    [
      "an internal DB auth error that classifies as provider_config",
      'password authentication failed for user "pinchy"',
    ],
    ["a truly unclassified failure", "LLM request failed."],
  ])("returns null (no safe rewrite) for %s", (_label, text) => {
    expect(cannedProviderMessage(text)).toBeNull();
    // presentProviderError, by contrast, echoes these verbatim — which is only
    // safe because its callers pass provider-facing text by construction.
    expect(presentProviderError(text)).toBe(text);
  });
});

describe("provider refusal → honest 'the provider declined' message and a way forward", () => {
  const refusal =
    "The provider refused this request (category: bio). Revise the request and try again.";

  it("replaces the raw text with a message that says the provider declined, not that Pinchy failed", () => {
    expect(presentProviderError(refusal, "claude-sonnet-5-5")).toBe(PROVIDER_REFUSAL_MESSAGE);
    expect(cannedProviderMessage(refusal)).toBe(PROVIDER_REFUSAL_MESSAGE);
    expect(PROVIDER_REFUSAL_MESSAGE).toMatch(/declined/i);
    expect(PROVIDER_REFUSAL_MESSAGE).not.toMatch(/LLM request failed/i);
  });

  it.each([
    "Chat stopped as a precaution. Review the findings in chat before continuing.",
    "The provider stopped this request as a safety precaution (misalignment).",
    "Anthropic refusal (category: bio)",
  ])("shows our message, not OpenClaw's, for %s", (text) => {
    // Pinchy shows no "findings" in chat, so OpenClaw's wording would point at
    // something the user cannot see.
    expect(presentProviderError(text, "gpt-5")).toBe(PROVIDER_REFUSAL_MESSAGE);
    expect(getErrorHint(text, "member")).toBe(PROVIDER_REFUSAL_HINT_MEMBER);
  });

  it("tells a member to rephrase or ask an administrator for another model", () => {
    expect(getErrorHint(refusal, "member")).toBe(PROVIDER_REFUSAL_HINT_MEMBER);
    expect(PROVIDER_REFUSAL_HINT_MEMBER).toMatch(/rephras/i);
    expect(PROVIDER_REFUSAL_HINT_MEMBER).toMatch(/administrator/i);
  });

  it("tells an admin to rephrase, pick a different model, or set a refusal fallback", () => {
    expect(getErrorHint(refusal, "admin")).toBe(PROVIDER_REFUSAL_HINT_ADMIN);
    expect(PROVIDER_REFUSAL_HINT_ADMIN).toMatch(/different model/i);
    // Where the org-wide refusal fallback lives (refusal-fallback-settings.tsx).
    expect(PROVIDER_REFUSAL_HINT_ADMIN).toMatch(/Settings > AI Provider/);
  });

  it("promises a member nothing automatic: only an admin can configure a fallback", () => {
    expect(PROVIDER_REFUSAL_HINT_MEMBER).not.toMatch(/fallback|automatic/i);
  });
});

describe("hints for someone who can change the agent's model without being an admin", () => {
  const refusal =
    "The provider refused this request (category: bio). Revise the request and try again.";
  const retired = '410 "qwen3-vl:235b-instruct was retired at 2026-06-16 00:00:00 -0700 PDT"';

  it("points the owner of a personal agent at the agent settings for a refusal", () => {
    expect(getErrorHint(refusal, "member", true)).toBe(PROVIDER_REFUSAL_HINT_OWNER);
    expect(PROVIDER_REFUSAL_HINT_OWNER).toMatch(/different model/i);
  });

  it("does not send the owner to the refusal fallback, which only an admin can set", () => {
    // Settings > AI Provider is admin-only; an owner sent there finds nothing.
    expect(PROVIDER_REFUSAL_HINT_OWNER).not.toMatch(/AI Provider|fallback|automatic/i);
  });

  it("still gives an admin the fallback lever on someone else's agent", () => {
    expect(getErrorHint(refusal, "admin", true)).toBe(PROVIDER_REFUSAL_HINT_ADMIN);
  });

  it("points the owner of a personal agent at the agent settings for a retired model", () => {
    expect(getErrorHint(retired, "member", true)).toBe(MODEL_RETIRED_HINT_ADMIN);
  });

  it("still tells a member without write access to ask an administrator", () => {
    expect(getErrorHint(refusal, "member", false)).toBe(PROVIDER_REFUSAL_HINT_MEMBER);
    expect(getErrorHint(retired, "member", false)).toBe(MODEL_RETIRED_HINT_MEMBER);
  });

  it("keeps provider-account hints admin-only even when the agent is editable", () => {
    expect(getErrorHint("API key invalid", "member", true)).not.toBe(PROVIDER_SETTINGS_HINT);
  });

  it("defaults to the role when nobody says whether the agent is editable", () => {
    expect(getErrorHint(refusal, "admin")).toBe(PROVIDER_REFUSAL_HINT_ADMIN);
    expect(getErrorHint(refusal, "member")).toBe(PROVIDER_REFUSAL_HINT_MEMBER);
  });
});
