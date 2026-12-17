// audit-exempt: read-only capability lookup
import { NextResponse } from "next/server";
import { withAuth } from "@/lib/api-auth";
import { sessionScopedCacheHeaders } from "@/lib/session-scoped-cache";
import { db } from "@/db";
import { models } from "@/db/schema";
import type { ReportedModelCapabilities } from "@/lib/model-capabilities/types";

export const GET = withAuth(async () => {
  const rows = await db.select().from(models);
  const out: Record<string, ReportedModelCapabilities> = {};
  for (const r of rows) {
    // A detected row knows vision only; its stored tools/longContext `false`
    // is "not known", so it is left out rather than reported as missing —
    // the same reading as modelCapabilityStatus on the server.
    out[`${r.provider}/${r.modelId}`] =
      r.source === "detected"
        ? { vision: r.vision ?? false }
        : {
            vision: r.vision ?? false,
            longContext: r.longContext ?? false,
            tools: r.tools ?? false,
          };
  }
  // The capability map changes only at boot (catalog seed) or when the admin
  // adds/removes a provider. A 60-second private cache avoids a DB round-trip
  // on every cold tab while staying fresh enough for operational changes.
  // Keyed to the session like every cached response (#1286).
  return NextResponse.json(out, {
    headers: sessionScopedCacheHeaders(60),
  });
});
