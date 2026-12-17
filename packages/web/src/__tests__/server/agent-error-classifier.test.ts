import { describe, it, expect } from "vitest";
import {
  classifyAgentError,
  classifySynthesisedError,
  classifyTransientReason,
  shouldPersistDurableError,
  type AgentErrorClass,
} from "@/server/agent-error-classifier";

const RATE_LIMIT_RECOVERY_STOPPED =
  "Rate-limit recovery stopped after 3 automatic retries without a completed model response. Check completed work before trying again.";

describe("classifyTransientReason", () => {
  it("names a rate limit as rate_limit", () => {
    expect(classifyTransientReason("⚠️ API rate limit reached")).toBe("rate_limit");
    expect(classifyTransientReason("Too many requests")).toBe("rate_limit");
  });

  it("names OpenClaw's exhausted rate-limit recovery as rate_limit", () => {
    expect(classifyTransientReason(RATE_LIMIT_RECOVERY_STOPPED)).toBe("rate_limit");
  });

  it("names overloaded / HTTP 529 as overloaded", () => {
    expect(classifyTransientReason("The model is overloaded")).toBe("overloaded");
    expect(classifyTransientReason("HTTP 529 from upstream")).toBe("overloaded");
  });

  it("names a timeout as timeout", () => {
    expect(classifyTransientReason("the request timed out")).toBe("timeout");
  });

  it("falls back to unavailable rather than guessing 'rate limit' for unknown transient text", () => {
    expect(classifyTransientReason("temporary upstream blip")).toBe("unavailable");
  });
});

