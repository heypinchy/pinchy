import { createHmac } from "crypto";
import { asc, desc, eq, gt, gte, lt, lte, and, sql } from "drizzle-orm";
import { db } from "@/db";
import { auditLog, users, type AuditDetail } from "@/db/schema";
import { getOrCreateSecret, getPreviousSecret } from "@/lib/encryption";
import { scrubEmails } from "@/lib/scrub-emails";
// Type-only (erased at build time), so the IMAP probe's runtime dependencies
// never enter audit.ts's module graph.
import type { ProbeFailureCode } from "@/lib/integrations/imap-probe";
import type { KbIndexJobTrigger } from "@/db/enums";
import type { SummaryLimit } from "@/lib/approvals/summary";

// Transaction-scoped advisory lock key that serializes audit appends so the
// prev-hash chain can never fork (two writers must not read the same
// predecessor). Arbitrary fixed constant, unique to the audit chain.
const AUDIT_CHAIN_LOCK_KEY = 738291002;

// A slow lock acquisition (checkpoint, autovacuum, a stuck writer) previously
// stalled every appendAuditLog caller with nothing pointing at the lock as
// the cause. Warn once a wait crosses this threshold — high enough that a
// normal acquisition never trips it, low enough to catch a stall while it's
// happening rather than after routes have already started timing out.
const LOCK_WAIT_WARN_THRESHOLD_MS = 1000;
// Rate-limited like claimScopeDenialSlot (api-auth.ts) and the host-blocked
// throttle: if the lock is chronically slow, many concurrent appends could
// all cross the threshold at once, and one warning per append would spam the
// log exactly when it's least useful. One warning per window; the window
// reports how many were suppressed since the last one.
const LOCK_WAIT_WARN_WINDOW_MS = 60_000;
let lockWaitWarnWindow: { openedAt: number; suppressed: number } | null = null;

/** Test seam — the window is process-global. */
export function resetLockWaitWarnWindow(): void {
  lockWaitWarnWindow = null;
}

function claimLockWaitWarnSlot(now: number): { write: boolean; suppressed: number } {
  if (lockWaitWarnWindow && now - lockWaitWarnWindow.openedAt < LOCK_WAIT_WARN_WINDOW_MS) {
    lockWaitWarnWindow.suppressed++;
    return { write: false, suppressed: lockWaitWarnWindow.suppressed };
  }
  const suppressed = lockWaitWarnWindow?.suppressed ?? 0;
  lockWaitWarnWindow = { openedAt: now, suppressed: 0 };
  return { write: true, suppressed };
}

// ── Audit Detail Base Types ─────────────────────────────────────────────

export type EntityRef = { id: string; name: string };

export type UpdateDetail = {
  changes: Record<string, { from: unknown; to: unknown }>;
  [key: string]: unknown;
};

export type DeleteDetail = { name: string; [key: string]: unknown };

/**
 * Shared by `knowledge.source_viewed` and `knowledge.source_downloaded` — the
 * same access to the same document, differing only in what the reader asked to
 * do with it.
 *
 * `partial` marks a byte-range read: a PDF viewer fetches a large document as a
 * series of ranges, so one opened document produces several rows. Every access
 * stays logged — reading a file in chunks must not be a way to read it
 * unobserved — and this flag is what lets an analyst count documents rather
 * than chunks.
 *
 * `revalidated` marks a 304: the browser reused the copy it held, after the
 * access check allowed it. No bytes left; `partial` says whether a range of
 * the document would have been served (a Range under If-Range, or one past
 * the end, would not), so a chunked re-read counts as one view.
 * `representation` says which form of the document was asked for and
 * checked — on a 304, nothing was sent.
 */
export type SourceAccessDetail = {
  agent: EntityRef;
  document: { name: string };
  reason?: string;
  partial?: boolean;
  revalidated?: true;
  representation?: "original" | "converted" | "rows";
};

export type MembershipDetail = {
  added: EntityRef[];
  removed: EntityRef[];
  memberCount: number;
  [key: string]: unknown;
};

export type AuditResource =
  | "agent"
  | "group"
  | "user"
  | "settings"
  | "config"
  | "channel"
  | "chat"
  | "integration"
  // Inbox Agent email workflows (design §5). Durable noun matching the
  // email_workflows table; yields email_workflow.created/.updated/.deleted for
  // the whole Automations CRUD lifecycle (the create path lands first).
  | "email_workflow"
  | "api_key"
  // Monthly cost budgets (#36): budget.created / .updated / .deleted.
  | "budget";

export type AuditEventType =
  | `tool.${string}`
  | "tool.denied"
  | "auth.login"
  | "auth.failed"
  | "auth.logout"
  | "auth.csrf_blocked"
  // A request was rejected by the domain lock because its Host header didn't
  // match the configured domain (server.ts / host-check.ts). API paths only.
  | "auth.host_blocked"
  | "auth.password_reset_completed"
  | "auth.password_changed"
  // Written by withApiKey (lib/api-auth.ts) when a verified key reaches past
  // its scopes. Listed here because this union is the curated vocabulary, and
  // the `auth.${string}` arm above means an omission still compiles — the
  // types test only asserts this union is a SUBSET of what's writable, so it
  // cannot catch a missing entry in this direction.
  | "auth.scope_denied"
  // Written by recordTelegramPairingFailure (lib/telegram-pairing-security.ts)
  // when POST /api/settings/telegram denies a pairing-code redemption (rate
  // limited, invalid/expired code, or a channel_links unique-constraint
  // conflict). Listed here for the same reason as auth.scope_denied above.
  | "auth.telegram_pairing_denied"
  // Written by withApiKey (lib/api-auth.ts) when a caller is THROTTLED, not
  // merely denied: a verified key past its own request budget, or an IP
  // past its invalid-key-attempt budget (#1086). `detail.reason` names
  // which limiter fired. Bounded the same way as auth.scope_denied — one
  // row per identity per window.
  | "auth.rate_limited"
  | "agent.created"
  | "agent.updated"
  | "agent.deleted"
  // An account came into existence: through the setup wizard (the first
  // admin) or a claimed invite. `detail.via` says which. Actor is the new user.
  | "user.created"
  | "user.invited"
  | "user.invite_blocked"
  // Written once per account at boot by reportUnknownOriginUsers
  // (lib/user-provenance.ts): an account that neither the setup wizard nor a
  // claimed invite explains — in practice, one self-registered through the
  // sign-up endpoint earlier releases left open to clients.
  | "user.unknown_origin_detected"
  // An admin marked a flagged account as known (Mark as known in Settings →
  // Users). The row IS the acknowledgement: findUnknownOriginUsers reads it.
  | "user.origin_acknowledged"
  | "user.updated"
  | "user.deleted"
  | "config.changed"
  | "config.gated_config_removed"
  | "group.created"
  | "group.updated"
  | "group.deleted"
  | "group.members_updated"
  | "user.groups_updated"
  | "user.role_updated"
  // An admin created a password-reset link for a user (POST
  // /api/users/:id/reset), with or without emailing it. The row records the
  // request, not the reset itself — that is `auth.password_reset_completed`.
  | "user.password_reset_requested"
  | "channel.created"
  | "channel.deleted"
  | "channel.degraded"
  | "channel.polling_failed"
  | "channel.recovered"
  | "channel.auto_disabled"
  | "channel.restarted"
  | "channel.media_mirrored"
  | "chat.retry_triggered"
  | "chat.session_reset"
  // Chats OpenClaw's session maintenance had archived, brought back by
  // restoreArchivedChats on connect. One row per agent, sharing a sweepId.
  | "chat.sessions_restored"
  | "chat.agent_error"
  | "chat.silent_stream"
  | "chat.run_timed_out"
  | "chat.run_no_first_chunk"
  | "chat.run_aborted"
  | "chat.run_completed_after_disconnect"
  | "chat.image_model_fallback"
  // A provider refused a turn (Anthropic stop_reason refusal) and Pinchy
  // sent it once more to the admin's refusal fallback model. `detail` carries
  // fromModel, toModel, the refusal category and the agent snapshot.
  | "chat.refusal_fallback"
  // A send refused by an instance policy (Settings → Organization → Member
  // access, cost budgets) rather than by access. `detail.reason` names the
  // rule, `detail.agent` snapshots the agent.
  | "chat.policy_refused"
  | "agent.model_unavailable"
  | "agent.memory_changed"
  // A person edited an agent's SOUL.md (Personality) or AGENTS.md
  // (Instructions) through the API. The sibling of agent.memory_changed, and
  // the more consequential half: memory is what the agent wrote about itself,
  // instructions are the rules it operates under.
  | "agent.instructions_changed"
  | "audit.exported"
  | "audit.integrity_check"
  | "diagnostics.exported"
  | "integration.created"
  | "integration.updated"
  | "integration.deleted"
  | "integration.synced"
  | "integration.auth_failed"
  | "integration.auth_recovered"
  | "integration.credentials_tested"
  | "integration.credentials_updated"
  | "integration.credentials_denied"
  | "email_workflow.created"
  | "email_workflow.updated"
  | "email_workflow.deleted"
  // Agent-provisioning API key lifecycle (#572). Issuance → api_key.created with
  // { id, name, scopes, expiresAt }; revocation → api_key.deleted (better-auth
  // hard-deletes the row) with DeleteDetail { name }. No api_key.updated: PATCH
  // over keys is an explicit Non-Goal for #572.
  | "api_key.created"
  | "api_key.deleted"
  | "file.upload.staged"
  | "file.upload.attached"
  | "file.upload.expired"
  | "file.delivered"
  | "retrieval.query"
  | "knowledge.source_viewed"
  | "knowledge.source_downloaded"
  | "knowledge.reindex"
  | "inbox.claim_reset"
  // Sessions of finished inbox runs from before the run adapter removed them
  // itself, removed by retireInboxBacklog on connect. One row per agent.
  | "inbox.sessions_retired"
  | "approval.requested"
  | "approval.granted"
  | "approval.denied"
  | "approval.consumed"
  | "approval.expired"
  // A gated call whose arguments the confirmation card or the approval prompt
  // cannot show in full — too large, too costly to draw, or reaching more hosts
  // than the prompt can name: nothing was opened, so nobody could approve what
  // they cannot see.
  | "approval.refused"
  | "approval.gc"
  // Cost budgets (#36). Written once per budget and month by the budget
  // monitor when spend crosses 80% (threshold_reached) and 100% (exceeded).
  | "budget.created"
  | "budget.updated"
  | "budget.deleted"
  | "budget.threshold_reached"
  | "budget.exceeded"
  // The system mailer (#1309) tried to send an email on an admin's behalf: an
  // invitation, a password-reset link, or a test. One row per attempt,
  // outcome success/failure; the recipient only ever as redactEmail().
  | "mail.sent";

