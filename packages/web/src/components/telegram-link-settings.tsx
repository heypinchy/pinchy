"use client";

import { useState, useEffect, useCallback } from "react";
import { QRCodeSVG } from "qrcode.react";
import { apiPost, apiDelete, errorMessage } from "@/lib/api-client";
import type { LinkTelegramInput } from "@/lib/schemas/telegram";
import { toast } from "sonner";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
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
import { ExternalLink, CircleCheck } from "lucide-react";
import { AgentTelegramSettings } from "./agent-telegram-settings";

interface TelegramLinkStatus {
  linked: boolean;
  channelUserId?: string;
}

interface TelegramBot {
  agentId: string;
  agentName: string;
  botUsername: string;
  isPersonal: boolean;
}

interface TelegramLinkSettingsProps {
  isAdmin: boolean;
}

export function TelegramLinkSettings({ isAdmin }: TelegramLinkSettingsProps) {
  const [linkStatus, setLinkStatus] = useState<TelegramLinkStatus | null>(null);
  const [bots, setBots] = useState<TelegramBot[]>([]);
  // Asked of the server: the main bot may sit on another admin's Smithers, so
  // the bots listed here can't tell whether one exists.
  const [mainBotMissing, setMainBotMissing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [code, setCode] = useState("");
  const [linking, setLinking] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [linkError, setLinkError] = useState("");
  const [pairingStep, setPairingStep] = useState<1 | 2>(1);

  const [removingAll, setRemovingAll] = useState(false);

  // Admin setup state
  const [showSetup, setShowSetup] = useState(false);
  const [smithersId, setSmithersId] = useState<string | null>(null);

  const fetchData = useCallback(async () => {
    try {
      const [linkRes, botsRes] = await Promise.all([
        fetch("/api/settings/telegram"),
        fetch("/api/settings/telegram/bots"),
      ]);

      if (linkRes.ok) {
        setLinkStatus(await linkRes.json());
      } else {
        setLinkStatus({ linked: false });
      }

      if (botsRes.ok) {
        const data = await botsRes.json();
        setBots(data.bots || []);
        setMainBotMissing(data.mainBotConfigured === false);
      }
    } catch {
      setLinkStatus({ linked: false });
    } finally {
      setLoading(false);
    }
  }, []);

  // Find Smithers agent for inline setup
  useEffect(() => {
    if (isAdmin) {
      fetch("/api/agents")
        .then((res) => {
          if (!res.ok) return [];
          return res.json();
        })
        .then((data) => {
          const agents = Array.isArray(data) ? data : [];
          const smithers = agents.find(
            (a: { avatarSeed: string | null; isPersonal: boolean }) =>
              a.isPersonal && a.avatarSeed === "__smithers__"
          );
          if (smithers) setSmithersId(smithers.id);
        })
        .catch(() => {});
    }
  }, [isAdmin]);

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (!cancelled) void fetchData();
    });
    return () => {
      cancelled = true;
    };
  }, [fetchData]);

  async function handleLink() {
    if (!code.trim()) return;

    setLinking(true);
    setLinkError("");
    try {
      await apiPost<unknown, LinkTelegramInput>("/api/settings/telegram", { code: code.trim() });
      setCode("");
      setLinkError("");
      toast.success("Telegram account linked");
      await fetchData();
    } catch (e) {
      setLinkError(errorMessage(e, "Failed to link Telegram account"));
    } finally {
      setLinking(false);
    }
  }

  async function handleUnlink() {
    setUnlinking(true);
    try {
      await apiDelete("/api/settings/telegram");
      setPairingStep(1);
      toast.success("Telegram account unlinked");
      await fetchData();
    } catch (e) {
      toast.error(errorMessage(e, "Failed to unlink Telegram account"));
    } finally {
      setUnlinking(false);
    }
  }

  async function handleRemoveAll() {
    setRemovingAll(true);
    try {
      await apiDelete("/api/settings/telegram/all");
      toast.success("Telegram removed");
      await fetchData();
    } catch (e) {
      toast.error(errorMessage(e, "Failed to remove Telegram"));
    } finally {
      setRemovingAll(false);
    }
  }

  if (loading) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Telegram</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">Loading...</p>
        </CardContent>
      </Card>
    );
  }

  const primaryBot = bots[0];
  const agentBots = bots.filter((b) => !b.isPersonal);

  const smithersSetup = smithersId ? (
    <AgentTelegramSettings agentId={smithersId} onConnected={fetchData} bare isSmithers />
  ) : (
    <p className="text-sm text-muted-foreground">Loading...</p>
  );

  // Without the main bot no further agent can be connected, so an admin can
  // set one up here even while shared agents' bots remain.
  const mainBotSetup = isAdmin && mainBotMissing && (
    <div className="space-y-4 border-b pb-6 mb-6">
      {!showSetup ? (
        <>
          <div className="space-y-2">
            <p className="text-sm font-medium">Pinchy&apos;s main bot isn&apos;t set up</p>
            <p className="text-sm text-muted-foreground">
              It&apos;s the bot people reach their own Smithers through. Until it&apos;s set up, you
              can&apos;t connect further agents to Telegram.
            </p>
          </div>
          <Button onClick={() => setShowSetup(true)}>Set up main bot</Button>
        </>
      ) : (
        smithersSetup
      )}
    </div>
  );

  // State 3: User is linked
  if (linkStatus?.linked) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Telegram</CardTitle>
          <CardDescription>Your Telegram account is connected.</CardDescription>
        </CardHeader>
        <CardContent>
          {mainBotSetup}
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <CircleCheck className="size-5 text-green-600 shrink-0" />
              <Badge className="bg-green-700 text-white">Linked</Badge>
              {primaryBot && (
                <span className="text-sm text-muted-foreground">via @{primaryBot.botUsername}</span>
              )}
            </div>
            <Button variant="outline" onClick={handleUnlink} disabled={unlinking}>
              {unlinking ? "Unlinking..." : "Unlink Telegram account"}
            </Button>
            {isAdmin && (
              <AlertDialog>
                <AlertDialogTrigger asChild>
                  <Button
                    variant="ghost"
                    className="text-destructive hover:text-destructive"
                    disabled={removingAll}
                  >
                    {removingAll ? "Removing..." : "Remove Telegram for everyone"}
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>Remove Telegram for everyone?</AlertDialogTitle>
                    <AlertDialogDescription asChild>
                      <div className="space-y-3 text-sm text-muted-foreground">
                        <p>
                          {mainBotMissing
                            ? "This will unlink all users from their Telegram accounts."
                            : "This will disconnect Pinchy's main Telegram bot and unlink all users from their Telegram accounts."}
                        </p>
                        {agentBots.length > 0 && (
                          <div className="space-y-2">
                            <p>
                              It will also disconnect Telegram from{" "}
                              {agentBots.length === 1
                                ? "this 1 agent"
                                : `these ${agentBots.length} agents`}
                              :
                            </p>
                            <ul className="list-disc list-inside max-h-40 overflow-y-auto">
                              {agentBots.map((b) => (
                                <li key={b.agentId}>{b.agentName}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        <p>
                          {agentBots.length > 0
                            ? "You can set it up again later, but agent bots will need to be reconnected one by one."
                            : "You can set it up again later."}
                        </p>
                      </div>
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>Cancel</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={handleRemoveAll}>
                      Remove Telegram
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
          </div>
        </CardContent>
      </Card>
    );
  }

  const hasBots = bots.length > 0;

  // State 1: No bots configured
  if (!hasBots) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Telegram</CardTitle>
          <CardDescription>Chat with your agents directly in Telegram.</CardDescription>
        </CardHeader>
        <CardContent>
          {isAdmin ? (
            <div className="space-y-4">
              {!showSetup ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    Set up Telegram so your team can chat with agents from their phone. Once
                    enabled, all team members can link their Telegram account.
                  </p>
                  <Button onClick={() => setShowSetup(true)}>Set up Telegram</Button>
                </>
              ) : (
                smithersSetup
              )}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              Telegram isn&apos;t set up yet. Ask your administrator to enable it.
            </p>
          )}
        </CardContent>
      </Card>
    );
  }

  // State 2: Bots exist, user not linked
  const botLink = `https://t.me/${primaryBot.botUsername}`;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Telegram</CardTitle>
        <CardDescription>Link your Telegram account to chat with agents.</CardDescription>
      </CardHeader>
      <CardContent>
        {mainBotSetup}
        {/* Step indicator */}
        <div className="flex items-center gap-2 mb-6">
          <div
            className={`h-1.5 flex-1 rounded-full ${pairingStep >= 1 ? "bg-primary-accent" : "bg-muted"}`}
          />
          <div
            className={`h-1.5 flex-1 rounded-full ${pairingStep >= 2 ? "bg-primary-accent" : "bg-muted"}`}
          />
        </div>

        {pairingStep === 1 ? (
          <div className="space-y-6">
            <div className="flex flex-col items-center gap-4">
              <div className="rounded-lg border p-4 bg-white">
                <QRCodeSVG value={botLink} size={180} />
              </div>
              <p className="text-sm text-muted-foreground text-center max-w-sm">
                Scan this code with your phone to open the bot in Telegram. Send any message to get
                started.
              </p>
              <a
                href={botLink}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-sm text-primary-accent hover:underline"
              >
                Or open in Telegram
                <ExternalLink className="size-3" />
              </a>
            </div>
            <Button className="w-full" onClick={() => setPairingStep(2)}>
              I sent a message
            </Button>
          </div>
        ) : (
          <div className="space-y-6">
            <p className="text-sm text-muted-foreground">
              The bot replied with a message like this. Copy the{" "}
              <span className="font-semibold text-foreground">pairing code</span> and paste it
              below.
            </p>

            {/* Mock Telegram incoming message bubble: white in both themes, so fixed text colors */}
            <div className="flex select-none pointer-events-none">
              <div className="max-w-xs rounded-2xl rounded-bl-sm bg-white border shadow px-3.5 py-2.5 text-sm text-gray-500 space-y-2">
                <p>OpenClaw: access not configured.</p>
                <p>Your Telegram user id: 1234567890</p>
                <div className="rounded-md border-2 border-primary/30 bg-primary/5 px-2.5 py-1.5 text-gray-800">
                  Pairing code: <span className="font-bold text-amber-800">ABC123XY</span>
                </div>
                <p>
                  Ask the bot owner to approve with:
                  <br />
                  openclaw pairing approve telegram ABC123XY
                </p>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="pairing-code">Pairing Code</Label>
              <div className="flex items-center gap-2">
                <Input
                  id="pairing-code"
                  placeholder="e.g. ABC123XY"
                  value={code}
                  onChange={(e) => {
                    setCode(e.target.value);
                    setLinkError("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleLink();
                    }
                  }}
                />
                <Button onClick={handleLink} disabled={linking || !code.trim()}>
                  {linking ? "Linking..." : "Link"}
                </Button>
              </div>
              {linkError && <p className="text-sm text-destructive">{linkError}</p>}
            </div>

            <button
              onClick={() => setPairingStep(1)}
              className="text-sm text-muted-foreground hover:text-foreground transition-colors"
            >
              &larr; Back
            </button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
