// Deleting the agent that held the last Telegram bot ends every pairing.
//
// A Telegram link (`channel_links`) says "this Telegram account is this user".
// Disconnecting the last bot on an agent already removes all of them (#476), so
// a bot connected later can't let people in on an old pairing. Deleting that
// agent, or deactivating the user who owned it, removed the bot just the same
// but left the links. These run the real routes against the real DB; only the
// session, after() and the OpenClaw side effects are faked.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: vi.fn() };
});
vi.mock("@/lib/auth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth")>();
  return { ...actual, getSession: vi.fn() };
});
vi.mock("@/lib/openclaw-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/openclaw-config")>();
  return { ...actual, regenerateOpenClawConfig: vi.fn().mockResolvedValue(undefined) };
});
vi.mock("@/lib/telegram-allow-store", () => ({
  clearAllowStoreForAccount: vi.fn().mockResolvedValue(undefined),
  recalculateTelegramAllowStores: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/workspace", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/workspace")>();
  return { ...actual, deleteWorkspace: vi.fn().mockResolvedValue(undefined) };
});
// after() never runs here, so an audit entry handed to it is read off the call.
const deferred = vi.hoisted(() => vi.fn());
vi.mock("@/lib/audit-deferred", () => ({ deferAuditLog: deferred }));

import { eq } from "drizzle-orm";
import { db } from "@/db";
import { agents, channelLinks, users } from "@/db/schema";
import { getSession } from "@/lib/auth";
import { setSetting } from "@/lib/settings";
import { softDeleteAgentRows } from "@/lib/agent-soft-delete";
import { mockSession } from "@/test-helpers/auth";
import { DELETE as DELETE_AGENT } from "@/app/api/agents/[agentId]/route";
import { DELETE as DELETE_USER } from "@/app/api/users/[userId]/route";

async function seedUser(role: "admin" | "member" = "member") {
  const [row] = await db
    .insert(users)
    .values({ name: "Test User", email: `${crypto.randomUUID()}@test.local`, role })
    .returning();
  return row;
}

async function seedAgent(overrides: Partial<typeof agents.$inferInsert> = {}) {
  const [row] = await db
    .insert(agents)
    .values({
      name: "Support",
      model: "anthropic/claude-haiku-4-5-20251001",
      greetingMessage: "Hello!",
      ...overrides,
    })
    .returning();
  return row;
}

async function seedBot(agentId: string) {
  await setSetting(`telegram_bot_token:${agentId}`, `${agentId}:secret`, true);
}

async function seedLink(channel = "telegram") {
  const user = await seedUser();
  await db.insert(channelLinks).values({ userId: user.id, channel, channelUserId: user.id });
}

const telegramLinkCount = async () =>
  (await db.select().from(channelLinks).where(eq(channelLinks.channel, "telegram"))).length;

async function deleteAgentAsAdmin(agentId: string) {
  const res = await DELETE_AGENT(
    new NextRequest(`http://localhost/api/agents/${agentId}`, { method: "DELETE" }),
    { params: Promise.resolve({ agentId }) }
  );
  expect(res.status).toBe(200);
}

async function deactivateAsAdmin(userId: string) {
  const res = await DELETE_USER(
    new NextRequest(`http://localhost/api/users/${userId}`, { method: "DELETE" }),
    { params: Promise.resolve({ userId }) }
  );
  expect(res.status).toBe(200);
}

function auditedDetail(eventType: string) {
  const entries = deferred.mock.calls.map(([e]) => e).filter((e) => e.eventType === eventType);
  expect(entries).toHaveLength(1);
  return entries[0].detail as Record<string, unknown>;
}

beforeEach(async () => {
  vi.clearAllMocks();
  const admin = await seedUser("admin");
  vi.mocked(getSession).mockResolvedValue(
    mockSession({ user: { id: admin.id, name: admin.name, email: admin.email, role: "admin" } })
  );
});

