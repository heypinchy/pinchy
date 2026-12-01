import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, withAuth } from "@/lib/api-auth";
import {
  validateTelegramBotToken,
  hasMainTelegramBot,
  probeTelegramPollingConflict,
  getLiveTelegramBotTokens,
} from "@/lib/telegram";
import { getSetting, setSetting, deleteSetting } from "@/lib/settings";
import { appendAuditLog } from "@/lib/audit";
import { updateTelegramChannelConfig, regenerateOpenClawConfig } from "@/lib/openclaw-config";
import {
  clearAllowStoreForAccount,
  recalculateTelegramAllowStores,
} from "@/lib/telegram-allow-store";
import { db } from "@/db";
import { channelLinks } from "@/db/schema";
import { eq } from "drizzle-orm";
import { parseRequestBody } from "@/lib/api-validation";
import { setBotTokenSchema } from "@/lib/schemas/telegram";
import { getAgentWithAccess } from "@/lib/agent-access";

/**
 * Who may see whether an agent has a bot, and disconnect it: an admin, or a
 * personal agent's owner. The org-wide "Remove Telegram for everyone" is too
 * blunt for a single user's Smithers (#476 gap 2). Connecting stays admin-only.
 *
 * Only ever asked AFTER `getAgentWithAccess`, which already answered 404 for
 * anything the caller cannot see, so a 403 from here discloses nothing.
 */
function mayManageBot(
  agent: { isPersonal: boolean; ownerId: string | null },
  user: { id?: string; role?: string | null }
): boolean {
  return user.role === "admin" || (agent.isPersonal && agent.ownerId === user.id);
}

