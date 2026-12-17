import { NextResponse } from "next/server";
import { withAdmin } from "@/lib/api-auth";
import { parseRequestBody } from "@/lib/api-validation";
import { setRefusalFallbackSchema } from "@/lib/schemas/refusal-fallback";
import { setSetting, deleteSetting } from "@/lib/settings";
import { validateAgentModel } from "@/lib/agent-model-validation";
import { deferAuditLog } from "@/lib/audit-deferred";
import {
  REFUSAL_FALLBACK_CROSS_PROVIDER_SETTING,
  REFUSAL_FALLBACK_MODEL_SETTING,
  loadRefusalFallbackConfig,
  providerOfModelRef,
} from "@/lib/model-resolver/refusal-fallback";

// The org-wide refusal fallback: when a provider refuses a chat turn, Pinchy
// sends it once more to this model (server/chat-refusal-fallback.ts). It is
// read per turn, so a change applies to the next message without touching the
// OpenClaw config.

/**
 * `problem` is why the saved fallback would fail right now — provider removed,
 * model retired, a blocklist rule added since it was saved — so the settings
 * page can say so instead of a refused turn quietly failing twice.
 */
async function currentState(): Promise<{
  model: string | null;
  allowCrossProvider: boolean;
  problem: string | null;
}> {
  const config = await loadRefusalFallbackConfig();
  if (!config.model) return { model: null, allowCrossProvider: false, problem: null };
  return { ...config, problem: await validateAgentModel(config.model) };
}

export const GET = withAdmin(async () => {
  return NextResponse.json(await currentState());
});

export const PUT = withAdmin(async (request, _ctx, session) => {
  const parsed = await parseRequestBody(setRefusalFallbackSchema, request);
  if ("error" in parsed) return parsed.error;
  const model = parsed.data.model;
  const previous = await loadRefusalFallbackConfig();
  // Consent to another provider means nothing without a fallback to go to.
  // And it was given for one provider: when the fallback moves to another, a
  // stored consent does not carry over. A client that sends it along (the
  // card used to) has not asked the admin again. Consent the admin gives in
  // this very request (it was off before) stands.
  const movedProvider =
    model !== null &&
    previous.model !== null &&
    providerOfModelRef(model) !== providerOfModelRef(previous.model);
  const allowCrossProvider =
    model !== null &&
    parsed.data.allowCrossProvider &&
    !(movedProvider && previous.allowCrossProvider);

  // Same server-side gate as every agent-model write: a configured provider
  // lists it and the blocklist allows it for a tool-calling agent.
  if (model !== null) {
    const invalid = await validateAgentModel(model);
    if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });
  }

  if (previous.model === model && previous.allowCrossProvider === allowCrossProvider) {
    return NextResponse.json(await currentState());
  }

  if (model === null) {
    await deleteSetting(REFUSAL_FALLBACK_MODEL_SETTING);
    await deleteSetting(REFUSAL_FALLBACK_CROSS_PROVIDER_SETTING);
  } else {
    await setSetting(REFUSAL_FALLBACK_MODEL_SETTING, model, false);
    await setSetting(REFUSAL_FALLBACK_CROSS_PROVIDER_SETTING, String(allowCrossProvider), false);
  }

  deferAuditLog({
    actorType: "user",
    actorId: session.user.id!,
    eventType: "config.changed",
    outcome: "success",
    detail: {
      action: "refusal_fallback_changed",
      previous,
      new: { model, allowCrossProvider },
    },
  });

  return NextResponse.json({ model, allowCrossProvider, problem: null });
});
