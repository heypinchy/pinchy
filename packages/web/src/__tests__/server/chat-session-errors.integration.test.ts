// Real-DB integration tests for the durable chat-session-error store that backs
// the chat "paused" banner (Concern 1). Uses the real Postgres test database
// (provisioned by global-setup.ts, emptied between tests by the integration reset).

import { describe, it, expect, vi } from "vitest";

import { db } from "@/db";
import { users, agents, chatSessionErrors, auditLog } from "@/db/schema";
import {
  recordChatSessionError,
  getActiveChatSessionError,
  supersedeChatSessionErrors,
  dismissChatSessionError,
  agentRanToolSince,
  agentToolNamesSince,
  resolveRetryGate,
  ACTIVE_ERROR_MAX_AGE_MS,
} from "@/server/chat-session-errors";
import { appendAuditLog } from "@/lib/audit";

async function seedUser(overrides?: Partial<typeof users.$inferInsert>) {
  const [row] = await db
    .insert(users)
    .values({
      name: "Test User",
      email: `cse-${Math.random().toString(36).slice(2)}@example.com`,
      emailVerified: true,
      role: "admin",
      ...overrides,
    })
    .returning();
  return row;
}

async function seedAgent(ownerId: string) {
  const [row] = await db
    .insert(agents)
    .values({
      name: "Penny",
      model: "ollama-cloud/gemini-3-flash",
      greetingMessage: "Hello!",
      isPersonal: false,
      visibility: "all",
      ownerId,
    })
    .returning();
  return row;
}

function base(user: { id: string }, agent: { id: string; name: string }) {
  return {
    userId: user.id,
    agentId: agent.id,
    sessionKey: `agent:${agent.id}:direct:${user.id}`,
    agentName: agent.name,
    errorClass: "transient",
    transientReason: "rate_limit",
    providerError: "API rate limit reached",
    sideEffects: true,
  };
}

