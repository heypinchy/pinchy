import { NextResponse } from "next/server";
import { isUuid } from "@/lib/uuid";
import { and, eq, inArray } from "drizzle-orm";

import { db } from "@/db";
import { agents, emailWorkflows, emailWorkflowConnections, users } from "@/db/schema";
import { withAuth } from "@/lib/api-auth";
import { parseRequestBody } from "@/lib/api-validation";
import { updateAutomationSchema, editAutomationSchema } from "@/lib/schemas/automations";
import { scrubEmails } from "@/lib/audit";
import { deferAuditLog } from "@/lib/audit-deferred";
import { canManageAgentWorkflows } from "@/lib/email-workflows/authz";
import {
  arePersonalAutomationsPausedFor,
  MEMBER_AUTOMATIONS_DISABLED,
} from "@/lib/instance-policy";
import { BUDGET_EXHAUSTED_AUTOMATION, getExhaustedBlockingBudget } from "@/lib/budgets";
import { getAgentWithAccess } from "@/lib/agent-access";
import { findUnreadableConnectionIds } from "@/lib/email-workflows/connection-access";

type RouteContext = { params: Promise<{ id: string }> };

/**
 * Order-independent JSON serialization for comparing two filter objects: the
 * stored filter (jsonb, key order set by Postgres) against the freshly parsed
 * one (key order set by the request). Sorting keys makes "did the filter change"
 * a value comparison, not an accident of key order. Arrays keep their order —
 * reordering `from`/`subjectContains` is a real, intended change.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  // Object.entries (not keys + obj[k]) so there is no computed member access to
  // flag as an injection sink — every value comes straight from the pair.
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`)
    .join(",")}}`;
}

/**
 * The one answer both routes give for a workflow the caller may not have: the
 * same 404 an id that matches nothing gets.
 *
 * **This route's verdict differs from the agent-keyed Automations routes, and
 * deliberately so** (#880). There, `resolveWorkflowAgent` keeps a 403 for an
 * agent the caller can SEE but may not manage — a shared agent in their sidebar,
 * where "not found" would be false and would send them checking the id instead
 * of asking an admin. Here the resource is the WORKFLOW, and that middle state
 * does not exist: `GET /api/automations` asks this same `canManageAgentWorkflows`
 * — behind a visibility gate, so strictly more than this route asks — and nobody
 * refused here could have passed it there. Every caller who reaches this refusal
 * is therefore one who cannot enumerate the workflow at all, which is squarely
 * the oracle case of the criterion on `getAgentWithAccess`: a distinguishable
 * error is fine when the caller can already enumerate the resource, and an oracle
 * when they cannot.
 *
 * The implication runs one way only, and the gap is what this route is for. An
 * ADMIN passes the scope gate on a colleague's personal agent and is still
 * refused by `GET /api/automations`, which runs the visibility gate first — so
 * they can stop a workflow whose id they already hold without ever being able to
 * find one. Read and manage come apart exactly there, and it is not a hole in the
 * reasoning above: that case describes who gets THROUGH, never who gets this 404.
 * See `canManageAgentWorkflows` for the verdict, and
 * `__tests__/security/workflow-scope-gate-callers.test.ts` for what keeps the
 * split from spreading to a third caller.
 *
 * It costs nothing: a caller who gets this never sees the workflow in any list
 * either, so there is no state in which 403 would have told them something they
 * could act on.
 */
function workflowNotFound() {
  return NextResponse.json({ error: "Workflow not found" }, { status: 404 });
}

/**
 * Load a workflow together with the ownership fields of its agent — everything
 * the scope gate and the audit snapshot need, in one round trip. Returns
 * undefined when the id is malformed or matches nothing.
 */
async function loadWorkflowWithAgent(id: string) {
  // email_workflows.id is a uuid column: a malformed id (a typo, a probe) would
  // throw a cast error (500). It definitionally matches no workflow — a 404.
  if (!isUuid(id)) return undefined;
  const [row] = await db
    .select({
      id: emailWorkflows.id,
      name: emailWorkflows.name,
      enabled: emailWorkflows.enabled,
      // Editable fields — the before-image the PUT diff and audit snapshot read.
      // PATCH/DELETE ignore them; carrying them costs nothing on the same row.
      filter: emailWorkflows.filter,
      action: emailWorkflows.action,
      sweepWindowDays: emailWorkflows.sweepWindowDays,
      agentId: emailWorkflows.agentId,
      agentName: agents.name,
      agentDeletedAt: agents.deletedAt,
      isPersonal: agents.isPersonal,
      ownerId: agents.ownerId,
      // The OWNER's role, not the caller's: an admin stopping a member's
      // runaway automation acts on a workflow the member policy still governs.
      ownerRole: users.role,
    })
    .from(emailWorkflows)
    .innerJoin(agents, eq(agents.id, emailWorkflows.agentId))
    .leftJoin(users, eq(users.id, agents.ownerId))
    .where(eq(emailWorkflows.id, id));
  return row;
}

