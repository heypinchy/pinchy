import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { withAdmin } from "@/lib/api-auth";
import { db } from "@/db";
import { integrationConnections } from "@/db/schema";
import { encrypt, decrypt } from "@/lib/encryption";
import { appendAuditLog, scrubEmails } from "@/lib/audit";
import { odooCredentialsSchema } from "@/lib/integrations/odoo-schema";
import {
  imapEditSchema,
  mcpEditSchema,
  updateConnectionSchema,
} from "@/lib/schemas/integration-edit";
import { validateExternalUrl } from "@/lib/integrations/url-validation";
import { maskConnectionCredentials } from "@/lib/integrations/mask-credentials";
import { probeIntegrationCredentials } from "@/lib/integrations/probe";
import { getOAuthProvider } from "@/lib/integrations/oauth-providers";
import { clearIntegrationAuthError } from "@/lib/integrations/auth-state";
import type { McpIntegrationData } from "@/lib/integrations/types";
import { z } from "zod";
import { parseRequestBody, formatValidationError } from "@/lib/api-validation";
import {
  auditableOrigin,
  capForAudit,
  integrationDestinationChange,
  secretRequiredMessage,
  SECRET_REQUIRED_FOR_NEW_DESTINATION,
  type DestinationChanges,
} from "@/lib/secret-destination";
import { refreshPluginConfig } from "@/lib/integrations/refresh-plugin-config";
import { isMcpEnabled } from "@/lib/feature-flags";

/**
 * Audit form of a destination diff: email-shaped tokens scrubbed from every
 * value, then each value capped (scrub first, so a cut can't hide an address).
 */
function scrubDestinationChanges(changes: DestinationChanges): DestinationChanges {
  const scrub = (v: string | number) => (typeof v === "string" ? capForAudit(scrubEmails(v)) : v);
  return Object.fromEntries(
    Object.entries(changes).map(([field, { from, to }]) => [
      field,
      { from: scrub(from), to: scrub(to) },
    ])
  );
}

const credentialSchemas: Record<string, z.ZodType> = {
  odoo: odooCredentialsSchema.partial(),
  "web-search": z
    .object({ apiKey: z.string().min(1) })
    .strict()
    .partial(),
  // IMAP reconnect/edit: shared with the client dialog so validation can't
  // drift. Ports coerce to number so the merged blob keeps numeric ports — the
  // pinchy-email plugin asserts a strict `typeof number` shape.
  imap: imapEditSchema,
  // MCP credential edit = token rotation. extraHeaders (e.g. HighLevel's
  // locationId) stays on connection.data and is reused during re-discovery.
  mcp: mcpEditSchema,
};

type RouteContext = { params: Promise<{ connectionId: string }> };

/** Audit `error.message` for a credential edit whose probe failed. Fixed text:
 * the probe's own reason is the upstream service's wording, which can name the
 * login — the response carries it, the immutable audit row does not. */
const PROBE_FAILED_MESSAGE = "The new credentials could not be verified.";
const CREDENTIALS_CHANGED_MESSAGE = "Credentials were updated concurrently, please try again";

export const GET = withAdmin<RouteContext>(async (_req, { params }) => {
  const { connectionId } = await params;
  const [connection] = await db
    .select()
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connectionId));

  if (!connection) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 });
  }

  return NextResponse.json({
    ...connection,
    credentials: maskConnectionCredentials(connection.type, connection.credentials, decrypt),
  });
});

