import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/api-auth";
import { db } from "@/db";
import { users } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { deferAuditLog } from "@/lib/audit-deferred";
import { recalculateTelegramAllowStores } from "@/lib/telegram-allow-store";
import { getUserSocketRegistry } from "@/server/user-sockets";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ userId: string }> }
) {
  const sessionOrError = await requireAdmin();
  if (sessionOrError instanceof NextResponse) return sessionOrError;
  const session = sessionOrError;

  const { userId } = await params;

  const [reactivated] = await db
    .update(users)
    .set({ banned: false, banReason: null, banExpires: null })
    .where(and(eq(users.id, userId), eq(users.banned, true)))
    .returning();

  if (!reactivated) {
    return NextResponse.json({ error: "User not found" }, { status: 404 });
  }

  // Deactivation told the WebSocket layer to refuse this user; lift that, or
  // their next chat would be closed the moment it opened.
  getUserSocketRegistry().restore(userId);

  deferAuditLog({
    actorType: "user",
    actorId: session.user.id!,
    eventType: "user.updated",
    resource: `user:${userId}`,
    detail: { changes: { status: { from: "deactivated", to: "active" } } },
    outcome: "success",
  });

  // Deactivation took a linked Telegram account off the allow lists. Put it
  // back now rather than whenever something else rewrites them. A failure does
  // not undo the reactivation (a retry would answer 404), and the allow store
  // tries again on its own.
  try {
    await recalculateTelegramAllowStores();
  } catch (err) {
    console.error("[users] could not rewrite the Telegram allow lists:", err);
  }

  return NextResponse.json({ success: true });
}
