import { getSetting } from "@/lib/settings";
import { validateAgentModel } from "@/lib/agent-model-validation";
import {
  ensureModelCapabilityCacheLoaded,
  modelCapabilityStatus,
} from "@/lib/model-capabilities/cache";
import { getOllamaLocalModels } from "@/lib/provider-models";
import type { ModelCapability } from "./types";

/**
 * Settings key for the organization's default chat model for new agents: a
 * qualified `<provider>/<model>` id, or absent for "let Pinchy pick per agent".
 */
export const DEFAULT_AGENT_MODEL_SETTING = "default_agent_model";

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
    await ensureModelCapabilityCacheLoaded();
    const missing = requiredCapabilities.filter(
      (cap) => capabilityStatus(model, cap) === "unsupported"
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
 * resolver for local Ollama trusts it too. Long context has no such answer.
 */
function capabilityStatus(
  model: string,
  cap: ModelCapability
): ReturnType<typeof modelCapabilityStatus> {
  if (cap !== "long-context") {
    const local = getOllamaLocalModels().find((m) => m.id === model);
    if (local) return local.capabilities[cap] ? "supported" : "unsupported";
  }
  return modelCapabilityStatus(model, cap);
}
