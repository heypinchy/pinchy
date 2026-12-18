import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { validateGatewayToken } from "@/lib/gateway-auth";
import { appendAuditLog, safeProviderError } from "@/lib/audit";
import { boundIdForAudit, sanitizeDetail } from "@/lib/audit-sanitize";
import { redactEmailToolParamsForAudit } from "@/lib/audit-tool-params";
import { parseRequestBody } from "@/lib/api-validation";
import { directSessionUserId } from "@/lib/session-key";
import { findUserIdIgnoringCase } from "@/lib/user-id-case";
import { recordToolStart } from "@/lib/tool-start-markers";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Extract the first text content entry from an MCP-style tool result.
 * Returns null if the shape doesn't match.
 */
function extractFirstTextContent(result: Record<string, unknown>): string | null {
  const content = result.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0];
  if (!isObject(first)) return null;
  if (first.type !== "text") return null;
  const text = first.text;
  return typeof text === "string" && text.trim().length > 0 ? text : null;
}

// Resolve detail.error from the three possible sources in fixed precedence:
//   payload.error (transport)  >  resultDetails.error (plugin-supplied string)
//   >  semanticErrorMessage (lifted from result.content)
// Returns undefined when no string source is available, so the caller can
// either omit the field (non-override path) or delete it after Object.assign
// (override path).
function resolveDetailError(args: {
  payloadError: string | undefined;
  resultDetailsError: unknown;
  semanticErrorMessage: string | null;
}): string | undefined {
  if (args.payloadError) return args.payloadError;
  if (typeof args.resultDetailsError === "string") return args.resultDetailsError;
  if (args.semanticErrorMessage) return args.semanticErrorMessage;
  return undefined;
}

function extractAgentIdFromSessionKey(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  return /^agent:([^:]+):/.exec(sessionKey)?.[1];
}

// OpenClaw lowercases session keys, so the userId extracted above is always
// lowercased and won't match users.id's real case. appendAuditLog's GDPR
// pseudonym substitution (audit.ts resolveActorId) does a case-sensitive
// `eq(users.id, actorId)` lookup, so a raw lowercased id silently misses it
// and the raw id is written instead of the pseudonym. Canonicalize back to
// the real users.id case here — the same compensation usage-poller.ts:159-164
// applies via its `userIdMap` — before handing the id to appendAuditLog.
// No throw: audit availability must not depend on this lookup succeeding.
async function canonicalizeUserId(lowercasedUserId: string): Promise<string> {
  try {
    // A database id is ours and must reach appendAuditLog exactly as stored;
    // only the caller-supplied fallback is clamped.
    return (await findUserIdIgnoringCase(lowercasedUserId)) ?? boundIdForAudit(lowercasedUserId);
  } catch {
    return boundIdForAudit(lowercasedUserId);
  }
}

// Trim and reject blank strings; turns "" or "   " into undefined so optional
// fields stay optional in a meaningful way.
const trimmedOptional = z
  .string()
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const toolUsePayloadSchema = z
  .object({
    phase: z.enum(["start", "end"]),
    toolName: z
      .string()
      .transform((v) => v.trim())
      .refine((v) => v.length > 0, "toolName is required"),
    agentId: trimmedOptional,
    runId: trimmedOptional,
    toolCallId: trimmedOptional,
    sessionKey: trimmedOptional,
    sessionId: trimmedOptional,
    params: z.unknown().optional(),
    result: z.unknown().optional(),
    error: trimmedOptional,
    durationMs: z
      .number()
      .nonnegative()
      .finite()
      .optional()
      .transform((v) => (v === undefined ? undefined : v)),
  })
  .passthrough()
  .transform((v) => ({
    ...v,
    agentId: v.agentId ?? extractAgentIdFromSessionKey(v.sessionKey) ?? "unknown-agent",
  }));

