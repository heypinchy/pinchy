"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { useParams, useRouter } from "next/navigation";
import { useScrollEdgeFade } from "@/hooks/use-scroll-edge-fade";
import { useTabParam, AGENT_SETTINGS_TABS, type AgentSettingsTab } from "@/hooks/use-tab-param";
import { authClient } from "@/lib/auth-client";
import { toast } from "sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AgentSettingsGeneral } from "@/components/agent-settings-general";
import { AgentSettingsFile } from "@/components/agent-settings-file";
import { AgentSettingsPersonality } from "@/components/agent-settings-personality";
import { AgentSettingsPermissions } from "@/components/agent-settings-permissions";
import { AgentSettingsAccess } from "@/components/agent-settings-access";
import { AgentSettingsDiagnostics } from "@/components/agent-settings-diagnostics";
import { AgentTelegramSettings } from "@/components/agent-telegram-settings";
import { AgentSettingsAutomations } from "@/components/agent-settings-automations";
import { useRestart } from "@/components/restart-provider";
import { normalizeStarterPrompts } from "@/lib/schemas/starter-prompts";
import { apiGet, apiPatch, apiPut, apiDelete, ApiError, errorMessage } from "@/lib/api-client";
import type { UpdateAgentInput, WriteAgentFileInput } from "@/lib/schemas/agents";
import type { SetAgentIntegrationsInput } from "@/lib/schemas/agent-integrations";
import { takeInstructionDraft } from "@/lib/instruction-handoff";
import type { AgentPluginConfig } from "@/db/schema";
import type { AgentVisibility } from "@/db/enums";

interface Agent {
  id: string;
  name: string;
  model: string;
  isPersonal: boolean;
  allowedTools: string[];
  pluginConfig: AgentPluginConfig | null;
  tagline: string | null;
  starterPrompts: string[];
  avatarSeed: string | null;
  personalityPresetId: string | null;
  // Narrowed to the enum the agents table's CHECK constraint enforces, so the
  // unified PATCH body below type-checks against the route's own schema.
  visibility: AgentVisibility;
  groupIds: string[];
}

interface Directory {
  path: string;
  name: string;
}

interface Connection {
  id: string;
  name: string;
  type: string;
  status?: string;
  data?: unknown;
}

interface Provider {
  id: string;
  name: string;
  models: Array<{ id: string; name: string }>;
}

interface GeneralValues {
  name: string;
  tagline: string;
  model: string;
  starterPrompts: string[];
}

interface PersonalityValues {
  avatarSeed: string | null;
  presetId: string | null;
  soulContent: string;
}

interface PermissionsValues {
  allowedTools: string[];
  allowedPaths: string[];
  integrations: Array<{
    connectionId: string;
    permissions: Array<{ model: string; operation: string }>;
  }>;
  webSearchConfig?: AgentPluginConfig["pinchy-web"];
  confirm?: Record<string, "confirm" | "allow">;
  integrationsLoaded: boolean;
}

interface AccessValues {
  visibility: AgentVisibility;
  groupIds: string[];
}

type DirtyTab = "general" | "personality" | "instructions" | "permissions" | "access";
type DirtyTabs = Set<DirtyTab>;

// The sections whose edits are drafts, saved together by the bar at the
// bottom. Telegram, Automations and Diagnostics act immediately and have
// nothing for that bar to save, so it only shows there while a draft section
// still holds unsaved changes.
const DRAFT_TABS: ReadonlySet<AgentSettingsTab> = new Set<DirtyTab>([
  "general",
  "personality",
  "instructions",
  "permissions",
  "access",
]);

// Single source of truth for which agent-settings tabs require admin (or
// personal-agent-owner) access. Non-admin visibility is derived from this
// instead of being a second, hand-maintained tab list that could drift.
const ADMIN_ONLY_TABS = new Set<AgentSettingsTab>([
  "permissions",
  "access",
  "telegram",
  "automations",
]);

function DirtyDot() {
  return (
    <span
      className="ml-1 size-1.5 rounded-full bg-amber-500 inline-block"
      aria-label="unsaved changes"
    />
  );
}

