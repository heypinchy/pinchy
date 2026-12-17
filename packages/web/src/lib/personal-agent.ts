import { db } from "@/db";
import { agents } from "@/db/schema";
import {
  ensureWorkspace,
  writeWorkspaceFile,
  writeWorkspaceFileInternal,
  writeIdentityFile,
} from "@/lib/workspace";
import { getContextForAgent } from "@/lib/context-sync";
import { getUsableDefaultProvider } from "@/lib/model-resolver/usable-default-provider";
import { resolveOrgDefaultModel } from "@/lib/model-resolver/org-default-model";
import { type ProviderName } from "@/lib/providers";
import { BALANCED_ANCHORS } from "@/lib/provider-model-constants";
import { resolveAvailableModelForTemplate } from "@/lib/model-resolver/resolve-available";
import type { ModelHint } from "@/lib/model-resolver/types";
import { TemplateCapabilityUnavailableError } from "@/lib/model-resolver/types";
import { SMITHERS_SOUL_MD } from "@/lib/smithers-soul";
import { getOnboardingPrompt, ONBOARDING_GREETING } from "@/lib/onboarding-prompt";

export const SMITHERS_MODEL_HINT: ModelHint = {
  tier: "balanced",
  capabilities: ["tools", "long-context"],
};

interface CreateSmithersOptions {
  model: string;
  ownerId: string | null;
  isPersonal: boolean;
  isAdmin?: boolean;
}

export async function createSmithersAgent({
  model,
  ownerId,
  isPersonal,
  isAdmin = false,
}: CreateSmithersOptions) {
  // docs_list / docs_read come from the pinchy-docs plugin, which is enabled
  // automatically for every personal agent (see openclaw-config.ts). No need
  // to list them here.
  // pinchy_memory is not negotiable for a personal agent: the docs call
  // Smithers the user's personal notebook, and until memory became its own
  // grant it had none at all — createSmithersAgent never received the
  // pinchy_write the New-Agent form injected into UI-created agents, so every
  // personal agent shipped memory-less (#755).
  //
  // Deliberately NOT pinchy_write: Smithers has no file-producing job today,
  // and granting one here would be a capability nobody asked for.
  const allowedTools = isAdmin
    ? ["pinchy_memory", "pinchy_save_user_context", "pinchy_save_org_context"]
    : ["pinchy_memory", "pinchy_save_user_context"];

  const [agent] = await db
    .insert(agents)
    .values({
      name: "Smithers",
      model,
      ownerId,
      isPersonal,
      tagline: "Your reliable personal assistant",
      avatarSeed: "__smithers__",
      personalityPresetId: "the-butler",
      greetingMessage: ONBOARDING_GREETING,
      allowedTools,
    })
    .returning();

  ensureWorkspace(agent.id);
  writeWorkspaceFile(agent.id, "SOUL.md", SMITHERS_SOUL_MD);
  writeIdentityFile(agent.id, { name: agent.name, tagline: agent.tagline });

  const context = await getContextForAgent({
    isPersonal: agent.isPersonal,
    ownerId: agent.ownerId,
  });

  // Write onboarding prompt to USER.md if user has no context yet.
  // OpenClaw reads USER.md as part of the agent's system prompt, so putting
  // onboarding instructions there ensures Smithers sees them.
  writeWorkspaceFileInternal(agent.id, "USER.md", context || getOnboardingPrompt(isAdmin));

  return agent;
}

export async function seedPersonalAgent(userId: string, isAdmin = false) {
  const existing = await db.query.agents.findFirst({
    where: (a, { and, eq }) => and(eq(a.ownerId, userId), eq(a.isPersonal, true)),
  });
  if (existing) return existing;

  // An org default an admin chose wins when it can serve Smithers; otherwise
  // the per-template pick, as before. One setting for personal and shared
  // agents alike (org-default-model.ts says why).
  const orgDefault = await resolveOrgDefaultModel(SMITHERS_MODEL_HINT.capabilities ?? []);
  const defaultProvider = (await getUsableDefaultProvider()) as ProviderName | null;
  let model: string;
  if (orgDefault.kind === "use") {
    model = orgDefault.model;
  } else if (defaultProvider) {
    try {
      const resolved = await resolveAvailableModelForTemplate({
        hint: SMITHERS_MODEL_HINT,
        provider: defaultProvider,
      });
      model = resolved.model;
    } catch (err) {
      if (err instanceof TemplateCapabilityUnavailableError) {
        model = BALANCED_ANCHORS.anthropic;
      } else {
        throw err;
      }
    }
  } else {
    model = BALANCED_ANCHORS.anthropic;
  }

  return createSmithersAgent({ model, ownerId: userId, isPersonal: true, isAdmin });
}
