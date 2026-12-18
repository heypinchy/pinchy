import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Hoisted mocks (accessible inside vi.mock factories) ───────────────────
const {
  mockGetSession,
  mockSelectFrom,
  mockSelectWhere,
  mockInsertValues,
  mockDeleteWhere,
  mockAppendAuditLog,
  mockRecordAuditFailure,
  mockTransaction,
  mockTxDeleteWhere,
  mockTxInsertValues,
  mockTxSelectWhere,
} = vi.hoisted(() => {
  const mockTxDeleteWhere = vi.fn().mockResolvedValue(undefined);
  const mockTxInsertValues = vi.fn().mockResolvedValue(undefined);
  const mockTxSelectWhere = vi.fn().mockResolvedValue([]);
  const mockTransaction = vi.fn().mockImplementation(async (cb: (tx: unknown) => unknown) => {
    const tx = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: mockTxSelectWhere,
        }),
      }),
      delete: vi.fn().mockReturnValue({ where: mockTxDeleteWhere }),
      insert: vi.fn().mockReturnValue({ values: mockTxInsertValues }),
    };
    return cb(tx);
  });

  return {
    mockGetSession: vi.fn().mockResolvedValue({
      user: { id: "admin-1", email: "admin@test.com", role: "admin" },
    }),
    mockSelectFrom: vi.fn(),
    mockSelectWhere: vi.fn(),
    mockInsertValues: vi.fn(),
    mockDeleteWhere: vi.fn(),
    mockAppendAuditLog: vi.fn().mockResolvedValue(undefined),
    mockRecordAuditFailure: vi.fn(),
    mockTransaction,
    mockTxDeleteWhere,
    mockTxInsertValues,
    mockTxSelectWhere,
  };
});

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));

vi.mock("@/lib/auth", () => ({
  getSession: mockGetSession,
  auth: { api: { getSession: mockGetSession } },
}));

vi.mock("@/db", () => ({
  db: {
    select: vi.fn().mockReturnValue({ from: mockSelectFrom }),
    insert: vi.fn().mockReturnValue({ values: mockInsertValues }),
    delete: vi.fn().mockReturnValue({ where: mockDeleteWhere }),
    transaction: mockTransaction,
  },
}));

// The route no longer checks the agent's existence itself: it asks the shared
// read gate, which additionally withholds another user's personal agent from an
// admin. Mocking the helper is what lets this file assert the delegation; the
// helper's own rule is pinned in lib/agent-access.test.ts, and the end-to-end
// answer against a real DB in agent-admin-routes-visibility.integration.test.ts.
const mockGetAgentWithAccess = vi.fn();
vi.mock("@/lib/agent-access", () => ({
  getAgentWithAccess: (...args: unknown[]) => mockGetAgentWithAccess(...args),
}));

vi.mock("@/lib/openclaw-config", () => ({
  regenerateOpenClawConfig: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/audit", async () => ({
  ...(await vi.importActual<typeof import("@/lib/scrub-emails")>("@/lib/scrub-emails")),
  appendAuditLog: (...args: unknown[]) => mockAppendAuditLog(...args),
}));

vi.mock("@/lib/audit-deferred", () => ({
  recordAuditFailure: (...args: unknown[]) => mockRecordAuditFailure(...args),
}));

import { GET, PUT, DELETE } from "@/app/api/agents/[agentId]/integrations/route";
import { NextRequest, NextResponse } from "next/server";
import { PgDialect } from "drizzle-orm/pg-core";
import { regenerateOpenClawConfig } from "@/lib/openclaw-config";
import { agentConnectionPermissions, integrationConnections } from "@/db/schema";

const AGENT_ID = "agent-1";
const CONNECTION_ID = "conn-1";

/** What the read gate hands back for an agent this caller may see. */
const agentRow = { id: AGENT_ID, name: "Support Agent" };

function makeParams(agentId: string) {
  return { params: Promise.resolve({ agentId }) };
}