export const PATCH = withAdmin<RouteContext>(async (request, { params }, session) => {
  const { connectionId } = await params;

  // Load existing connection
  const [existing] = await db
    .select()
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connectionId));

  if (!existing) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 });
  }
  // With the flag off an MCP connection does not exist as far as the API is
  // concerned (lib/feature-flags.ts), so neither a rename nor a credential
  // edit may reach it — the edit would probe the external server with the
  // stored token. Checked before the body is parsed, so a rename is gated too.
  if (existing.type === "mcp" && !isMcpEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const parsed = await parseRequestBody(updateConnectionSchema, request);
  if ("error" in parsed) return parsed.error;
  const body = parsed.data;

  // Validate credentials based on connection type
  const rawCredentials = body.credentials;
  let parsedCredentials: Record<string, unknown> | undefined;
  if (rawCredentials !== undefined) {
    const oauthProvider = getOAuthProvider(existing.type);
    if (oauthProvider) {
      return NextResponse.json(
        {
          error: `${oauthProvider.label} credentials cannot be edited directly. Use Reconnect to start a new OAuth flow.`,
        },
        { status: 400 }
      );
    }
    const credSchema = credentialSchemas[existing.type];
    if (!credSchema) {
      return NextResponse.json(
        { error: `Unknown connection type: ${existing.type}` },
        { status: 400 }
      );
    }
    const credResult = credSchema.safeParse(rawCredentials);
    if (!credResult.success) {
      return formatValidationError(credResult.error);
    }
    parsedCredentials = credResult.data as Record<string, unknown>;
  }

  // An invalid URL is reported as invalid, not as "enter the key again" — the
  // admin fixes the address first. The check resolves the host but sends it
  // nothing, so it is safe ahead of the destination check below.
  if (parsedCredentials !== undefined && existing.type === "odoo" && "url" in parsedCredentials) {
    const urlCheck = await validateExternalUrl(parsedCredentials.url as string);
    if (!urlCheck.valid) {
      return NextResponse.json(
        { error: urlCheck.error },
        { status: urlCheck.transient ? 503 : 400 }
      );
    }
  }

  // Merge base for the "leave empty to keep current" pattern, and the record of
  // where the stored secret is allowed to go. Decrypted here, but nothing
  // leaves the process until the destination check below has passed.
  const existingDecoded =
    parsedCredentials !== undefined
      ? (JSON.parse(decrypt(existing.credentials)) as Record<string, unknown>)
      : undefined;

  // A stored secret is bound to the destination it was entered for (see
  // lib/secret-destination.ts). Without this, `{ credentials: { url } }` would
  // merge the stored Odoo login + API key into a probe of whatever host the
  // caller named, and an IMAP host/port change would hand the stored password
  // to a new server. A destination change must bring the secret with it.
  const destinationChange =
    parsedCredentials !== undefined && existingDecoded !== undefined
      ? integrationDestinationChange(existing.type, existingDecoded, parsedCredentials)
      : null;
  if (destinationChange && !parsedCredentials?.[destinationChange.secretField]) {
    const message = secretRequiredMessage(existing.type);
    // Nothing changed and nothing was sent, but a refused attempt to re-point a
    // stored credential is exactly what a CISO filters the trail for.
    await appendAuditLog({
      actorType: "user",
      actorId: session.user.id!,
      eventType: "integration.credentials_updated",
      resource: `integration:${connectionId}`,
      detail: {
        id: connectionId,
        name: scrubEmails(existing.name),
        reason: SECRET_REQUIRED_FOR_NEW_DESTINATION,
        // The submitted field names (never values), as on every other row of
        // this event.
        fields: Object.keys(parsedCredentials ?? {}),
        destinationChange: scrubDestinationChanges(destinationChange.changes),
      },
      outcome: "failure",
      error: { message },
    });
    return NextResponse.json(
      {
        error: message,
        details: { formErrors: [], fieldErrors: { [destinationChange.secretField]: [message] } },
      },
      { status: 422 }
    );
  }

  // A credential edit that got past the destination check but changed nothing.
  // Same shape as the refusal above and the success row below — the stored
  // name, the submitted field names (never values), and where the secret was
  // headed when the update moved it — so one filter finds every attempt.
  const appendCredentialFailure = (message: string, reason: string) =>
    appendAuditLog({
      actorType: "user",
      actorId: session.user.id!,
      eventType: "integration.credentials_updated",
      resource: `integration:${connectionId}`,
      detail: {
        id: connectionId,
        name: scrubEmails(existing.name),
        reason,
        fields: Object.keys(parsedCredentials ?? {}),
        ...(destinationChange
          ? { destinationChange: scrubDestinationChanges(destinationChange.changes) }
          : {}),
      },
      outcome: "failure",
      error: { message },
    });

  const updateData: Record<string, unknown> = { updatedAt: new Date() };
  const changes: Record<string, { from: unknown; to: unknown }> = {};

  if (body.name !== undefined) {
    updateData.name = body.name;
    if (body.name !== existing.name) {
      // IMAP connection names default to the mailbox address, so a rename diff
      // can carry a raw email on either side — scrub before it hits the log.
      changes.name = {
        from: existing.name ? scrubEmails(existing.name) : existing.name,
        to: scrubEmails(body.name),
      };
    }
  }
  if (body.description !== undefined) {
    updateData.description = body.description;
    if (body.description !== existing.description) {
      changes.description = {
        from: existing.description ? scrubEmails(existing.description) : existing.description,
        to: body.description ? scrubEmails(body.description) : body.description,
      };
    }
  }
  if (parsedCredentials !== undefined) {
    // Merge with existing stored credentials so callers can omit unchanged fields
    // ("leave empty to keep current" pattern).
    const merged = { ...existingDecoded, ...parsedCredentials };

    // Probe before persisting. `existing.data` is passed through so the mcp
    // branch can read the stored url/transport/extraHeaders — every other
    // branch ignores it.
    const probe = await probeIntegrationCredentials(existing.type, merged, {
      data: existing.data as Record<string, unknown> | null,
    });
    if (!probe.success) {
      // The submitted secret was sent and refused. Nothing changed, but a
      // failed credential edit — above all one aimed at a new destination — is
      // exactly what a CISO filters the trail for.
      await appendCredentialFailure(PROBE_FAILED_MESSAGE, "probe_failed");
      return NextResponse.json({ error: probe.reason }, { status: 400 });
    }

    // Apply fields the probe resolved (e.g. fresh `uid` after a login change).
    const finalCredentials = probe.freshCredentials
      ? { ...merged, ...probe.freshCredentials }
      : merged;

    updateData.credentials = encrypt(JSON.stringify(finalCredentials));
    // NOTE: credential changes intentionally do NOT go into `changes` — they
    // get their own dedicated `integration.credentials_updated` event below,
    // which gives CISOs a clean filter for "all credential touches" without
    // having to also union "config.changed where details.changes.credentials
    // exists". One mutation → one audit row.
  }

  const [updated] = await db
    .update(integrationConnections)
    .set(updateData)
    .where(
      parsedCredentials !== undefined
        ? and(
            eq(integrationConnections.id, connectionId),
            eq(integrationConnections.credentials, existing.credentials)
          )
        : eq(integrationConnections.id, connectionId)
    )
    .returning();

  if (!updated) {
    if (parsedCredentials !== undefined) {
      // Lost the compare-and-swap: another save changed the stored credentials
      // after this request read them. Nothing was written.
      await appendCredentialFailure(CREDENTIALS_CHANGED_MESSAGE, "credentials_changed_during_save");
      return NextResponse.json({ error: CREDENTIALS_CHANGED_MESSAGE }, { status: 409 });
    }
    return NextResponse.json({ error: "Connection not found" }, { status: 404 });
  }

  if (Object.keys(changes).length > 0) {
    await appendAuditLog({
      actorType: "user",
      actorId: session.user.id!,
      eventType: "integration.updated",
      resource: `integration:${connectionId}`,
      detail: { id: connectionId, name: scrubEmails(updated.name), changes },
      outcome: "success",
    });
  }

  if (parsedCredentials !== undefined) {
    await clearIntegrationAuthError({
      connectionId,
      actor: { type: "user", id: session.user.id! },
    });
    await appendAuditLog({
      actorType: "user",
      actorId: session.user.id!,
      eventType: "integration.credentials_updated",
      resource: `integration:${connectionId}`,
      detail: {
        id: connectionId,
        name: scrubEmails(updated.name),
        fields: Object.keys(parsedCredentials),
        // Where the credential now points, when the update moved it.
        ...(destinationChange
          ? { destinationChange: scrubDestinationChanges(destinationChange.changes) }
          : {}),
      },
      outcome: "success",
    });

    // No config regenerate here, for any type. The only config-relevant thing
    // a credential edit can do is recover an MCP connection from auth_failed
    // (build.ts filters mcp.servers/tools.allow to status==="active"), and
    // clearIntegrationAuthError above already triggers that at the status
    // transition itself — see auth-state.ts. Nothing else in a credential edit
    // reaches openclaw.json: for MCP, mcpEditSchema is token-only and the
    // token is fetched by the proxy per request rather than emitted into the
    // config; for every other type, credentials were never in the config
    // either.
  }

  return NextResponse.json({
    ...updated,
    credentials: maskConnectionCredentials(updated.type, updated.credentials, decrypt),
  });
});