describe("chat session errors persistence", () => {
  it("records an error and returns it as the active error for the session", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), clientMessageId: "m1" };

    await recordChatSessionError(input);
    const active = await getActiveChatSessionError(input.sessionKey);

    expect(active).not.toBeNull();
    expect(active!.transientReason).toBe("rate_limit");
    expect(active!.sideEffects).toBe(true);
    expect(active!.errorClass).toBe("transient");
  });

  it("clears the active error once a later turn of the session succeeds — the retry, or any other message", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), clientMessageId: "m1" };
    await recordChatSessionError(input);

    // The user moved on to m2 and got an answer: the banner about m1 is no
    // longer where the conversation stands (#1301). Superseding only on m1's
    // own success left it on top of every later answer, reload after reload.
    // The bound sits a second ahead, not at `new Date()`: created_at is the
    // database's now() in microseconds, a JS Date has milliseconds, so a row
    // written in the same millisecond reads as after `new Date()` and stays.
    const later = new Date(Date.now() + 1_000);
    await supersedeChatSessionErrors({ sessionKey: input.sessionKey, before: later });

    expect(await getActiveChatSessionError(input.sessionKey)).toBeNull();
  });

  // The bound is inclusive and app-clock time, so an error stamped at exactly
  // `before` is cleared. When Postgres stamped `created_at` with `now()` it kept
  // microseconds a JS Date cannot hold: the row sat a fraction of a millisecond
  // AFTER its own timestamp as the app reads it, and survived the supersede.
  it("clears an error recorded at exactly the bound", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), clientMessageId: "m1" };
    const row = await recordChatSessionError(input);

    await supersedeChatSessionErrors({ sessionKey: input.sessionKey, before: row.createdAt });

    expect(await getActiveChatSessionError(input.sessionKey)).toBeNull();
  });

  // Every caller passes app time (`dispatchedAt`), so `created_at` must be app
  // time too. A database clock ahead of the app's left an error recorded before
  // a successful turn looking newer than that turn, and its banner stayed on top
  // of the answer (#1301). Simulated by running the app clock behind the
  // database's.
  it("clears an earlier error even when the database clock runs ahead of the app's", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 5_000 });
    try {
      const user = await seedUser();
      const agent = await seedAgent(user.id);
      const input = { ...base(user, agent), clientMessageId: "m1" };
      await recordChatSessionError(input);
      vi.setSystemTime(Date.now() + 1_000);

      await supersedeChatSessionErrors({ sessionKey: input.sessionKey, before: new Date() });

      expect(await getActiveChatSessionError(input.sessionKey)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does NOT clear an error recorded after the successful turn's bound", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), clientMessageId: "m1" };
    const bound = new Date(Date.now() - 60_000);
    await recordChatSessionError(input);

    await supersedeChatSessionErrors({ sessionKey: input.sessionKey, before: bound });

    expect(await getActiveChatSessionError(input.sessionKey)).not.toBeNull();
  });

  it("does NOT clear another session's error", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), clientMessageId: "m1" };
    await recordChatSessionError(input);

    await supersedeChatSessionErrors({
      sessionKey: `${input.sessionKey}:other`,
      before: new Date(),
    });

    expect(await getActiveChatSessionError(input.sessionKey)).not.toBeNull();
  });

  it("ages an error out of the banner after a day, unresolved or not", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const sessionKey = `agent:${agent.id}:direct:${user.id}`;
    const hour = 60 * 60 * 1000;
    const row = (providerError: string, ageMs: number) => ({
      userId: user.id,
      agentId: agent.id,
      sessionKey,
      agentName: agent.name,
      errorClass: "transient",
      transientReason: "rate_limit",
      providerError,
      sideEffects: false,
      createdAt: new Date(Date.now() - ageMs),
    });

    await db.insert(chatSessionErrors).values(row("yesterday", ACTIVE_ERROR_MAX_AGE_MS + hour));
    expect(await getActiveChatSessionError(sessionKey)).toBeNull();

    await db.insert(chatSessionErrors).values(row("this morning", ACTIVE_ERROR_MAX_AGE_MS - hour));
    expect((await getActiveChatSessionError(sessionKey))?.providerError).toBe("this morning");
  });

  it("hides a dismissed error and scopes dismissal to the owning user", async () => {
    const user = await seedUser();
    const other = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), clientMessageId: "m1" };
    const row = await recordChatSessionError(input);

    // A different user cannot dismiss it.
    const wrong = await dismissChatSessionError({ id: row.id, userId: other.id });
    expect(wrong).toBeNull();
    expect(await getActiveChatSessionError(input.sessionKey)).not.toBeNull();

    // The owner can.
    const ok = await dismissChatSessionError({ id: row.id, userId: user.id });
    expect(ok).not.toBeNull();
    expect(await getActiveChatSessionError(input.sessionKey)).toBeNull();
  });

  it("scopes the active error to the exact sessionKey (no cross-session leak)", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), clientMessageId: "m1" };
    await recordChatSessionError(input);

    expect(await getActiveChatSessionError(`${input.sessionKey}:other`)).toBeNull();
    expect(await getActiveChatSessionError(input.sessionKey)).not.toBeNull();
  });

  it("returns the newest un-resolved error when several exist", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const sessionKey = `agent:${agent.id}:direct:${user.id}`;
    await db.insert(chatSessionErrors).values([
      {
        userId: user.id,
        agentId: agent.id,
        sessionKey,
        agentName: agent.name,
        errorClass: "transient",
        transientReason: "rate_limit",
        providerError: "older",
        sideEffects: false,
        createdAt: new Date(Date.now() - 10 * 60_000),
      },
      {
        userId: user.id,
        agentId: agent.id,
        sessionKey,
        agentName: agent.name,
        errorClass: "transient",
        transientReason: "overloaded",
        providerError: "newer",
        sideEffects: false,
        createdAt: new Date(Date.now() - 5 * 60_000),
      },
    ]);

    const active = await getActiveChatSessionError(sessionKey);
    expect(active!.providerError).toBe("newer");
  });
});