describe("GET /api/agents/[agentId]/integrations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAgentWithAccess.mockResolvedValue(agentRow);
    mockSelectFrom.mockImplementation(() => ({
      where: mockSelectWhere.mockResolvedValue([]),
    }));
  });

  it("forwards the read gate's refusal and reads no permission row", async () => {
    // An admin aiming at another user's personal agent. This route never
    // checked existence at all, so it answered 200 with an empty list — which
    // is the same answer a real agent with no integrations gives, and a
    // different one from what a nonexistent id now gives.
    mockGetAgentWithAccess.mockResolvedValueOnce(
      NextResponse.json({ error: "Agent not found" }, { status: 404 })
    );

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`);
    const res = await GET(req, makeParams(AGENT_ID));

    expect(res.status).toBe(404);
    expect(mockGetAgentWithAccess).toHaveBeenCalledWith(AGENT_ID, "admin-1", "admin");
    expect(mockSelectWhere).not.toHaveBeenCalled();
  });

  it("returns 401 for unauthenticated request", async () => {
    mockGetSession.mockResolvedValueOnce(null);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`);
    const res = await GET(req, makeParams(AGENT_ID));

    expect(res.status).toBe(401);
  });

  it("returns 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce({
      user: { id: "user-1", email: "user@test.com", role: "member" },
    });

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`);
    const res = await GET(req, makeParams(AGENT_ID));

    expect(res.status).toBe(403);
  });

  it("returns empty array when no permissions exist", async () => {
    // Two-query shape: permissions come back empty, so the connections query
    // is skipped entirely and grouping yields [].
    mockSelectFrom.mockImplementation((table: unknown) => {
      if (table === agentConnectionPermissions) {
        return { where: vi.fn().mockResolvedValue([]) };
      }
      throw new Error(`unexpected table passed to .from(): ${String(table)}`);
    });

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`);
    const res = await GET(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual([]);
  });

  it("returns permissions grouped by connection", async () => {
    mockSelectFrom.mockImplementation((table: unknown) => {
      if (table === agentConnectionPermissions) {
        return {
          where: vi.fn().mockResolvedValue([
            { connectionId: CONNECTION_ID, model: "res.partner", operation: "read" },
            { connectionId: CONNECTION_ID, model: "res.partner", operation: "create" },
          ]),
        };
      }
      if (table === integrationConnections) {
        return {
          where: vi.fn().mockResolvedValue([
            {
              id: CONNECTION_ID,
              name: "My Odoo",
              type: "odoo",
              data: { models: [{ model: "res.partner", name: "Contact" }] },
            },
          ]),
        };
      }
      throw new Error(`unexpected table passed to .from(): ${String(table)}`);
    });

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`);
    const res = await GET(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toHaveLength(1);
    expect(body[0].connectionId).toBe(CONNECTION_ID);
    expect(body[0].connectionName).toBe("My Odoo");
    expect(body[0].connectionType).toBe("odoo");
    expect(body[0].permissions).toEqual([
      { model: "res.partner", modelName: "Contact", operation: "read" },
      { model: "res.partner", modelName: "Contact", operation: "create" },
    ]);
  });

  // Regression guard for the same boot-OOM fan-out class fixed in build.ts
  // (loadAgentConnectionPermissions). The old handler used a projection-less
  // `.innerJoin(integrationConnections, …)`, which materializes the full
  // `integrationConnections.data` blob ONCE PER PERMISSION ROW. An agent with
  // many model permissions on a big-blob Odoo connection would fan a multi-
  // hundred-kB catalog out across every row in a single admin request. The
  // fix loads permissions and the referenced connections as two separate
  // queries and stitches them in memory, so each connection blob is fetched
  // exactly once. This mock provides NO `.innerJoin` on the permissions query
  // — a revert to the fan-out join throws here instead of silently passing.
  it("fetches each connection blob once (no per-permission-row fan-out) and still groups correctly", async () => {
    const bigBlob = {
      models: Array.from({ length: 300 }, (_, i) => ({ model: `model.${i}`, name: `Model ${i}` })),
    };
    const connection = {
      id: CONNECTION_ID,
      name: "Big Odoo",
      type: "odoo",
      data: bigBlob,
    };
    const permissionRows = Array.from({ length: 40 }, (_, i) => ({
      agentId: AGENT_ID,
      connectionId: CONNECTION_ID,
      model: `model.${i}`,
      operation: "read",
    }));

    let integrationConnectionsFromCalls = 0;
    mockSelectFrom.mockImplementation((table: unknown) => {
      if (table === agentConnectionPermissions) {
        return { where: vi.fn().mockResolvedValue(permissionRows) };
      }
      if (table === integrationConnections) {
        integrationConnectionsFromCalls++;
        return { where: vi.fn().mockResolvedValue([connection]) };
      }
      throw new Error(`unexpected table passed to .from(): ${String(table)}`);
    });

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`);
    const res = await GET(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    const body = await res.json();
    // All 40 permissions grouped under the single connection…
    expect(body).toHaveLength(1);
    expect(body[0].connectionId).toBe(CONNECTION_ID);
    expect(body[0].permissions).toHaveLength(40);
    expect(body[0].permissions[0]).toEqual({
      model: "model.0",
      modelName: "Model 0",
      operation: "read",
    });
    // …while the connection (and its blob) is queried exactly once, not once
    // per permission row.
    expect(integrationConnectionsFromCalls).toBe(1);
  });
});