export const DELETE = withAdmin<RouteContext>(async (_req, { params }, session) => {
  const { connectionId } = await params;

  // Load connection for audit log (need name + type before deletion)
  const [existing] = await db
    .select()
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connectionId));

  if (!existing) {
    return NextResponse.json({ error: "Connection not found" }, { status: 404 });
  }

  await db.delete(integrationConnections).where(eq(integrationConnections.id, connectionId));
  await refreshPluginConfig();

  // The OAuth app has an independent lifecycle: removing the last connection of a
  // provider intentionally leaves the stored app credentials in place. Admins manage
  // the app explicitly via the "Connected apps" section (Edit/Reset).

  // MCP: snapshot the server identity before it's unrecoverable. AGENTS.md
  // requires delete events to carry what the deleted row can no longer answer
  // — for an MCP connection that's *which external endpoint* the agents could
  // reach, which is the whole question a CISO brings to this log. Only the
  // origin: the URL's path or query can carry a secret, and the row is
  // immutable. The token stays in the encrypted credentials blob.
  const mcpData = existing.type === "mcp" ? (existing.data as McpIntegrationData | null) : null;
  const mcpIdentity = mcpData
    ? {
        preset: mcpData.preset,
        transport: mcpData.transport,
        origin: auditableOrigin(mcpData.url ?? ""),
      }
    : undefined;

  await appendAuditLog({
    actorType: "user",
    actorId: session.user.id!,
    eventType: "integration.deleted",
    resource: `integration:${connectionId}`,
    detail: {
      id: connectionId,
      name: scrubEmails(existing.name),
      type: existing.type,
      ...mcpIdentity,
    },
    outcome: "success",
  });

  // MCP gating lives entirely in openclaw.json (mcp.servers + tools.allow), so
  // the deleted connection's server entry and every agent's tools.allow names
  // for it are dropped by the refreshPluginConfig() above — the per-request
  // proxy 404 (the Gone-Contract) is a safety net, not the cleanup.

  return NextResponse.json({ success: true });
});