describe("banner visibility is separate from recording the run (#1013)", () => {
  it("records a non-banner failure but keeps it out of the banner", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const input = { ...base(user, agent), showBanner: false };

    const row = await recordChatSessionError(input);

    // The row exists — it carries the window the retry gate needs …
    expect(row.showBanner).toBe(false);
    // … but the banner, which exists to re-surface a MISSED error, must not
    // start showing failures it never showed before.
    expect(await getActiveChatSessionError(input.sessionKey)).toBeNull();
  });
});

describe("resolveRetryGate (#1013)", () => {
  it("re-derives sideEffects when the tool audit row lands AFTER the error was stored", async () => {
    // The #1013 race, reproduced in the order it actually happens: OpenClaw
    // fires `after_tool_call` without awaiting it, so the run can fail and the
    // error row can be written while `pinchy-audit`'s POST is still in flight.
    // The stored flag is therefore `false` for a run that DID act.
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const runStartedAt = new Date(Date.now() - 5000);
    const sessionKey = `agent:${agent.id}:direct:${user.id}`;

    await recordChatSessionError({
      ...base(user, agent),
      sideEffects: false,
      runStartedAt,
    });

    // At error time the gate is open — that is the bug, and it is what the
    // stored row still says.
    expect((await getActiveChatSessionError(sessionKey))!.sideEffects).toBe(false);

    // The audit row lands late.
    await db.insert(auditLog).values({
      actorType: "user",
      actorId: user.id,
      eventType: "tool.odoo_create",
      resource: `agent:${agent.id}`,
      rowHmac: "test-hmac",
      outcome: "success",
    });

    // Asked again — at Retry-click time — the answer is now the true one.
    expect(await resolveRetryGate({ sessionKey, agentId: agent.id })).toBe(true);
  });

  it("does not tell the caller that another member ran a tool on a shared agent (#1274)", async () => {
    // The caller's own run did nothing; a colleague's run on the same shared
    // agent booked something inside the caller's window. Answering `true`
    // here would leak that activity to anyone who can poll the gate.
    const caller = await seedUser({ role: "member" });
    const colleague = await seedUser({ role: "member" });
    const agent = await seedAgent(caller.id);
    const sessionKey = `agent:${agent.id}:direct:${caller.id}`;

    await recordChatSessionError({
      ...base(caller, agent),
      sideEffects: false,
      runStartedAt: new Date(Date.now() - 5000),
    });
    await appendAuditLog({
      actorType: "user",
      actorId: colleague.id,
      eventType: "tool.odoo_create",
      resource: `agent:${agent.id}`,
      outcome: "success",
    });

    expect(await resolveRetryGate({ sessionKey, agentId: agent.id })).toBe(false);
  });

  it("never downgrades a stored true, even with no audit row in range", async () => {
    // Monotonic on purpose: the stored `true` was derived from a row that
    // existed. A later window that finds nothing (GC, a clock jump) must not
    // turn a warned retry into an unwarned one.
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const sessionKey = `agent:${agent.id}:direct:${user.id}`;

    await recordChatSessionError({
      ...base(user, agent),
      sideEffects: true,
      runStartedAt: new Date(Date.now() - 5000),
    });

    expect(await resolveRetryGate({ sessionKey, agentId: agent.id })).toBe(true);
  });

  it("falls back to the stored flag for a row written before the window existed", async () => {
    // Pre-existing data (agent-rules/testing.md §"Test Migrations Against Pre-Existing
    // Data"): rows written before 0064 have no `runStartedAt`. There is no
    // honest window to re-derive over, so the gate must report exactly what the
    // old code decided — not invent a bound and answer over the wrong range.
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const sessionKey = `agent:${agent.id}:direct:${user.id}`;

    await db.insert(chatSessionErrors).values({
      userId: user.id,
      agentId: agent.id,
      sessionKey,
      agentName: agent.name,
      errorClass: "transient",
      providerError: "API rate limit reached",
      sideEffects: false,
      runStartedAt: null,
    });

    // A tool row for this agent exists, and an unbounded re-derivation would
    // find it. The row predates the window, so the gate must not use it.
    await db.insert(auditLog).values({
      actorType: "user",
      actorId: user.id,
      eventType: "tool.odoo_create",
      resource: `agent:${agent.id}`,
      rowHmac: "test-hmac",
      outcome: "success",
    });

    expect(await resolveRetryGate({ sessionKey, agentId: agent.id })).toBe(false);
  });

  it("serves a failure that gets no banner, and stays scoped to the exact session", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const sessionKey = `agent:${agent.id}:direct:${user.id}`;

    await recordChatSessionError({
      ...base(user, agent),
      errorClass: "unknown",
      sideEffects: true,
      showBanner: false,
      runStartedAt: new Date(Date.now() - 5000),
    });

    // No banner for this class, but the inline bubble still offers Retry — so
    // the gate must still have an answer. This is the hole that gating the
    // INSERT on `shouldPersistDurableError` left open.
    expect(await resolveRetryGate({ sessionKey, agentId: agent.id })).toBe(true);
    expect(await resolveRetryGate({ sessionKey: `${sessionKey}:other`, agentId: agent.id })).toBe(
      false
    );
  });

  it("answers false when the session has no recorded failure at all", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    expect(
      await resolveRetryGate({
        sessionKey: `agent:${agent.id}:direct:${user.id}`,
        agentId: agent.id,
      })
    ).toBe(false);
  });

  it("uses the NEWEST failure's window, not an older one", async () => {
    // Two failures in one session: an old one that ran a tool, and a fresh one
    // that did not. Re-deriving over the old window would warn about writes the
    // run the user is retrying never made — noise that trains users to click
    // through the confirm.
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const sessionKey = `agent:${agent.id}:direct:${user.id}`;

    await db.insert(auditLog).values({
      actorType: "user",
      actorId: user.id,
      eventType: "tool.odoo_create",
      resource: `agent:${agent.id}`,
      rowHmac: "test-hmac",
      outcome: "success",
      timestamp: new Date("2026-06-18T09:01:00Z"),
    });

    await db.insert(chatSessionErrors).values([
      {
        userId: user.id,
        agentId: agent.id,
        sessionKey,
        agentName: agent.name,
        errorClass: "transient",
        providerError: "older",
        sideEffects: false,
        runStartedAt: new Date("2026-06-18T09:00:00Z"),
        createdAt: new Date("2026-06-18T09:02:00Z"),
      },
      {
        userId: user.id,
        agentId: agent.id,
        sessionKey,
        agentName: agent.name,
        errorClass: "transient",
        providerError: "newer",
        sideEffects: false,
        runStartedAt: new Date("2026-06-18T10:00:00Z"),
        createdAt: new Date("2026-06-18T10:02:00Z"),
      },
    ]);

    expect(await resolveRetryGate({ sessionKey, agentId: agent.id })).toBe(false);
  });
});