describe("PUT /api/agents/[agentId]/integrations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAgentWithAccess.mockResolvedValue(agentRow);
    mockSelectFrom.mockImplementation(() => ({
      where: mockSelectWhere,
    }));
    mockDeleteWhere.mockResolvedValue(undefined);
    mockInsertValues.mockResolvedValue(undefined);
  });

  it("returns 401 for unauthenticated request", async () => {
    mockGetSession.mockResolvedValueOnce(null);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({ connectionId: CONNECTION_ID, permissions: [] }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(401);
  });

  it("returns 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce({
      user: { id: "user-1", email: "user@test.com", role: "member" },
    });

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({ connectionId: CONNECTION_ID, permissions: [] }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(403);
  });

  it("returns 400 when connectionId is missing", async () => {
    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({ permissions: [] }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
  });

  // C8: pre-#328 template creation could persist raw per-tool operations
  // ("search", "list") as agent_connection_permissions rows — before this
  // fix the PUT schema validated `operation` as a bare non-empty string, so
  // NEW (model:"email", operation:"search") rows could still be minted via
  // the API today, creating an invisible standing "read" grant (the UI
  // filtered these rows out of the checkbox matrix pre-C2) while the audit
  // row logged the raw string "search". Restrict the email vocabulary to
  // EMAIL_OPERATIONS (read/draft/send) at the schema layer; non-email models
  // (e.g. Odoo's res.partner) are unaffected — this route is generic.
  it("returns 400 for a legacy 'search' operation on model 'email', naming the allowed values", async () => {
    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "email", operation: "search" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(JSON.stringify(body)).toContain("read");
    expect(JSON.stringify(body)).toContain("draft");
    expect(JSON.stringify(body)).toContain("send");
  });

  it("returns 400 for a legacy 'list' operation on model 'email'", async () => {
    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "email", operation: "list" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
  });

  it("returns 200 for a valid 'read' operation on model 'email'", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "email", operation: "read" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
  });

  it("does not restrict operation vocabulary for non-email models (e.g. Odoo)", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "res.partner", operation: "search" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
  });

  it("returns 404 when agent does not exist", async () => {
    mockGetAgentWithAccess.mockResolvedValueOnce(
      NextResponse.json({ error: "Agent not found" }, { status: 404 })
    );

    const req = new NextRequest(`http://localhost:7777/api/agents/ghost-agent/integrations`, {
      method: "PUT",
      body: JSON.stringify({ connectionId: CONNECTION_ID, permissions: [] }),
    });
    const res = await PUT(req, makeParams("ghost-agent"));

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("Agent not found");
  });

  it("forwards the read gate's refusal and writes no permission row", async () => {
    // The sharpest of the four families: this is not index management, it is a
    // permission WRITE. Granting another user's private Smithers live access to
    // an Odoo or email connection would be invisible to its owner and to every
    // list the admin can see. The gate runs before the transaction.
    mockGetAgentWithAccess.mockResolvedValueOnce(
      NextResponse.json({ error: "Agent not found" }, { status: 404 })
    );

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "res.partner", operation: "read" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(404);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockAppendAuditLog).not.toHaveBeenCalled();
  });

  it("returns 404 when connection does not exist", async () => {
    mockSelectWhere.mockResolvedValueOnce([]); // connection not found

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({ connectionId: CONNECTION_ID, permissions: [] }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(404);
  });

  it("deletes existing permissions and inserts new ones", async () => {
    // Connection exists (validation query runs outside transaction)
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    // Existing permissions for diff (inside transaction)
    mockTxSelectWhere.mockResolvedValueOnce([{ model: "res.partner", operation: "read" }]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [
          { model: "res.partner", operation: "read" },
          { model: "sale.order", operation: "read" },
        ],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockTxDeleteWhere).toHaveBeenCalled();
    expect(mockTxInsertValues).toHaveBeenCalled();
  });

  it("does not call regenerateOpenClawConfig (delegated to agent PATCH)", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "res.partner", operation: "read" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(regenerateOpenClawConfig).not.toHaveBeenCalled();
  });

  it("keeps an email address in the connection name out of the audit row", async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { id: CONNECTION_ID, type: "google", name: "jane.doe@example.com" },
    ]);
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "email", operation: "read" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          connection: { id: CONNECTION_ID, name: "<email-redacted>" },
        }),
      })
    );
  });

  it("writes audit log with added/removed diff", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    // Existing permissions (inside transaction)
    mockTxSelectWhere.mockResolvedValueOnce([
      { model: "res.partner", operation: "read" },
      { model: "res.partner", operation: "create" },
    ]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [
          { model: "res.partner", operation: "read" },
          { model: "sale.order", operation: "read" },
        ],
      }),
    });
    await PUT(req, makeParams(AGENT_ID));

    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "user",
        actorId: "admin-1",
        eventType: "config.changed",
        resource: `agent:${AGENT_ID}`,
        detail: expect.objectContaining({
          action: "agent_integration_permissions_updated",
          agentId: AGENT_ID,
          connectionId: CONNECTION_ID,
        }),
      })
    );
  });

  it("names the agent and connection, and keeps a bulk grant under the audit size cap", async () => {
    // A server with 50 tools granted at once: listing every { model, operation }
    // would push the detail past 2048 bytes, and truncateDetail would then
    // replace the whole detail — agent, connection and all.
    const tools = Array.from({ length: 50 }, (_, i) => ({ name: `tool_number_${i}` }));
    mockSelectWhere.mockResolvedValueOnce([
      { id: CONNECTION_ID, name: "GitHub", type: "mcp", data: { tools } },
    ]);
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: tools.map((t) => ({ model: "mcp", operation: t.name })),
      }),
    });
    await PUT(req, makeParams(AGENT_ID));

    const detail = mockAppendAuditLog.mock.calls[0][0].detail;
    expect(detail).toMatchObject({
      agent: { id: AGENT_ID, name: "Support Agent" },
      connection: { id: CONNECTION_ID, name: "GitHub" },
      changes: { added: { count: 50 }, removed: [] },
    });
    expect(new TextEncoder().encode(JSON.stringify(detail)).length).toBeLessThan(2048);
  });

  it("wraps DELETE+INSERT in a database transaction", async () => {
    // Connection exists (validation query runs outside transaction)
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "email", operation: "read" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockTxDeleteWhere).toHaveBeenCalled();
    expect(mockTxInsertValues).toHaveBeenCalled();
    // Must NOT use db.delete/insert directly (outside transaction)
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it("handles empty permissions (clear all)", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([{ model: "res.partner", operation: "read" }]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockTxDeleteWhere).toHaveBeenCalled();
    // Should not insert when permissions are empty
    expect(mockTxInsertValues).not.toHaveBeenCalled();
  });

  it("does not turn a committed change into a 500 when the audit write fails", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([]);
    mockAppendAuditLog.mockRejectedValueOnce(new Error("audit db unavailable"));

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "res.partner", operation: "read" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    // The permission change already committed; the audit failure must be
    // recorded for reconciliation, not surfaced as a 500.
    expect(res.status).toBe(200);
    expect(mockRecordAuditFailure).toHaveBeenCalled();
  });

  it("does not leak the raw DB error text when the permission write fails", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, name: "Test connection" }]); // connection exists
    mockTransaction.mockRejectedValueOnce(
      new Error(
        'insert or update on table "agent_connection_permissions" violates foreign key constraint "agent_connection_permissions_agent_id_agents_id_fk"'
      )
    );

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "res.partner", operation: "read" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Failed to update integration permissions");
    expect(JSON.stringify(body)).not.toContain("foreign key constraint");
  });
});

