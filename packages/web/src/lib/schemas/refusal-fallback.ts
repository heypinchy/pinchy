import { z } from "zod";

// Request schema for the org-wide refusal fallback: the model a turn goes to
// once when the provider refuses it, or `null` for none. `allowCrossProvider`
// is required, not defaulted, so a client can never consent to another
// provider by leaving a field out. The route checks the model against the live
// catalog and the blocklist (validateAgentModel); this only guards the shape.
export const setRefusalFallbackSchema = z.object({
  model: z.string().trim().min(1).max(256).nullable(),
  allowCrossProvider: z.boolean(),
});

export type SetRefusalFallbackInput = z.infer<typeof setRefusalFallbackSchema>;