describe("classifyAgentError", () => {
  it("classifies the production FailoverError with incomplete terminal response (issue #355)", () => {
    // Verbatim payload from the first tracking entry in heypinchy/pinchy#355.
    // OpenClaw raises this when an upstream stream closes cleanly at TCP level
    // but without a finish_reason / message_stop / SSE [DONE] terminal token,
    // i.e. truncated response. Failover machinery is exhausted so the user sees
    // the error directly instead of being routed to a fallback model.
    const result = classifyAgentError(
      "FailoverError: ollama-cloud/gemini-3-flash-preview ended with an incomplete terminal response"
    );
    expect(result).toBe("failover_incomplete_stream");
  });

  it("classifies the production Gemini-3 thought_signature schema rejection (issue #338 / #355)", () => {
    // Verbatim production payload — the Penny tracking entry from #355.
    // Classified from the raw error text alone (no model context needed),
    // so the audit umbrella sees the same outcome regardless of model context.
    const result = classifyAgentError(
      "LLM request failed: provider rejected the request schema or tool payload. " +
        'rawError=400 "Function call is missing a thought_signature in functionCall parts. ' +
        '(ref: 3d5cf450-a3f6-4566-a1db-a7c5c0515cc0)"'
    );
    expect(result).toBe("schema_rejection");
  });

  it("classifies the camelCase thoughtSignature variant as schema_rejection", () => {
    // The OpenAI-compat replay path used by ollama-cloud emits camelCase;
    // the native Google path emits snake_case. Both reach Pinchy.
    const result = classifyAgentError(
      "Function call is missing a thoughtSignature in functionCall parts."
    );
    expect(result).toBe("schema_rejection");
  });

  it.each([500, 502, 503, 504])("classifies HTTP %i as model_unavailable", (status) => {
    expect(classifyAgentError(`HTTP ${status}: upstream error`)).toBe("model_unavailable");
  });

  it.each([
    ["rate limit exceeded for provider"],
    ["Too Many Requests"],
    ["request timed out"],
    ["Server overloaded, please retry"],
    ["HTTP 529: Anthropic overloaded"],
    // Verbatim from OpenClaw 2026.12: once its own retries are used up, the
    // hyphenated "Rate-limit" is all that is left of the provider's 429.
    [RATE_LIMIT_RECOVERY_STOPPED],
  ])("classifies %s as transient", (text) => {
    expect(classifyAgentError(text)).toBe("transient");
  });

  it.each([
    ["api key invalid"],
    ["credit balance too low"],
    ["unauthorized: missing API key"],
    ["quota exceeded for this model"],
  ])("classifies %s as provider_config", (text) => {
    expect(classifyAgentError(text)).toBe("provider_config");
  });

  it("returns unknown for unrecognised strings", () => {
    expect(classifyAgentError("some weird unprecedented thing happened")).toBe("unknown");
    expect(classifyAgentError("")).toBe("unknown");
  });

  it.each([
    ["HTTP 410: qwen3-vl:235b-instruct was retired"],
    ["The model was retired by the provider"],
    ["Unknown model: gpt-5-turbo"],
    ["model_not_found"],
    ["This model is no longer available"],
    ["410"],
  ])("classifies a retired/unavailable model as model_retired (#882): %s", (text) => {
    // A provider that retires a model without notice makes every dispatch fail
    // with an availability signal (HTTP 410 / "retired" / "unknown model").
    // This is permanent AND actionable (an admin must pick a different model),
    // so it earns its own class — distinct from `unknown` (unrecognised) and
    // from `model_unavailable` (the transient HTTP-5xx "usually brief" case).
    expect(classifyAgentError(text)).toBe("model_retired");
  });

  it("classifies model_retired before provider_config when both signals are present", () => {
    // Retirement is the more specific, more actionable signal: if a model is
    // unknown/retired, changing the model is the fix — telling the admin to
    // check their API key would be the wrong guidance. Locks the precedence.
    expect(classifyAgentError("Unknown model — also your api key looks invalid")).toBe(
      "model_retired"
    );
  });

  it("still classifies the token-less collapsed 'LLM request failed.' as unknown (#611)", () => {
    // The real staging incident's stored providerError was the bare
    // "LLM request failed." with NO retirement token surviving over the wire
    // (an upstream OpenClaw limitation). Without a token, `matchesRetirement`
    // can't fire, so it stays `unknown` — inline-only, no durable banner.
    expect(classifyAgentError("LLM request failed.")).toBe("unknown");
  });

  it("classifies transient before provider_config when text mentions 'exceeded'", () => {
    // Defensive: `rate limit exceeded` contains "exceeded" which would also
    // match the provider-config family. Mirrors the same precedence rule
    // already present in error-hints.ts. Otherwise users hitting their model
    // rate limit would be told to check their API configuration.
    expect(classifyAgentError("Rate limit exceeded — try again in 30s")).toBe("transient");
  });

  it("does not match bare-word 'thoughtsignature' without separator (defensive)", () => {
    // Keep the regex narrow enough that an unrelated future provider error
    // mentioning the wrong English word cannot hijack the schema_rejection
    // branch.
    expect(classifyAgentError("thoughtsignature mismatch detected by linter")).toBe("unknown");
  });

  it("does not classify 'context window exceeded' as provider_config", () => {
    // `exceeded` alone is too broad — "context window exceeded" is a
    // model-capability issue (input too large for the model), not a
    // configuration issue. Misclassifying it would route the admin hint to
    // "check your API configuration" which is the wrong fix. The user
    // should swap to a larger-context model, not touch their API key.
    //
    // The remaining `*_exceeded` cases we DO want to catch are covered by
    // their specific keywords: `quota exceeded` matches via `quota`,
    // `rate limit exceeded` matches via `rate limit` in TRANSIENT_PATTERN.
    expect(classifyAgentError("context window exceeded for this prompt")).toBe("unknown");
  });

  it("still classifies 'quota exceeded' as provider_config via the 'quota' keyword", () => {
    // Regression guard: dropping bare `exceeded` from the regex must not
    // regress the quota-exhaustion path, which is the canonical
    // provider-config failure shape.
    expect(classifyAgentError("You exceeded your current quota for the month")).toBe(
      "provider_config"
    );
  });

  it("classifies OpenClaw's generic provider-rejection envelope as provider_rejected_generic (#584)", () => {
    // When a provider rejects a run for an account-side reason OpenClaw
    // collapses (e.g. depleted credit), the error chunk carries exactly this
    // wording and nothing cause-specific. The real cause is unknowable from
    // this text, so it gets its own honest audit class — NOT `unknown` (which
    // buckets it with truly unrecognised strings) and NOT `provider_config`
    // (which would assert an unproven cause in the append-only audit trail).
    const text = "LLM request failed: provider rejected the request schema or tool payload.";
    expect(classifyAgentError(text)).toBe("provider_rejected_generic");
  });

  it("classifies the thought_signature payload as schema_rejection, not provider_rejected_generic (#584)", () => {
    // The Gemini-3 schema-rejection payload carries the generic envelope text
    // AND a thought_signature — the specific schema signal must win (it's
    // checked before the generic envelope) so the audit class stays
    // schema_rejection.
    const text =
      "LLM request failed: provider rejected the request schema or tool payload. " +
      'rawError=400 "Function call is missing a thought_signature in functionCall parts."';
    expect(classifyAgentError(text)).toBe("schema_rejection");
  });

  it("classifies cause-specific credit/balance wording as provider_config, not provider_rejected_generic (#584)", () => {
    // If the cause-specific wording DOES reach the chunk (credit/balance), it
    // must classify as provider_config — provider_rejected_generic is only for
    // the cause-unknowable envelope, and is checked AFTER provider_config so a
    // chunk carrying both still classifies by the concrete cause.
    expect(classifyAgentError("Your credit balance is too low")).toBe("provider_config");
  });
});