export const GET = withAuth<{ params: Promise<{ agentId: string }> }>(
  async (_req, { params }, session) => {
    const { agentId } = await params;

    // Both gates before anything else, and the read gate must be awaited on its
    // own rather than folded into the Promise.all below: a refusal has to cost
    // no lookup of this agent's token. Being an admin is not a visibility rule —
    // see getAgentWithAccess's docblock.
    //
    // The personal agent that matters here is the caller's OWN Smithers, which
    // the gate lets an owner through; telegram-link-settings.tsx finds it in the
    // admin's own `/api/agents` list. Only somebody else's is turned away.
    const agentOrError = await getAgentWithAccess(agentId, session.user.id!, session.user.role);
    if (agentOrError instanceof NextResponse) return agentOrError;
    const agent = agentOrError;

    if (!mayManageBot(agent, session.user)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const isAdmin = session.user.role === "admin";

    const [botToken, globalMainBot] = await Promise.all([
      getSetting(`telegram_bot_token:${agentId}`),
      hasMainTelegramBot(),
    ]);

    // Personal agents (Smithers) are themselves the main bot — the prerequisite
    // is trivially satisfied from their perspective, otherwise first-time setup
    // would hit an unresolvable chicken-and-egg.
    const mainBotConfigured = agent.isPersonal ? true : globalMainBot;

    if (!botToken) {
      return NextResponse.json({ configured: false, mainBotConfigured });
    }

    // #477 layer 2: surface the auto-disable state so the UI can show a
    // persistent, actionable banner instead of silently looking "connected"
    // while config regeneration is actually skipping this account.
    const disabledRaw = await getSetting(`telegram_conflict_disabled:${agentId}`);
    let conflictDisabled = false;
    let conflictDisabledAt: string | undefined;
    let lastError: string | undefined;
    if (disabledRaw) {
      try {
        const parsed = JSON.parse(disabledRaw) as {
          reason?: string;
          lastError?: string;
          disabledAt?: string;
        };
        conflictDisabled = true;
        conflictDisabledAt = parsed.disabledAt;
        lastError = parsed.lastError;
      } catch {
        // Malformed marker — treat as disabled (fail safe) without the extra detail.
        conflictDisabled = true;
      }
    }

    return NextResponse.json({
      configured: true,
      mainBotConfigured,
      conflictDisabled,
      ...(conflictDisabledAt ? { conflictDisabledAt } : {}),
      // The token's last characters and the poller's raw error text serve the
      // connect path, which is admin-only.
      ...(isAdmin ? { hint: botToken.slice(-4) } : {}),
      ...(isAdmin && lastError ? { lastError } : {}),
    });
  }
);

export async function POST(req: NextRequest, { params }: { params: Promise<{ agentId: string }> }) {
  const admin = await requireAdmin();
  if (admin instanceof NextResponse) return admin;
  const { agentId } = await params;

  // Read gate first, before the body is even parsed: connecting a bot to
  // another user's private Smithers is a write into an agent nobody can list,
  // and a validation error only a real id can reach would disclose which ids
  // are real. Same rule as the DELETE below.
  const agentOrError = await getAgentWithAccess(agentId, admin.user.id, admin.user.role);
  if (agentOrError instanceof NextResponse) return agentOrError;
  const agent = agentOrError;

  const parsed = await parseRequestBody(setBotTokenSchema, req);
  if ("error" in parsed) return parsed.error;
  const { botToken } = parsed.data;

  // Guard: main Telegram bot must exist before additional agents can connect.
  // Users can only link their Telegram account via the main bot — without it,
  // per-agent bots have no way to reach any user. Personal agents (Smithers)
  // are exempt because they ARE the main bot being set up.
  if (!agent.isPersonal && !(await hasMainTelegramBot())) {
    return NextResponse.json({ error: "telegram_not_configured" }, { status: 409 });
  }

  // Validate token via Telegram API first (gives us the botId for duplicate check)
  const validation = await validateTelegramBotToken(botToken);
  if (!validation.valid) {
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  // Check for duplicate bot token — Telegram only allows one getUpdates consumer per token.
  // Compare bot IDs (first part of token: "<botId>:<secret>") across all live agents.
  const liveBotTokens = await getLiveTelegramBotTokens();

  const newBotId = botToken.split(":")[0];
  for (const [otherAgentId, existingToken] of liveBotTokens) {
    if (otherAgentId === agentId) continue; // same agent, allow re-connect
    if (existingToken.split(":")[0] === newBotId) {
      return NextResponse.json(
        { error: "This bot token is already in use by another agent" },
        { status: 409 }
      );
    }
  }

  // Point-in-time probe: reject a token another deployment (staging, prod, a
  // local stack) is already polling right now. Best-effort only — see
  // probeTelegramPollingConflict's doc comment — so it never blocks a connect
  // for any reason other than a confirmed Telegram getUpdates 409. Runs after
  // getMe validation and the duplicate-token check so it only fires for an
  // otherwise-valid, not-already-connected-here token (issue #477 layer 1).
  //
  // Skip the probe on a self-reconnect: if this agent already has this exact
  // token stored, OpenClaw's own worker for THIS deployment is the (only)
  // poller. Probing getUpdates would then race our own poller and can
  // false-positive with a 409, wrongly rejecting a legitimate re-connect as an
  // "another deployment" conflict. A genuinely new token has no such poller yet.
  const currentToken = await getSetting(`telegram_bot_token:${agentId}`);
  if (currentToken !== botToken) {
    const conflictProbe = await probeTelegramPollingConflict(botToken);
    if (conflictProbe.conflict) {
      return NextResponse.json(
        {
          error:
            "This bot is already being polled by another deployment (for example a staging or production stack). Use a separate bot token per environment, or disconnect it there first.",
        },
        { status: 409 }
      );
    }
  }

  // DB first (source of truth)
  await setSetting(`telegram_bot_token:${agentId}`, botToken, true);
  await setSetting(`telegram_bot_username:${agentId}`, validation.botUsername!, false);
  // #477 layer 2: a successful (re)connect clears any prior auto-disable, so
  // the next config regen includes this account again — this is the
  // [Reconnect] path referenced in the disabled-state UI.
  await deleteSetting(`telegram_conflict_disabled:${agentId}`);

  // A personal agent's bot (the main bot) hands each linked user their own
  // agent through per-peer bindings, and the allow store lets a user in only
  // once OpenClaw routes them there. The targeted write carries only the
  // account-wide binding, so after a reconnect or a token change every linked
  // member would stay locked out until some unrelated change regenerated the
  // config. The full regeneration writes the account and its peer bindings
  // together.
  //
  // A shared agent's bot needs just the one account-wide binding: update only
  // the Telegram channel config (targeted write — preserves OpenClaw-enriched
  // fields like agents.defaults to avoid hot-reloads that break polling).
  // updateTelegramChannelConfig() also notifies restart-state on actual write so
  // /api/health/openclaw reflects the pending OC restart.
  //
  // The targeted write also falls back to the full one when the on-disk
  // roster predates this agent (its create-regen is still in flight):
  // OpenClaw ≥2026.7.1 rejects a config whose bindings reference an agent
  // missing from the roster, so the targeted patch was not written. The full
  // regeneration emits the roster, the account and its bindings consistently
  // from the DB (the token is already stored above).
  const needsFullConfig =
    agent.isPersonal ||
    updateTelegramChannelConfig(agentId, { botToken }) === "agent-not-in-config";
  if (needsFullConfig) {
    await regenerateOpenClawConfig();
  }

  // Populate allow-from store with all linked users who have permission to this agent
  await recalculateTelegramAllowStores();

  await appendAuditLog({
    actorType: "user",
    actorId: admin.user.id,
    eventType: "channel.created",
    resource: `agent:${agentId}`,
    detail: {
      agent: { id: agentId, name: agent.name },
      channel: "telegram",
      botUsername: validation.botUsername,
    },
    outcome: "success",
  });

  return NextResponse.json({
    botUsername: validation.botUsername,
    botId: validation.botId,
  });
}

// The audit row is immutable, so it gets a fixed message rather than the
// error's, which can carry a file system path.
const CONFIG_WRITE_FAILED = "Could not remove the bot from the OpenClaw config";

export const DELETE = withAuth<{ params: Promise<{ agentId: string }> }>(
  async (_req, { params }, session) => {
    const { agentId } = await params;

    // Read gate first, write gate second. This route used to look the agent up
    // itself — 404 when the row was missing, 403 when the caller was neither
    // admin nor owner — which handed any logged-in member the existence oracle
    // `getAgentWithAccess` exists to close: someone else's personal agent is
    // enumerable by nobody, so 403 confirmed what no list would tell them.
    const agentOrError = await getAgentWithAccess(agentId, session.user.id!, session.user.role);
    if (agentOrError instanceof NextResponse) return agentOrError;
    const agent = agentOrError;

    if (!mayManageBot(agent, session.user)) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    await deleteSetting(`telegram_bot_token:${agentId}`);
    await deleteSetting(`telegram_bot_username:${agentId}`);
    // #477 layer 2: no orphan disabled-marker left behind for a bot that's
    // been fully disconnected and may later be reconnected with a fresh token.
    await deleteSetting(`telegram_conflict_disabled:${agentId}`);

    // Take this account out of the config (other accounts stay) and empty its
    // allow list (other bots are unaffected), each whichever way the other
    // goes. The config reaches OpenClaw in the background, up to a minute
    // later, and until then the empty list is what keeps the bot from
    // answering anyone. A failing clear must not undo the removal: once the
    // config lands the bot no longer runs, and the next recalculation drops
    // its list. updateTelegramChannelConfig() notifies restart-state on actual
    // write. A config write that fails doesn't stop the rest: the token is
    // already gone from the database, so the disconnect is audited, marked
    // failed, and the error reaches the caller afterwards.
    let configError: unknown = null;
    try {
      updateTelegramChannelConfig(agentId, null);
    } catch (err) {
      configError = err;
    }
    try {
      await clearAllowStoreForAccount(agentId);
    } catch (err) {
      console.error("[telegram] could not clear the allow list of a removed bot:", err);
    }

    // Gap 3 (#476): if this was the last Telegram bot, clear the user↔telegram-user
    // channel_links so a later re-registered bot can't re-grant access to stale
    // pairings without re-pairing. The org-wide "Remove Telegram for everyone"
    // already clears channel_links; this closes the per-agent-removal path where
    // every bot is gone individually but the links persisted.
    const remainingBotTokens = await getLiveTelegramBotTokens();
    let channelLinksCleared = 0;
    if (remainingBotTokens.size === 0) {
      const clearedLinks = await db
        .delete(channelLinks)
        .where(eq(channelLinks.channel, "telegram"))
        .returning({ id: channelLinks.id });
      channelLinksCleared = clearedLinks.length;
    }

    await appendAuditLog({
      actorType: "user",
      actorId: session.user.id,
      eventType: "channel.deleted",
      resource: `agent:${agentId}`,
      detail: {
        name: `telegram:${agent.name}`,
        agent: { id: agentId, name: agent.name },
        channel: "telegram",
        // Gap 3 (#476) hardening: a normal member disconnecting their own
        // personal bot can trigger an org-wide channel_links wipe if it was
        // the last Telegram bot. Surface the count here so the sweep is
        // attributable, not silent — 0 when other bots remain.
        channelLinksCleared,
      },
      ...(configError
        ? { outcome: "failure" as const, error: { message: CONFIG_WRITE_FAILED } }
        : { outcome: "success" as const }),
    });
    if (configError) throw configError;

    return NextResponse.json({ success: true });
  }
);