interface HmacFieldsV1 {
  timestamp: Date;
  eventType: string;
  actorType: string;
  actorId: string;
  resource: string | null;
  detail: unknown;
}

interface HmacFieldsV2 extends HmacFieldsV1 {
  outcome: "success" | "failure";
  error: { message: string } | null;
}

interface HmacFieldsV3 extends HmacFieldsV2 {
  // rowHmac of the immediately-preceding audit row, or null for the genesis row.
  prevHmac: string | null;
}

/**
 * Recursively sort object keys to produce a canonical JSON representation.
 * PostgreSQL JSONB reorders keys (by length, then alphabetically), so without
 * canonical sorting the HMAC computed at insert time (JS key order) would
 * differ from the HMAC recomputed after a DB round-trip (JSONB key order).
 */
export function sortKeys(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export function computeRowHmacV1(secret: Buffer, fields: HmacFieldsV1): string {
  const payload = JSON.stringify([
    fields.timestamp.toISOString(),
    fields.eventType,
    fields.actorType,
    fields.actorId,
    fields.resource,
    sortKeys(fields.detail),
  ]);
  return createHmac("sha256", secret).update(payload).digest("hex");
}

export function computeRowHmacV2(secret: Buffer, fields: HmacFieldsV2): string {
  const payload = JSON.stringify([
    fields.timestamp.toISOString(),
    fields.eventType,
    fields.actorType,
    fields.actorId,
    fields.resource,
    sortKeys(fields.detail),
    2, // version — downgrade protection (see VERSIONING.md)
    fields.outcome,
    sortKeys(fields.error),
  ]);
  return createHmac("sha256", secret).update(payload).digest("hex");
}

// v3 = v2 + a hash-chain link. The payload keeps v2's positions 0-8 unchanged
// (with the version literal flipped to 3 for downgrade protection) and appends
// prevHmac at the END, per the VERSIONING.md recipe. Binding each row to its
// predecessor's hash makes deletion/reordering of rows tamper-evident.
export function computeRowHmacV3(secret: Buffer, fields: HmacFieldsV3): string {
  const payload = JSON.stringify([
    fields.timestamp.toISOString(),
    fields.eventType,
    fields.actorType,
    fields.actorId,
    fields.resource,
    sortKeys(fields.detail),
    3, // version — downgrade protection (see VERSIONING.md)
    fields.outcome,
    sortKeys(fields.error),
    fields.prevHmac, // v3 chain link, appended at END
  ]);
  return createHmac("sha256", secret).update(payload).digest("hex");
}

// Per-version HMAC functions used for both writing (appendAuditLog) and verifying
// (verifyIntegrity). v1 functions ignore v2-only fields by design — never delete
// or modify a version's function: see VERSIONING.md (added in a follow-up task).
export const ROW_HMAC_VERIFIERS: Record<
  number,
  (secret: Buffer, fields: HmacFieldsV1 | HmacFieldsV2 | HmacFieldsV3) => string
> = {
  1: (secret, fields) => computeRowHmacV1(secret, fields),
  2: (secret, fields) => computeRowHmacV2(secret, fields as HmacFieldsV2),
  3: (secret, fields) => computeRowHmacV3(secret, fields as HmacFieldsV3),
};

/**
 * GDPR redaction for email addresses going into audit `detail` payloads.
 *
 * The audit log is HMAC-signed and append-only — once an email lands in
 * detail, GDPR Art. 17 erasure conflicts with integrity. So we never
 * write the raw address. Instead we derive:
 *
 * - `emailHash`: keyed HMAC-SHA256 of the lowercased+trimmed email,
 *   so an admin holding a known address can match it against the log,
 *   but a leaked log on its own does not yield the addresses back.
 * - `emailPreview`: short masked form for human readability,
 *   `cl…lm@devcraft.academy` (first 2 + last 2 of local + domain).
 *
 * For very short local parts (≤4 chars) the masking would reveal more
 * than it hides, so we keep them intact.
 */
export type RedactedEmail = {
  emailHash: string;
  emailPreview: string;
};

export function redactEmail(email: string): RedactedEmail {
  const normalized = email.trim().toLowerCase();
  const secret = getOrCreateSecret("audit_hmac_secret");
  const emailHash = createHmac("sha256", secret).update(normalized).digest("hex");

  const atIndex = normalized.indexOf("@");
  if (atIndex === -1) {
    return { emailHash, emailPreview: normalized };
  }

  const local = normalized.slice(0, atIndex);
  const domain = normalized.slice(atIndex + 1);

  if (local.length <= 4) {
    return { emailHash, emailPreview: `${local}@${domain}` };
  }

  return {
    emailHash,
    emailPreview: `${local.slice(0, 2)}…${local.slice(-2)}@${domain}`,
  };
}

// `scrubEmails` lives in its own dependency-free module so callers that must
// not pull in `@/db` (which this module does, and which opens a postgres pool
// on evaluation) can reach it. Re-exported here because every existing call
// site imports it from `@/lib/audit` alongside the other audit helpers.
export { scrubEmails };

/**
 * Canonical way to land an upstream `providerError` string in audit
 * detail. Single source of truth so every `providerError` field across
 * every audit event (chat.agent_error, agent.model_unavailable,
 * chat.silent_stream, …) gets the same
 * scrub + truncate treatment without each call site rediscovering the
 * rules.
 *
 * - `scrubEmails` first, then truncate — never the other way round, so
 *   we don't accidentally slice in the middle of an email address and
 *   leave a partial `user@example` fragment behind.
 * - 1024-byte cap matches the existing limit on every providerError
 *   audit field; well under the 2048-byte AGENTS.md detail cap, which
 *   leaves headroom for surrounding detail fields.
 */
// Truncate a UTF-8 string to at most `maxBytes`, measuring and cutting in
// bytes (not UTF-16 code units). The cut backs up to the nearest UTF-8
// character boundary so a multi-byte sequence is never split — and so we never
// emit a replacement char, which would itself add bytes and overshoot the cap.
function truncateUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // 0b10xxxxxx is a UTF-8 continuation byte; while we're on one, we're mid
  // character, so step back to the lead byte and drop the partial character.
  while (end > 0 && (buf.readUInt8(end) & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

const PROVIDER_ERROR_MAX_BYTES = 1024;
export function safeProviderError(text: string): string {
  return truncateUtf8(scrubEmails(text), PROVIDER_ERROR_MAX_BYTES);
}

const AUDIT_PATH_MAX_BYTES = 256;
/**
 * Cap a request path before it goes into a `detail`.
 *
 * Same reasoning as `safeProviderError`, different attacker: a URL path is
 * sized by whoever sent the request. Left uncapped it can push a detail past
 * MAX_DETAIL_BYTES, and `truncateDetail` does not trim the offending field —
 * it replaces the entire object with a summary blob. Every other key in that
 * detail, including the `{ id, name }` actor snapshot, is gone. So the one
 * field a caller controls can silently strip a row of its attribution, on the
 * rows most worth attributing.
 */
export function safeAuditPath(path: string): string {
  return truncateUtf8(path, AUDIT_PATH_MAX_BYTES);
}

const MAX_DETAIL_BYTES = 2048;

export function truncateDetail(detail: AuditDetail | null | undefined): AuditDetail | null {
  if (detail === null || detail === undefined) return null;
  const serialized = JSON.stringify(detail);
  // Measure in UTF-8 bytes — `.length` is UTF-16 code units, so multi-byte
  // content (CJK, emoji) could otherwise pass the cap while serializing to
  // 2-4x the byte size (AGENTS.md: "Keep audit detail under 2048 bytes").
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength <= MAX_DETAIL_BYTES) return detail;
  return {
    _truncated: true,
    _originalSize: byteLength,
    summary: truncateUtf8(serialized, MAX_DETAIL_BYTES - 100),
  };
}

/**
 * The actor kinds an audit row can attribute an action to. Mirrors the
 * `actor_type` pgEnum in `db/schema.ts`. Named (rather than inlined at each
 * use) so widening it can't drift between the entry type and the helpers that
 * consume it — `api_key` (#572) was added here and to `resolveActorId` below.
 */
export type AuditActorType = "user" | "agent" | "system" | "api_key";

type AuditLogBase = {
  actorType: AuditActorType;
  actorId: string;
  resource?: string | null;
  outcome: "success" | "failure";
  error?: { message: string } | null;
};

export type AuditLogEntry =
  | (AuditLogBase & {
      eventType: `${AuditResource}.updated` | "user.role_updated";
      detail: UpdateDetail;
    })
  | (AuditLogBase & {
      eventType: `${AuditResource}.deleted`;
      detail: DeleteDetail;
    })
  | (AuditLogBase & {
      eventType:
        | `${AuditResource}.created`
        | "user.invited"
        | "user.invite_blocked"
        | "config.changed"
        | "config.gated_config_removed";
      detail: Record<string, unknown>;
    })
  | (AuditLogBase & {
      eventType: `${AuditResource}.members_updated` | "user.groups_updated";
      detail: MembershipDetail;
    })
  | (AuditLogBase & {
      eventType: `auth.${string}`;
      detail?: Record<string, unknown>;
    })
  | (AuditLogBase & {
      eventType: `tool.${string}`;
      detail?: Record<string, unknown>;
    })
  | (AuditLogBase & {
      eventType: `chat.${string}`;
      detail?: Record<string, unknown>;
    })
  | (AuditLogBase & {
      // Tool-call confirmation lifecycle (#124 Tier 2). `argsDigest` is a
      // PII-free sha256; the human-readable arg summary lives in the
      // operational `tool_approval` row, never in the audit detail.
      eventType:
        | "approval.requested"
        | "approval.granted"
        | "approval.denied"
        | "approval.consumed"
        | "approval.expired";
      //
      // People are named, never identified by users.id: `detail` is stored
      // verbatim and crypto-erasure cannot reach an id in it (#824, #1273). On
      // a decision the approver is the row's (pseudonymized) actor; on the
      // agent- and system-written rows the name is all there is. `resource`
      // names the request, but the sweep reaps that row after 30 days.
      detail: {
        request: { id: string };
        agent: { id: string; name: string | null };
        requester: { name: string | null };
        approver?: { name: string | null };
        toolName: string;
        argsDigest: string;
        /** The person's own words, with any address scrubbed (`scrubEmails`). */
        reason?: string;
        /**
         * Whether the decision reached the tool call OpenClaw parked for it
         * (#1132). `false` means the row was flipped but the run never heard
         * it, so the tool did NOT run — the difference between a confirmation
         * that took effect and one that only looks like it did. Set on
         * granted/denied; absent on the other events, which resolve nothing.
         */
        resumed?: boolean;
        /**
         * What the agent runtime finally did with the parked call, as the
         * runtime reported it. `approval.expired` is written by two different
         * things — a run that stopped waiting (this field) and the hourly
         * bookkeeping sweep (`sweepId`) — and this is what tells them apart.
         */
        resolution?: "allow-once" | "allow-always" | "deny" | "timeout" | "cancelled";
        /** Why the decision did not reach the run. */
        resumeReason?: "nothing-waiting" | "refused" | "unreachable";
        /** The gateway's own words, when it gave any. */
        resumeDetail?: string;
        /** Set on sweep-emitted rows (approval.expired) so analysts can
         * correlate one sweep run (AGENTS.md §"Audit logging rules"). */
        sweepId?: string;
      };
    })
  | (AuditLogBase & {
      // A gated call the gate would not open a confirmation for. There is no
      // request row, so no `request.id`; the digest still binds exactly which
      // call it was.
      eventType: "approval.refused";
      detail: {
        agent: { id: string; name: string | null };
        requester: { name: string | null };
        toolName: string;
        argsDigest: string;
        reason: "too-large-to-show";
        /** Which bound the call crossed (`SummaryLimit["kind"]` in
         * `approvals/summary.ts`, `too-many-hosts` from `approvals/prompt.ts`)
         * — never the value, the key path or a host, which may carry the
         * call's content. */
        exceeded: SummaryLimit["kind"];
      };
    })
  | (AuditLogBase & {
      // Provenance check (lib/user-provenance.ts). System-written, one row per
      // account ever; `resource` is `user:<id>`, which is also how the check
      // knows it already reported an account. No email — `user.name` is the
      // human-readable snapshot.
      eventType: "user.unknown_origin_detected";
      detail: {
        user: EntityRef;
        role: string;
        accountCreatedAt: string;
      };
    })
  | (AuditLogBase & {
      // `resource` is `user:<id>`. The admin may reset their own password, so
      // `user.id` is left out in that case — the acting user's raw id never
      // goes into `detail` (#824); it is in `resource`. No email: whether a
      // mail went out is the separate `mail.sent` row.
      eventType: "user.password_reset_requested";
      detail: {
        user: { id?: string; name: string };
        via: "email" | "link";
        /** Joins with `mail.sent` and `auth.password_reset_completed`. */
        invite: { id: string };
      };
    })
  | (AuditLogBase & {
      // An admin vouched for a flagged account (lib/user-provenance.ts). The
      // provenance check reads these rows by `resource` = `user:<id>`, so the
      // row is the stored state, not a side note. No email, and no id: the
      // route works on the admin's own account, so a `user.id` here could be
      // the acting admin's raw id (#824). The id is in `resource`.
      eventType: "user.origin_acknowledged";
      detail: { user: { name: string } };
    })
  | (AuditLogBase & {
      // Cost budgets (#36): a budget crossed its warning line (80%) or its
      // limit (100%) this month. One row per budget, crossing and month — the
      // monitor claims each before writing it (lib/budgets.ts).
      eventType: "budget.threshold_reached" | "budget.exceeded";
      detail: {
        budget:
          | { id: string; scope: "agent"; agent: { id: string; name: string } }
          | { id: string; scope: "instance" };
        period: string;
        thresholdPercent: 80 | 100;
        spentUsd: number;
        limitUsd: number;
        onExceeded: "notify" | "block";
      };
    })
  | (AuditLogBase & {
      // Retention GC for settled tool_approval rows — one summary row per
      // sweep (bulk housekeeping delete), not per deleted row: each row's
      // lifecycle is already in the trail via the approval.* events above.
      eventType: "approval.gc";
      detail: {
        swept: number;
        retentionDays: number;
        sweepId: string;
      };
    })
  | (AuditLogBase & {
      // Channel-health watchdog (A-1/A-2/A-4): a channel poller (Telegram, …)
      // that crash-loops below the gateway WS — e.g. a cross-environment
      // getUpdates-409 conflict. `account.id` is the Pinchy agent id; the
      // conflict text in `lastError` is generic (no PII).
      eventType: "channel.degraded" | "channel.polling_failed" | "channel.recovered";
      detail: {
        channel: string;
        account: { id: string; name: string | null };
        lastError: string | null;
        reconnectAttempts: number;
        consecutiveDegradedChecks: number;
      };
    })
  | (AuditLogBase & {
      // #477 layer 2: a recently-added account whose sustained polling_failed
      // matches the Telegram getUpdates-409 conflict signal gets auto-disabled
      // (config removed, allow-store cleared, disabled marker persisted) so the
      // newcomer backs off instead of both instances fighting forever.
      eventType: "channel.auto_disabled";
      detail: {
        channel: string;
        account: { id: string; name: string | null };
        reason: string;
        lastError: string | null;
      };
    })
  | (AuditLogBase & {
      // #477 layer 3: the watchdog bounced a conflicted channel account
      // through the gateway's runtime-only channels.stop/start so polling
      // resumes under Pinchy's pacing instead of OpenClaw's compounding
      // post-409 ingress backoff. One row per attempt, success or failure.
      eventType: "channel.restarted";
      detail: {
        channel: string;
        account: { id: string; name: string | null };
        reason: string;
        lastError: string | null;
        restartAttempt: number;
        error?: string;
      };
    })
  | (AuditLogBase & {
      // Telegram media mirror: an inbound channel file was copied into the
      // agent workspace uploads dir (or failed to). Basename only, no PII.
      eventType: "channel.media_mirrored";
      detail: {
        channel: string;
        agent: { id: string; name: string | null };
        filename: string;
        mimeType: string | null;
        bytes: number | null;
        error?: string;
      };
    })
  | (AuditLogBase & {
      eventType: "agent.model_unavailable";
      detail: {
        agent: { id: string; name: string };
        model: string | null | undefined;
        providerError: string;
        ref?: string;
        httpStatus: number;
      };
    })
  | (AuditLogBase & {
      eventType: "agent.memory_changed";
      detail: {
        agent: { id: string; name: string };
        file: string;
        addedLines: number;
        removedLines: number;
        byteSize: number;
      };
    })
  | (AuditLogBase & {
      // Same shape as agent.memory_changed on purpose: an analyst asking "what
      // changed about this agent's behaviour" reads both families with one
      // query. `file` distinguishes SOUL.md from AGENTS.md.
      //
      // The line counts are the whole payload — the text never is. An audit row
      // is immutable and hash-chained, so anything written here cannot be
      // corrected or erased later, and instructions are free text a user
      // authored that may name customers or internal rules.
      eventType: "agent.instructions_changed";
      detail: {
        agent: { id: string; name: string };
        file: string;
        addedLines: number;
        removedLines: number;
        byteSize: number;
      };
    })
  | (AuditLogBase & {
      eventType: "audit.exported";
      detail: {
        format: "csv" | "pdf";
        filterSummary: string;
        rowCount: number;
        // Set when the export hit MAX_AUDIT_EXPORT_ROWS (lib/audit-query.ts)
        // and was capped below the full matching set.
        truncated: boolean;
      };
    })
  | (AuditLogBase & {
      // Periodic incremental hash-chain verification (audit-verify-job). One
      // row per run: success when the scanned window is intact, failure when
      // verifyIntegrity found tampered rows or a broken chain link.
      eventType: "audit.integrity_check";
      detail: {
        scannedFrom: number;
        scannedTo: number;
        invalidCount: number;
        chainBreakCount: number;
        // Capped lists — see truncateDetail()/MAX_DETAIL_BYTES; a run with a
        // huge number of violations still fits the 2048-byte detail budget.
        invalidIds: number[];
        chainBreakIds: number[];
        // Rows that verified under the SUPERSEDED signing secret rather than
        // the active one. Not a violation, so `outcome` stays "success" — this
        // is the durable record that a rotation happened and which rows it
        // covered. See getPreviousSecret() in lib/encryption.ts.
        previousKeyCount: number;
        previousKeyIds: number[];
      };
    })
  | (AuditLogBase & {
      eventType: "diagnostics.exported";
      detail: {
        agent: { id: string; name: string };
        // Which chat was exported (#639): null for the default/legacy chat or a
        // Telegram peer (both carry chatId: null).
        chatId: string | null;
        scope: {
          anchorTurnIndex: number | null;
          includedTurnRange: [number, number];
        };
        byteSize: number;
        droppedTurns: number;
        truncated: boolean;
        // True when the chat was authorized but its trajectory file was absent
        // and the bundle fell back to audit rows only (#639).
        trajectoryMissing: boolean;
      };
    })
  | (AuditLogBase & {
      eventType:
        | "integration.auth_failed"
        | "integration.auth_recovered"
        | "integration.credentials_updated"
        | "integration.synced";
      detail: {
        id: string;
        name: string;
        reason?: string;
        fields?: string[];
        modelCount?: number;
        // Where a credential update moved the secret (Odoo url/db, mail
        // hosts/ports/security), as `{ <field>: { from, to } }`. On a refused
        // update (`reason: "secret_required_for_new_destination"`, outcome
        // failure) it names the destination the stored secret was kept from.
        // URLs carry no userinfo or query. See lib/secret-destination.ts.
        destinationChange?: Record<string, { from: string | number; to: string | number }>;
        // MCP sync: added/removed tool names (or, past MAX_LIST_ITEMS_IN_AUDIT,
        // a { count } summary so a chatty server can't blow the 2048-byte
        // detail cap — see summarizeListForAudit() in lib/audit-list-summary.ts). "Log what changed, not only that
        // something changed" (AGENTS.md), mirroring MembershipDetail's
        // added/removed shape above.
        tools?: {
          added: string[] | { count: number };
          removed: string[] | { count: number };
          total: number;
        };
        // MCP sync, outcome "failure": the new tool list was saved (its own
        // success row), but openclaw.json could not be regenerated, so agents
        // keep the old list until the next regenerate.
        runtimeUpdate?: { applied: false; error: string };
        // Present instead of a plaintext `name` when the connection's
        // human-readable name is itself PII (an OAuth mailbox address).
        // See redactEmail(): GDPR Art. 17 forbids writing the raw address
        // into this HMAC-signed, append-only log.
        emailHash?: string;
        emailPreview?: string;
      };
    })
  | (AuditLogBase & {
      // An agent asked the internal credentials endpoint for a connection it
      // was never granted (#987). The actor is the AGENT, not a user — the
      // request comes from inside the OpenClaw container — so `actorId`
      // carries the agent id and there is no email or user id to redact.
      // `connection` deliberately carries the id alone: the name of a mailbox
      // connection is itself an address, and this row is written on a path
      // where the caller has already failed authorization.
      //
      // `destination-blocked`: the agent IS granted the connection, but the
      // stored Odoo URL / IMAP / SMTP host fails the SSRF guard under the
      // current rules (re-checked on every fetch). `field` names which one;
      // the address itself is not recorded (a mail host can be a person's
      // own domain).
      eventType: "integration.credentials_denied";
      detail: {
        agent: EntityRef;
        connection: { id: string };
        reason: "agent-unknown" | "not-granted" | "destination-blocked";
        field?: "url" | "imapHost" | "smtpHost";
      };
    })
  | (AuditLogBase & {
      // Pre-creation IMAP/SMTP credential probe (POST
      // /api/integrations/imap/test). There is no connectionId yet — the
      // connection is only created in a later step if this test succeeds —
      // so this intentionally does NOT reuse the `{ id, name }` shape above.
      // Never include the password here; the username is redacted via
      // redactEmail() when it looks like an email address.
      eventType: "integration.credentials_tested";
      detail: {
        imapHost: string;
        smtpHost: string;
        // Per-leg failure classification, present only for the leg that
        // failed — both legs always run, so a row can carry either, both, or
        // neither. This is the whole diagnostic value of a failure row: the
        // human-readable message goes into `error.message`, while these codes
        // are what an analyst can filter and count on.
        imapCode?: ProbeFailureCode;
        smtpCode?: ProbeFailureCode;
        // Present instead of a plaintext username when it looks like an email
        // address. See redactEmail() and the note on the sibling member above.
        emailHash?: string;
        emailPreview?: string;
      };
    })
  | (AuditLogBase & {
      eventType: "file.upload.staged";
      detail:
        | {
            // success: file was stored and hashed
            uploadId: string;
            filename: string;
            mimeType: string;
            sizeBytes: number;
            contentHash: string;
            agent: EntityRef;
          }
        | {
            // failure: file was rejected before an uploadId was assigned
            filename: string;
            claimedMime: string;
            reason: string;
            agent: EntityRef;
          }
        | {
            // failure: request body exceeded the size bound before it was
            // parsed, so there is no filename or claimed MIME to record
            reason: "oversize";
            agent: EntityRef;
          };
    })
  | (AuditLogBase & {
      eventType: "file.upload.attached";
      detail:
        | {
            // success: staged file materialised into a message
            uploadId: string;
            messageId: string;
            filename: string;
            agent: EntityRef;
          }
        | {
            // failure: cross-user, already-attached, or expired attachment attempt
            uploadId: string;
            reason: string;
          };
    })
  | (AuditLogBase & {
      eventType: "file.upload.expired";
      detail:
        | {
            // success: GC sweep deleted the orphaned staged file
            uploadId: string;
            filename: string;
            sizeBytes: number;
            /** Age of the file at sweep time, in seconds */
            agedSeconds: number;
            /** Correlates all files from a single GC run (OCSF metadata.correlation_uid) */
            sweepId: string;
          }
        | {
            // failure: GC sweep could not delete the orphaned staged file
            uploadId: string;
            filename: string;
            sweepId: string;
            reason: string;
          };
    })
  | (AuditLogBase & {
      // Agent → user file delivery (#703): a plugin handed a file to the user in
      // chat, creating a per-user download grant. Logged where the grant is
      // recorded (client-router's post-run artifacts.list poll). The filename is
      // the user-facing artifact name (same posture as file.upload.attached,
      // which also logs filenames); do not add the user's email or other PII here.
      eventType: "file.delivered";
      detail: {
        agent: EntityRef;
        filename: string;
        mimeType: string;
      };
    })
  | (AuditLogBase & {
      // Knowledge-base retrieval (Task 8 of the KB implementation plan): the
      // internal /api/internal/knowledge/search route audits every retrieval
      // deliberately, even though it's read-only — this is the record of
      // which documents an agent's answer drew on. `query` is intentionally
      // NOT here: a KB question can carry PII (a name, a case number), so
      // only a one-way `queryHash` is logged. `reason` is present on failure
      // rows only (agent not found, retrieval/embedding error).
      eventType: "retrieval.query";
      detail: {
        agent: EntityRef;
        queryHash: string;
        resultCount: number;
        returnedDocumentIds: EntityRef[];
        // Present (as true) on every search that included the archive, whether
        // the user asked for it or the agent retried there: it records what was
        // searched, not what the answer used, since such a search also returns
        // current passages (#858). Absent on default queries.
        includeArchived?: true;
        reason?: string;
      };
    })
  | (AuditLogBase & {
      // GET /api/agents/[agentId]/workspace-file: a browser-facing,
      // access-controlled read of a file under an agent's allowed_paths
      // (KB citation source PDFs today; the shared "agent, give me file X"
      // serve mechanism later). Audited deliberately even though it's
      // read-only (governance: which documents did a user actually open).
      // The actor is carried by the top-level `actorId` ALONE: that column is
      // pseudonymized on write (resolveActorId) so crypto-erasure can reach
      // it, whereas `detail` is stored verbatim. Never mirror a raw users.id
      // in here for query convenience (#824) — filter by actorId through
      // `resolveActorIdMatchSet` instead.
      // `document.name` is a basename ONLY — never the full path, which
      // could embed a username (AGENTS.md PII rule). `reason` is present on
      // failure rows only (outside allowed_paths, traversal/symlink escape,
      // missing file, not a regular file, oversized).
      eventType: "knowledge.source_viewed";
      detail: SourceAccessDetail;
    })
  | (AuditLogBase & {
      // The same read through the same gate as `knowledge.source_viewed`, told
      // apart by what the caller asked for: a view renders the bytes in a pane,
      // a download hands the user a copy to keep. Separate event types because
      // the governance question is separate — "who read the spec sheet" and
      // "who has the spec sheet on their own machine" are not the same
      // question, and only the second one leaves the building.
      //
      // Spelled out as its own union member rather than widening the event type
      // above: `Extract<AuditLogEntry, { eventType: "…" }>` — how the type tests
      // and every narrowing caller reach a detail shape — collapses to `never`
      // against a member whose eventType is itself a union.
      eventType: "knowledge.source_downloaded";
      detail: SourceAccessDetail;
    })
  | (AuditLogBase & {
      // Knowledge-base index management. Since #714 a reindex is asynchronous,
      // so ONE run produces TWO rows, correlated by `jobId` (the same
      // correlation pattern as `sweepId` for GC sweeps):
      //
      //   1. the admin's request        — actorType "user",   POST .../knowledge/reindex
      //   2. the run's outcome          — actorType "system", written by the index worker
      //
      // Both are needed: the request is a user action and must be attributable
      // even if the run never happens, and the outcome lands hours later in a
      // context that has no request behind it.
      //
      // `pathCount` is the number of granted folders reindexed — NOT the folder
      // paths themselves, which can embed a username (AGENTS.md PII rule).
      // `reason` is present on failure rows only (embedding endpoint
      // unconfigured, a job already running, ingest error).
      //
      // `jobId` is absent only where no job exists: nothing granted, or the
      // request was rejected before it could enqueue.
      //
      // The counters mirror IngestResult (lib/knowledge/types.ts) and are what
      // an admin judges the corpus by, so they distinguish findable from merely
      // processed: `unsearchable` files were indexed but produced no text to
      // retrieve (image-only scans), and `failed` files could not be read or
      // parsed at all. Both can be non-zero on a `success` row — the reindex
      // worked, and these are its findings. They are absent on the request row,
      // which has not counted anything yet; writing zeros there would report an
      // empty corpus for every reindex ever started. Kept flat rather than
      // nested under a `counts` object so `detail->>'indexed'` keeps answering
      // across rows written before this change — an append-only log should not
      // need a shape-version branch to query.
      //
      // Spelled out field by field rather than typed as IngestResult on
      // purpose: the obvious next counter to want is a list of the paths that
      // failed, which is precisely what this HMAC-signed row must never carry.
      // Adding a counter here has to stay a decision, not a side effect.
      //
      // `trigger` says who decided the run should happen: `manual` for an
      // admin's request, `scheduled` for the nightly reindex, `upgrade` for
      // the run Pinchy queues itself after an update changed how Office
      // documents are converted. Rows written before the schedule existed
      // carry no trigger and were all manual.
      // `sweepId` correlates one night's rows across agents (scheduled only).
      //
      // `ocr` is present only when the run sent scanned pages to a vision
      // model: the model and how much was sent, never which files.
      //
      // `unavailableFolders` counts the granted folders the run had to leave
      // out (missing, unreadable, or emptied under a nightly run); absent
      // when every folder was read.
      eventType: "knowledge.reindex";
      detail: {
        agent: EntityRef;
        pathCount: number;
        jobId?: string;
        trigger?: KbIndexJobTrigger;
        sweepId?: string;
        indexed?: number;
        skipped?: number;
        removed?: number;
        unsearchable?: number;
        failed?: number;
        archived?: number;
        // Files under the run's folders whose type the indexer cannot read (#1267). The count only: the list lives in kb_unsupported_files.
        // Since #1410 documents only; a row without `ignored` predates the split and counts non-documents here too.
        unsupported?: number;
        // Files under the run's folders that are not documents at all — programs, data, firmware (#1410). Counted apart from `unsupported`.
        ignored?: number;
        ocr?: { model: string; documents: number; pages: number; skippedPages: number };
        unavailableFolders?: number;
        // Files refused because their path no longer led to a regular file in the folder (a swapped link); also in `failed`.
        refusedFiles?: number;
        reason?: string;
      };
    })
  | (AuditLogBase & {
      eventType: "mail.sent";
      detail: RedactedEmail & {
        purpose: "invite" | "password_reset" | "test";
        /** The invite (or reset token) the email carried a link to. */
        invite?: { id: string };
      };
    })
  | (AuditLogBase & {
      eventType: "inbox.sessions_retired";
      detail: {
        // Sessions of finished inbox runs that were still in OpenClaw, removed
        // (transcript included) after their usage was recorded. `kept` ones
        // could not be removed and are tried again on the next connect.
        agent: EntityRef;
        retired: number;
        kept: number;
        sweepId: string;
      };
    })
  | (AuditLogBase & {
      eventType: "inbox.claim_reset";
      detail: {
        // The reconciliation sweep freed a stuck `processing` claim by deleting
        // its ledger row (delete-and-reclaim, #735), so the email is listed and
        // processed again. This is the sweep's only destructive act and the only
        // way an email is processed twice — it has to be attributable.
        //
        // No PII: the claim tuple is opaque provider/DB ids, never an address.
        workflow: EntityRef;
        connectionId: string;
        /** Provider immutable id (Graph id / Gmail message id). */
        providerMessageId: string;
        /** Correlates every row emitted by a single sweep run. */
        sweepId: string;
      };
    });

// ── GDPR crypto-erasure: actorId → auditPseudonym substitution ─────────────
//
// audit_log.actorId is a person's identifier (users.id, a random UUID) for
// every `actorType: "user"` row — that makes each such row personal data
// under GDPR (EDPB 01/2025), sitting in an immutable, append-only log. To
// let erasure (Art. 17) reach the audit trail without breaking its
// append-only/HMAC-signed guarantees, we never write the raw users.id for a
// user actor. Instead we substitute `users.auditPseudonym` — a random token
// whose mapping to the real user lives in the (mutable) users row. Deleting
// the user deletes that mapping: the audit rows survive (the trail is
// intact) but become unlinkable to the person (crypto-erasure, Art. 17(3) +
// data minimization).
//
// This runs BEFORE the HMAC is computed (see appendAuditLog below), so the
// chain hashes over the pseudonym consistently at write and verify time.
//
// Forward-only: rows written before this feature shipped still carry the raw
// users.id — the immutable log cannot be rewritten retroactively. Those rows
// are addressed by retention (a separate feature), not by this substitution.
// The dual read-side join in /api/audit and /api/audit/export resolves BOTH
// shapes (pseudonym for new rows, raw id for old ones) so display and
// filtering keep working across the cutover.
//
// The cache is bounded (FIFO eviction) so a long-lived process serving many
// distinct users can't grow it without limit. The userId → pseudonym mapping
// is immutable, so any entry is equally safe to drop — a re-lookup just costs
// one query. Override the cap via AUDIT_PSEUDONYM_CACHE_MAX (mirrors the
// AUDIT_VERIFY_INTERVAL_MS env pattern); the default sits comfortably above
// any realistic concurrent-user working set.
//
// NOTE for #697 (irreversible erasure): when that action lands it MUST evict
// the erased user's entry here (or clear the cache), or the mapping lingers in
// process memory until restart — a stale copy of exactly what erasure is
// meant to destroy.
const auditPseudonymCache = new Map<string, string>();

function pseudonymCacheMax(): number {
  return Number(process.env.AUDIT_PSEUDONYM_CACHE_MAX) || 10_000;
}

function cachePseudonym(actorId: string, pseudonym: string): void {
  // FIFO eviction: a Map preserves insertion order, so the first key is the
  // oldest. Only evict when a genuinely new key would push us past the cap.
  if (!auditPseudonymCache.has(actorId) && auditPseudonymCache.size >= pseudonymCacheMax()) {
    const oldest = auditPseudonymCache.keys().next().value;
    if (oldest !== undefined) auditPseudonymCache.delete(oldest);
  }
  auditPseudonymCache.set(actorId, pseudonym);
}

/** Test-only: clear the in-process actorId → pseudonym cache between tests. */
export function resetAuditPseudonymCache(): void {
  auditPseudonymCache.clear();
}

async function resolveActorId(actorType: AuditActorType, actorId: string): Promise<string> {
  // Only user actorIds are pseudonymised. An `api_key` actorId is a key id
  // (#572), an `agent`/`system` id isn't a person either — all pass through
  // unchanged, which is what this guard already did.
  if (actorType !== "user") return actorId;

  const cached = auditPseudonymCache.get(actorId);
  if (cached !== undefined) return cached;

  try {
    const [row] = await db
      .select({ auditPseudonym: users.auditPseudonym })
      .from(users)
      .where(eq(users.id, actorId));

    if (!row) {
      // Defensive fallback: no matching user (e.g. a race with deletion, or a
      // caller passing a non-user id by mistake). Keep the raw actorId rather
      // than crashing the write — audit availability outweighs pseudonymizing
      // a row we can't currently resolve. Not cached, so a later retry (once
      // the user exists) can still pick up the real pseudonym.
      console.warn(`[audit] no user found for actorId "${actorId}"; writing raw actorId`);
      return actorId;
    }

    cachePseudonym(actorId, row.auditPseudonym);
    return row.auditPseudonym;
  } catch (err) {
    console.warn(
      `[audit] pseudonym lookup failed for actorId "${actorId}"; writing raw actorId`,
      err
    );
    return actorId;
  }
}

/**
 * Read-side counterpart to the write-path substitution above: given a real
 * `users.id`, returns every value audit_log.actorId might hold for that
 * user's rows — the raw id (rows written before this feature, or if the
 * pseudonym lookup ever falls back) AND the current auditPseudonym (rows
 * written after). Callers that filter audit_log by a known user id (the
 * diagnostics collector, `/api/audit`'s `actorId=` filter, `/api/audit/export`)
 * must match against this whole set instead of the bare id, or pseudonymized
 * rows silently vanish from their results.
 *
 * Only meaningful for `actorType: "user"` rows. An `api_key` actorId is the
 * key's own id and is never pseudonymized — it identifies a machine, not a
 * person, so there's nothing to crypto-erase. Passing one here harmlessly
 * returns just that id, which is what makes filtering the trail by key id
 * work.
 *
 * When the user no longer exists (already erased), only the raw id is
 * returned — there is no pseudonym left to look up, which is the intended
 * crypto-erasure outcome for post-erasure queries by the old id.
 */
export async function resolveActorIdMatchSet(userId: string): Promise<string[]> {
  const [row] = await db
    .select({ auditPseudonym: users.auditPseudonym })
    .from(users)
    .where(eq(users.id, userId));

  if (!row) return [userId];
  return [userId, row.auditPseudonym];
}

/**
 * Append one row to the immutable, HMAC-chained audit log.
 *
 * Returns the inserted row's `{ id, rowHmac }` (via `INSERT ... RETURNING`) so
 * a caller that needs to reference the row it just wrote — e.g. the periodic
 * verify job folding its own report row into its checkpoint — can do so from
 * this call's own return value, instead of a follow-up `MAX(id)` read that
 * could race against a concurrent append. Most callers ignore the return.
 */
export async function appendAuditLog(
  entry: AuditLogEntry
): Promise<{ id: number; rowHmac: string }> {
  const secret = getOrCreateSecret("audit_hmac_secret");
  const timestamp = new Date();
  const detail = truncateDetail(entry.detail ?? null);
  const outcome = entry.outcome;
  const error = entry.error ?? null;
  const actorId = await resolveActorId(entry.actorType, entry.actorId);

  // v3 hash-chain: each row binds the rowHmac of the immediately-preceding row.
  // The write runs inside a transaction holding an advisory lock so concurrent
  // appends are serialized — otherwise two writers could read the same
  // predecessor and fork the chain, which verifyIntegrity would (correctly) then
  // flag as tampering.
  return db.transaction(async (tx) => {
    const lockAcquireStart = Date.now();
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${AUDIT_CHAIN_LOCK_KEY})`);
    const lockAcquiredAt = Date.now();
    const lockWaitMs = lockAcquiredAt - lockAcquireStart;
    if (lockWaitMs >= LOCK_WAIT_WARN_THRESHOLD_MS) {
      const slot = claimLockWaitWarnSlot(lockAcquiredAt);
      if (slot.write) {
        console.warn(
          `[audit] appendAuditLog waited ${lockWaitMs}ms to acquire the audit chain lock` +
            (slot.suppressed > 0
              ? ` (${slot.suppressed} similar warning${slot.suppressed === 1 ? "" : "s"} suppressed since the last one)`
              : "")
        );
      }
    }

    const [prev] = await tx
      .select({ rowHmac: auditLog.rowHmac })
      .from(auditLog)
      .orderBy(desc(auditLog.id))
      .limit(1);
    const prevHmac = prev?.rowHmac ?? null;

    const rowHmac = computeRowHmacV3(secret, {
      timestamp,
      eventType: entry.eventType,
      actorType: entry.actorType,
      actorId,
      resource: entry.resource ?? null,
      detail,
      outcome,
      error,
      prevHmac,
    });

    const inserted = await tx
      .insert(auditLog)
      .values({
        timestamp,
        actorType: entry.actorType,
        actorId,
        eventType: entry.eventType,
        resource: entry.resource ?? null,
        detail,
        version: 3,
        outcome,
        error,
        rowHmac,
        prevHmac,
      })
      .returning({ id: auditLog.id, rowHmac: auditLog.rowHmac });

    // INSERT ... RETURNING always yields exactly one row; guard defensively so
    // the { id, rowHmac } return contract never silently degrades to undefined.
    const row = inserted[0];
    if (!row) throw new Error("[audit] insert returned no row");
    return row;
  });
}

interface VerifyResult {
  valid: boolean;
  totalChecked: number;
  invalidIds: number[];
  // v3 chain links that don't point at their predecessor's rowHmac — evidence
  // of a deleted (middle) row or a reordering, distinct from field tampering.
  // Also the window's first row when the caller says its predecessor broke
  // (`seedPredecessorBroken`); that row can be in `invalidIds` as well.
  chainBreakIds: number[];
  // Rows whose signature verifies under the SUPERSEDED signing secret rather
  // than the active one — an operator pinned AUDIT_HMAC_SECRET on an install
  // that had been signing with the generated file secret. These rows are
  // authentic and unmodified, so they are not integrity violations and do not
  // clear `valid`. They are reported separately and never folded into the
  // healthy rows, so the rotation stays visible. See getPreviousSecret().
  // Only a contiguous prefix of the chain can land here: an old-key row after a
  // row that verified under the active key is forged (the old key file outlives
  // a rotation) and goes to `invalidIds` instead.
  previousKeyIds: number[];
}

type AuditLogRow = typeof auditLog.$inferSelect;

/**
 * Which key a stored row's signature verifies under, recomputed from the row as
 * it is now:
 *
 * - `"active"`: the current signing key.
 * - `"previous"`: the key an operator superseded by pinning AUDIT_HMAC_SECRET
 *   (`getPreviousSecret`), and not the active one.
 * - `"neither"`: no key this instance holds. Either the row was altered after it
 *   was signed, or the key that signed it is no longer held (removed key file, a
 *   second rotation). The two look identical without that key.
 * - `"unknown-version"`: a row version no verifier knows. `verifyIntegrity`
 *   reports such a row as invalid under every key, so it is not a key question.
 * - `"missing"`: there is no such row.
 *
 * Legacy v1/v2 rows are signed with the same audit secret as v3 (only the
 * payload shape differs), so they classify by key exactly like v3 rows, as they
 * do in `verifyIntegrity`.
 */
export type AuditRowKey = "active" | "previous" | "neither" | "unknown-version" | "missing";

function classifyRowKey(entry: AuditLogRow): Exclude<AuditRowKey, "missing"> {
  const verifier = ROW_HMAC_VERIFIERS[entry.version];
  if (!verifier) return "unknown-version";
  const fields = {
    timestamp: entry.timestamp,
    eventType: entry.eventType,
    actorType: entry.actorType,
    actorId: entry.actorId,
    resource: entry.resource,
    detail: entry.detail,
    outcome: (entry.outcome ?? "success") as "success" | "failure",
    error: entry.error as { message: string } | null,
    prevHmac: entry.prevHmac,
  };
  if (verifier(getOrCreateSecret("audit_hmac_secret"), fields) === entry.rowHmac) return "active";
  const previousSecret = getPreviousSecret("audit_hmac_secret");
  if (previousSecret && verifier(previousSecret, fields) === entry.rowHmac) return "previous";
  return "neither";
}

/**
 * Read the stored row `id` once and answer both questions a verifier resuming
 * after it needs: its rowHmac as stored now, and which key it verifies under
 * (see `AuditRowKey`). One read, so the row can't change between the two.
 */
export async function readAuditRowKey(
  id: number
): Promise<{ key: AuditRowKey; rowHmac: string | null }> {
  const [entry] = await db.select().from(auditLog).where(eq(auditLog.id, id)).limit(1);
  if (!entry) return { key: "missing", rowHmac: null };
  return { key: classifyRowKey(entry), rowHmac: entry.rowHmac };
}

/**
 * The `seedActiveKeySeen` for a window that follows a row of class `key`.
 *
 * Only a row that positively verifies under the previous key says the key change
 * hasn't happened yet, so only `"previous"` keeps the old key open. A row that
 * verifies under neither key or has an unknown version was either altered or
 * signed by a key retired since; both mean the change already happened, so they
 * close it (fail closed). Reading them as "not the active key, so not rotated
 * yet" let content-only tampering of that one row re-open the old key for
 * everything after it. `"missing"` means there is no row before the window: it
 * starts the chain, and nothing has been seen.
 *
 * Whether the row is still the row a caller verified earlier is a separate
 * question this can't answer; the incremental sweep compares its rowHmac with
 * the one it remembered.
 */
export function keyChangeSeenAfter(key: AuditRowKey): boolean {
  return key !== "previous" && key !== "missing";
}

/**
 * Had the active key already signed a row by the time the row at `fromId` was
 * written? The seed for a partial-range verification that starts at `fromId`.
 *
 * Answers from the row immediately before `fromId` (the greatest existing id
 * below it), by the same rule the incremental sweep applies to its checkpoint
 * row (`keyChangeSeenAfter`): only a predecessor that verifies under the
 * previous key and not the active one answers false, and so does having no
 * predecessor at all.
 *
 * That is a context, not a proof. Whether the predecessor itself is authentic,
 * and where in the log the key really changed, only a verification from the
 * first row establishes.
 */
export async function isActiveKeySeenBefore(fromId: number): Promise<boolean> {
  const [entry] = await db
    .select()
    .from(auditLog)
    .where(lt(auditLog.id, fromId))
    .orderBy(desc(auditLog.id))
    .limit(1);
  return keyChangeSeenAfter(entry ? classifyRowKey(entry) : "missing");
}

// Rows processed per fetch. The whole audit_log can grow unbounded, so loading
// it all at once (the old behavior) risked OOM-ing the process on a large table.
// Keyset pagination caps resident memory to one page regardless of table size.
const VERIFY_PAGE_SIZE = 5000;

export async function verifyIntegrity(
  fromId?: number,
  toId?: number,
  opts?: {
    pageSize?: number;
    // Expected prevHmac of the FIRST row in the [fromId, toId] window. Without
    // it, the first row of a bounded range is treated as a chain root and its
    // own prevHmac is never compared against anything — the exact gap an
    // incremental verifier (resuming from a checkpoint at fromId-1) must
    // close, since that boundary link is otherwise never checked by any call.
    // `null` asserts the row is the true genesis (no predecessor); `undefined`
    // (the default, omitting the option) preserves the pre-existing
    // unchecked-root behavior for existing callers.
    seedPrevHmac?: string | null;
    // Whether a row BEFORE this window already verified under the active key.
    // The previous signing key is only acceptable for the rows that pre-date
    // the rotation, and a windowed verifier cannot see that from its own rows:
    // a window of forged old-key rows that follows an active-key checkpoint
    // would otherwise look like a legitimate pre-rotation prefix. An
    // incremental verifier derives this from its checkpoint row and passes it
    // here; omitted (the default) means "the window starts at the chain's
    // beginning", which is correct for a full-range verification.
    seedActiveKeySeen?: boolean;
    // The row BEFORE this window is no longer the row the caller verified: it
    // was deleted, or its rowHmac changed. `seedPrevHmac` can't see that, since
    // the first row's link still matches the value the caller remembered. The
    // first row's link to its real predecessor is broken all the same, so it is
    // reported in `chainBreakIds` whatever its row version and whatever its own
    // signature says. A first row that also fails its signature (or has an
    // unknown version) is in `invalidIds` too: the two findings are independent.
    //
    // That matters with `seedActiveKeySeen: true`, which a caller that lost its
    // predecessor passes to fail closed: an earlier-key first row then fails
    // its signature, and without this the deletion would only show up as that
    // row being "changed". The option does not touch the key context itself;
    // that is `seedActiveKeySeen`'s job.
    seedPredecessorBroken?: boolean;
  }
): Promise<VerifyResult> {
  const secret = getOrCreateSecret("audit_hmac_secret");
  // Resolved once: the key an operator superseded by pinning AUDIT_HMAC_SECRET,
  // or null on the overwhelming majority of installs that never rotated.
  const previousSecret = getPreviousSecret("audit_hmac_secret");
  const pageSize = opts?.pageSize ?? VERIFY_PAGE_SIZE;
  const hasSeed = opts !== undefined && Object.prototype.hasOwnProperty.call(opts, "seedPrevHmac");

  const invalidIds: number[] = [];
  const chainBreakIds: number[] = [];
  const previousKeyIds: number[] = [];
  let totalChecked = 0;
  // Set once a row verifies under the ACTIVE key. Carried across pages: the
  // previous key is only acceptable before the first such row.
  let activeKeySeen = opts?.seedActiveKeySeen ?? false;
  // rowHmac of the previous row in range; undefined before the first row so the
  // first row in a partial range isn't chain-checked against a missing
  // predecessor — UNLESS seedPrevHmac was supplied, in which case it seeds the
  // expected predecessor for the boundary row instead of leaving it unchecked.
  // Carried ACROSS pages so a chain break that straddles a page boundary is
  // still detected.
  let prevRowHmac: string | null | undefined = hasSeed ? (opts?.seedPrevHmac ?? null) : undefined;
  // Cleared after the first row of the window, not the first row of each page.
  let predecessorBroken = opts?.seedPredecessorBroken ?? false;
  // Exclusive lower-bound cursor for keyset pagination. Undefined on the first
  // page (which honors `fromId`); afterwards it advances past the last id seen.
  let cursor: number | undefined = undefined;

  for (;;) {
    const conditions = [];
    if (cursor !== undefined) conditions.push(gt(auditLog.id, cursor));
    else if (fromId !== undefined) conditions.push(gte(auditLog.id, fromId));
    if (toId !== undefined) conditions.push(lte(auditLog.id, toId));

    const page = await db
      .select()
      .from(auditLog)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(auditLog.id))
      .limit(pageSize);

    if (page.length === 0) break;

    for (const entry of page) {
      totalChecked++;
      // Taken before any `continue` below, so it can only ever apply to the
      // window's first row.
      const linkKnownBroken = predecessorBroken;
      predecessorBroken = false;
      // The break to this row's real predecessor is known from outside the
      // window, not read from the row, so it is reported whatever the row's own
      // signature says. A row that also fails its signature is in both lists.
      if (linkKnownBroken) chainBreakIds.push(entry.id);
      const verifier = ROW_HMAC_VERIFIERS[entry.version];
      if (!verifier) {
        invalidIds.push(entry.id);
        prevRowHmac = entry.rowHmac;
        continue;
      }

      const fields = {
        timestamp: entry.timestamp,
        eventType: entry.eventType,
        actorType: entry.actorType,
        actorId: entry.actorId,
        resource: entry.resource,
        detail: entry.detail,
        outcome: (entry.outcome ?? "success") as "success" | "failure",
        error: entry.error as { message: string } | null,
        prevHmac: entry.prevHmac, // v3 verifier uses this; v1/v2 ignore it
      };

      let signatureOk = verifier(secret, fields) === entry.rowHmac;
      if (signatureOk) {
        // The rotation has happened by this row. From here on the superseded
        // key is no longer acceptable (see below).
        activeKeySeen = true;
      } else if (
        // Only rows that fail under the ACTIVE key are retried, so an
        // unrotated install pays nothing and a rotated one pays one extra HMAC
        // per legacy row. A row that verifies under neither key is tampering,
        // and the fallback must not launder it into the previous-key bucket.
        //
        // The previous key is only trusted for the PREFIX of the chain that
        // pre-dates the rotation. Its file stays in the secrets volume after a
        // rotation (typically one done because the old key leaked), so anyone
        // with DB write access and that file could re-sign any row, including
        // rows written after the rotation, and have it verify. Once a row has
        // verified under the active key, an old-key row is therefore invalid.
        !activeKeySeen &&
        previousSecret &&
        verifier(previousSecret, fields) === entry.rowHmac
      ) {
        previousKeyIds.push(entry.id);
        signatureOk = true;
      }

      if (!signatureOk) {
        invalidIds.push(entry.id);
      } else if (
        !linkKnownBroken &&
        entry.version >= 3 &&
        prevRowHmac !== undefined &&
        entry.prevHmac !== prevRowHmac
      ) {
        // The row's own HMAC is intact, but its chain link no longer matches the
        // preceding row — a row between them was deleted, or the rows were
        // reordered. The per-row HMAC alone can't catch this.
        chainBreakIds.push(entry.id);
      }

      prevRowHmac = entry.rowHmac;
    }

    // A short page is the last page; stop before issuing an empty follow-up.
    if (page.length < pageSize) break;
    cursor = page[page.length - 1].id;
  }

  return {
    // previousKeyIds is deliberately absent: a row signed under the superseded
    // key is authentic and unmodified. Clearing `valid` for it would restore
    // the exact defect this bucket exists to fix — a key rotation reported as
    // tampering.
    valid: invalidIds.length === 0 && chainBreakIds.length === 0,
    totalChecked,
    invalidIds,
    chainBreakIds,
    previousKeyIds,
  };
}
