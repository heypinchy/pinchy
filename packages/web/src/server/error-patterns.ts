import { RETIREMENT_PATTERNS } from "@/lib/model-retirement";

/**
 * Shared error-text classification patterns used by both the user-facing
 * hint generator (`error-hints.ts`) and the audit umbrella classifier
 * (`agent-error-classifier.ts`).
 *
 * Single source of truth: keeping these in one file prevents the two
 * consumers from drifting — if a future provider's error wording forces
 * a pattern tweak, both the UI hint and the audit class update together.
 *
 * Order-of-evaluation matters at each call site (transient must be checked
 * before provider_config so `"rate limit exceeded"` doesn't classify as
 * a config issue). Both consumers implement the same precedence — see
 * their respective files for the reasoning.
 */

/**
 * Matches retryable, time-limited failures. Users should "try again in a
 * moment"; admins shouldn't reach for the provider config.
 *
 * `529` covers Anthropic's canonical "overloaded, retry" status code.
 */
export const TRANSIENT_PATTERN =
  /rate[_ -]?limit|too many requests|time[_ ]?d?[_ ]?out|overloaded|529/i;

/**
 * Matches errors caused by missing/invalid provider configuration:
 * absent or invalid API key, depleted credit, exhausted quota.
 *
 * Deliberately does NOT include the bare word `exceeded` — that would
 * misclassify `"context window exceeded"` (a model-capability issue) as
 * a configuration issue and tell admins to "check your API configuration"
 * which is the wrong fix. `"quota exceeded"` still matches via `quota`,
 * and `"rate limit exceeded"` is caught earlier by TRANSIENT_PATTERN.
 */
export const PROVIDER_CONFIG_PATTERN =
  /credit|balance|api[_ ]?key|invalid.*key|authenticat|unauthorized|quota/i;

/**
 * Matches an "HTTP <5xx>" prefix as emitted by the OpenClaw error envelope
 * for upstream model failures. Capture group exposes the status code for
 * consumers (model-error-classifier) that need to record it; consumers
 * that only need a yes/no signal (agent-error-classifier) ignore it.
 *
 * Requires the literal "HTTP " prefix on purpose — matching bare 3-digit
 * numbers would false-positive on file sizes, port numbers, sums in error
 * envelopes. If real production traffic produces unprefixed "5xx Internal
 * Server Error" payloads they'll show up in the `unknown` audit class
 * before we widen this anchor.
 */
export const HTTP_5XX_PATTERN = /HTTP\s+(5\d\d)\b/i;

/**
 * OpenClaw's generic failover catch-all. When a provider rejects a run for a
 * reason OpenClaw collapses (verified on staging: depleted credit surfaces as
 * this string, not "credit balance too low"), the error chunk carries exactly
 * this wording and nothing else — the distinguishing cause stays in OpenClaw's
 * internal failover decision and never reaches Pinchy (issue #584). Because the
 * real cause is unknowable from this text, it must NOT widen
 * `PROVIDER_CONFIG_PATTERN` (that would assert an unproven cause in the
 * append-only audit trail). It gets its own honest audit class
 * (`provider_rejected_generic`) and the banner rewrites it to an account-issue
 * message so the bare wording — which reads like a malformed-request bug —
 * never reaches the user (issue #584).
 */
export const PROVIDER_REJECTED_GENERIC_PATTERN =
  /provider rejected the request schema or tool payload/i;

/**
 * The model provider declined to answer: Anthropic's `stop_reason: "refusal"`
 * (its safety classifiers, e.g. category "bio", also fire on harmless
 * food-microbiology questions). OpenClaw 2026.9.2+ (verified on 2026.12.1) marks the assistant turn with
 * a `provider_refusal` diagnostic, treats it as a terminal outcome (no retry, no
 * failover to a fallback model) and renders exactly
 * "The provider refused this request (category: bio). Revise the request and
 * try again." (`formatProviderRefusalText`). The second alternative is the raw
 * stop reason, for any path that lets it through uncollapsed. 2026.12.1 also
 * renders OpenAI's category `misalignment` as "Chat stopped as a precaution.
 * Review the findings in chat before continuing." or, legacy, "The provider
 * stopped this request as a safety precaution (misalignment)." — Pinchy shows
 * no "findings", so those need our message too. `^anthropic refusal` is
 * OpenClaw's raw error message, in case it arrives via `meta.error.message`. It is anchored on purpose: a
 * prefixed variant ("Error: Anthropic refusal …") is an accepted false negative,
 * cheaper than matching the phrase inside unrelated error text.
 * Older OpenClaw
 * collapsed a refusal into the bare "LLM request failed.", which carries no
 * token and stays `unknown`.
 */
export const PROVIDER_REFUSAL_PATTERN =
  /provider refused this request|unhandled stop reason: refusal|chat stopped as a precaution|stopped this request as a safety precaution|^anthropic refusal\b/i;