describe("classifyAgentError — provider refusal", () => {
  // OpenClaw 2026.9.2+ (verified on 2026.12.1; formatProviderRefusalText) turns
  // a `provider_refusal` diagnostic into exactly this text and ends the run
  // without retry or failover. The category is a safe slug from the provider.
  const refusal =
    "The provider refused this request (category: bio). Revise the request and try again.";

  it("classifies OpenClaw's provider-refusal text as provider_refusal", () => {
    expect(classifyAgentError(refusal)).toBe("provider_refusal");
  });

  it("classifies a refusal without a category", () => {
    expect(
      classifyAgentError("The provider refused this request. Revise the request and try again.")
    ).toBe("provider_refusal");
  });

  it("classifies the raw stop reason when it survives over the wire", () => {
    expect(classifyAgentError("Unhandled stop reason: refusal")).toBe("provider_refusal");
  });

  it("classifies OpenAI's precaution notice, which names no 'refusal'", () => {
    expect(
      classifyAgentError(
        "Chat stopped as a precaution. Review the findings in chat before continuing."
      )
    ).toBe("provider_refusal");
  });

  it("classifies OpenAI's legacy misalignment notice", () => {
    expect(
      classifyAgentError("The provider stopped this request as a safety precaution (misalignment).")
    ).toBe("provider_refusal");
  });

  it("classifies OpenClaw's raw 'Anthropic refusal' error message", () => {
    expect(classifyAgentError("Anthropic refusal (category: bio)")).toBe("provider_refusal");
  });

  it("classifies a refusal before the retirement check, even with a 410 in the text", () => {
    expect(
      classifyAgentError(
        "410 The provider refused this request (category: bio). Revise the request and try again."
      )
    ).toBe("provider_refusal");
  });

  it("leaves ordinary error text that merely says 'stopped' as unknown", () => {
    expect(classifyAgentError("Request stopped as requested")).toBe("unknown");
  });

  it("does not swallow the collapsed 'LLM request failed.' into provider_refusal", () => {
    expect(classifyAgentError("LLM request failed.")).toBe("unknown");
  });
});

describe("shouldPersistDurableError", () => {
  // The durable "paused" banner (chat_session_errors) re-surfaces an error a
  // user might have MISSED after a reload/reconnect. Two families qualify (#882):
  //   - retryable/intermittent failures whose live bubble died on reload, and
  //   - permanent AND ACTIONABLE failures (a retired model, a bad provider
  //     config, an account-side provider rejection) — the exact case agent-rules/ui.md's
  //     error-UI guidance prescribes a persistent, dismissible banner for. The
  //     banner is dismissible and auto-superseded on the next successful turn, so
  //     it can't linger past the fix.
  // Only a truly unrecognised `unknown` (no known action) stays inline-only, to
  // avoid banner noise for the long tail.

  const durableClasses: AgentErrorClass[] = [
    "transient",
    "silent_stream_timeout",
    "model_unavailable",
    "schema_rejection",
    "failover_incomplete_stream",
    "model_retired",
    "provider_config",
    "provider_rejected_generic",
    "provider_refusal",
  ];
  const nonDurableClasses: AgentErrorClass[] = ["unknown"];

  it.each(durableClasses)("persists a durable banner for class: %s", (cls) => {
    expect(shouldPersistDurableError(cls)).toBe(true);
  });

  it.each(nonDurableClasses)(
    "does NOT persist a durable banner for class: %s (shows inline only)",
    (cls) => {
      expect(shouldPersistDurableError(cls)).toBe(false);
    }
  );

  it("persists a retired model (model_retired) so the banner names the dead model (#882)", () => {
    // The reported staging bug: an agent pinned to a retired model 410s every
    // turn and the chat showed nothing, chat_session_errors had 0 rows. A
    // token-bearing retirement now classifies as model_retired and persists, so
    // the durable banner re-surfaces which model died and how to change it.
    expect(shouldPersistDurableError(classifyAgentError("HTTP 410: model was retired"))).toBe(true);
  });

  it("keeps the token-less collapsed 'LLM request failed.' OUT of the durable banner", () => {
    // Without a retirement token surviving over the wire the string stays
    // `unknown` — inline-only, no sticky banner for a cause we can't name.
    expect(shouldPersistDurableError(classifyAgentError("LLM request failed."))).toBe(false);
  });
});

describe("classifySynthesisedError", () => {
  // For error frames Pinchy synthesises itself (no upstream provider text to
  // pattern-match against), call sites pass the synthesised reason and get
  // back the corresponding stable audit label. The TypeScript signature is
  // an exhaustive `SynthesisedErrorReason` union so adding a new synthesised-
  // error site in the future is a compile error here, not a silent gap in
  // the audit umbrella.

  it("maps the silent-stream reason to the silent_stream_timeout audit class", () => {
    expect(classifySynthesisedError("silent_stream")).toBe("silent_stream_timeout");
  });

  it("returns a value typed as AgentErrorClass (compile-time contract)", () => {
    // Compile-time guard: the return value must be assignable to AgentErrorClass.
    // If someone changes the helper to return a wider string type, this stops
    // compiling, which prevents the audit detail from drifting away from the
    // declared union.
    const cls: import("@/server/agent-error-classifier").AgentErrorClass =
      classifySynthesisedError("silent_stream");
    expect(cls).toBe("silent_stream_timeout");
  });
});