export async function POST(request: NextRequest) {
  if (!validateGatewayToken(request.headers)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const parsed = await parseRequestBody(toolUsePayloadSchema, request);
  if ("error" in parsed) return parsed.error;
  const payload = parsed.data;

  // The start phase carries no result/duration, so it gets no audit row. It
  // does leave an in-process marker: this POST is awaited before the tool runs,
  // unlike the end one, so the refusal fallback can tell a tool began even when
  // its audit row has not landed yet (tool-start-markers.ts).
  if (payload.phase === "start") {
    const startUserId = directSessionUserId(payload.sessionKey);
    if (startUserId) {
      recordToolStart({
        agentId: boundIdForAudit(payload.agentId),
        userId: startUserId,
        toolName: payload.toolName,
      });
    }
    return NextResponse.json({ success: true });
  }

  // Derive outcome from three signals up-front so detail.success / detail.error
  // stay consistent with the audit row's outcome / error columns:
  //   1. payload.error (transport/dispatch-level failure from OpenClaw's hook)
  //   2. result.isError (semantic failure — MCP convention for tools that
  //      returned normally at the protocol level but reported an error
  //      inside the result, e.g. ENOENT on pinchy_read, EEXIST on pinchy_write)
  //   3. result.details.error (plugin-curated semantic error message) —
  //      defence against the upstream gap noted in issue #404: OpenClaw's
  //      tool-use audit hook was observed on staging v0.5.4 stripping the
  //      MCP `isError` flag before forwarding the result to /api/internal/
  //      audit/tool-use, so this is sometimes the only failure signal we
  //      receive. Only non-empty strings count to avoid false-positive
  //      failures from plugins that emit `details.error: ""`.
  // Transport errors take precedence because they're the more fundamental
  // failure. For semantic errors, we lift the first text content entry as
  // the error message.
  const resultObj = isObject(payload.result) ? payload.result : null;
  const resultIsError = resultObj?.isError === true;

  // Plugin can override the audit detail by returning result.details.
  // Used by tools whose params contain sensitive data (e.g. pinchy_write.content).
  // When details is set, raw params are not logged.
  const resultDetails =
    resultObj && isObject(resultObj.details)
      ? (resultObj.details as Record<string, unknown>)
      : null;
  const detailsErrorString =
    typeof resultDetails?.error === "string" && resultDetails.error.length > 0
      ? resultDetails.error
      : null;

  // semantic = "the tool returned successfully at protocol level but
  // signalled a failure inside its result". That covers both `isError: true`
  // (the MCP convention) and the OC-hook-strips-isError fallback path where
  // only `details.error` arrives. In both cases the most user-friendly
  // message lives in content[0].text; fall back to details.error and finally
  // a generic string so the audit row's `error.message` is never empty when
  // outcome=failure.
  const hasSemanticFailure = resultIsError || Boolean(detailsErrorString);
  const semanticErrorMessage =
    hasSemanticFailure && resultObj
      ? (extractFirstTextContent(resultObj) ?? detailsErrorString ?? "Tool returned an error")
      : null;
  const outcome: "success" | "failure" =
    payload.error || hasSemanticFailure ? "failure" : "success";

  // Tool error strings are arbitrary upstream text and can echo an email or a
  // secret. The audit row is HMAC-signed and append-only, so scrub before the
  // value lands in detail.error or the error column (GDPR Art. 17 + secret
  // leakage). safeProviderError applies scrubEmails + a byte cap; sanitizeDetail
  // (applied later to detail) only catches secret patterns, not emails.
  const rawDetailError = resolveDetailError({
    payloadError: payload.error,
    resultDetailsError: resultDetails?.error,
    semanticErrorMessage,
  });
  const detailError = rawDetailError !== undefined ? safeProviderError(rawDetailError) : undefined;

  // Audit entries should answer: who, what, when, on what, outcome.
  // No full result payloads (contain business data). We do keep the tool call's
  // `toolCallId` when present: it's an opaque per-call correlation id (not a
  // secret), and the diagnostics export uses it to match a depth-truncated
  // trajectory argument back to this row's fuller `params` (#640).
  const detail: Record<string, unknown> = {
    toolName: payload.toolName,
    success: outcome === "success",
  };

  if (payload.toolCallId !== undefined) detail.toolCallId = payload.toolCallId;
  // Backstop for the transport-error path: the pinchy-email plugin curates its
  // own details (masked recipient, body → bodyBytes) on every path it controls,
  // but a dispatch-level failure forwards no plugin result, so those raw params
  // (recipient + full body) would otherwise be logged verbatim. Redact them here
  // before they land in the append-only, HMAC-signed audit. No-op for non-email
  // tools; when the plugin DID curate, curatesNonErrorFields drops params below.
  if (payload.params !== undefined) {
    detail.params = redactEmailToolParamsForAudit(payload.toolName, payload.params);
  }
  if (detailError !== undefined) detail.error = detailError;
  if (payload.durationMs !== undefined) detail.durationMs = payload.durationMs;

  if (resultDetails) {
    // Param-suppression is the PII contract for CURATED details — fields
    // beyond `error` (e.g. pinchy_write replacing sensitive content with
    // path/contentHash). An error-only `details: { error }`, which every
    // failed tool now emits so OpenClaw's isError-stripping (#404) can't mask
    // the failure, must NOT suppress params: forensics need to know what the
    // failed call attempted (the 2026-06-25 false-success incident hinged on
    // those params being lost). `verified` (#720: pinchy-odoo's read-after-write
    // outcome) is likewise a verification flag, not curated PII — it records
    // into the audit detail but must not suppress params on either path.
    const curatesNonErrorFields = Object.keys(resultDetails).some(
      (k) => k !== "error" && k !== "verified"
    );
    if (curatesNonErrorFields) delete detail.params;
    Object.assign(detail, resultDetails);
    // Plugins must not override these system fields. Re-apply after merge.
    detail.toolName = payload.toolName;
    detail.success = outcome === "success";
    if (payload.toolCallId !== undefined) detail.toolCallId = payload.toolCallId;
    if (detailError !== undefined) detail.error = detailError;
    else delete detail.error;
  }

  // Change 3: Actor becomes the user extracted from sessionKey when possible
  const rawUserId = directSessionUserId(payload.sessionKey);
  const userId = rawUserId ? await canonicalizeUserId(rawUserId) : undefined;
  const actorType = userId ? "user" : "agent";
  const auditAgentId = boundIdForAudit(payload.agentId);
  const actorId = userId ?? auditAgentId;

  const sanitizedDetail = sanitizeDetail(detail);

  const error = payload.error
    ? { message: safeProviderError(payload.error) }
    : semanticErrorMessage
      ? { message: safeProviderError(semanticErrorMessage) }
      : null;

  try {
    await appendAuditLog({
      actorType,
      actorId,
      // Change 2: eventType becomes tool.<toolName>
      eventType: `tool.${payload.toolName}`,
      resource: `agent:${auditAgentId}`,
      detail: sanitizedDetail,
      outcome,
      error,
    });
  } catch {
    return NextResponse.json({ error: "Audit logging failed" }, { status: 500 });
  }

  return NextResponse.json({ success: true });
}
