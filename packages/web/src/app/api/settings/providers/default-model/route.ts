import { NextResponse } from "next/server";
import { withAdmin } from "@/lib/api-auth";
import { parseRequestBody } from "@/lib/api-validation";
import { setDefaultAgentModelSchema } from "@/lib/schemas/default-agent-model";
import { getSetting, setSetting, deleteSetting } from "@/lib/settings";
import { validateAgentModel } from "@/lib/agent-model-validation";
import { deferAuditLog } from "@/lib/audit-deferred";
import { DEFAULT_AGENT_MODEL_SETTING } from "@/lib/model-resolver/org-default-model";

// The org-wide default chat model for NEW agents (personal Smithers included).
// Existing agents keep their pinned model, so nothing is migrated and the
// OpenClaw config does not change: only `createAgent` / `seedPersonalAgent`
// read this setting (org-default-model.ts).

/**
 * `problem` is why a saved default would be skipped right now — provider
 * removed, model retired, a blocklist rule added since it was saved — so the
 * settings page can say so instead of quietly falling back.
 */
async function currentState(): Promise<{ model: string | null; problem: string | null }> {
  const model = await getSetting(DEFAULT_AGENT_MODEL_SETTING);
  if (!model) return { model: null, problem: null };
  return { model, problem: await validateAgentModel(model) };
}

export const GET = withAdmin(async () => {
  return NextResponse.json(await currentState());
});

export const PUT = withAdmin(async (request, _ctx, session) => {
  const parsed = await parseRequestBody(setDefaultAgentModelSchema, request);
  if ("error" in parsed) return parsed.error;
  const { model } = parsed.data;

  // Same server-side gate as every agent-model write: a configured provider
  // lists it and the blocklist allows it for a tool-calling agent.
  if (model !== null) {
    const invalid = await validateAgentModel(model);
    if (invalid) return NextResponse.json({ error: invalid }, { status: 400 });
  }

  const previousModel = await getSetting(DEFAULT_AGENT_MODEL_SETTING);
  if (previousModel === model) return NextResponse.json(await currentState());

  if (model === null) {
    await deleteSetting(DEFAULT_AGENT_MODEL_SETTING);
  } else {
    await setSetting(DEFAULT_AGENT_MODEL_SETTING, model, false);
  }

  deferAuditLog({
    actorType: "user",
    actorId: session.user.id!,
    eventType: "config.changed",
    outcome: "success",
    detail: {
      action: "default_agent_model_changed",
      previousModel,
      newModel: model,
    },
  });

  return NextResponse.json({ model, problem: null });
});