describe("agentRanToolSince", () => {
  it("detects a tool.* audit event for the agent after the cutoff, scoped by agent and time", async () => {
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const cutoff = new Date(Date.now() - 1000);

    expect(await agentRanToolSince(agent.id, user.id, cutoff)).toBe(false);

    await db.insert(auditLog).values({
      actorType: "user",
      actorId: user.id,
      eventType: "tool.pinchy_ls",
      resource: `agent:${agent.id}`,
      rowHmac: "test-hmac",
      outcome: "success",
    });

    expect(await agentRanToolSince(agent.id, user.id, cutoff)).toBe(true);
    // A different agent doesn't match.
    expect(await agentRanToolSince("other-agent", user.id, cutoff)).toBe(false);
    // A cutoff in the future excludes the already-written row.
    expect(await agentRanToolSince(agent.id, user.id, new Date(Date.now() + 60_000))).toBe(false);
  });

  it("does not report ANOTHER user's tool on a shared agent (#1274)", async () => {
    // A shared agent is one OpenClaw agent for every member. Counting the
    // whole agent's tool rows let a member poll the retry gate and learn
    // whether someone else had just run a tool.
    const caller = await seedUser({ role: "member" });
    const colleague = await seedUser({ role: "member" });
    const agent = await seedAgent(caller.id);
    const cutoff = new Date(Date.now() - 1000);

    await appendAuditLog({
      actorType: "user",
      actorId: colleague.id,
      eventType: "tool.odoo_create",
      resource: `agent:${agent.id}`,
      outcome: "success",
    });

    expect(await agentRanToolSince(agent.id, caller.id, cutoff)).toBe(false);
    expect(await agentRanToolSince(agent.id, colleague.id, cutoff)).toBe(true);
  });

  it("finds the caller's own tool row as appendAuditLog really writes it (pseudonymized actor)", async () => {
    // The write path replaces a user's id with their audit pseudonym, so a
    // filter on the bare id would miss every real row — the dangerous
    // direction for this gate, an unguarded Retry after a write.
    const user = await seedUser();
    const agent = await seedAgent(user.id);
    const cutoff = new Date(Date.now() - 1000);

    await appendAuditLog({
      actorType: "user",
      actorId: user.id,
      eventType: "tool.odoo_create",
      resource: `agent:${agent.id}`,
      outcome: "success",
    });

    const [row] = await db.select({ actorId: auditLog.actorId }).from(auditLog);
    expect(row.actorId).not.toBe(user.id);
    expect(await agentRanToolSince(agent.id, user.id, cutoff)).toBe(true);
  });

  it("finds a tool row whose actor kept OpenClaw's lowercased user id", async () => {
    // The tool-use route maps OpenClaw's lowercased session-key user id back
    // to users.id, and falls back to the lowercased id when that lookup fails.
    // Such a row is still the caller's own write.
    const user = await seedUser({ id: `Mixed-Case-${Math.random().toString(36).slice(2)}` });
    const agent = await seedAgent(user.id);
    const cutoff = new Date(Date.now() - 1000);

    await db.insert(auditLog).values({
      actorType: "user",
      actorId: user.id.toLowerCase(),
      eventType: "tool.odoo_create",
      resource: `agent:${agent.id}`,
      rowHmac: "test-hmac",
      outcome: "success",
    });

    expect(await agentRanToolSince(agent.id, user.id, cutoff)).toBe(true);
  });
});