/**
 * Turns a failed save response into a message that says WHY.
 *
 * This used to be the constant "Failed to save some settings" — the same
 * sentence for a validation refusal, a permission refusal and a server fault,
 * with the server's own explanation read and discarded. #1095 is the bill:
 * production rejected every agent save for two days over a root-owned
 * TOOLS.md, the 500 named the EACCES, and the only place that text survived
 * was `docker compose logs`.
 *
 * The body is the primary source; status is the fallback, because a proxy 502
 * or a crashed process answers with HTML or nothing at all. Never returns
 * empty — the caller renders this as the sole feedback for a failed save.
 *
 * The saves now reject with an `ApiError` rather than resolving to a Response,
 * so the body has already been read: `ApiError.message` IS the route's `error`
 * when it sent one. `errorMessage` falls back exactly when it did not, which
 * is where the status belongs — a bare "Something went wrong" would throw away
 * the one fact a body-less 502 still carries.
 */
function describeSaveFailure(reason: unknown): string {
  if (reason instanceof ApiError) {
    return errorMessage(reason, `Failed to save settings (HTTP ${String(reason.status)})`);
  }
  // Not an ApiError: a network failure or an abort, whose own message is an
  // internal string ("Failed to fetch"), never user-facing copy.
  return "Failed to save settings";
}

