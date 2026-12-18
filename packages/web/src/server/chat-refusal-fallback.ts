import type { ChatChunk, ChatOptions } from "openclaw-node";
import { getReplaySafePinchyToolNames } from "@/lib/openclaw-config/plugin-manifest-loader";
import {
  POSSIBLE_TOOL_SIDE_EFFECTS_PATTERN,
  PROVIDER_MISALIGNMENT_PATTERN,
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
 * plans/2026-12-17-refusal-fallback-design.md; once OpenClaw has it, this wrapper goes.
 *
 * When it sends the turn again, all of these hold:
 *   - the error is a refusal (PROVIDER_REFUSAL_PATTERN), but not a
 *     misalignment stop (PROVIDER_MISALIGNMENT_PATTERN): that stop is the
 *     provider's safeguard, and a second model would route around it;
 *   - a fallback applies to this turn (`deps.resolveFallback`: configured,
 *     still available, a different model, same provider unless the admin
 *     allowed otherwise — see model-resolver/refusal-fallback.ts). Asked only
 *     after a refusal, so an ordinary turn pays for no settings read or
 *     provider model-list fetch;
 *   - no answer text has reached the user yet — a second answer under half of
 *     the first one is worse than the refusal;
 *   - every tool the refused attempt ran is declared `replaySafe` in its Pinchy
 *     plugin manifest (getReplaySafePinchyToolNames), so tool calls are fine
 *     as long as they were reads (knowledge_search, pinchy_read, …) and a
 *     send or a write is never repeated. A tool from anywhere else, or one
 *     openclaw-node could not name ("unknown"), counts as unsafe. The wrapper
 *     reads the tools off the stream itself, but those chunks only arrive when
 *     the caller announces OpenClaw's `tool-events` cap, which Pinchy does not,
 *     so the router also asks what the agent started and what the audit trail
 *     holds in `resolveFallback`. OpenClaw's "some tool actions may have
 *     already been executed" note goes only into the reply payload, never into
 *     the lifecycle error that becomes the error chunk here; it is still
 *     honoured if it ever arrives;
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
  /**
   * The model to send a refused turn to, or null when none applies to this
   * turn. Called only once a refusal qualifies for a second try.
   */
  resolveFallback: () => Promise<{ provider: string; model: string } | null>;
  /**
   * Awaited before the second dispatch, so the trail records the switch even
   * when the fallback attempt never comes back.
   */
  onFallback?: (info: {
    providerError: string;
    category: string | null;
    fallback: { provider: string; model: string };
  }) => Promise<void> | void;
  /** Has the user stopped this turn? A stopped turn is never sent again. */
  shouldStop?: () => boolean;
}

export async function* chatWithRefusalFallback(
  message: string,
  options: ChatOptions | undefined,
  deps: RefusalFallbackDeps
): AsyncGenerator<ChatChunk> {
  let sawText = false;
  let ranUnsafeTool = false;
  let refusal: ChatChunk | null = null;
  // What the refused attempt sends after the refusal (its trailing `done`).
  // Held back until we know whether a second try replaces it.
  const afterRefusal: ChatChunk[] = [];

  for await (const chunk of deps.chat(message, options)) {
    if (refusal) {
      afterRefusal.push(chunk);
      continue;
    }
    if (
      chunk.type === "error" &&
      !sawText &&
      !ranUnsafeTool &&
      PROVIDER_REFUSAL_PATTERN.test(chunk.text) &&
      !PROVIDER_MISALIGNMENT_PATTERN.test(chunk.text) &&
      !POSSIBLE_TOOL_SIDE_EFFECTS_PATTERN.test(chunk.text) &&
      !deps.shouldStop?.()
    ) {
      refusal = chunk;
      continue;
    }
    if (chunk.type === "text" && chunk.text) sawText = true;
    if (chunk.type === "tool_use" && !getReplaySafePinchyToolNames().has(chunk.text)) {
      ranUnsafeTool = true;
    }
    yield chunk;
  }

  if (!refusal) return;

  // The user sees the refusal, and nothing goes to a second model, when there
  // is no fallback or Stop was pressed. Stop is read again after every wait
  // (the rest of the refused attempt, the lookup, the audit write): the check
  // at the refusal itself only covers the moment the error arrived.
  const refusalStands = function* () {
    yield refusal!;
    yield* afterRefusal;
  };
  if (deps.shouldStop?.()) {
    yield* refusalStands();
    return;
  }

  // A lookup that fails (settings unreadable, model list unreachable) must not
  // turn a refusal into an unrelated error: the user sees the refusal.
  let fallback: { provider: string; model: string } | null = null;
  try {
    fallback = await deps.resolveFallback();
  } catch (err) {
    console.error("[refusal-fallback] could not resolve the fallback model:", err);
  }
  if (!fallback || deps.shouldStop?.()) {
    yield* refusalStands();
    return;
  }

  await deps.onFallback?.({
    providerError: refusal.text,
    category: providerRefusalCategory(refusal.text),
    fallback,
  });
  if (deps.shouldStop?.()) {
    yield* refusalStands();
    return;
  }

  // The first attempt already acknowledged the user's message.
  const { clientMessageId: _ack, ...rest } = (options ?? {}) as ChatOptions & {
    clientMessageId?: string;
  };
  yield* deps.chat(message, {
    ...rest,
    provider: fallback.provider,
    model: fallback.model,
  } as ChatOptions);
}