/**
 * The refusals that are OpenAI's deliberate misalignment stop: OpenClaw
 * 2026.12.1's "Chat stopped as a precaution. Review the findings in chat before
 * continuing.", its legacy "The provider stopped this request as a safety
 * precaution (misalignment).", and a plain refusal text naming
 * `category: misalignment`. A subset of PROVIDER_REFUSAL_PATTERN, which keeps
 * matching them so users get the refusal message and hints. The refusal
 * fallback excludes them: the stop is the provider's safeguard, and a second
 * model would route around it.
 */
export const PROVIDER_MISALIGNMENT_PATTERN =
  /chat stopped as a precaution|stopped this request as a safety precaution|\(category:\s*misalignment\s*\)/i;

/**
 * The note OpenClaw appends to a terminal error when the run may already have
 * done something it cannot undo: "Note: some tool actions may have already been
 * executed — please verify before retrying." (`POSSIBLE_TOOL_SIDE_EFFECTS_NOTE`,
 * 2026.12.1). OpenClaw sets it when a tool ran that is not declared
 * `replaySafe` (plugin manifest `toolMetadata`) or that mutates. The refusal
 * fallback reads it as "do not send this turn again".
 */
export const POSSIBLE_TOOL_SIDE_EFFECTS_PATTERN =
  /some tool actions may have already been executed/i;

/** The category OpenClaw names in a refusal, e.g. `(category: bio)`. */
export function providerRefusalCategory(text: string): string | null {
  const match = /\(category:\s*([^)]+?)\s*\)/i.exec(text);
  return match ? match[1] : null;
}

/**
 * OpenClaw's upstream schema/format rejection (verified on staging: Gemini 3
 * missing `thought_signature` on tool-call replay, issue #338 — fixed in
 * OpenClaw 2026.7.1; the dedicated user-facing UX classifier that issue
 * tracked was removed once the fix was verified). This payload carries the
 * SAME generic envelope text as PROVIDER_REJECTED_GENERIC_PATTERN plus a
 * thought_signature token, but is a genuine schema rejection distinct from
 * the still-open #584 catch-all. Shared here so the audit classifier
 * (`agent-error-classifier.ts`) and the banner rewriter (`error-hints.ts`)
 * agree on what counts as a schema rejection: the generic envelope is
 * classified/rewritten as an account issue ONLY when it is NOT carrying a
 * thought_signature (issue #584).
 *
 * Two patterns, mirroring the narrower anchoring in `model-error-classifier.ts`:
 * the snake_case form carries a `_` separator and is matched case-insensitively;
 * the camelCase form requires the capital `S` (NO `i` flag) so a bare-word
 * `thoughtsignature` in unrelated text can't hijack the schema_rejection branch.
 */
export const THOUGHT_SIGNATURE_SNAKE_PATTERN = /thought_signature/i;
export const THOUGHT_SIGNATURE_CAMEL_PATTERN = /thoughtSignature/;

/** True if the text carries either thought_signature variant (a schema rejection). */
export function isThoughtSignatureRejection(errorText: string): boolean {
  return (
    THOUGHT_SIGNATURE_SNAKE_PATTERN.test(errorText) ||
    THOUGHT_SIGNATURE_CAMEL_PATTERN.test(errorText)
  );
}

/**
 * Matches a context-window overflow: the conversation/prompt no longer fits the
 * model's context window. A model-capability/length issue, NOT a provider-config
 * one (see PROVIDER_CONFIG_PATTERN's note on deliberately excluding bare
 * `exceeded`). OpenClaw surfaces this with advice to use its `/reset` or `/new`
 * slash commands — which Pinchy's web composer doesn't support — so
 * `error-hints.ts` replaces that advice with a hint pointing at the Compact
 * action instead (#611).
 */
export const CONTEXT_OVERFLOW_PATTERN =
  /context (overflow|window|length)|prompt (is )?too large|larger[- ]context|maximum context|too many (input )?tokens/i;

/**
 * Whether `text` indicates the dispatched model is no longer available
 * upstream (retired/unknown/not-found) — reuses `model-retirement.ts`'s
 * `RETIREMENT_PATTERNS`, the self-heal path's own classifier, so "what counts
 * as a retirement" has one source of truth instead of two independent copies
 * that could drift. The bare `410` entry is deliberately broad (see that
 * file's reasoning) but doesn't collide with the patterns above: transient is
 * `529`/rate-limit/timeout wording, provider-config is credit/key/quota,
 * overflow is context/tokens wording — none of them mention 410.
 *
 * Known limitation (#611 follow-up): OpenClaw's gateway RPC only forwards a
 * collapsed generic string for a chat-dispatch failure (verified against a
 * real staging incident, 2026-07-01 — the stored providerError was the bare
 * `"LLM request failed."`, with no retirement token at all). This matches
 * PROVIDER_REJECTED_GENERIC_PATTERN's note: the distinguishing detail lives in
 * OpenClaw's own container log and never reaches Pinchy over the wire. This
 * function can only fire when a token happens to survive in the text Pinchy
 * actually receives.
 */
export function matchesRetirement(text: string): boolean {
  return RETIREMENT_PATTERNS.some((re) => re.test(text));
}
