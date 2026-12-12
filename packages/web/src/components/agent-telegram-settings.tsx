"use client";

import { useState, useEffect, useCallback } from "react";
import { toast } from "sonner";
import { apiPost, apiDelete } from "@/lib/api-client";
import type { SetBotTokenInput } from "@/lib/schemas/telegram";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { CircleCheck, ChevronDown, Lock, ArrowRight, TriangleAlert } from "lucide-react";
import Link from "next/link";
import { useRestart } from "@/components/restart-provider";

interface TelegramConfig {
  configured: boolean;
  hint?: string;
  botUsername?: string;
  mainBotConfigured?: boolean;
  /** #477 layer 2: true when the watchdog auto-disabled this account after a
   * sustained Telegram getUpdates-409 conflict (another deployment polling
   * the same bot token). Survives restarts — config regen skips this account
   * until [Reconnect] clears it. */
  conflictDisabled?: boolean;
  conflictDisabledAt?: string;
  lastError?: string;
}

interface AgentTelegramSettingsProps {
  agentId: string;
  onConnected?: () => void;
  /** Render without Card wrapper (for embedding in an existing Card) */
  bare?: boolean;
  /**
   * The agent is a personal agent (Smithers). Only used to keep the empty state
   * from pointing at itself during first-time setup — Smithers IS the main bot.
   */
  isSmithers?: boolean;
  /**
   * Whether the current user may connect a bot. The connect path is admin-only;
   * a non-admin owner may disconnect their personal bot but cannot connect one,
   * so when `false` we show an ask-your-admin note instead of the token form
   * (which would 403 on submit). Defaults to allowing the form. (#476 gap 2)
   */
  isAdmin?: boolean;
}

