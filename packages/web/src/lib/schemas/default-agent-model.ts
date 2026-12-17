import { z } from "zod";

// Request schema for the org-wide default chat model for new agents. A
// qualified `<provider>/<model>` id, or `null` to go back to letting Pinchy
// pick a model per agent. The route checks the id against the live catalog and
// the blocklist (validateAgentModel); this only guards the shape.
export const setDefaultAgentModelSchema = z.object({
  model: z.string().trim().min(1).max(256).nullable(),
});

export type SetDefaultAgentModelInput = z.infer<typeof setDefaultAgentModelSchema>;
