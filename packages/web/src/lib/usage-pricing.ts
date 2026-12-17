import { errorLine } from "@/lib/log-line";
import { getModelPricing } from "@/lib/usage";
import type { ModelPricing } from "@/lib/usage-cost";
import { getOpenClawClient } from "@/server/openclaw-client";

/**
 * The price of a model from the table chat is priced from (OpenClaw's model
 * config), for callers that are not in a chat turn: knowledge-base OCR and the
 * plugins' vision calls. Sharing the table is what lets one dollar figure mean
 * the same thing on every line of the usage dashboard.
 *
 * Null means "no price": a local or custom model, or a gateway that cannot be
 * reached right now. Callers record the tokens regardless and leave the cost
 * empty — unknown is not free, and a telemetry hiccup must not fail the work
 * that spent the tokens.
 */
export async function tryModelPricing(model: string): Promise<ModelPricing | null> {
  try {
    return await getModelPricing(getOpenClawClient(), model);
  } catch (err) {
    console.warn(
      "[usage] no price for",
      model,
      "- recording tokens without a cost:",
      errorLine(err)
    );
    return null;
  }
}