export function AgentTelegramSettings({
  agentId,
  onConnected,
  bare,
  isSmithers,
  isAdmin,
}: AgentTelegramSettingsProps) {
  const { triggerRestart } = useRestart();
  const [config, setConfig] = useState<TelegramConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [botToken, setBotToken] = useState("");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState("");
  const [guideOpen, setGuideOpen] = useState(false);
  const [connectedUsername, setConnectedUsername] = useState<string | null>(null);
  const [channelHealth, setChannelHealth] = useState<{
    degraded: boolean;
    lastError: string | null;
  }>({ degraded: false, lastError: null });
  // #477 layer 2: once the user clicks [Reconnect] on the auto-disabled
  // banner, show the normal connect form so they can re-submit a token (their
  // own or a fresh, environment-specific one) — the POST clears the disabled
  // marker on success.
  const [showReconnectForm, setShowReconnectForm] = useState(false);

  const fetchConfig = useCallback(async () => {
    try {
      const res = await fetch(`/api/agents/${agentId}/channels/telegram`);
      if (!res.ok) {
        setLoadFailed(true);
        return;
      }
      setConfig(await res.json());
      setLoadFailed(false);
    } catch {
      setLoadFailed(true);
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void fetchConfig();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchConfig]);

  // Poll live channel health so a degraded Telegram poller (e.g. a
  // cross-environment getUpdates-409 conflict) surfaces here, not only in the
  // audit log. Only while a bot is configured for this agent, and not for a
  // non-admin owner: the snapshot is admin-only and every poll would be refused.
  useEffect(() => {
    if (!config?.configured || isAdmin === false) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await fetch(`/api/health/openclaw?channelHealth=1`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          channelHealth?: Array<{
            channel: string;
            accountId: string;
            state: string;
            lastError: string | null;
          }>;
        };
        const mine = (data.channelHealth ?? []).find(
          (h) => h.channel === "telegram" && h.accountId === agentId
        );
        if (!cancelled) {
          setChannelHealth({
            degraded: mine?.state === "degraded",
            lastError: mine?.lastError ?? null,
          });
        }
      } catch {
        // transient — keep the last known state
      }
    };
    void poll();
    const id = setInterval(poll, 10000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [config?.configured, agentId, isAdmin]);

  async function handleConnect() {
    if (!botToken.trim()) return;

    setSaving(true);
    setError("");

    try {
      const data = await apiPost<{ botUsername?: string | null }, SetBotTokenInput>(
        `/api/agents/${agentId}/channels/telegram`,
        { botToken }
      );

      setConnectedUsername(data.botUsername || null);
      setBotToken("");
      // A successful (re)connect clears the auto-disable marker server-side, so
      // leave the reconnect form and let the refreshed config drop us back into
      // the normal connected view — otherwise the user is stranded on an empty
      // token form after connecting (#477 layer 2).
      setShowReconnectForm(false);
      triggerRestart();
      toast.success("Telegram bot connected");
      fetchConfig();
      onConnected?.();
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to connect";
      setError(message);
    } finally {
      setSaving(false);
    }
  }

  async function handleDisconnect() {
    setRemoving(true);
    setError("");

    try {
      await apiDelete(`/api/agents/${agentId}/channels/telegram`);

      setConnectedUsername(null);
      triggerRestart();
      toast.success("Telegram bot disconnected");
      fetchConfig();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to disconnect");
    } finally {
      setRemoving(false);
    }
  }

  if (loading) {
    return <div className="text-muted-foreground text-sm">Loading...</div>;
  }

  const isConfigured = config?.configured === true;
  // Strict `=== false` (not `!config?.mainBotConfigured`) so missing/undefined
  // doesn't trip the empty state on initial load or for older API responses.
  // Smithers (`isSmithers`) is exempt because it IS the main bot being set up —
  // otherwise first-time setup would show an empty state pointing to itself.
  const mainBotMissing = config?.mainBotConfigured === false && !isConfigured && !isSmithers;
  // #477 layer 2: a persistent, actionable condition — never a toast (the
  // project's error/notification policy reserves toasts for transient,
  // retryable errors). Suppressed once the user clicks Reconnect so the
  // normal connect form takes over.
  const conflictDisabled = isConfigured && config?.conflictDisabled === true && !showReconnectForm;

  const disconnectDialog = (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          className="text-destructive hover:text-destructive"
          disabled={removing}
        >
          {removing ? "Disconnecting..." : "Disconnect"}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect Telegram bot?</AlertDialogTitle>
          <AlertDialogDescription>
            {isSmithers
              ? "This will disconnect Pinchy's main Telegram bot for everyone who chats with their own Smithers through it, not just for you."
              : "This will remove the Telegram bot connection for this agent. Users will no longer be able to chat with the agent via Telegram."}{" "}
            If this is the last Telegram bot, everyone&apos;s account link is removed too.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={handleDisconnect}>
            Disconnect
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );

  const content = (
    <div className="space-y-4">
      {loadFailed ? (
        <div className="space-y-3">
          <p role="alert" className="text-sm text-destructive">
            We couldn&apos;t load this agent&apos;s Telegram settings.
          </p>
          <Button type="button" variant="outline" onClick={() => void fetchConfig()}>
            Try again
          </Button>
        </div>
      ) : conflictDisabled ? (
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <TriangleAlert className="size-5 text-destructive shrink-0" />
            <span className="text-sm font-medium">Disabled</span>
            {config?.hint && <Badge variant="secondary">····{config.hint}</Badge>}
          </div>
          <p className="text-sm text-muted-foreground">
            {isAdmin === false
              ? "This bot token is being polled by another deployment. You'd need admin rights to reconnect it yourself, but you can disconnect it."
              : "This bot token is being polled by another deployment. Reconnect once you've stopped it there or switched to a separate token."}
          </p>
          <div className="flex items-center gap-2">
            {isAdmin !== false && (
              <Button type="button" onClick={() => setShowReconnectForm(true)}>
                Reconnect
              </Button>
            )}
            {disconnectDialog}
          </div>
        </div>
      ) : mainBotMissing ? (
        <div className="space-y-4 text-center py-6">
          <div className="space-y-2">
            <p className="text-sm font-medium">Telegram isn&apos;t set up yet</p>
            <p className="text-sm text-muted-foreground max-w-md mx-auto">
              Before you can connect this agent to Telegram, Pinchy&apos;s main bot needs to be
              configured first. That&apos;s the bot users message to link their account.
            </p>
          </div>
          <Button asChild>
            <Link href="/settings?tab=telegram">
              Go to Telegram Settings
              <ArrowRight className="size-4" />
            </Link>
          </Button>
        </div>
      ) : isConfigured && !showReconnectForm ? (
        <>
          <div className="flex items-center gap-2">
            {channelHealth.degraded ? (
              <TriangleAlert className="size-5 text-destructive shrink-0" />
            ) : (
              <CircleCheck className="size-5 text-green-600 shrink-0" />
            )}
            <span className="text-sm font-medium">Connected</span>
            {connectedUsername && <Badge variant="secondary">@{connectedUsername}</Badge>}
            {channelHealth.degraded && (
              <Badge variant="destructive" title={channelHealth.lastError ?? undefined}>
                Degraded
              </Badge>
            )}
          </div>
          {channelHealth.degraded && (
            <p className="text-xs text-destructive">
              This bot&apos;s Telegram connection is failing to poll. The most likely cause is the
              same bot token running on another deployment (staging, a local stack) — Telegram
              allows only one poller per token. Make sure only one environment uses this token.
            </p>
          )}
          {config?.hint && (
            <p className="text-xs text-muted-foreground flex items-center gap-1">
              <Lock className="size-3" />
              Token ending in ····{config.hint}
            </p>
          )}
          {disconnectDialog}
        </>
      ) : isAdmin === false ? (
        <p className="text-sm text-muted-foreground">
          This agent has no Telegram bot of its own. To chat with it on Telegram,{" "}
          <Link
            href="/settings?tab=telegram"
            className="text-primary-accent underline hover:no-underline"
          >
            link your account
          </Link>{" "}
          to the main bot. If Telegram isn&apos;t set up yet, ask an administrator.
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            Create a Telegram bot for this agent. Pick a name your team will recognize. The bot name
            must be unique and can&apos;t be changed later.
          </p>

          <Collapsible open={guideOpen} onOpenChange={setGuideOpen}>
            <CollapsibleTrigger className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
              <ChevronDown
                className={`size-4 transition-transform ${guideOpen ? "rotate-180" : ""}`}
              />
              How to create a Telegram bot
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="mt-3 space-y-3 rounded-md border p-3 text-sm">
                <p className="text-muted-foreground">
                  Tip: Use{" "}
                  <a
                    href="https://web.telegram.org"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary-accent hover:underline"
                  >
                    Telegram Web
                  </a>{" "}
                  or the desktop app to easily copy the token.
                </p>
                <ol className="space-y-1.5 list-decimal list-inside text-muted-foreground">
                  <li>
                    Open{" "}
                    <a
                      href="https://t.me/BotFather"
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary-accent hover:underline"
                    >
                      @BotFather
                    </a>{" "}
                    in Telegram
                  </li>
                  <li>
                    Send <code className="bg-muted px-1 rounded">/newbot</code>
                  </li>
                  <li>Choose a display name</li>
                  <li>
                    Choose a username ending in <code className="bg-muted px-1 rounded">bot</code>
                  </li>
                  <li>Copy the token BotFather gives you</li>
                </ol>
              </div>
            </CollapsibleContent>
          </Collapsible>

          <div className="space-y-2">
            <Label htmlFor="telegram-bot-token">Bot Token</Label>
            <Input
              id="telegram-bot-token"
              type="password"
              placeholder="Paste your bot token here"
              value={botToken}
              onChange={(e) => {
                setBotToken(e.target.value);
                setError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleConnect();
                }
              }}
            />
            <p className="text-xs text-muted-foreground flex items-center gap-1">
              <Lock className="size-3" />
              Your bot token is encrypted at rest and never leaves your server.
            </p>
            <p className="text-xs text-muted-foreground">
              Use a separate bot token for each environment (staging, production, local). Telegram
              only allows one poller per token — Pinchy checks for this at connect time and rejects
              a token another deployment is already using.
            </p>
          </div>

          {connectedUsername && (
            <div className="flex items-center gap-2 text-sm text-green-700 dark:text-green-600">
              <CircleCheck className="size-4" />
              Connected to @{connectedUsername}
            </div>
          )}

          {error && <p className="text-sm text-destructive">{error}</p>}

          <Button onClick={handleConnect} disabled={!botToken.trim() || saving}>
            {saving ? "Connecting..." : "Connect"}
          </Button>
        </>
      )}
    </div>
  );

  if (bare) return content;

  return (
    <div className="space-y-6 pt-4">
      <Card>
        <CardHeader>
          <CardTitle>Telegram</CardTitle>
          <CardDescription>
            Connect a Telegram bot so users can chat with this agent directly in Telegram.
          </CardDescription>
        </CardHeader>
        <CardContent>{content}</CardContent>
      </Card>
    </div>
  );
}