describe("deleting an agent", () => {
  it("removes every Telegram link when its bot was the last one, and only those", async () => {
    const agent = await seedAgent();
    await seedBot(agent.id);
    await seedLink();
    await seedLink();
    await seedLink("slack");

    await deleteAgentAsAdmin(agent.id);

    expect(await telegramLinkCount()).toBe(0);
    expect(await db.select().from(channelLinks)).toHaveLength(1);
    expect(auditedDetail("agent.deleted")).toMatchObject({ channelLinksCleared: 2 });
  });

  it("keeps the links while another live agent has a bot", async () => {
    const agent = await seedAgent();
    const other = await seedAgent();
    await seedBot(agent.id);
    await seedBot(other.id);
    await seedLink();

    await deleteAgentAsAdmin(agent.id);

    expect(await telegramLinkCount()).toBe(1);
    expect(auditedDetail("agent.deleted")).toMatchObject({ channelLinksCleared: 0 });
  });

  it("doesn't count a bot token a deleted agent left behind as a remaining bot", async () => {
    const agent = await seedAgent();
    const gone = await seedAgent({ deletedAt: new Date() });
    await seedBot(agent.id);
    await seedBot(gone.id);
    await seedLink();

    await deleteAgentAsAdmin(agent.id);

    expect(await telegramLinkCount()).toBe(0);
  });

  it("leaves the links alone when the agent had no bot", async () => {
    // No bot anywhere, but the deletion didn't end one either: not its call.
    const agent = await seedAgent();
    await seedLink();

    await deleteAgentAsAdmin(agent.id);

    expect(await telegramLinkCount()).toBe(1);
    expect(auditedDetail("agent.deleted")).toMatchObject({ channelLinksCleared: 0 });
  });

  it("doesn't take a leftover conflict marker for a bot", async () => {
    // Other bot settings can outlive the token; only the token is the bot.
    const agent = await seedAgent();
    await setSetting(`telegram_conflict_disabled:${agent.id}`, "conflict");
    await seedLink();

    await deleteAgentAsAdmin(agent.id);

    expect(await telegramLinkCount()).toBe(1);
  });

  it("keeps the links when the deletion rolls back", async () => {
    const agent = await seedAgent();
    await seedBot(agent.id);
    await seedLink();
    let clearedInside = -1;

    await expect(
      db.transaction(async (tx) => {
        await softDeleteAgentRows(tx, [agent.id]);
        clearedInside = (await tx.select().from(channelLinks)).length;
        throw new Error("later step failed");
      })
    ).rejects.toThrow("later step failed");

    expect(clearedInside).toBe(0);
    expect(await telegramLinkCount()).toBe(1);
    const [row] = await db.select().from(agents).where(eq(agents.id, agent.id));
    expect(row.deletedAt).toBeNull();
  });
});

describe("deactivating a user", () => {
  it("removes the links when their personal agents held the last bots", async () => {
    const owner = await seedUser();
    const first = await seedAgent({ isPersonal: true, ownerId: owner.id });
    const second = await seedAgent({ isPersonal: true, ownerId: owner.id });
    await seedBot(first.id);
    await seedBot(second.id);
    await seedLink();
    await seedLink();

    await deactivateAsAdmin(owner.id);

    expect(await telegramLinkCount()).toBe(0);
    expect(auditedDetail("user.deleted")).toMatchObject({ channelLinksCleared: 2 });
  });

  it("keeps the links while a shared agent still has a bot", async () => {
    const owner = await seedUser();
    const personal = await seedAgent({ isPersonal: true, ownerId: owner.id });
    const shared = await seedAgent();
    await seedBot(personal.id);
    await seedBot(shared.id);
    await seedLink();

    await deactivateAsAdmin(owner.id);

    expect(await telegramLinkCount()).toBe(1);
    expect(auditedDetail("user.deleted")).toMatchObject({ channelLinksCleared: 0 });
  });

  it("reports nothing cleared for a user without agents", async () => {
    const owner = await seedUser();
    await seedLink();

    await deactivateAsAdmin(owner.id);

    expect(await telegramLinkCount()).toBe(1);
    expect(auditedDetail("user.deleted")).toMatchObject({ channelLinksCleared: 0 });
  });
});