export function AgentSettingsPageContent({
  mcpEnabled = false,
}: {
  /**
   * Server-gated MCP feature flag (PINCHY_MCP_ENABLED), read by the settings
   * route's server component via `isMcpEnabled()` and passed down here as a
   * plain prop — see app/(app)/chat/[agentId]/settings/page.tsx. Defaults to
   * false (fail closed) so this remains a purely additive prop.
   */
  mcpEnabled?: boolean;
} = {}) {
  const params = useParams();
  const router = useRouter();
  const agentId = params.agentId as string;
  const { data: session, isPending } = authClient.useSession();
  const { triggerRestart } = useRestart();
  const isAdmin = session?.user?.role === "admin";
  const [agent, setAgent] = useState<Agent | null>(null);
  // A personal agent's owner may manage its Telegram bot (disconnect) without
  // being an admin. The page is only viewable by the owner or an admin (see
  // `canEdit`), so `isPersonal` here implies the viewer owns it. (#476 gap 2)
  const canManageTelegram = isAdmin || agent?.isPersonal === true;
  // Deliberately NOT the Telegram gate above, though it used to be.
  //
  // Automations are email-only, and an agent's email access is granted on the
  // Permissions tab — which exists for SHARED agents and admins alone. A
  // personal agent has no way to hold an email connection at all, so an
  // Automations tab there could only ever offer an empty mailbox picker and a
  // create form that cannot be completed: a dead tab on every personal agent,
  // Smithers included. Telegram earns its broader gate because a personal
  // agent's owner really can manage a bot; there is no equivalent here.
  //
  // So the gate is the condition under which the agent can hold an email
  // connection in the first place — one value feeding both tabs (see
  // `showPermissions`), so the surface that configures email workflows cannot
  // drift away from the surface that grants the access they need.
  //
  // The management API stays deliberately broader (`canManageAgentWorkflows`
  // still admits a personal agent's owner) and that is not a disagreement: this
  // is UI reachability, not an authorization boundary. The write routes refuse
  // any workflow pointed at a mailbox the agent cannot read, so nothing here is
  // load-bearing for security.
  const canManageAgentConnections = isAdmin && agent?.isPersonal === false;
  const canManageAutomations = canManageAgentConnections;
  const visibleTabs: AgentSettingsTab[] =
    isPending || isAdmin
      ? [...AGENT_SETTINGS_TABS]
      : AGENT_SETTINGS_TABS.filter(
          (tab) =>
            !ADMIN_ONLY_TABS.has(tab) ||
            (tab === "telegram" && canManageTelegram) ||
            (tab === "automations" && canManageAutomations)
        );
  const [activeTab, setActiveTab] = useTabParam("general", visibleTabs);
  const {
    ref: tabListRef,
    element: tabListElement,
    style: tabListStyle,
  } = useScrollEdgeFade<HTMLDivElement>();

  const [providers, setProviders] = useState<Provider[]>([]);
  const [soulContent, setSoulContent] = useState("");
  const [agentsContent, setAgentsContent] = useState("");
  const [directories, setDirectories] = useState<Directory[]>([]);
  // `null` until the list loads, and for as long as it fails to: unknown is
  // not "no integrations", and the permissions tab must not save it as such.
  const [connections, setConnections] = useState<Connection[] | null>(null);
  const [loading, setLoading] = useState(true);
  // Why the page has nothing to show, when its first load failed.
  const [loadError, setLoadError] = useState<string | null>(null);

  // Accumulated draft values from each tab
  const generalDraft = useRef<GeneralValues | null>(null);
  const personalityDraft = useRef<PersonalityValues | null>(null);
  const instructionsDraft = useRef<string | null>(null);
  /**
   * A draft carried over from chat by "Save as instruction" (#1144).
   *
   * Read ONCE, before the first paint, and removed from sessionStorage in the
   * same step: a draft that survived its own consumption would reappear the
   * next time someone opened this tab for an unrelated edit, and they would
   * save it without noticing. Nothing is written to the agent here — the text
   * lands in the editor, dirty, and the user still presses Save.
   */
  const [carriedDraft] = useState(() => takeInstructionDraft(agentId));
  const permissionsDraft = useRef<PermissionsValues | null>(null);
  const accessDraft = useRef<AccessValues | null>(null);

  const [dirtyTabs, setDirtyTabs] = useState<DirtyTabs>(new Set());
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [showNavWarning, setShowNavWarning] = useState(false);
  const [saving, setSaving] = useState(false);

  // The mount effect passes its signal and aborts it on cleanup. A failure
  // there replaces the page: every tab edits something these loads supply, and
  // an editor opened empty for a SOUL.md that failed to load would save the
  // emptiness over the real file. The refresh after a save passes no signal;
  // its failure leaves the page as it was and says so in a toast.
  const fetchData = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [agentData, modelsData, soulData, agentsData, dirData, connData] = await Promise.all([
          apiGet<Agent>(`/api/agents/${agentId}`, { signal }),
          apiGet<{ providers?: Provider[] }>("/api/providers/models", { signal }),
          apiGet<{ content?: string }>(`/api/agents/${agentId}/files/SOUL.md`, { signal }),
          apiGet<{ content?: string }>(`/api/agents/${agentId}/files/AGENTS.md`, { signal }),
          apiGet<{ directories?: Directory[] }>("/api/data-directories", { signal }),
          // Admin-only: a member's own personal agent gets a 403 here, which
          // means "no integrations to grant". Any other failure leaves the list
          // unknown (`null`), which the permissions tab must not save as "none";
          // it does not fail the page.
          apiGet<unknown>("/api/integrations", { signal }).catch((err: unknown) =>
            err instanceof ApiError && err.status === 403 ? [] : null
          ),
        ]);
        if (signal?.aborted) return;
        setAgent(agentData);
        setProviders(modelsData.providers || []);
        setSoulContent(soulData.content || "");
        setAgentsContent(agentsData.content || "");
        setDirectories(dirData.directories || []);
        // A refresh that loses the list keeps the one already loaded: it has
        // not become "unknown" because a second GET failed.
        setConnections((previous) =>
          Array.isArray(connData) ? (connData as Connection[]) : signal ? null : previous
        );
        setLoadError(null);
      } catch (err) {
        // Classify on the signal alone: an abort's error is not reliably an
        // AbortError (see audit-log-table.tsx).
        if (signal?.aborted) return;
        if (!signal) {
          toast.error(errorMessage(err, "Failed to reload agent settings"));
        } else if (err instanceof ApiError && err.status === 404) {
          // Rendered as "Agent not found." below.
          setAgent(null);
        } else {
          // A refusal the route explains (a 4xx such as personal agents being
          // switched off) is not fixed by reloading: show its own reason. A
          // 401 is: reloading is what sends an expired session to login.
          const reload = "We couldn't load this agent's settings. Reload the page to try again.";
          setLoadError(
            err instanceof ApiError && err.status > 401 && err.status < 500
              ? errorMessage(err, reload)
              : reload
          );
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [agentId]
  );

  useEffect(() => {
    // Deferred past the effect body (react-hooks/set-state-in-effect), same
    // pattern as settings-groups.tsx.
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.resolve().then(() => {
      if (!signal.aborted) void fetchData(signal);
    });
    return () => controller.abort();
  }, [fetchData]);

  // Non-admins cannot edit shared agents — redirect to chat
  const canEdit = isAdmin || agent?.isPersonal;
  useEffect(() => {
    if (!isPending && agent && !canEdit) {
      router.replace(`/chat/${agentId}`);
    }
  }, [isPending, agent, canEdit, router, agentId]);

  // Keep the active tab visible in the scrolling tab list (#1400), e.g. after a
  // deep link to ?tab=diagnostics on a phone. "nearest" only scrolls what is
  // needed, so the page does not jump vertically.
  useEffect(() => {
    const active = tabListElement?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    active?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab, tabListElement]);

  const handleGeneralChange = useCallback((values: GeneralValues, isDirty: boolean) => {
    generalDraft.current = values;
    setDirtyTabs((prev) => {
      const next = new Set(prev);
      if (isDirty) next.add("general");
      else next.delete("general");
      return next;
    });
  }, []);

  const handlePersonalityChange = useCallback((values: PersonalityValues, isDirty: boolean) => {
    personalityDraft.current = values;
    setDirtyTabs((prev) => {
      const next = new Set(prev);
      if (isDirty) next.add("personality");
      else next.delete("personality");
      return next;
    });
  }, []);

  const handleInstructionsChange = useCallback((content: string, isDirty: boolean) => {
    instructionsDraft.current = content;
    setDirtyTabs((prev) => {
      const next = new Set(prev);
      if (isDirty) next.add("instructions");
      else next.delete("instructions");
      return next;
    });
  }, []);

  const handlePermissionsChange = useCallback((values: PermissionsValues, isDirty: boolean) => {
    permissionsDraft.current = values;
    setDirtyTabs((prev) => {
      const next = new Set(prev);
      if (isDirty) next.add("permissions");
      else next.delete("permissions");
      return next;
    });
  }, []);

  const handleAccessChange = useCallback((values: AccessValues, isDirty: boolean) => {
    accessDraft.current = values;
    setDirtyTabs((prev) => {
      const next = new Set(prev);
      if (isDirty) next.add("access");
      else next.delete("access");
      return next;
    });
  }, []);

  const needsRestart = dirtyTabs.has("general") || dirtyTabs.has("permissions");
  const hasDirtyTabs = dirtyTabs.size > 0;

  // Warn user before navigating away with unsaved changes
  useEffect(() => {
    if (hasDirtyTabs) {
      window.onbeforeunload = () => true;
    } else {
      window.onbeforeunload = null;
    }
    return () => {
      window.onbeforeunload = null;
    };
  }, [hasDirtyTabs]);

  async function executeSave() {
    setSaving(true);
    setShowConfirmDialog(false);

    // What each tab had when its save was sent. Anything edited after that has
    // not been saved, and has to stay marked.
    const draftOf = (tab: DirtyTab) =>
      JSON.stringify(
        {
          general: generalDraft,
          personality: personalityDraft,
          instructions: instructionsDraft,
          permissions: permissionsDraft,
          access: accessDraft,
        }[tab].current
      );
    const sent = new Map([...dirtyTabs].map((tab) => [tab, draftOf(tab)]));

    try {
      // Integration saves must complete before the agent PATCH: the PATCH triggers
      // regenerateOpenClawConfig() which reads integration permissions from the DB.
      // Saving integrations first ensures the config reflects the latest state.
      const integrationPromises: Promise<unknown>[] = [];

      // Build unified agent PATCH body. Typed against the route's own schema,
      // so a renamed field is a compile error here rather than a 400 nobody
      // sees until the settings page silently stops saving one tab.
      const agentPatch: UpdateAgentInput = {};
      if (dirtyTabs.has("general") && generalDraft.current) {
        agentPatch.name = generalDraft.current.name;
        agentPatch.tagline = generalDraft.current.tagline;
        agentPatch.model = generalDraft.current.model;
        // Trim, drop blank "Add prompt" rows, and de-duplicate before saving.
        agentPatch.starterPrompts = normalizeStarterPrompts(
          generalDraft.current.starterPrompts ?? []
        );
      }
      if (dirtyTabs.has("personality") && personalityDraft.current) {
        agentPatch.avatarSeed = personalityDraft.current.avatarSeed;
        agentPatch.personalityPresetId = personalityDraft.current.presetId;
      }
      if (dirtyTabs.has("permissions") && permissionsDraft.current) {
        agentPatch.allowedTools = permissionsDraft.current.allowedTools;
        agentPatch.pluginConfig = {
          ...agent?.pluginConfig,
          "pinchy-files": { allowed_paths: permissionsDraft.current.allowedPaths },
          "pinchy-web": permissionsDraft.current.webSearchConfig,
          // Writes only the new shape, never `confirmTools`. A saved agent is
          // therefore migrated for good, and the read-side fallback in
          // getConfirmMap only ever covers agents nobody has saved yet.
          "pinchy-approvals": { confirm: permissionsDraft.current.confirm ?? {} },
        };

        // Save each active integration separately, or clear all if none.
        // An empty list only means "none" once every integration section has
        // loaded: one that has not (or whose load failed) never reported the
        // agent's grants, and clearing them would delete what nobody saw (#1216).
        if (permissionsDraft.current.integrations.length > 0) {
          for (const integration of permissionsDraft.current.integrations) {
            integrationPromises.push(
              apiPut<unknown, SetAgentIntegrationsInput>(
                `/api/agents/${agentId}/integrations`,
                integration
              )
            );
          }
        } else if (permissionsDraft.current.integrationsLoaded) {
          integrationPromises.push(apiDelete(`/api/agents/${agentId}/integrations`));
        }
      }
      if (dirtyTabs.has("access") && accessDraft.current) {
        agentPatch.visibility = accessDraft.current.visibility;
        agentPatch.groupIds = accessDraft.current.groupIds;
      }

      // Phase 1: Save integration permissions to DB (no config regen yet).
      // allSettled, not all: a failed integration write must NOT skip phase 2 —
      // that is how it behaved on raw fetch (which never rejects on a 4xx), and
      // the partial save is reported below rather than silently dropped.
      const integrationResults = await Promise.allSettled(integrationPromises);

      // Phase 2: Agent PATCH + file saves (PATCH triggers single config regen)
      const otherPromises: Promise<unknown>[] = [];

      if (Object.keys(agentPatch).length > 0) {
        otherPromises.push(
          apiPatch<unknown, UpdateAgentInput>(`/api/agents/${agentId}`, agentPatch)
        );
      }

      if (dirtyTabs.has("personality") && personalityDraft.current) {
        otherPromises.push(
          apiPut<unknown, WriteAgentFileInput>(`/api/agents/${agentId}/files/SOUL.md`, {
            content: personalityDraft.current.soulContent,
          })
        );
      }

      if (dirtyTabs.has("instructions") && instructionsDraft.current !== null) {
        otherPromises.push(
          apiPut<unknown, WriteAgentFileInput>(`/api/agents/${agentId}/files/AGENTS.md`, {
            content: instructionsDraft.current,
          })
        );
      }

      const otherResults = await Promise.allSettled(otherPromises);
      const results = [...integrationResults, ...otherResults];

      const firstFailure = results.find((r) => r.status === "rejected");
      if (firstFailure) {
        toast.error(describeSaveFailure(firstFailure.reason));
        return;
      }

      toast.success("Settings saved");
      const unchanged = [...sent].filter(([tab, draft]) => draftOf(tab) === draft);
      setDirtyTabs((prev) => {
        const next = new Set(prev);
        for (const [tab] of unchanged) next.delete(tab);
        return next;
      });

      if (needsRestart) {
        triggerRestart();
      }

      router.refresh();
      fetchData();
    } catch {
      toast.error("Failed to save settings");
    } finally {
      setSaving(false);
    }
  }

  function handleSaveClick() {
    if (needsRestart) {
      setShowConfirmDialog(true);
    } else {
      executeSave();
    }
  }

  if (loading) {
    return <div className="p-8 text-muted-foreground">Loading...</div>;
  }

  if (loadError) {
    return (
      <div role="alert" className="p-8 text-red-600">
        {loadError}
      </div>
    );
  }

  if (!agent) {
    return <div className="p-8 text-muted-foreground">Agent not found.</div>;
  }

  const canDelete = isAdmin && !agent.isPersonal;
  // Same value as the Automations gate, on purpose and by reference rather than
  // by a second copy of the expression: this tab is where an agent's email
  // access is granted, so the tab that configures email workflows must appear
  // exactly where that grant is possible. Two hand-maintained copies are what
  // let them drift apart in the first place.
  const showPermissions = canManageAgentConnections;

  // Non-admins cannot edit shared agents — redirect handled by effect above
  if (!canEdit) {
    return <div className="p-8 text-muted-foreground">Redirecting...</div>;
  }

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 overflow-y-auto p-4 md:p-8 max-w-2xl">
        <div className="flex items-center justify-between mb-6">
          <button
            onClick={() => {
              if (hasDirtyTabs) {
                setShowNavWarning(true);
              } else {
                router.push(`/chat/${agentId}`);
              }
            }}
            className="text-sm text-muted-foreground hover:text-foreground transition-colors"
          >
            &larr; Back to Chat
          </button>
          <h1 className="text-2xl font-bold">Agent Settings</h1>
        </div>

        <Tabs value={activeTab} onValueChange={setActiveTab}>
          {/* The tabs are wider than a phone screen (#1400). The list scrolls on
              its own so the page never scrolls sideways; justify-start because a
              centred row that overflows clips its first tabs out of reach. The
              scrollbar is hidden; an edge fade marks the side with more tabs. */}
          <TabsList
            ref={tabListRef}
            style={tabListStyle}
            className="max-w-full justify-start overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <TabsTrigger value="general">
              General {dirtyTabs.has("general") && <DirtyDot />}
            </TabsTrigger>
            <TabsTrigger value="personality">
              Personality {dirtyTabs.has("personality") && <DirtyDot />}
            </TabsTrigger>
            <TabsTrigger value="instructions">
              Instructions {dirtyTabs.has("instructions") && <DirtyDot />}
            </TabsTrigger>
            {showPermissions && (
              <TabsTrigger value="permissions">
                Permissions {dirtyTabs.has("permissions") && <DirtyDot />}
              </TabsTrigger>
            )}
            {showPermissions && (
              <TabsTrigger value="access">
                Access {dirtyTabs.has("access") && <DirtyDot />}
              </TabsTrigger>
            )}
            {canManageTelegram && <TabsTrigger value="telegram">Telegram</TabsTrigger>}
            {canManageAutomations && <TabsTrigger value="automations">Automations</TabsTrigger>}
            <TabsTrigger value="diagnostics">Diagnostics</TabsTrigger>
          </TabsList>

          <TabsContent value="general" keepMounted>
            <AgentSettingsGeneral
              agent={agent}
              providers={providers}
              canDelete={canDelete}
              onChange={handleGeneralChange}
            />
          </TabsContent>

          <TabsContent value="personality" keepMounted>
            <AgentSettingsPersonality
              agentId={agentId}
              agent={{
                avatarSeed: agent.avatarSeed,
                name: agent.name,
                personalityPresetId: agent.personalityPresetId,
              }}
              soulContent={soulContent}
              onChange={handlePersonalityChange}
            />
          </TabsContent>

          <TabsContent value="instructions" keepMounted>
            <AgentSettingsFile
              agentId={agentId}
              filename="AGENTS.md"
              content={agentsContent}
              appendDraft={carriedDraft ?? undefined}
              onChange={handleInstructionsChange}
            />
          </TabsContent>

          {showPermissions && (
            <TabsContent value="permissions" keepMounted>
              <AgentSettingsPermissions
                agent={agent}
                directories={directories}
                connections={connections}
                isAdmin={isAdmin}
                mcpEnabled={mcpEnabled}
                onChange={handlePermissionsChange}
              />
            </TabsContent>
          )}

          {showPermissions && (
            <TabsContent value="access" keepMounted>
              <AgentSettingsAccess
                agent={{ visibility: agent.visibility }}
                currentGroupIds={agent.groupIds || []}
                onChange={handleAccessChange}
                isAdmin={isAdmin}
              />
            </TabsContent>
          )}

          {canManageTelegram && (
            <TabsContent value="telegram">
              <AgentTelegramSettings
                agentId={agentId}
                isSmithers={agent.isPersonal}
                isAdmin={isAdmin}
              />
            </TabsContent>
          )}

          {/* Self-contained and lazily mounted (no `keepMounted`), like Telegram
              and Diagnostics: it does its own GET/PATCH/DELETE and persists each
              toggle immediately, so it stays out of the shared draft/Save flow
              and its list fetch only fires when the tab is actually opened. */}
          {canManageAutomations && (
            <TabsContent value="automations">
              <AgentSettingsAutomations
                agentId={agentId}
                memberPolicyApplies={!isAdmin && agent?.isPersonal === true}
              />
            </TabsContent>
          )}

          {/* No `keepMounted`, unlike the editing tabs: mounting lazily keeps
              this tab's chat-list fetch off every Settings page load, including
              the vast majority that never open Diagnostics. The trade-off is
              real but small — a half-typed description is lost when switching
              tabs mid-report. Worth revisiting if anyone actually hits it. */}
          <TabsContent value="diagnostics">
            <AgentSettingsDiagnostics agentId={agentId} agentName={agent.name} />
          </TabsContent>
        </Tabs>
      </div>

      {/* Save bar — pinned at bottom, outside scroll area */}
      {(DRAFT_TABS.has(activeTab) || hasDirtyTabs) && (
        <div className="shrink-0 border-t bg-background px-4 md:px-6 py-3 flex items-center justify-between">
          <span className="text-sm text-muted-foreground">
            {hasDirtyTabs ? "Unsaved changes" : "All changes saved"}
          </span>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button size="sm" onClick={handleSaveClick} disabled={!hasDirtyTabs || saving}>
                  {saving ? "Saving..." : needsRestart ? "Save & Restart" : "Save"}
                </Button>
              </TooltipTrigger>
              {needsRestart && (
                <TooltipContent>Will briefly restart the agent runtime</TooltipContent>
              )}
            </Tooltip>
          </TooltipProvider>
        </div>
      )}

      {/* Confirmation dialog for restart */}
      <AlertDialog open={showConfirmDialog} onOpenChange={setShowConfirmDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Apply changes and restart?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div>
                <span className="block mb-2">Changes to apply:</span>
                <ul className="list-disc list-inside space-y-1">
                  {dirtyTabs.has("general") && <li>General settings (name, model)</li>}
                  {dirtyTabs.has("personality") && <li>Personality (avatar, soul)</li>}
                  {dirtyTabs.has("instructions") && <li>Instructions</li>}
                  {dirtyTabs.has("permissions") && <li>Permissions</li>}
                  {dirtyTabs.has("access") && <li>Access</li>}
                </ul>
                <span className="block mt-3 text-muted-foreground">
                  Active chats will be briefly disconnected.
                </span>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={executeSave}>Save & Restart</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Navigation warning dialog */}
      <AlertDialog open={showNavWarning} onOpenChange={setShowNavWarning}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Leave without saving?</AlertDialogTitle>
            <AlertDialogDescription>
              You have unsaved changes. They will be lost if you leave.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Stay</AlertDialogCancel>
            <AlertDialogAction onClick={() => router.push(`/chat/${agentId}`)}>
              Leave
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
