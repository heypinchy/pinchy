import { getSetting } from "@/lib/settings";
import { validateAgentModel } from "@/lib/agent-model-validation";
import {
  ensureModelCapabilityCacheLoaded,
  modelCapabilityStatus,
} from "@/lib/model-capabilities/cache";
import { getOllamaLocalModels, type OllamaLocalModelInfo } from "@/lib/provider-models";
import type { ModelCapability } from "./types";

/**
 * Settings key for the organization's default chat model for new agents: a
 * qualified `<provider>/<model>` id, or absent for "let Pinchy pick per agent".
 */
export const DEFAULT_AGENT_MODEL_SETTING = "default_agent_model";

// The provider segment of a local Ollama model id (`ollama/llama3.2`); Ollama
// Cloud's is `ollama-cloud`.
const OLLAMA_LOCAL_PREFIX = "ollama";

export type OrgDefaultModelResult =
  | { kind: "unset" }
  | { kind: "use"; model: string }
  | { kind: "skipped"; model: string; reason: string };

/**
 * The model a new agent starts on when an admin chose one for the whole
 * organization. One setting covers every new agent, personal Smithers included:
 * it is a cost lever, and a single agent that needs more is changed in its own
 * settings.
 *
 * The saved model is checked again on every use, not only when it was saved: a
 * provider can be removed, a model retired, or a blocklist rule added in the
 * meantime. A default that no longer passes is skipped (with the reason, for
 * the creation's audit row) and the caller falls back to the per-template pick,
 * so a new agent is never pinned to a model that fails every run.
 *
 * A template's tier (`fast`, `balanced`, …) is a preference and is overridden;
 * its capabilities are requirements. Only a capability the model is KNOWN to
 * lack skips it. A model newer than the curated capability catalog reads as
 * `unknown`, which is not proof of absence (same rule as resolve-available.ts).
 */
export async function resolveOrgDefaultModel(
  requiredCapabilities: ModelCapability[]
): Promise<OrgDefaultModelResult> {
  const model = await getSetting(DEFAULT_AGENT_MODEL_SETTING);
  if (!model) return { kind: "unset" };

  const invalid = await validateAgentModel(model);
  if (invalid) return { kind: "skipped", model, reason: invalid };

  if (requiredCapabilities.length > 0) {
    // Read before the await: /api/templates runs this for several templates at
    // once, and another fetch can re-prime the shared list in the meantime.
    const ollamaLocal = getOllamaLocalModels();
    await ensureModelCapabilityCacheLoaded();
    const missing = requiredCapabilities.filter(
      (cap) => capabilityStatus(model, cap, ollamaLocal) === "unsupported"
    );
    if (missing.length > 0) {
      return {
        kind: "skipped",
        model,
        reason: `${model} lacks ${missing.join(" and ")}, which this agent needs`,
      };
    }
  }

  return { kind: "use", model };
}

/**
 * A local Ollama model gets a capability row only when detection found vision
 * (setOllamaLocalVisionModels), so one without vision reads as "unknown" there.
 * For vision and tools, Ollama's own /api/show answer is the proof: the list it
 * came from is the one `validateAgentModel` just fetched, and the per-template
 * resolver for local Ollama trusts it too. A local model missing from that list
 * fails closed, since "unknown" would let a model without vision through.
 *
 * For long context we keep the catalog rule, as for every other model: Ollama
 * reports a context length, but no threshold turns that into a yes or a no.
 */
function capabilityStatus(
  model: string,
  cap: ModelCapability,
  ollamaLocal: OllamaLocalModelInfo[]
): ReturnType<typeof modelCapabilityStatus> {
  if (cap !== "long-context" && model.startsWith(`${OLLAMA_LOCAL_PREFIX}/`)) {
    const local = ollamaLocal.find((m) => m.id === model);
    return local?.capabilities[cap] ? "supported" : "unsupported";
  }
  return modelCapabilityStatus(model, cap);
}