/**
 * PATCH /api/automations/[id] — flip a workflow's `enabled` state. This is the
 * human-gated activation step "propose, don't self-activate" reserves for a
 * person: a created workflow sits disabled until a reviewer turns it on here.
 * Scope RULE matches create (own personal agent → member; shared → admin); the
 * refusal does not — see `workflowNotFound`.
 *
 * `status` is deliberately untouched — it is a health signal the dispatcher
 * writes (pending→active/error), not a field this route owns; the loader gates
 * dispatch on `enabled` alone, so the next clean sweep flips a freshly enabled
 * workflow to `active` on its own.
 */
export const PATCH = withAuth<RouteContext>(async (request, { params }, session) => {
  const { id } = await params;
  const parsed = await parseRequestBody(updateAutomationSchema, request);
  if ("error" in parsed) return parsed.error;
  const { enabled } = parsed.data;

  const workflow = await loadWorkflowWithAgent(id);
  if (!workflow) return workflowNotFound();
  // A soft-deleted agent's workflow is as gone as the agent: the list hides it,
  // so enabling it here would switch on something nobody can see.
  if (workflow.agentDeletedAt) return workflowNotFound();
  if (!canManageAgentWorkflows(workflow, { id: session.user.id!, role: session.user.role })) {
    return workflowNotFound();
  }

  // No-op toggle: nothing changed, so nothing to record. Return 200 (idempotent)
  // without an audit row — an unchanged state is not an event.
  if (workflow.enabled === enabled) {
    return NextResponse.json({ id, enabled });
  }

  // Switching OFF is always allowed — stopping is never what the policy is
  // against. Switching ON is refused while the policy pauses this agent's
  // automations, for an admin too: the loader would still skip it, so the
  // answer would be a workflow that reads "enabled" and never runs.
  if (enabled && (await arePersonalAutomationsPausedFor(workflow, workflow.ownerRole))) {
    return NextResponse.json(MEMBER_AUTOMATIONS_DISABLED, { status: 403 });
  }
  // The same holds for a used-up blocking budget: the sweep skips the agent
  // until the month rolls over or an admin raises the budget.
  if (enabled && (await getExhaustedBlockingBudget(workflow.agentId))) {
    return NextResponse.json(BUDGET_EXHAUSTED_AUTOMATION, { status: 403 });
  }

  await db
    .update(emailWorkflows)
    .set({ enabled, updatedAt: new Date() })
    .where(eq(emailWorkflows.id, id));

  deferAuditLog({
    actorType: "user",
    actorId: session.user.id!,
    eventType: "email_workflow.updated",
    resource: `email_workflow:${id}`,
    outcome: "success",
    detail: { changes: { enabled: { from: workflow.enabled, to: enabled } } },
  });

  return NextResponse.json({ id, enabled });
});

/**
 * PUT /api/automations/[id] — edit a workflow's editable representation in place
 * (the Automations edit form). Replaces name / filter / action / sweepWindowDays
 * and reconciles the mailbox set. Same scope gate and same email-read connection
 * gate as create (a workflow must never point at a mailbox its agent can't read),
 * so the two write paths accept exactly the same shapes.
 *
 * Activation is deliberately untouched: `enabled`/`status` are not fields here.
 * Editing substance never implicitly flips a workflow on or off — that stays the
 * PATCH toggle's explicit, human-gated job.
 *
 * Connection reconciliation is a DIFF, not a rewrite: a mailbox kept across the
 * edit keeps its `sinceTs` watermark (rewriting it would make an enabled
 * reconciler re-list or skip mail across the gap) unless the trigger filter
 * changed, in which case it restarts at `now` (mail the old filter rejected has
 * no ledger row, so a widened filter would otherwise act on old mail), a newly added mailbox is
 * stamped at `now` (never retroactively sweeps history, same rule as create),
 * and a removed one is dropped.
 */
