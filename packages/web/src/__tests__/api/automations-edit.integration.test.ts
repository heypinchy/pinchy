// Real-DB integration tests for PUT /api/automations/[id] — the edit-in-place
// path that closes the last gap in the Automations lifecycle: create → review →
// enable/disable → **edit** → delete. Until this, changing a workflow's fields
// meant delete + recreate, which always re-births it pending+disabled and (worse)
// resets every connection watermark, so an enabled reconciler silently either
// re-processed or skipped mail. PUT edits in place.
//
// Real DB (not mocked chains) for the same reasons the create/manage routes are:
// the load-bearing behavior is scope-based RBAC over agent ownership, the SAME
// email-read connection gate the create route enforces, and — the subtle one —
// connection reconciliation that must PRESERVE the watermark of a kept mailbox
// while stamping a newly-added one at `now`. Only a real query proves those.
// @/lib/auth and @/lib/audit-deferred are mocked to drive the scope branches and
// capture audit payloads.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { eq } from "drizzle-orm";

import { db } from "@/db";
import {
  agents,
  users,
  emailWorkflows,
  emailWorkflowConnections,
  integrationConnections,
  agentConnectionPermissions,
} from "@/db/schema";
import { makeNextRequest, routeContext } from "@/test-helpers/route";
import { setInstancePolicy } from "@/lib/instance-policy";

const { getSessionMock, deferAuditLogMock, licenseStateMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  deferAuditLogMock: vi.fn(),
  licenseStateMock: vi.fn(),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));
vi.mock("@/lib/auth", () => ({
  getSession: getSessionMock,
  auth: { api: { getSession: getSessionMock } },
}));
vi.mock("@/lib/audit-deferred", () => ({
  deferAuditLog: (...args: unknown[]) => deferAuditLogMock(...args),
}));

// Only the license STATE is replaced; the visibility half of the access gate
// stays live. It only bites on a LICENSED instance — a community instance maps
// "restricted" to "all" (agent-access.effectiveVisibility) — so a suite that
// inherited the state could not tell a visibility denial from a scope one, and
// would stay green whichever the route produced. Same reasoning as
// automations-manage.integration.test.ts.
vi.mock("@/lib/enterprise", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/enterprise")>()),
  getLicenseState: licenseStateMock,
}));

const { PUT } = await import("@/app/api/automations/[id]/route");

const OWNER = "user-owner";
const ADMIN = "user-admin";
const OTHER = "user-other";

function asMember(id: string) {
  getSessionMock.mockResolvedValue({ user: { id, email: `${id}@test.com`, role: "member" } });
}
function asAdmin(id: string) {
  getSessionMock.mockResolvedValue({ user: { id, email: `${id}@test.com`, role: "admin" } });
}

async function seedUser(id: string, role: "member" | "admin" = "member") {
  await db.insert(users).values({ id, name: id, email: `${id}@test.com`, role });
}
async function seedAgent(opts: { isPersonal: boolean; ownerId: string | null }) {
  const [row] = await db
    .insert(agents)
    .values({
      name: "Smithers",
      model: "ollama-cloud/gemini-3-flash",
      greetingMessage: "Hi",
      isPersonal: opts.isPersonal,
      ownerId: opts.ownerId,
    })
    .returning();
  return row;
}
async function seedConnection(id: string, name = "Mailbox") {
  await db
    .insert(integrationConnections)
    .values({ id, type: "imap", name, credentials: "enc:placeholder" });
}
async function grantEmailRead(agentId: string, connectionId: string) {
  await db
    .insert(agentConnectionPermissions)
    .values({ agentId, connectionId, model: "email", operation: "read" });
}
async function seedWorkflow(
  agentId: string,
  opts: {
    enabled?: boolean;
    name?: string;
    filter?: unknown;
    action?: string;
    sweepWindowDays?: number;
    createdBy?: string;
  } = {}
) {
  const [wf] = await db
    .insert(emailWorkflows)
    .values({
      agentId,
      name: opts.name ?? "File supplier invoices",
      filter: opts.filter ?? { hasAttachment: true },
      action: opts.action ?? "Draft a supplier bill.",
      sweepWindowDays: opts.sweepWindowDays ?? 14,
      enabled: opts.enabled ?? false,
      createdBy: opts.createdBy ?? null,
    })
    .returning();
  return wf;
}
async function linkConnection(workflowId: string, connectionId: string, sinceTs: Date) {
  await db.insert(emailWorkflowConnections).values({ workflowId, connectionId, sinceTs });
}

