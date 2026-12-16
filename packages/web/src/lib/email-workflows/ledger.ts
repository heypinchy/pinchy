import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "@/db";
import { processedEmails } from "@/db/schema";
import type { ProcessedEmailOutcome } from "@/lib/email-workflows/types";

export interface ClaimInput {
  workflowId: string;
  connectionId: string;
  providerMessageId: string;
  messageIdHeader?: string;
}

/**
 * Atomically claim an email for a workflow. Returns the new ledger row's id iff
 * THIS caller won the claim and should process the email; null if it was already
 * claimed. The dispatcher uses the returned id as the notification's `sourceId`.
 *
 * The claim is an `INSERT ... ON CONFLICT DO NOTHING` on the unique key
 * `(workflowId, connectionId, providerMessageId)` — the same idempotency pattern
 * as `channel_messages`. This makes a cursor-loss resync safe: the reconciliation
 * sweep re-discovers the email, but the ledger rejects the re-claim, so it is
 * never processed twice. The dedup decision is deterministic code, never the LLM.
 */
export async function claimEmail(input: ClaimInput): Promise<string | null> {
  const rows = await db
    .insert(processedEmails)
    .values({
      workflowId: input.workflowId,
      connectionId: input.connectionId,
      providerMessageId: input.providerMessageId,
      messageIdHeader: input.messageIdHeader ?? null,
      status: "processing",
    })
    .onConflictDoNothing({
      target: [
        processedEmails.workflowId,
        processedEmails.connectionId,
        processedEmails.providerMessageId,
      ],
    })
    .returning({ id: processedEmails.id });
  return rows[0]?.id ?? null;
}

/**
 * Of a set of candidate provider ids, return those this (workflow, connection)
 * already has a ledger row for — the cheap poll's skip set. Any status counts:
 * a terminal row is done, a `processing` row is in flight, and re-hydrating
 * either is wasted provider I/O because the re-claim would only
 * `onConflictDoNothing`. A candidate absent here is genuinely new.
 *
 * Scoped to BOTH key columns (design D3: the claim key is per workflow × per
 * connection), and bounded to the candidate ids so the query never scans the
 * whole ledger. An empty candidate list short-circuits — no pointless `IN ()`.
 */
export async function listProcessedProviderMessageIds(
  workflowId: string,
  connectionId: string,
  candidateIds: string[]
): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set();
  const rows = await db
    .select({ providerMessageId: processedEmails.providerMessageId })
    .from(processedEmails)
    .where(
      and(
        eq(processedEmails.workflowId, workflowId),
        eq(processedEmails.connectionId, connectionId),
        inArray(processedEmails.providerMessageId, candidateIds)
      )
    );
  return new Set(rows.map((r) => r.providerMessageId));
}

export type FinalizeStatus = "done" | "no_action" | "failed";

export interface FinalizeInput {
  /** The claim's ledger row id, exactly as returned by {@link claimEmail}. */
  id: string;
  status: FinalizeStatus;
  outcome?: ProcessedEmailOutcome;
  runId?: string;
}

/**
 * Mark a claimed email's ledger row with its terminal status and outcome. Called
 * by the isolated agent run when it finishes (draft created / nothing to do /
 * failed). Pinned to the claim's **row id** — the id {@link claimEmail} handed
 * the winning caller — not the reusable claim tuple.
 *
 * The row id (not the tuple) is load-bearing because the reconciliation sweep
 * uses delete-and-reclaim (#735): a stuck row is DELETEd and its claim tuple is
 * re-claimed as a *fresh* row. Matching finalize on the tuple would let a slow,
 * superseded run terminalize that fresh claim with its stale outcome. Matching
 * on the id instead means a superseded run's finalize hits zero rows and takes
 * the loud-throw path below, leaving the live claim untouched.
 *
 * finalize only ever transitions `processing` → terminal: the WHERE clause also
 * pins `status = 'processing'`, so a zero-row update means finalize-before-claim,
 * a duplicate finalize of an already-terminal row, or a superseded claim. All are
 * bugs and none may silently overwrite a recorded outcome — we throw instead.
 */
export async function finalizeEmail(input: FinalizeInput): Promise<void> {
  const rows = await db
    .update(processedEmails)
    .set({
      status: input.status,
      outcome: input.outcome ?? null,
      runId: input.runId ?? null,
      finalizedAt: new Date(),
    })
    .where(and(eq(processedEmails.id, input.id), eq(processedEmails.status, "processing")))
    .returning({ id: processedEmails.id });
  if (rows.length === 0) {
    throw new Error(
      `finalizeEmail: no processing ledger row ${input.id} — already finalized, never claimed, or superseded by a reconciliation reset?`
    );
  }
}

/**
 * Give a claim back because its run never started, so the next sweep can take
 * the email again. Pinned to the row id and to `processing`, like
 * {@link finalizeEmail}: a superseded claim or a terminal row stays untouched.
 */
export async function releaseClaim(id: string): Promise<void> {
  await db
    .delete(processedEmails)
    .where(and(eq(processedEmails.id, id), eq(processedEmails.status, "processing")));
}

/** The claim tuple of a reset row, enough for the sweep to re-list and audit it. */
export interface StuckClaimKey {
  workflowId: string;
  connectionId: string;
  providerMessageId: string;
}

/**
 * Un-stick claims that never reached a terminal status. A row is stuck in
 * `processing` when its run deferred without releasing the claim (#717's
 * {@link RunDeferredError}, e.g. a used-up budget) or the dispatch crashed after the claim but before
 * finalize. Left alone, such a row is a permanent gap: the ledger's unique claim
 * key blocks any re-claim, so the email is never retried.
 *
 * The fix is **delete-and-reclaim**: DELETE processing rows older than
 * `graceMs`, freeing the claim key so the reconciliation sweep's re-list re-runs
 * the email through the normal `claimEmail` path (design §8, "stuck `processing`
 * past timeout reset by reconciliation"). We delete rather than flip status
 * because `onConflictDoNothing` re-claims only when the key row is absent; a
 * never-finalized claim carries no recorded outcome, so nothing is lost.
 *
 * `graceMs` MUST exceed the run timeout so a legitimately in-flight run is never
 * reset out from under itself — at-least-once still permits a duplicate run on a
 * genuinely-slow row, caught by the action layer's real-world dedup (design D4).
 * Terminal rows (`done`/`no_action`/`failed`) are never touched, however old.
 *
 * Returns the deleted rows' claim tuples so the caller can re-list them and
 * write one audit row per reset (with a shared `sweepId`).
 */
export async function resetStuckProcessingEmails(graceMs: number): Promise<StuckClaimKey[]> {
  const cutoff = new Date(Date.now() - graceMs);
  return db
    .delete(processedEmails)
    .where(and(eq(processedEmails.status, "processing"), lt(processedEmails.claimedAt, cutoff)))
    .returning({
      workflowId: processedEmails.workflowId,
      connectionId: processedEmails.connectionId,
      providerMessageId: processedEmails.providerMessageId,
    });
}
