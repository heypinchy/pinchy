import type { ChatChunk, ChatOptions } from "openclaw-node";
import {
  POSSIBLE_TOOL_SIDE_EFFECTS_PATTERN,
  PROVIDER_REFUSAL_PATTERN,
  providerRefusalCategory,
} from "./error-patterns";

/**
 * Send a refused turn once more, to the fallback model an admin configured
 * (Settings → AI Provider → "When the provider refuses").
 *
 * Why Pinchy does this and not OpenClaw: a provider refusal (Anthropic's
 * `stop_reason: "refusal"`) is a terminal outcome in OpenClaw 2026.12.1, not a
 * failover reason, so `agents.defaults.model.fallbacks` is never consulted for
 * it. Anthropic's own server-side fallback covers only some models (not Haiku
 * 5.5). The upstream ask — refusal as a failover reason — is drafted in
 * plans/refusal-fallback.md; once OpenClaw has it, this wrapper goes.
 *
 * When it sends the turn again, all of these hold:
 *   - the error is a refusal (PROVIDER_REFUSAL_PATTERN);
 *   - a fallback applies to this turn (`deps.fallback`, resolved by the caller:
 *     configured, a different model, same provider unless the admin allowed
 *     otherwise — see model-resolver/refusal-fallback.ts);
 *   - no answer text has reached the user yet — a second answer under half of
 *     the first one is worse than the refusal;
 *   - OpenClaw did not append its "some tool actions may have already been
 *     executed" note. It sets that note when a tool ran that is not declared
 *     `replaySafe` in its plugin manifest, so tool calls are fine as long as
 *     they were reads (knowledge_search, pinchy_read, …) and a write is never
 *     repeated;
 *   - the turn was not stopped.
 *
 * At most once: a refusal from the fallback model reaches the caller like any
 * other error and takes the ordinary refusal path (error-hints.ts).
 *
 * What the caller sees: the refused attempt's chunks up to (not including) the
 * refusal, then the second attempt's chunks under its own runId — the shape the
 * dispatch-race retry already produces, which StreamPipe follows
 * (`switchRunId`).
 */
export interface RefusalFallbackDeps {
  chat: (message: string, options?: ChatOptions) => AsyncGenerator<ChatChunk>;
  /** The model to send a refused turn to, or null when none applies to this turn. */
  fallback: { provider: string; model: string } | null;
  /**
   * Awaited before the second dispatch, so the trail records the switch even
   * when the fallback attempt never comes back.
   */
  onFallback?: (info: { providerError: string; category: string | null }) => Promise<void> | void;
  /** Has the user stopped this turn? A stopped turn is never sent again. */
  shouldStop?: () => boolean;
}

export async function* chatWithRefusalFallback(
  message: string,
  options: ChatOptions | undefined,
  deps: RefusalFallbackDeps
): AsyncGenerator<ChatChunk> {
  let sawText = false;
  let refusal: string | null = null;

  for await (const chunk of deps.chat(message, options)) {
    if (
      chunk.type === "error" &&
      deps.fallback &&
      !sawText &&
      PROVIDER_REFUSAL_PATTERN.test(chunk.text) &&
      !POSSIBLE_TOOL_SIDE_EFFECTS_PATTERN.test(chunk.text) &&
      !deps.shouldStop?.()
    ) {
      // Leaving the loop also drops the refused attempt's trailing `done`.
      refusal = chunk.text;
      break;
    }
    if (chunk.type === "text" && chunk.text) sawText = true;
    yield chunk;
  }

  if (refusal === null || !deps.fallback) return;

  await deps.onFallback?.({ providerError: refusal, category: providerRefusalCategory(refusal) });

  // The first attempt already acknowledged the user's message.
  const { clientMessageId: _ack, ...rest } = (options ?? {}) as ChatOptions & {
    clientMessageId?: string;
  };
  yield* deps.chat(message, {
    ...rest,
    provider: deps.fallback.provider,
    model: deps.fallback.model,
  } as ChatOptions);
}