export const PUT = withAuth<RouteContext>(async (request, { params }, session) => {
  const { id } = await params;
  const parsed = await parseRequestBody(editAutomationSchema, request);
  if ("error" in parsed) return parsed.error;
  const { name, filter, action, connectionIds, sweepWindowDays } = parsed.data;

  // Same refusal as PATCH and DELETE — see `workflowNotFound`. This route was
  // written before #880 settled that verdict and originally answered 403 here,
  // which is the existence oracle that decision closed: read and manage
  // coincide for a workflow, so a caller who fails this gate cannot enumerate
  // the workflow anywhere, and a distinguishable refusal is the only way they
  // could learn the id is real.
  const workflow = await loadWorkflowWithAgent(id);
  if (!workflow) return workflowNotFound();

  // Unlike its two neighbours, this handler runs the VISIBILITY gate as well —
  // it is deliberately NOT in `UNGATED_CALLERS` (see
  // `__tests__/security/workflow-scope-gate-callers.test.ts`).
  //
  // The exemption PATCH and DELETE hold is written narrowly on purpose: an admin
  // holding a workflow id from the audit trail must be able to STOP standing
  // autonomous authority even on an agent they cannot see, and a read gate would
  // remove that emergency stop. Stopping is the entire warrant.
  //
  // Editing is not stopping. `canManageAgentWorkflows` admits ANY admin on ANY
  // agent, so without this gate an admin could rewrite the instruction of a
  // workflow on a colleague's personal agent — changing what somebody's private
  // agent does with their private mail, on an agent every other surface withholds
  // from them. That is the #880 reach, arriving through a new door.
  //
  // Its refusal is collapsed into ours rather than returned: `getAgentWithAccess`
  // answers `{error: "Agent not found"}`, and a body that differs from the one an
  // unknown workflow id gets would itself confirm the id is real.
  const agentOrError = await getAgentWithAccess(
    workflow.agentId,
    session.user.id!,
    session.user.role
  );
  //
  // Only the 404 is collapsed. The gate's other refusal — a 403 for a personal
  // agent its admin has switched off — is only ever reached by the agent's
  // OWNER, who can see it, so it confirms nothing and says why. Turning it into
  // "workflow not found" would tell them the thing does not exist.
  if (agentOrError instanceof NextResponse) {
    return agentOrError.status === 404 ? workflowNotFound() : agentOrError;
  }

  if (!canManageAgentWorkflows(workflow, { id: session.user.id!, role: session.user.role })) {
    return workflowNotFound();
  }

  // Editing is authoring, so it answers to the same policy as creating
  // (POST /api/automations): while member automations are off, a member may
  // switch theirs off or delete them, not reshape them. No budget check here —
  // that gates switching ON (PATCH), and an edit never changes `enabled`.
  if (await arePersonalAutomationsPausedFor(workflow, workflow.ownerRole)) {
    return NextResponse.json(MEMBER_AUTOMATIONS_DISABLED, { status: 403 });
  }

  const requestedConnectionIds = [...new Set(connectionIds)];
  const missing = await findUnreadableConnectionIds(workflow.agentId, requestedConnectionIds);
  if (missing.length > 0) {
    return NextResponse.json(
      { error: `The agent has no email access to connection(s): ${missing.join(", ")}` },
      { status: 400 }
    );
  }

  const currentConnRows = await db
    .select({ connectionId: emailWorkflowConnections.connectionId })
    .from(emailWorkflowConnections)
    .where(eq(emailWorkflowConnections.workflowId, id));
  const currentConnIds = currentConnRows.map((r) => r.connectionId);
  const afterSet = new Set(requestedConnectionIds);
  const beforeSet = new Set(currentConnIds);
  const toAdd = requestedConnectionIds.filter((c) => !beforeSet.has(c));
  const toRemove = currentConnIds.filter((c) => !afterSet.has(c));

  // Field-level diff so a reviewer sees WHAT changed, not merely that it did
  // (AGENTS.md). `changedFields` is the complete, PII-safe list of what moved;
  // `changes` carries the before/after only for the fields that are safe to
  // print — the name (scrubbed) and the sweep window. `action` and `filter` can
  // carry email addresses, so they are named in `changedFields` but never dumped
  // into the append-only, HMAC-signed log. Connection membership is logged as an
  // added/removed id diff (AGENTS.md: log the diff, not the final count).
  const changedFields: string[] = [];
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (workflow.name !== name) {
    changedFields.push("name");
    changes.name = { from: scrubEmails(workflow.name), to: scrubEmails(name) };
  }
  if (workflow.action !== action) changedFields.push("action");
  const filterChanged = stableStringify(workflow.filter) !== stableStringify(filter);
  if (filterChanged) changedFields.push("filter");
  if (workflow.sweepWindowDays !== sweepWindowDays) {
    changedFields.push("sweepWindowDays");
    changes.sweepWindowDays = { from: workflow.sweepWindowDays, to: sweepWindowDays };
  }
  const connectionsChanged = toAdd.length > 0 || toRemove.length > 0;
  if (connectionsChanged) changedFields.push("connections");

  // No-op edit: nothing actually differs, so nothing to write or record. Return
  // 200 (idempotent) without touching the row — mirrors the PATCH no-op, and
  // leaves every kept watermark exactly where it was.
  if (changedFields.length === 0) {
    return NextResponse.json({ id, name });
  }

  const now = new Date();
  await db.transaction(async (tx) => {
    await tx
      .update(emailWorkflows)
      .set({ name, filter, action, sweepWindowDays, updatedAt: now })
      .where(eq(emailWorkflows.id, id));
    if (toRemove.length) {
      await tx
        .delete(emailWorkflowConnections)
        .where(
          and(
            eq(emailWorkflowConnections.workflowId, id),
            inArray(emailWorkflowConnections.connectionId, toRemove)
          )
        );
    }
    if (toAdd.length) {
      await tx
        .insert(emailWorkflowConnections)
        .values(toAdd.map((connectionId) => ({ workflowId: id, connectionId, sinceTs: now })))
        // (workflow_id, connection_id) is the composite PK. A concurrent edit that
        // linked the same mailbox first would otherwise make this insert throw a
        // duplicate-key 500. The add is idempotent — the row already exists with
        // its own watermark, which we must not stomp — so skip the conflicting one.
        .onConflictDoNothing();
    }
    // Kept connections keep their watermark — unless the trigger changed. The
    // dispatcher filters before it claims a ledger row, so mail the old filter
    // rejected has no row, and a sweep re-lists sweepWindowDays back. A kept
    // watermark would let a widened filter act on that old mail (design: no
    // retroactive action). Reset it to the edit time, like a newly added mailbox.
    if (filterChanged) {
      const kept = requestedConnectionIds.filter((c) => beforeSet.has(c));
      if (kept.length) {
        await tx
          .update(emailWorkflowConnections)
          .set({ sinceTs: now })
          .where(
            and(
              eq(emailWorkflowConnections.workflowId, id),
              inArray(emailWorkflowConnections.connectionId, kept)
            )
          );
      }
    }
  });

  deferAuditLog({
    actorType: "user",
    actorId: session.user.id!,
    eventType: "email_workflow.updated",
    resource: `email_workflow:${id}`,
    outcome: "success",
    detail: {
      workflow: { id, name: scrubEmails(name) },
      agent: { id: workflow.agentId, name: workflow.agentName },
      changedFields,
      changes,
      ...(connectionsChanged ? { connections: { added: toAdd, removed: toRemove } } : {}),
    },
  });

  return NextResponse.json({ id, name });
});

/**
 * DELETE /api/automations/[id] — reject/remove a workflow. The FK cascade drops
 * its connection rows and ledger entries with it. Scope RULE matches create; the
 * refusal does not — see `workflowNotFound`.
 */
export const DELETE = withAuth<RouteContext>(async (_request, { params }, session) => {
  const { id } = await params;

  const workflow = await loadWorkflowWithAgent(id);
  if (!workflow) return workflowNotFound();
  if (!canManageAgentWorkflows(workflow, { id: session.user.id!, role: session.user.role })) {
    return workflowNotFound();
  }

  await db.delete(emailWorkflows).where(eq(emailWorkflows.id, id));

  // The row is gone, so the trail must carry its name (AGENTS.md: include
  // resource names in delete events). Scrubbed — a free-text name can hold an
  // address, and the audit log is append-only + HMAC-signed.
  const safeName = scrubEmails(workflow.name);
  deferAuditLog({
    actorType: "user",
    actorId: session.user.id!,
    eventType: "email_workflow.deleted",
    resource: `email_workflow:${id}`,
    outcome: "success",
    detail: {
      name: safeName,
      workflow: { id, name: safeName },
      agent: { id: workflow.agentId, name: workflow.agentName },
    },
  });

  return NextResponse.json({ id });
});
