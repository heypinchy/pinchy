import { getSetting } from "@/lib/settings";

/**
 * The org-wide model a turn goes to once when the provider refuses it
 * (server/chat-refusal-fallback.ts). Off until an admin sets it: Settings →
 * AI Provider → "When the provider refuses".
 */
export const REFUSAL_FALLBACK_MODEL_SETTING = "refusal_fallback_model";

/**
 * Whether the fallback may be on another provider than the refused turn. Off
 * by default, for data residency: an admin who put an agent on a provider for
 * where its data may go has not agreed to a second one by naming a fallback.
 */
export const REFUSAL_FALLBACK_CROSS_PROVIDER_SETTING = "refusal_fallback_cross_provider";

export interface RefusalFallbackConfig {
  model: string | null;
  allowCrossProvider: boolean;
}

export type RefusalFallbackDecision =
  | { kind: "use"; provider: string; model: string }
  | { kind: "skip"; reason: "unset" | "same_model" | "cross_provider" | "no_vision" };

export async function loadRefusalFallbackConfig(): Promise<RefusalFallbackConfig> {
  const [model, crossProvider] = await Promise.all([
    getSetting(REFUSAL_FALLBACK_MODEL_SETTING),
    getSetting(REFUSAL_FALLBACK_CROSS_PROVIDER_SETTING),
  ]);
  return { model: model || null, allowCrossProvider: crossProvider === "true" };
}

/** `provider/model`, split on the first slash: model ids may contain one. */
function splitRef(ref: string): { provider: string; model: string } | null {
  const slash = ref.indexOf("/");
  if (slash <= 0 || slash === ref.length - 1) return null;
  return { provider: ref.slice(0, slash), model: ref.slice(slash + 1) };
}

/** The provider of a `provider/model` ref, or null when it names none. */
export function providerOfModelRef(ref: string): string | null {
  return splitRef(ref)?.provider ?? null;
}

/**
 * Does the refusal fallback apply to this turn, and where does it go?
 *
 * `turnModel` is the model the turn actually ran on (an image turn may already
 * run on a vision fallback, not the agent's model). The catalog and blocklist
 * were checked when the admin saved the setting
 * (/api/settings/providers/refusal-fallback), and the caller checks them again
 * per turn: a fallback whose provider was removed since, or that a blocklist
 * rule now rejects, is skipped, and the user sees the refusal.
 */
export function resolveRefusalFallback(params: {
  turnModel: string;
  config: RefusalFallbackConfig;
  turnNeedsVision: boolean;
  modelSupportsVision: (model: string) => boolean;
}): RefusalFallbackDecision {
  const { turnModel, config } = params;
  const fallback = config.model ? splitRef(config.model) : null;
  if (!config.model || !fallback) return { kind: "skip", reason: "unset" };
  if (config.model === turnModel) return { kind: "skip", reason: "same_model" };
  const turnProvider = splitRef(turnModel)?.provider;
  if (!config.allowCrossProvider && fallback.provider !== turnProvider) {
    return { kind: "skip", reason: "cross_provider" };
  }
  if (params.turnNeedsVision && !params.modelSupportsVision(config.model)) {
    return { kind: "skip", reason: "no_vision" };
  }
  return { kind: "use", ...fallback };
}