describe("agentToolNamesSince", () => {
  it("lists the tool names the caller's agent ran since the cutoff, scoped like agentRanToolSince", async () => {
    const caller = await seedUser({ role: "member" });
    const colleague = await seedUser({ role: "member" });
    const agent = await seedAgent(caller.id);
    const cutoff = new Date(Date.now() - 1000);

    expect(await agentToolNamesSince(agent.id, caller.id, cutoff)).toEqual([]);

    for (const [actor, tool] of [
      [caller.id, "knowledge_search"],
      [caller.id, "email_send"],
      [caller.id, "email_send"],
      [colleague.id, "odoo_create"],
    ]) {
      await appendAuditLog({
        actorType: "user",
        actorId: actor,
        eventType: `tool.${tool}`,
        resource: `agent:${agent.id}`,
        outcome: "success",
      });
    }
    // An unrelated event on the same agent is not a tool.
    await appendAuditLog({
      actorType: "user",
      actorId: caller.id,
      eventType: "chat.agent_error",
      resource: `agent:${agent.id}`,
      outcome: "failure",
    });

    expect((await agentToolNamesSince(agent.id, caller.id, cutoff)).sort()).toEqual([
      "email_send",
      "knowledge_search",
    ]);
    expect(await agentToolNamesSince("other-agent", caller.id, cutoff)).toEqual([]);
    expect(await agentToolNamesSince(agent.id, caller.id, new Date(Date.now() + 60_000))).toEqual(
      []
    );
  });
});