// T5: MCP grants are plain rows in agent_connection_permissions
// (model:"mcp", operation:<toolName>) — no dedicated table (see D1 in
// docs/plans/2026-06-30-mcp-port-to-main.md). These tests prove the
// existing generic PUT/GET/DELETE path carries that shape correctly, plus
// the two MCP-specific additions: a tool-name length cap in the schema and
// a route-level check that the tool actually exists in the connection's
// synced tool list.
describe("MCP permissions via the generic agent_connection_permissions path", () => {
  const MCP_CONNECTION = {
    id: CONNECTION_ID,
    name: "GitHub",
    type: "mcp",
    data: { tools: [{ name: "list_issues" }, { name: "create_issue" }] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // Agent existence is the access gate's job (getAgentWithAccess), so the
    // only select in PUT is the connection lookup.
    mockGetAgentWithAccess.mockResolvedValue(agentRow);
    mockSelectFrom.mockImplementation(() => ({
      where: mockSelectWhere,
    }));
    mockDeleteWhere.mockResolvedValue(undefined);
    mockInsertValues.mockResolvedValue(undefined);
  });

  it("returns 400 for an MCP tool name longer than the 128-char SEP cap", async () => {
    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: "x".repeat(129) }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(JSON.stringify(body)).toContain("128");
  });

  it("accepts an MCP tool name exactly at the 128-char cap", async () => {
    const boundaryName = "x".repeat(128);
    mockSelectWhere.mockResolvedValueOnce([
      { id: CONNECTION_ID, name: "GitHub", type: "mcp", data: { tools: [{ name: boundaryName }] } },
    ]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: boundaryName }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
  });

  it("returns 400 for grants on a stored legacy sse connection", async () => {
    mockSelectWhere.mockResolvedValueOnce([
      { ...MCP_CONNECTION, data: { ...MCP_CONNECTION.data, transport: "sse" } },
    ]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: "list_issues" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toMatch(/legacy HTTP\+SSE/);
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it("returns 400 naming the tool when its safe name collides with another tool on the connection", async () => {
    mockSelectWhere.mockResolvedValueOnce([
      {
        id: CONNECTION_ID,
        name: "GitHub",
        type: "mcp",
        data: { tools: [{ name: "foo.bar" }, { name: "foo-bar" }, { name: "list_issues" }] },
      },
    ]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [
          { model: "mcp", operation: "foo.bar" },
          { model: "mcp", operation: "list_issues" },
        ],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("foo.bar");
    expect(body.error).not.toContain("list_issues");
    expect(mockInsertValues).not.toHaveBeenCalled();
  });

  it("accepts a granted MCP tool that exists in the connection's synced tool list", async () => {
    mockSelectWhere.mockResolvedValueOnce([MCP_CONNECTION]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: "list_issues" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockTxInsertValues).toHaveBeenCalledWith([
      expect.objectContaining({
        agentId: AGENT_ID,
        connectionId: CONNECTION_ID,
        model: "mcp",
        operation: "list_issues",
      }),
    ]);
  });

  it("returns 400 for an MCP grant referencing a tool the connection never synced", async () => {
    mockSelectWhere.mockResolvedValueOnce([MCP_CONNECTION]); // connection exists

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: "delete_everything" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("delete_everything");
    // Must fail before the transaction runs — no partial write.
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("returns 400 for a model:'mcp' permission targeting a non-MCP connection", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ id: CONNECTION_ID, type: "odoo", data: {} }]); // connection exists, wrong type

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: "list_issues" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("not an MCP integration");
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("replaces MCP permissions atomically and writes an audit diff naming the tools", async () => {
    mockSelectWhere.mockResolvedValueOnce([MCP_CONNECTION]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([{ model: "mcp", operation: "list_issues" }]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: "create_issue" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "config.changed",
        detail: expect.objectContaining({
          action: "agent_integration_permissions_updated",
          changes: {
            added: [{ model: "mcp", operation: "create_issue" }],
            removed: [{ model: "mcp", operation: "list_issues" }],
          },
        }),
      })
    );
    // Unlike Odoo/email (delegated to the follow-up agent PATCH — see the
    // "does not call regenerateOpenClawConfig" test above), MCP gating lives
    // in openclaw.json itself. A freshly granted tool must become reachable
    // immediately, not "whenever something else happens to regenerate".
    expect(regenerateOpenClawConfig).toHaveBeenCalledTimes(1);
  });

  it("calls regenerateOpenClawConfig when an MCP grant is REVOKED (permissions: []), not only when one is added", async () => {
    mockSelectWhere.mockResolvedValueOnce([MCP_CONNECTION]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([{ model: "mcp", operation: "list_issues" }]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({ connectionId: CONNECTION_ID, permissions: [] }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    // The new permissions array itself carries no "mcp" rows — only the
    // REPLACED (existing) set does. Without checking existingPerms too, a
    // revoked MCP tool would stay silently allowed in openclaw.json until an
    // unrelated regenerate happened to notice.
    expect(regenerateOpenClawConfig).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: resubmitting the same MCP grants yields an empty added/removed diff", async () => {
    mockSelectWhere.mockResolvedValueOnce([MCP_CONNECTION]); // connection exists
    mockTxSelectWhere.mockResolvedValueOnce([{ model: "mcp", operation: "list_issues" }]);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "PUT",
      body: JSON.stringify({
        connectionId: CONNECTION_ID,
        permissions: [{ model: "mcp", operation: "list_issues" }],
      }),
    });
    const res = await PUT(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          changes: { added: [], removed: [] },
        }),
      })
    );
    // The trigger keys off the added/removed DIFF, not "did the request
    // merely mention mcp" — a true no-op resubmit must not force an
    // unnecessary regenerate.
    expect(regenerateOpenClawConfig).not.toHaveBeenCalled();
  });

  it("GET returns the raw MCP tool name as operation (modelName fallback is cosmetic, T8 scope)", async () => {
    // GET reads permissions, then the connections they reference (two
    // queries, stitched in memory).
    mockSelectFrom
      .mockReturnValueOnce({
        where: vi
          .fn()
          .mockResolvedValue([
            { model: "mcp", operation: "list_issues", connectionId: CONNECTION_ID },
          ]),
      })
      .mockReturnValueOnce({
        where: vi.fn().mockResolvedValue([
          {
            id: CONNECTION_ID,
            name: "GitHub MCP",
            type: "mcp",
            data: { tools: [{ name: "list_issues" }], preset: "github" },
          },
        ]),
      });

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`);
    const res = await GET(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body[0].connectionType).toBe("mcp");
    // `data.models` (the Odoo schema cache) doesn't exist for MCP connections,
    // so the GET handler's modelName lookup falls back to the raw model
    // literal "mcp" rather than the tool's display name. This is documented,
    // known GET-side UI cosmetics (see plan T5/T8), not a T5 defect — the
    // load-bearing field for T6/T7 is `operation`, which round-trips exactly.
    expect(body[0].permissions).toEqual([
      { model: "mcp", modelName: "mcp", operation: "list_issues" },
    ]);
  });

  it("DELETE leaves MCP grants in place — they are managed per connection, and some may be hidden from the caller", async () => {
    // The settings page calls this route when no Odoo/email section reports a
    // grant. An MCP section that is not rendered (flag off, connection in
    // auth_failed) reports nothing either, so a blanket delete would wipe
    // grants the admin never saw. MCP grants are revoked per connection via
    // PUT with an empty list.
    // The mocked select answers what the DB would for the filtered query.
    const selectWhere = vi
      .fn()
      .mockResolvedValue([{ model: "res.partner", operation: "read", connectionId: "conn-odoo" }]);
    mockSelectFrom.mockImplementationOnce(() => ({ where: selectWhere }));

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    const res = await DELETE(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    // Both the delete and the audit read must exclude MCP rows.
    for (const where of [mockDeleteWhere.mock.calls[0][0], selectWhere.mock.calls[0][0]]) {
      const { sql, params } = new PgDialect().sqlToQuery(where);
      expect(sql).toMatch(/"model" <> \$\d/);
      expect(params).toContain("mcp");
    }
    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          action: "agent_integration_permissions_cleared",
          removed: [{ model: "res.partner", operation: "read" }],
        }),
      })
    );
    expect(regenerateOpenClawConfig).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/agents/[agentId]/integrations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAgentWithAccess.mockResolvedValue(agentRow);
    mockSelectFrom.mockImplementation(() => ({
      where: mockSelectWhere.mockResolvedValue([]),
    }));
    mockDeleteWhere.mockResolvedValue(undefined);
  });

  it("names the agent in the clear audit", async () => {
    mockSelectFrom.mockImplementationOnce(() => ({
      where: vi
        .fn()
        .mockResolvedValue([
          { model: "res.partner", operation: "read", connectionId: CONNECTION_ID },
        ]),
    }));

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    await DELETE(req, makeParams(AGENT_ID));

    expect(mockAppendAuditLog.mock.calls[0][0].detail).toMatchObject({
      agent: { id: AGENT_ID, name: "Support Agent" },
    });
  });

  it("still answers 200 when the audit write fails after the grants are gone", async () => {
    mockSelectFrom.mockImplementationOnce(() => ({
      where: vi
        .fn()
        .mockResolvedValue([
          { model: "res.partner", operation: "read", connectionId: CONNECTION_ID },
        ]),
    }));
    mockAppendAuditLog.mockRejectedValueOnce(new Error("audit db down"));

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    const res = await DELETE(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    expect(mockRecordAuditFailure).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ eventType: "config.changed" })
    );
  });

  it("forwards the read gate's refusal and deletes nothing", async () => {
    // This route never checked existence either: it answered 200 `{success:
    // true}` and wrote a `config.changed` audit row claiming permissions were
    // cleared, for an agent the caller may not see — and for ids that were
    // never issued.
    mockGetAgentWithAccess.mockResolvedValueOnce(
      NextResponse.json({ error: "Agent not found" }, { status: 404 })
    );

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    const res = await DELETE(req, makeParams(AGENT_ID));

    expect(res.status).toBe(404);
    expect(mockDeleteWhere).not.toHaveBeenCalled();
    expect(mockAppendAuditLog).not.toHaveBeenCalled();
  });

  it("returns 401 for unauthenticated request", async () => {
    mockGetSession.mockResolvedValueOnce(null);

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    const res = await DELETE(req, makeParams(AGENT_ID));

    expect(res.status).toBe(401);
  });

  it("returns 403 for non-admin users", async () => {
    mockGetSession.mockResolvedValueOnce({
      user: { id: "user-1", email: "user@test.com", role: "member" },
    });

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    const res = await DELETE(req, makeParams(AGENT_ID));

    expect(res.status).toBe(403);
  });

  it("deletes all integration permissions for the agent", async () => {
    // Existing permissions for audit log
    mockSelectFrom.mockImplementationOnce(() => ({
      where: vi.fn().mockResolvedValue([
        { model: "res.partner", operation: "read", connectionId: CONNECTION_ID },
        { model: "sale.order", operation: "read", connectionId: CONNECTION_ID },
      ]),
    }));

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    const res = await DELETE(req, makeParams(AGENT_ID));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(mockDeleteWhere).toHaveBeenCalled();
  });

  it("does not call regenerateOpenClawConfig (delegated to agent PATCH)", async () => {
    mockSelectFrom.mockImplementationOnce(() => ({
      where: vi.fn().mockResolvedValue([]),
    }));

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    await DELETE(req, makeParams(AGENT_ID));

    expect(regenerateOpenClawConfig).not.toHaveBeenCalled();
  });

  it("writes audit log with removed permissions", async () => {
    mockSelectFrom.mockImplementationOnce(() => ({
      where: vi
        .fn()
        .mockResolvedValue([
          { model: "res.partner", operation: "read", connectionId: CONNECTION_ID },
        ]),
    }));

    const req = new NextRequest(`http://localhost:7777/api/agents/${AGENT_ID}/integrations`, {
      method: "DELETE",
    });
    await DELETE(req, makeParams(AGENT_ID));

    expect(mockAppendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        actorType: "user",
        actorId: "admin-1",
        eventType: "config.changed",
        resource: `agent:${AGENT_ID}`,
        detail: expect.objectContaining({
          action: "agent_integration_permissions_cleared",
          agentId: AGENT_ID,
          removed: [{ model: "res.partner", operation: "read" }],
        }),
      })
    );
  });
});