function put(id: string, body: unknown) {
  return makeNextRequest(`http://localhost/api/automations/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function loadWorkflow(id: string) {
  const [row] = await db.select().from(emailWorkflows).where(eq(emailWorkflows.id, id));
  return row;
}
async function loadConnections(workflowId: string) {
  return db
    .select()
    .from(emailWorkflowConnections)
    .where(eq(emailWorkflowConnections.workflowId, workflowId));
}

/** A full, valid edit payload — override per test. */
function editBody(overrides: Record<string, unknown> = {}) {
  return {
    name: "File supplier invoices",
    filter: { hasAttachment: true },
    action: "Draft a supplier bill.",
    connectionIds: ["conn-a"],
    sweepWindowDays: 14,
    ...overrides,
  };
}

describe("PUT /api/automations/[id]", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    licenseStateMock.mockResolvedValue("paid");
    await seedUser(OWNER);
    await seedUser(ADMIN, "admin");
    await seedUser(OTHER);
  });

  // The #880 verdict, applied to the write path. `canManageAgentWorkflows`
  // returns true for ANY admin on ANY agent, while the visibility gate holds a
  // personal agent private to its owner — admins included. PATCH and DELETE are
  // deliberately exempt from the read gate, and the exemption is written down
  // narrowly: an admin holding a workflow id from the audit trail must be able
  // to STOP standing autonomous authority. Stopping is the whole warrant.
  //
  // Editing is not stopping. Rewriting the instruction of a workflow on an agent
  // an admin cannot even see changes what somebody's private agent does with
  // their private mail — a reach no other agent-scoped surface grants. So PUT
  // runs the read gate, and its refusal is byte-identical to the one an unknown
  // id gets: a distinguishable body would itself confirm the workflow is real.
  it("hides a colleague's personal-agent workflow from an admin, and changes nothing", async () => {
    asAdmin(ADMIN);
    const agent = await seedAgent({ isPersonal: true, ownerId: OTHER });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    const wf = await seedWorkflow(agent.id, { name: "Private" });
    await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

    const denied = await PUT(
      put(wf.id, editBody({ name: "Hijacked" })),
      routeContext({ id: wf.id })
    );
    const missingId = "11111111-1111-4111-8111-111111111111";
    const absent = await PUT(put(missingId, editBody()), routeContext({ id: missingId }));

    expect(denied.status).toBe(absent.status);
    expect(await denied.json()).toEqual(await absent.json());
    expect(denied.status).toBe(404);

    expect((await loadWorkflow(wf.id)).name).toBe("Private");
    expect(deferAuditLogMock).not.toHaveBeenCalled();
  });

  it("updates name, filter, action and sweep window on an owner's personal-agent workflow", async () => {
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    const wf = await seedWorkflow(agent.id, { createdBy: OWNER });
    await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

    const res = await PUT(
      put(
        wf.id,
        editBody({
          name: "File and pay invoices",
          filter: { from: ["ap@acme.com"], subjectContains: ["invoice"] },
          action: "Draft AND schedule payment for the supplier bill.",
          sweepWindowDays: 30,
        })
      ),
      routeContext({ id: wf.id })
    );
    expect(res.status).toBe(200);

    const row = await loadWorkflow(wf.id);
    expect(row.name).toBe("File and pay invoices");
    expect(row.filter).toEqual({ from: ["ap@acme.com"], subjectContains: ["invoice"] });
    expect(row.action).toBe("Draft AND schedule payment for the supplier bill.");
    expect(row.sweepWindowDays).toBe(30);
    // Edit never flips activation — enabled/status stay under the toggle's sole
    // control (propose, don't self-activate; the editor is the same authority as
    // the enabler, but activation stays an explicit, separate human act).
    expect(row.enabled).toBe(false);
    expect(row.status).toBe("pending");

    expect(deferAuditLogMock).toHaveBeenCalledTimes(1);
    const entry = deferAuditLogMock.mock.calls[0][0];
    expect(entry).toMatchObject({
      eventType: "email_workflow.updated",
      actorType: "user",
      actorId: OWNER,
      resource: `email_workflow:${wf.id}`,
      outcome: "success",
    });
    // changedFields is the complete, PII-safe list of what moved; changes carries
    // before/after only for the safe fields (name scrubbed, sweep window).
    // action/filter are named but never dumped (they can carry addresses).
    expect([...entry.detail.changedFields].sort()).toEqual([
      "action",
      "filter",
      "name",
      "sweepWindowDays",
    ]);
    expect(entry.detail.changes).toEqual({
      name: { from: "File supplier invoices", to: "File and pay invoices" },
      sweepWindowDays: { from: 14, to: 30 },
    });
    // Connections untouched → no connections diff.
    expect(entry.detail.connections).toBeUndefined();
  });

  it("reconciles connections: preserves a kept mailbox's watermark, stamps a new one at now, drops the removed", async () => {
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
    await seedConnection("conn-keep");
    await seedConnection("conn-drop");
    await seedConnection("conn-add");
    await grantEmailRead(agent.id, "conn-keep");
    await grantEmailRead(agent.id, "conn-drop");
    await grantEmailRead(agent.id, "conn-add");
    const wf = await seedWorkflow(agent.id, { createdBy: OWNER });
    const keptWatermark = new Date("2020-06-15T12:00:00Z");
    await linkConnection(wf.id, "conn-keep", keptWatermark);
    await linkConnection(wf.id, "conn-drop", new Date("2020-06-15T12:00:00Z"));

    const before = Date.now();
    const res = await PUT(
      put(wf.id, editBody({ connectionIds: ["conn-keep", "conn-add"] })),
      routeContext({ id: wf.id })
    );
    expect(res.status).toBe(200);

    const conns = await loadConnections(wf.id);
    const byId = new Map(conns.map((c) => [c.connectionId, c]));
    expect([...byId.keys()].sort()).toEqual(["conn-add", "conn-keep"]);
    // Kept mailbox: its watermark is UNTOUCHED — resetting it would make an
    // enabled reconciler re-list (or skip) mail across the gap.
    expect(byId.get("conn-keep")!.sinceTs.getTime()).toBe(keptWatermark.getTime());
    // Newly added mailbox: stamped at ~now, so it never retroactively sweeps
    // history (design §8, same rule as create).
    expect(byId.get("conn-add")!.sinceTs.getTime()).toBeGreaterThanOrEqual(before - 1000);
    // Removed mailbox: gone.
    expect(byId.has("conn-drop")).toBe(false);

    const entry = deferAuditLogMock.mock.calls[0][0];
    expect(entry.detail.changedFields).toContain("connections");
    expect(entry.detail.connections).toEqual({ added: ["conn-add"], removed: ["conn-drop"] });
  });

  it("resets every kept mailbox's watermark to now when the trigger filter changes, so widening it never re-reads old mail", async () => {
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
    await seedConnection("conn-a");
    await seedConnection("conn-b");
    await grantEmailRead(agent.id, "conn-a");
    await grantEmailRead(agent.id, "conn-b");
    const wf = await seedWorkflow(agent.id, {
      createdBy: OWNER,
      enabled: true,
      filter: { hasAttachment: true },
    });
    const oldWatermark = new Date("2020-06-15T12:00:00Z");
    await linkConnection(wf.id, "conn-a", oldWatermark);
    await linkConnection(wf.id, "conn-b", oldWatermark);

    const before = Date.now();
    const res = await PUT(
      put(
        wf.id,
        editBody({
          filter: { hasAttachment: true, subjectContains: ["Invoice"] },
          connectionIds: ["conn-a", "conn-b"],
        })
      ),
      routeContext({ id: wf.id })
    );
    expect(res.status).toBe(200);

    const conns = await loadConnections(wf.id);
    expect(conns).toHaveLength(2);
    // Non-matching mail never got a ledger row, so a kept watermark would let the
    // next sweep act on up to sweepWindowDays of old mail matching only the new filter.
    for (const c of conns) expect(c.sinceTs.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("resets a kept mailbox's watermark when only the folder filter changes", async () => {
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    const wf = await seedWorkflow(agent.id, { createdBy: OWNER, filter: { folder: "INBOX" } });
    await linkConnection(wf.id, "conn-a", new Date("2020-06-15T12:00:00Z"));

    const before = Date.now();
    const res = await PUT(
      put(wf.id, editBody({ filter: { folder: "Archive" } })),
      routeContext({ id: wf.id })
    );
    expect(res.status).toBe(200);

    const conns = await loadConnections(wf.id);
    expect(conns[0].sinceTs.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it("rejects a connection the agent may not read — the same gate the create route enforces", async () => {
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    await seedConnection("conn-forbidden");
    // conn-forbidden exists but the agent has no email-read grant on it.
    const wf = await seedWorkflow(agent.id, { createdBy: OWNER });
    await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

    const res = await PUT(
      put(wf.id, editBody({ connectionIds: ["conn-a", "conn-forbidden"] })),
      routeContext({ id: wf.id })
    );
    expect(res.status).toBe(400);
    // Nothing was written — the workflow still points only at conn-a.
    const conns = await loadConnections(wf.id);
    expect(conns.map((c) => c.connectionId)).toEqual(["conn-a"]);
    expect(deferAuditLogMock).not.toHaveBeenCalled();
  });

  // This asserted 403 when it was written. #880 later settled the verdict for
  // the workflow-keyed routes the other way — see `workflowNotFound` — because
  // read and manage coincide here: a caller who fails this gate cannot list the
  // workflow anywhere, so a distinguishable refusal is the only way they could
  // learn the id is real. PATCH and DELETE already answer 404; PUT arrived
  // after that decision was made and has to give the same answer.
  //
  // Asserting the status alone would not pin what matters. The property is that
  // this refusal is INDISTINGUISHABLE from the one an id matching nothing gets,
  // so the two are compared against each other rather than against a constant.
  it("hides a shared agent's workflow from a member rather than refusing visibly", async () => {
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: false, ownerId: null });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    const wf = await seedWorkflow(agent.id, { name: "Untouched" });
    await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

    const denied = await PUT(
      put(wf.id, editBody({ name: "Hijacked" })),
      routeContext({ id: wf.id })
    );
    const missingId = "11111111-1111-4111-8111-111111111111";
    const absent = await PUT(put(missingId, editBody()), routeContext({ id: missingId }));

    expect(denied.status).toBe(absent.status);
    expect(await denied.json()).toEqual(await absent.json());
    expect(denied.status).toBe(404);

    expect((await loadWorkflow(wf.id)).name).toBe("Untouched");
    expect(deferAuditLogMock).not.toHaveBeenCalled();
  });

  it("lets an admin edit a shared agent's workflow", async () => {
    asAdmin(ADMIN);
    const agent = await seedAgent({ isPersonal: false, ownerId: null });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    const wf = await seedWorkflow(agent.id, { name: "Before" });
    await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

    const res = await PUT(put(wf.id, editBody({ name: "After" })), routeContext({ id: wf.id }));
    expect(res.status).toBe(200);
    expect((await loadWorkflow(wf.id)).name).toBe("After");
  });

  it("returns 404 for an unknown workflow", async () => {
    asMember(OWNER);
    const res = await PUT(
      put("11111111-1111-4111-8111-111111111111", editBody()),
      routeContext({ id: "11111111-1111-4111-8111-111111111111" })
    );
    expect(res.status).toBe(404);
  });

  it("does not audit a no-op edit (identical fields and connections)", async () => {
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    const wf = await seedWorkflow(agent.id, {
      name: "Steady",
      filter: { hasAttachment: true },
      action: "Draft a supplier bill.",
      sweepWindowDays: 14,
      createdBy: OWNER,
    });
    await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

    const res = await PUT(
      put(
        wf.id,
        editBody({
          name: "Steady",
          filter: { hasAttachment: true },
          action: "Draft a supplier bill.",
          connectionIds: ["conn-a"],
          sweepWindowDays: 14,
        })
      ),
      routeContext({ id: wf.id })
    );
    expect(res.status).toBe(200);
    expect(deferAuditLogMock).not.toHaveBeenCalled();
    // The kept connection's watermark is left alone on a no-op too.
    const conns = await loadConnections(wf.id);
    expect(conns[0].sinceTs.getTime()).toBe(new Date("2020-01-01T00:00:00Z").getTime());
  });

  // Editing is authoring, so it answers to the same instance policy as creating
  // (POST /api/automations). A newly created workflow is born switched off and
  // POST still refuses it while member automations are turned off — the policy
  // pauses the AUTHORING of automations on a member's personal agent, not only
  // their running. An edit that slipped past it would be the one way left to
  // shape one.
  describe("while members may not use automations on a personal agent", () => {
    beforeEach(async () => {
      await setInstancePolicy({ memberPersonalAgents: true, memberAutomations: false });
    });

    it("refuses a member editing their own Smithers' workflow, and changes nothing", async () => {
      asMember(OWNER);
      const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
      await seedConnection("conn-a");
      await grantEmailRead(agent.id, "conn-a");
      const wf = await seedWorkflow(agent.id, { name: "Before", createdBy: OWNER });
      await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

      const res = await PUT(put(wf.id, editBody({ name: "After" })), routeContext({ id: wf.id }));

      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: "member_automations_disabled" });
      expect((await loadWorkflow(wf.id)).name).toBe("Before");
      expect(deferAuditLogMock).not.toHaveBeenCalled();
    });

    it("still lets an admin edit a workflow on their own Smithers", async () => {
      asAdmin(ADMIN);
      const agent = await seedAgent({ isPersonal: true, ownerId: ADMIN });
      await seedConnection("conn-a");
      await grantEmailRead(agent.id, "conn-a");
      const wf = await seedWorkflow(agent.id, { name: "Before", createdBy: ADMIN });
      await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

      const res = await PUT(put(wf.id, editBody({ name: "After" })), routeContext({ id: wf.id }));

      expect(res.status).toBe(200);
    });
  });

  // The owner of a switched-off personal agent can SEE it, so the access gate's
  // explanatory 403 is no oracle and must reach them — collapsing it into the
  // workflow 404 (right for an agent the caller cannot see) would turn "your
  // admin switched this off" into "this does not exist".
  it("tells a member whose personal agent is switched off why, instead of answering 404", async () => {
    await setInstancePolicy({ memberPersonalAgents: false, memberAutomations: true });
    asMember(OWNER);
    const agent = await seedAgent({ isPersonal: true, ownerId: OWNER });
    await seedConnection("conn-a");
    await grantEmailRead(agent.id, "conn-a");
    const wf = await seedWorkflow(agent.id, { name: "Before", createdBy: OWNER });
    await linkConnection(wf.id, "conn-a", new Date("2020-01-01T00:00:00Z"));

    const res = await PUT(put(wf.id, editBody({ name: "After" })), routeContext({ id: wf.id }));

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "personal_agent_disabled" });
    expect((await loadWorkflow(wf.id)).name).toBe("Before");
  });
});
