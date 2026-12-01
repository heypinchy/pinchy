"use client";

import { useState, useEffect } from "react";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { UrlInput } from "@/components/ui/url-input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { toast } from "sonner";
import { PasswordInput } from "@/components/password-input";
import { parseOdooSubdomainHint, generateConnectionName } from "@/lib/integrations/odoo-url";
import { normalizeUrl } from "@/lib/url";
import { Loader2, CheckCircle2, AlertTriangle, ExternalLink, ChevronRight } from "lucide-react";
import { CopyField } from "@/components/copy-field";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";
import { ImapConnectStep } from "./imap-connect-step";
import { docsUrl, type DocsPath } from "./docs-link";
import {
  getOAuthProvider,
  type OAuthProviderDescriptor,
  type OAuthProviderId,
} from "@/lib/integrations/oauth-providers";
import { apiGet, apiPost, ApiError, errorMessage } from "@/lib/api-client";
import type {
  ListDatabasesInput,
  TestCredentialsInput,
  SyncPreviewInput,
  CreateIntegrationInput,
} from "@/lib/schemas/integrations";
import type { OdooSyncResult, OdooSyncError } from "@/lib/integrations/odoo-sync";
import { odooConnectionDataSchema, type OdooConnectionData } from "@/lib/integrations/odoo-schema";

/**
 * The probe routes answer 200 with `{ success: false, error }` for a credential
 * failure and reserve non-2xx for a broken request, so both the body's verdict
 * and a thrown ApiError have to be handled at each call site.
 */
type TestCredentialsResult = {
  success?: boolean;
  error?: string;
  uid?: number;
  version?: string;
};

/**
 * `/api/integrations/sync-preview` returns `fetchOdooSchema`'s own result
 * verbatim, so the client reuses that discriminated union rather than
 * re-describing it. `import type` is erased at build time, so this does not
 * drag `odoo-node` into the client bundle.
 */
type SyncPreviewResult = OdooSyncResult | OdooSyncError;
import type { SaveOAuthRequest } from "@/lib/schemas/oauth-settings";
import {
  MCP_PRESETS,
  MCP_PRESET_IDS,
  getMcpPreset,
  type McpPreset,
} from "@/lib/integrations/mcp-presets";
import {
  mcpErrorMessage,
  type McpErrorDisplay,
  type McpErrorCode,
} from "@/lib/integrations/mcp-error-messages";
import type { McpTool } from "@/lib/integrations/types";
import type { McpCreateInput, McpTestCredentialsInput } from "@/lib/schemas/mcp-integration";
import {
  INTEGRATION_TYPES,
  MCP_TYPE_TO_PRESET,
  isMcpType,
  type IntegrationTypeId,
} from "./integration-types";

interface OAuthConfigResponse {
  configured: boolean;
  clientId: string;
  tenantId?: string;
  connectionCount: number;
}

// --- Wizard state ---

type WizardStep = "type" | "connect" | "sync" | "done";

// --- Connect form schema (no name/description — auto-generated) ---

const connectFormSchema = z.object({
  url: z.string().url("Must be a valid URL"),
  login: z.string().min(1, "Email is required"),
  apiKey: z.string().min(1, "API key is required"),
  db: z.string().min(1, "Database is required"),
});

type ConnectFormValues = z.infer<typeof connectFormSchema>;

const webSearchFormSchema = z.object({
  apiKey: z.string().min(1, "API key is required"),
});

type WebSearchFormValues = z.infer<typeof webSearchFormSchema>;

// Client-side form schema for the MCP connect step. Deliberately NOT the same
// object as mcpCreateSchema (lib/schemas/mcp-integration.ts, shared with the
// create route) — this one carries UI-only fields (locationId, the
// HighLevel-specific convenience field that gets folded into extraHeaders on
// submit) and validates form state as the user fills it in, not the final
// wire payload. It reuses MCP_PRESET_IDS so the preset enum can't drift from
// the registry.
const mcpFormSchema = z
  .object({
    preset: z.enum(MCP_PRESET_IDS),
    url: z.string().url("Must be a valid URL"),
    transport: z.enum(["http", "sse"]),
    token: z.string().min(1, "Token is required"),
    name: z.string().optional(),
    // HighLevel needs a Sub-Account (Location) ID alongside the token — sent
    // as a `locationId` header. Required only for the `highlevel` preset;
    // other presets ignore this field.
    locationId: z.string().optional(),
  })
  .refine((v) => v.preset !== "highlevel" || (v.locationId && v.locationId.trim().length > 0), {
    message: "Sub-Account (Location) ID is required for HighLevel",
    path: ["locationId"],
  });

type McpFormValues = z.infer<typeof mcpFormSchema>;

// --- Step indicator ---

function StepIndicator({
  current,
  total,
  label,
}: {
  current: number;
  total: number;
  label: string;
}) {
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground mb-4">
      <span>
        Step {current} of {total}
      </span>
      <span>&mdash;</span>
      <span>{label}</span>
    </div>
  );
}

// --- Provider Connect Step (Google / Microsoft OAuth) ---
//
// One descriptor-driven step for both providers. The ~90% overlap (status
// fetch, inline setup form, connect button) lives here; the provider-specific
// copy that the wizard tests pin lives in PROVIDER_CONNECT_COPY below, keyed by
// the two static provider ids (never an untrusted key, avoiding object
// injection). The rendered output stays byte-identical to the two former
// GoogleConnectStep / MicrosoftConnectStep components.

type ProviderOAuthStatus = "loading" | "not-configured" | "configured";

interface ProviderConnectCopy {
  /** Console the redirect URI is copied into ("Google Cloud Console" | "the Azure Portal"). */
  redirectTarget: string;
  /** External console link. */
  consoleUrl: string;
  consoleLinkText: string;
  /** Sentence completing "…and add this URI under X." */
  addUriInstruction: React.ReactNode;
  /** Section-2 heading ("Paste your credentials from Google" | "…from Azure"). */
  pasteHeading: string;
  clientIdPlaceholder: string;
  clientSecretPlaceholder: string;
  /**
   * Docs path for the "Full guide" link. Typed as DocsPath (not derived from
   * descriptor.docsPath) so docsUrl() stays type-checked against the generated
   * union.
   */
  fullGuidePath: DocsPath;
  /** Connect-button label ("Connect Google Account" | "Connect Microsoft Account"). */
  connectLabel: string;
  /**
   * OAuth start endpoint. Google historically omits the provider query param,
   * so this is spelled out per provider rather than derived, to keep the exact
   * links the wizard tests assert.
   */
  startUrl: string;
  /**
   * Whether an HTTPS-secure context is required before the flow renders.
   * Both Google and Microsoft require it: Azure's redirect-URI policy
   * rejects non-HTTPS URIs (except localhost) the same way Google's does.
   */
  requiresSecure: boolean;
}

const PROVIDER_CONNECT_COPY: Record<OAuthProviderId, ProviderConnectCopy> = {
  google: {
    redirectTarget: "Google Cloud Console",
    consoleUrl: "https://console.cloud.google.com/apis/credentials",
    consoleLinkText: "Google Cloud Console → Credentials",
    addUriInstruction: (
      <>
        , create a <span className="font-medium">Web application</span> OAuth client, and add this
        URI under <span className="font-medium">Authorized redirect URIs</span>.
      </>
    ),
    pasteHeading: "Paste your credentials from Google",
    clientIdPlaceholder: "xxxx.apps.googleusercontent.com",
    clientSecretPlaceholder: "GOCSPX-...",
    fullGuidePath: "guides/connect-email-google",
    connectLabel: "Connect Google Account",
    startUrl: "/api/integrations/oauth/start",
    requiresSecure: true,
  },
  microsoft: {
    redirectTarget: "the Azure Portal",
    consoleUrl: "https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade",
    consoleLinkText: "Azure Portal → App registrations",
    addUriInstruction: (
      <>
        , register a new application, and add this URI under{" "}
        <span className="font-medium">Redirect URIs</span>.
      </>
    ),
    pasteHeading: "Paste your credentials from Azure",
    clientIdPlaceholder: "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
    clientSecretPlaceholder: "Your client secret value",
    fullGuidePath: "guides/connect-email-microsoft",
    connectLabel: "Connect Microsoft Account",
    startUrl: "/api/integrations/oauth/start?provider=microsoft",
    requiresSecure: true,
  },
};

function ProviderConnectStep({
  descriptor,
  isSecure,
  onBack,
  onCancel,
}: {
  descriptor: OAuthProviderDescriptor;
  isSecure: boolean;
  onBack: () => void;
  onCancel: () => void;
}) {
  const copy_ = PROVIDER_CONNECT_COPY[descriptor.id];
  const [oauthStatus, setOauthStatus] = useState<ProviderOAuthStatus>("loading");
  const [justConfigured, setJustConfigured] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [tenantId, setTenantId] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const blockedByInsecure = copy_.requiresSecure && !isSecure;

  useEffect(() => {
    if (blockedByInsecure) return;
    let cancelled = false;
    async function check() {
      try {
        const data = await apiGet<OAuthConfigResponse>(
          `/api/settings/oauth?provider=${descriptor.id}`
        );
        if (!cancelled) setOauthStatus(data.configured ? "configured" : "not-configured");
      } catch {
        if (!cancelled) setOauthStatus("not-configured");
      }
    }
    check();
    return () => {
      cancelled = true;
    };
  }, [descriptor.id, blockedByInsecure]);

  function buildSaveBody(): SaveOAuthRequest {
    const trimmedClientId = clientId.trim();
    const trimmedSecret = clientSecret.trim();

    if (descriptor.id === "microsoft") {
      const trimmedTenant = tenantId.trim();
      return {
        provider: "microsoft",
        clientId: trimmedClientId,
        clientSecret: trimmedSecret,
        ...(descriptor.hasTenant && trimmedTenant ? { tenantId: trimmedTenant } : {}),
      };
    }

    return { provider: "google", clientId: trimmedClientId, clientSecret: trimmedSecret };
  }

  async function handleSaveOAuth() {
    setSaving(true);
    setSaveError(null);
    try {
      await apiPost("/api/settings/oauth", buildSaveBody());
      setJustConfigured(true);
      setOauthStatus("configured");
      setSaving(false);
    } catch (err) {
      if (err instanceof ApiError) {
        setSaveError(err.message);
      } else {
        setSaveError("Failed to save OAuth credentials");
      }
      setSaving(false);
    }
  }

  const redirectUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/integrations/oauth/callback`
      : "/api/integrations/oauth/callback";

  const idPrefix = descriptor.id;

  // Not HTTPS — show warning (Google and Microsoft both require HTTPS)
  if (blockedByInsecure) {
    return (
      <div className="space-y-4">
        <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="space-y-1">
            <p className="font-medium text-amber-800 dark:text-amber-200">HTTPS is required</p>
            <p className="text-sm text-amber-700 dark:text-amber-300">
              {descriptor.label} OAuth requires a secure HTTPS connection. See{" "}
              <a
                href={docsUrl("guides/domain-lock")}
                target="_blank"
                rel="noopener noreferrer"
                className="underline font-medium"
              >
                Lock Pinchy to a Domain
              </a>{" "}
              to enable HTTPS.
            </p>
          </div>
        </div>

        <div className="flex justify-between pt-2">
          <Button type="button" variant="ghost" onClick={onBack}>
            Back
          </Button>
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  // Loading
  if (oauthStatus === "loading") {
    return (
      <div className="flex flex-col items-center gap-3 py-6">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
        <p className="text-sm text-muted-foreground">Checking OAuth configuration...</p>
      </div>
    );
  }

  // Not configured — show inline setup form
  if (oauthStatus === "not-configured") {
    return (
      <div className="space-y-5">
        <StepIndicator current={1} total={2} label={`Set up ${descriptor.label} OAuth`} />

        {/* Section 1: Copy redirect URI TO the provider console */}
        <div className="space-y-2">
          <p className="text-sm font-medium">1. Copy this redirect URI to {copy_.redirectTarget}</p>
          <CopyField value={redirectUrl} label="Redirect URI" monospace copyVariant="outline" />
          <p className="text-xs text-muted-foreground">
            Open{" "}
            <a
              href={copy_.consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
            >
              {copy_.consoleLinkText}
            </a>
            {copy_.addUriInstruction}{" "}
            <a
              href={docsUrl(copy_.fullGuidePath)}
              target="_blank"
              rel="noopener noreferrer"
              className="underline"
            >
              Full guide
            </a>
          </p>
          <p className="text-xs text-muted-foreground italic">
            Keep this page open — you&apos;ll need to come back.
          </p>
        </div>

        {/* Section 2: Paste credentials FROM the provider */}
        <div className="space-y-3">
          <p className="text-sm font-medium">2. {copy_.pasteHeading}</p>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-client-id`}>Client ID</Label>
            <Input
              id={`${idPrefix}-client-id`}
              value={clientId}
              onChange={(e) => setClientId(e.target.value)}
              placeholder={copy_.clientIdPlaceholder}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor={`${idPrefix}-client-secret`}>Client Secret</Label>
            <Input
              id={`${idPrefix}-client-secret`}
              type="password"
              value={clientSecret}
              onChange={(e) => setClientSecret(e.target.value)}
              placeholder={copy_.clientSecretPlaceholder}
            />
          </div>
          {descriptor.hasTenant && (
            <div className="space-y-2">
              <Label htmlFor={`${idPrefix}-tenant-id`}>Tenant ID</Label>
              <Input
                id={`${idPrefix}-tenant-id`}
                value={tenantId}
                onChange={(e) => setTenantId(e.target.value)}
                placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              />
              <p className="text-xs text-muted-foreground">
                Optional — leave blank to allow any work/school account
              </p>
            </div>
          )}
        </div>

        {saveError && <p className="text-sm text-destructive">{saveError}</p>}

        <div className="flex justify-between pt-2">
          <Button type="button" variant="ghost" onClick={onBack}>
            Back
          </Button>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onCancel}>
              Cancel
            </Button>
            <Button
              type="button"
              disabled={!clientId.trim() || !clientSecret.trim() || saving}
              onClick={handleSaveOAuth}
            >
              {saving ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Saving...
                </>
              ) : (
                "Save & Continue"
              )}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  // Configured — show connect button
  return (
    <div className="space-y-4">
      <StepIndicator
        current={justConfigured ? 2 : 1}
        total={justConfigured ? 2 : 1}
        label="Connect"
      />

      {/* Plain anchor: OAuth requires a full-page redirect, not client-side nav. */}
      <div className="flex flex-col items-center gap-4 py-4">
        <a
          href={copy_.startUrl}
          className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          {copy_.connectLabel}
        </a>
      </div>

      <div className="flex justify-between pt-2">
        <Button type="button" variant="ghost" onClick={onBack}>
          Back
        </Button>
        <Button type="button" variant="outline" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

// --- MCP setup guidance ---

// Renders a preset's structured setup guidance with visual hierarchy instead
// of one markdown blob: a primary "create a token" CTA, an always-visible note
// for prerequisites/region limits, and the step-by-step walkthrough collapsed
// by default so the token field stays in view.
function McpSetupGuide({ preset }: { preset: McpPreset }) {
  const hasGuidance =
    preset.tokenUrl || preset.setupNote || preset.setupSteps || preset.tokenUrlHint;
  if (!hasGuidance) return null;

  const noteClass =
    preset.setupNote?.variant === "warning"
      ? "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-200"
      : "border-border bg-muted/50 text-muted-foreground";

  // Shared markdown styling for note + steps: bold, inline code, ordered and
  // nested lists. Links open in a new tab so the dialog isn't navigated away.
  const markdownClass = cn(
    "text-sm space-y-2",
    "[&_a]:underline [&_a]:underline-offset-4 [&_a]:text-foreground [&_a:hover]:text-primary-accent",
    "[&_strong]:font-medium [&_strong]:text-foreground",
    "[&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-xs",
    "[&_ol]:list-decimal [&_ol]:pl-5 [&_ol]:space-y-1",
    "[&_ul]:list-disc [&_ul]:pl-5 [&_ul]:space-y-1"
  );
  const mdComponents = {
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ),
  };

  return (
    <div>
      {/* Prerequisites/region note FIRST — it's "read this before clicking". */}
      {preset.setupNote && (
        <div className={cn("mb-3 rounded-md border p-3 text-sm", noteClass, markdownClass)}>
          <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
            {preset.setupNote.text}
          </ReactMarkdown>
        </div>
      )}

      {/* CTA + its hint + the guide disclosure form one tight "get a token"
          group; left-aligned to the dialog content edge. */}
      {preset.tokenUrl && (
        <a
          href={preset.tokenUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex h-9 items-center justify-center gap-2 rounded-md border text-sm font-medium hover:bg-muted"
        >
          {preset.tokenUrlLabel ?? "Create a token"}
          <ExternalLink className="h-3.5 w-3.5 text-muted-foreground" />
        </a>
      )}
      {preset.tokenUrlHint && (
        <p className="mt-2 text-xs leading-relaxed text-muted-foreground">{preset.tokenUrlHint}</p>
      )}

      {preset.setupSteps && (
        <Collapsible className={cn(preset.tokenUrl || preset.setupNote ? "mt-2" : "")}>
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="-ml-2 h-7 gap-1 px-2 text-xs text-muted-foreground"
            >
              <ChevronRight className="h-3.5 w-3.5 transition-transform [[data-state=open]_&]:rotate-90" />
              Step-by-step guide
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className={cn("pt-2 text-muted-foreground", markdownClass)}>
              <ReactMarkdown remarkPlugins={[remarkGfm]} components={mdComponents}>
                {preset.setupSteps}
              </ReactMarkdown>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

// --- MCP Connect Step ---

interface McpConnectStepProps {
  form: ReturnType<typeof useForm<McpFormValues>>;
  // `isCustom` controls which UI variant renders: the named-preset flow (just
  // token + tool-list preview) or the custom-server flow (URL + transport +
  // token, with a preset switcher in case the user picked the wrong card).
  isCustom: boolean;
  connecting: boolean;
  testing: boolean;
  testTools: McpTool[] | null;
  testError: McpErrorDisplay | null;
  submitError: McpErrorDisplay | null;
  onBack: () => void;
  onCancel: () => void;
  onSubmit: (values: McpFormValues) => void;
  onTestConnection: () => void;
}

function McpConnectStep({
  form,
  isCustom,
  connecting,
  testing,
  testTools,
  testError,
  submitError,
  onBack,
  onCancel,
  onSubmit,
  onTestConnection,
}: McpConnectStepProps) {
  const preset = useWatch({ control: form.control, name: "preset" });
  const token = useWatch({ control: form.control, name: "token" });
  const url = useWatch({ control: form.control, name: "url" });
  const mcpPreset = getMcpPreset(preset);
  // The token-and-URL gate stays in both flows so we never submit empty values.
  // Named presets always have a URL prefilled — only the token can be empty.
  const isSubmitDisabled = connecting || !token?.trim() || !url?.trim();

  function handlePresetChange(value: string) {
    const newPreset = getMcpPreset(value);
    form.setValue("preset", value as McpFormValues["preset"]);
    form.setValue("url", newPreset.defaultUrl ?? "");
    form.setValue("transport", newPreset.defaultTransport);
  }

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {isCustom ? "Connect MCP server" : `Connect ${mcpPreset.displayName}`}
        </DialogTitle>
        <DialogDescription>
          {isCustom
            ? "Enter the URL of an MCP-compatible server and a token to authenticate."
            : `Connect your ${mcpPreset.displayName} workspace to expose tools to your agents.`}
        </DialogDescription>
      </DialogHeader>

      <Form {...form}>
        <form onSubmit={form.handleSubmit(onSubmit)} method="post" className="space-y-5">
          {/* Preset selector — custom flow only (a named-preset card already picked the preset) */}
          {isCustom && (
            <FormField
              control={form.control}
              name="preset"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Preset</FormLabel>
                  <FormControl>
                    <Select
                      value={field.value}
                      onValueChange={(value) => {
                        field.onChange(value);
                        handlePresetChange(value);
                      }}
                    >
                      <SelectTrigger className="w-full">
                        <SelectValue placeholder="Select a preset" />
                      </SelectTrigger>
                      <SelectContent>
                        {MCP_PRESETS.map((p) => (
                          <SelectItem key={p.id} value={p.id}>
                            {p.displayName}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          {/* Structured setup guidance — replaces a wall-of-markdown. Primary
              CTA to the token page, an always-visible note for
              prerequisites/region limits, and the step-by-step walkthrough
              collapsed by default so the token field stays in view. */}
          <McpSetupGuide preset={mcpPreset} />

          {/* URL field — custom flow only. Named presets ship a fixed URL. */}
          {isCustom && (
            <FormField
              control={form.control}
              name="url"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>URL</FormLabel>
                  <FormControl>
                    <Input placeholder="https://mcp.example.com/" {...field} />
                  </FormControl>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          {/* Token field — always visible */}
          <FormField
            control={form.control}
            name="token"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Token</FormLabel>
                <FormControl>
                  <PasswordInput placeholder="Your authentication token" {...field} />
                </FormControl>
                {mcpPreset.tokenHint && (
                  <div className="text-xs text-muted-foreground [&_p]:m-0 [&_code]:rounded [&_code]:bg-muted [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[11px]">
                    <ReactMarkdown>{mcpPreset.tokenHint}</ReactMarkdown>
                  </div>
                )}
                <FormMessage />
              </FormItem>
            )}
          />

          {/* HighLevel-only: Sub-Account (Location) ID. The MCP server requires
              this as a separate `locationId` header — token alone isn't enough. */}
          {preset === "highlevel" && (
            <FormField
              control={form.control}
              name="locationId"
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Sub-Account (Location) ID</FormLabel>
                  <FormControl>
                    <Input placeholder="e.g. 110411007T" {...field} />
                  </FormControl>
                  <p className="text-xs text-muted-foreground">
                    Find this in HighLevel under Settings → Business Info, or in the URL of your
                    Sub-Account.
                  </p>
                  <FormMessage />
                </FormItem>
              )}
            />
          )}

          {submitError && (
            <div className="space-y-0.5">
              <p className="text-sm text-destructive">{submitError.message}</p>
              {submitError.detail && (
                <p className="text-xs text-muted-foreground font-mono">{submitError.detail}</p>
              )}
            </div>
          )}

          {/* Test connection — always available so the admin can verify the token
              and preview tool discovery before committing to a connection. */}
          <div className="space-y-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={testing || !url?.trim() || !token?.trim()}
              onClick={onTestConnection}
            >
              {testing ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Testing...
                </>
              ) : (
                "Test connection"
              )}
            </Button>

            {testError && (
              <div className="space-y-0.5">
                <p className="text-sm text-destructive">{testError.message}</p>
                {testError.detail && (
                  <p className="text-xs text-muted-foreground font-mono">{testError.detail}</p>
                )}
              </div>
            )}

            {testTools !== null && (
              <div className="rounded-md border p-3 space-y-1">
                {/* Success is one compact line. The full tool list is collapsed
                    by default: picking tools happens later in the agent's
                    permission UI — here it would just be a wall of text (GitHub
                    exposes ~50 tools). It stays one click away for debugging,
                    which matters most for the Custom MCP preset. */}
                <p className="flex items-center gap-2 text-sm">
                  <CheckCircle2 className="h-4 w-4 shrink-0 text-green-600 dark:text-green-400" />
                  {testTools.length === 0
                    ? "Connected — no tools exposed."
                    : `Connected — ${testTools.length} tool${testTools.length === 1 ? "" : "s"} available.`}
                </p>
                {testTools.length > 0 && (
                  <Collapsible>
                    <CollapsibleTrigger asChild>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs text-muted-foreground"
                      >
                        Show tools
                      </Button>
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      {/* Cap the list height — large MCP servers would otherwise
                          blow out the dialog vertically even when expanded. */}
                      <ul className="mt-1 space-y-0.5 max-h-48 overflow-y-auto">
                        {testTools.map((tool) => (
                          <li key={tool.name} className="text-sm font-mono">
                            {tool.name}
                            {tool.description && (
                              <span className="font-sans text-xs text-muted-foreground ml-2">
                                — {tool.description}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    </CollapsibleContent>
                  </Collapsible>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-between border-t pt-4">
            <Button type="button" variant="ghost" onClick={onBack}>
              Back
            </Button>
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={onCancel}>
                Cancel
              </Button>
              <Button type="submit" disabled={isSubmitDisabled}>
                {connecting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                    Connecting...
                  </>
                ) : (
                  "Connect"
                )}
              </Button>
            </div>
          </div>
        </form>
      </Form>
    </>
  );
}

// --- Dialog component ---

interface AddIntegrationDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess: () => void;
  existingTypes?: string[];
  /**
   * Pre-selects a type and skips the in-dialog type picker. The dialog still
   * renders its own picker step when this is undefined (used by the legacy
   * full-modal flow). Callers from the /settings/integrations/new page
   * always supply this so the dialog only ever shows the connect step.
   */
  initialType?: IntegrationTypeId;
  /**
   * Whether the MCP feature is enabled. Required (not defaulted) so every
   * render site has to decide: a silent default here could hide MCP even with
   * the feature switched on, which is exactly the half-state this flag's
   * plumbing exists to prevent. The value is resolved per request from
   * PINCHY_MCP_ENABLED by the nearest server component and threaded down —
   * see lib/feature-flags.ts.
   */
  mcpEnabled: boolean;
}

export function AddIntegrationDialog({
  open,
  onOpenChange,
  onSuccess,
  existingTypes = [],
  initialType,
  mcpEnabled,
}: AddIntegrationDialogProps) {
  // Types that only allow one connection (singletons)
  const singletonTypes = new Set(["web-search"]);

  // Hide all MCP-backed integration cards when the feature is off — the
  // dialog's own type-selection step mirrors IntegrationTypePicker's gate.
  const visibleIntegrationTypes = mcpEnabled
    ? INTEGRATION_TYPES
    : INTEGRATION_TYPES.filter((t) => !isMcpType(t.id));
  const [step, setStep] = useState<WizardStep>(initialType ? "connect" : "type");
  const [selectedType, setSelectedType] = useState<string | null>(initialType ?? null);

  // When initialType is an MCP type, seed the mcp form with the preset's
  // fixed URL/transport so the connect step renders the right named-preset
  // shape from the first render. Without this the form would briefly show
  // the empty "generic" defaults until the user touched the dropdown.
  const mcpInitialPreset =
    initialType && isMcpType(initialType) ? MCP_TYPE_TO_PRESET[initialType] : "generic";
  const mcpInitialPresetCfg = getMcpPreset(mcpInitialPreset);

  // Connect step results
  const [connectionResult, setConnectionResult] = useState<{
    uid: number;
    version: string;
  } | null>(null);
  const [connecting, setConnecting] = useState(false);

  // Sync step results
  const [syncResult, setSyncResult] = useState<{
    models: number;
    categories: Array<{
      id: string;
      label: string;
      accessible: boolean;
      accessibleModels: string[];
      totalModels: number;
    }>;
  } | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncData, setSyncData] = useState<OdooConnectionData | undefined>(undefined);

  // Done step
  const [connectionName, setConnectionName] = useState("");

  // DB detection
  const [dbFetchState, setDbFetchState] = useState<"idle" | "loading" | "done" | "failed">("idle");
  /** Why the databases could not be listed, in the list-databases route's words. */
  const [dbFetchError, setDbFetchError] = useState<string | null>(null);
  const [fetchedDatabases, setFetchedDatabases] = useState<string[]>([]);

  const isSecure = typeof window !== "undefined" && window.location.protocol === "https:";

  const form = useForm<ConnectFormValues>({
    resolver: zodResolver(connectFormSchema),
    defaultValues: {
      url: "",
      login: "",
      apiKey: "",
      db: "",
    },
  });

  const webSearchForm = useForm<WebSearchFormValues>({
    resolver: zodResolver(webSearchFormSchema),
    defaultValues: {
      apiKey: "",
    },
  });

  const mcpForm = useForm<McpFormValues>({
    resolver: zodResolver(mcpFormSchema),
    defaultValues: {
      preset: mcpInitialPreset,
      url: mcpInitialPresetCfg.defaultUrl ?? "",
      transport: mcpInitialPresetCfg.defaultTransport,
      token: "",
      name: "",
      locationId: "",
    },
  });

  // MCP test connection state
  const [mcpTesting, setMcpTesting] = useState(false);
  const [mcpTestTools, setMcpTestTools] = useState<McpTool[] | null>(null);
  const [mcpTestError, setMcpTestError] = useState<McpErrorDisplay | null>(null);
  // Submit (Connect) failures use the same human-friendly shape as test
  // failures — one translation path for both (mcp-error-messages.ts).
  const [mcpSubmitError, setMcpSubmitError] = useState<McpErrorDisplay | null>(null);

  function resetAll() {
    setStep(initialType ? "connect" : "type");
    setSelectedType(initialType ?? null);
    setConnectionResult(null);
    setConnecting(false);
    setSyncResult(null);
    setSyncError(null);
    setSyncData(undefined);
    setSaving(false);
    setConnectionName("");
    setDbFetchState("idle");
    setDbFetchError(null);
    setFetchedDatabases([]);
    setMcpTesting(false);
    setMcpTestTools(null);
    setMcpTestError(null);
    setMcpSubmitError(null);
    form.reset();
    webSearchForm.reset();
    mcpForm.reset({
      preset: mcpInitialPreset,
      url: mcpInitialPresetCfg.defaultUrl ?? "",
      transport: mcpInitialPresetCfg.defaultTransport,
      token: "",
      name: "",
      locationId: "",
    });
  }

  function handleClose(isOpen: boolean) {
    if (!isOpen) {
      resetAll();
    }
    onOpenChange(isOpen);
  }

  function handleBack() {
    if (step === "connect") {
      if (initialType) {
        // No type-selection step to go back to — close the dialog instead
        onOpenChange(false);
        return;
      }
      setSelectedType(null);
      setConnectionResult(null);
      setConnecting(false);
      setDbFetchState("idle");
      setDbFetchError(null);
      setFetchedDatabases([]);
      form.reset();
      webSearchForm.reset();
      setStep("type");
    }
  }

  // --- URL blur: fetch databases ---

  async function handleUrlBlur(raw: string) {
    const url = normalizeUrl(raw);
    if (!url) return;

    if (url !== raw) {
      form.setValue("url", url);
    }

    setDbFetchState("loading");
    setDbFetchError(null);
    setFetchedDatabases([]);

    try {
      const data = await apiPost<
        { success?: boolean; databases?: string[]; error?: string },
        ListDatabasesInput
      >("/api/integrations/list-databases", { url });

      if (data.success && Array.isArray(data.databases) && data.databases.length > 0) {
        setFetchedDatabases(data.databases);
        setDbFetchState("done");

        const hint = parseOdooSubdomainHint(url);
        if (hint && data.databases.includes(hint)) {
          form.setValue("db", hint);
        } else if (data.databases.length === 1) {
          form.setValue("db", data.databases[0]);
        }
      } else {
        setDbFetchError(data.error || null);
        setDbFetchState("failed");
      }
    } catch (e) {
      setDbFetchError(errorMessage(e, "") || null);
      setDbFetchState("failed");
    }
  }

  // --- Step 1: Connect ---

  async function onConnect(values: ConnectFormValues) {
    form.clearErrors("root");
    setConnecting(true);

    try {
      const testData = await apiPost<TestCredentialsResult, TestCredentialsInput>(
        "/api/integrations/test-credentials",
        {
          type: "odoo",
          credentials: {
            url: values.url,
            db: values.db,
            login: values.login,
            apiKey: values.apiKey,
          },
        }
      );

      if (!testData.success || testData.uid === undefined) {
        form.setError("root", {
          message: testData.error || "Connection test failed",
        });
        setConnecting(false);
        return;
      }

      setConnectionResult({ uid: testData.uid, version: testData.version ?? "" });
      setConnecting(false);
      setStep("sync");
      // Trigger sync immediately — no useEffect needed
      runSyncPreview(testData.uid);
    } catch (e) {
      form.setError("root", {
        message: errorMessage(e, "Connection test failed"),
      });
      setConnecting(false);
    }
  }

  // --- Step 2: Sync (preview only — nothing saved yet) ---

  async function runSyncPreview(uid: number) {
    setSyncError(null);

    try {
      const values = form.getValues();

      const data = await apiPost<SyncPreviewResult, SyncPreviewInput>(
        "/api/integrations/sync-preview",
        {
          type: "odoo",
          credentials: {
            url: values.url,
            db: values.db,
            login: values.login,
            apiKey: values.apiKey,
            uid,
          },
        }
      );

      if (data.success) {
        // Validate the payload here rather than assert it. `fetchOdooSchema`
        // types the probed field list as `unknown[]`, and this same blob is
        // re-validated by POST /api/integrations against the very same schema —
        // so a shape the parse rejects would have come back as a 400 two steps
        // later, with nothing pointing at the sync that produced it.
        const parsedData = odooConnectionDataSchema.safeParse(data.data);
        if (!parsedData.success) {
          setSyncError("Odoo returned a schema Pinchy could not read. Please retry the sync.");
          return;
        }
        setSyncResult({ models: data.models, categories: data.categories });
        setSyncData(parsedData.data);
        // Stay on sync step — user clicks "Continue" to proceed
      } else {
        setSyncError(data.error || "Schema sync failed");
      }
    } catch (e) {
      setSyncError(errorMessage(e, "Schema sync failed"));
    }
  }

  // --- Step 3: Done (creates the integration with all data at once) ---

  const [saving, setSaving] = useState(false);

  async function handleDone() {
    // The done step is only reachable once the credential test returned a uid,
    // so guard rather than default. `?? 0` would satisfy the type and then fail
    // the route's `uid: z.number().int().positive()` as a 400 that reads like a
    // credential problem — the whole point of typing the payload was to stop
    // papering over a value at the boundary.
    if (!connectionResult) {
      toast.error("Connection details were lost. Please run the connection test again.");
      return;
    }

    setSaving(true);
    try {
      const values = form.getValues();

      await apiPost<unknown, CreateIntegrationInput>("/api/integrations", {
        type: "odoo",
        name: connectionName,
        description: "",
        credentials: {
          url: values.url,
          db: values.db,
          login: values.login,
          apiKey: values.apiKey,
          uid: connectionResult.uid,
        },
        data: syncData,
      });

      toast.success("Integration ready");
      handleClose(false);
      onSuccess();
    } catch (e) {
      toast.error(errorMessage(e, "Failed to save integration"));
      setSaving(false);
    }
  }

  // --- Web Search: Test & Save (single step) ---

  async function onWebSearchTestAndSave(values: WebSearchFormValues) {
    webSearchForm.clearErrors("root");
    setConnecting(true);

    try {
      // 1. Test the API key
      const testData = await apiPost<TestCredentialsResult, TestCredentialsInput>(
        "/api/integrations/test-credentials",
        {
          type: "web-search",
          credentials: { apiKey: values.apiKey },
        }
      );

      if (!testData.success) {
        webSearchForm.setError("root", {
          message: testData.error || "API key validation failed",
        });
        setConnecting(false);
        return;
      }

      // 2. Create the integration immediately
      await apiPost<unknown, CreateIntegrationInput>("/api/integrations", {
        type: "web-search",
        name: "Brave Search",
        description: "",
        credentials: { apiKey: values.apiKey },
      });

      toast.success("Web Search connected");
      handleClose(false);
      onSuccess();
    } catch (e) {
      webSearchForm.setError("root", {
        message: errorMessage(e, "Connection failed"),
      });
      setConnecting(false);
    }
  }

  // --- MCP: Test connection ---

  function mcpExtraHeaders(values: McpFormValues): Record<string, string> | undefined {
    // Translates per-preset form fields into the generic `extraHeaders` map
    // that the MCP client + plugin both speak. Today only HighLevel adds one
    // (`locationId`); future presets can extend this without changing the
    // wire format.
    return values.preset === "highlevel" && values.locationId?.trim()
      ? { locationId: values.locationId.trim() }
      : undefined;
  }

  async function handleMcpTestConnection() {
    const values = mcpForm.getValues();
    setMcpTesting(true);
    setMcpTestTools(null);
    setMcpTestError(null);

    const preset = getMcpPreset(values.preset);
    const body: McpTestCredentialsInput = {
      type: "mcp",
      url: values.url,
      transport: values.transport,
      token: values.token,
      extraHeaders: mcpExtraHeaders(values),
    };

    try {
      const data = await apiPost<
        { success: true; tools: McpTool[] } | { success: false; error: string; code?: McpErrorCode }
      >("/api/integrations/test-credentials", body);

      if (!data.success) {
        setMcpTestError(
          mcpErrorMessage({
            code: data.code,
            providerName: preset.displayName,
            isCustom: values.preset === "generic",
            rawMessage: data.error,
          })
        );
      } else {
        setMcpTestTools(data.tools ?? []);
      }
    } catch {
      // Either the flag-off 404, or fetch itself failed — either way Pinchy
      // (or reaching it) was the problem, not the MCP server.
      setMcpTestError(
        mcpErrorMessage({
          code: "network",
          providerName: preset.displayName,
          isCustom: values.preset === "generic",
        })
      );
    } finally {
      setMcpTesting(false);
    }
  }

  // --- MCP: Submit (create integration) ---

  async function onMcpConnect(values: McpFormValues) {
    setMcpSubmitError(null);
    setConnecting(true);

    const preset = getMcpPreset(values.preset);
    // Default to the plain brand name ("GitHub"). MCP is the transport — an
    // implementation detail that must not leak onto the integrations card.
    // The generic preset's displayName is "Generic MCP", which is accurate
    // there: whoever picks Custom MCP knows what MCP is.
    const autoName = values.name?.trim() || preset.displayName;

    const body: McpCreateInput = {
      type: "mcp",
      name: autoName,
      description: "",
      preset: values.preset,
      transport: values.transport,
      url: values.url,
      token: values.token,
      extraHeaders: mcpExtraHeaders(values),
    };

    try {
      await apiPost("/api/integrations", body);
      toast.success(`${preset.displayName} connected`);
      handleClose(false);
      onSuccess();
    } catch (err) {
      if (err instanceof ApiError) {
        // The create route puts the raw client error in `detail` (its
        // `error` field is the generic "MCP discovery failed"); other 4xx
        // failures (e.g. HighLevel's missing-locationId 400) have no `code`
        // and fall through mcpErrorMessage's default templated wording.
        const errBody = err.body as { code?: McpErrorCode; detail?: string } | undefined;
        setMcpSubmitError(
          mcpErrorMessage({
            code: errBody?.code,
            providerName: preset.displayName,
            isCustom: values.preset === "generic",
            rawMessage: errBody?.detail ?? err.message,
          })
        );
      } else {
        // fetch itself failed — Pinchy was unreachable, not the MCP server.
        setMcpSubmitError(
          mcpErrorMessage({
            code: "network",
            providerName: preset.displayName,
            isCustom: values.preset === "generic",
          })
        );
      }
      setConnecting(false);
    }
  }

  // --- Permission error detection ---
  const isPermissionError =
    syncError &&
    (syncError.includes("ir.model") ||
      syncError.includes("Access") ||
      syncError.includes("permission"));

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-md max-h-[85vh] overflow-y-auto">
        {/* Step 0: Type Selection */}
        {step === "type" && (
          <>
            <DialogHeader>
              <DialogTitle>Add Integration</DialogTitle>
              <DialogDescription>
                Choose an integration type to connect an external system.
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-3 pt-2">
              {visibleIntegrationTypes.map((type) => {
                const Icon = type.icon;
                const alreadyExists =
                  singletonTypes.has(type.id) && existingTypes.includes(type.id);
                return (
                  <button
                    key={type.id}
                    disabled={alreadyExists}
                    onClick={() => {
                      setSelectedType(type.id);
                      // For MCP type cards, prefill preset/URL/transport so
                      // the connect step renders the right fields immediately.
                      if (isMcpType(type.id)) {
                        const preset = MCP_TYPE_TO_PRESET[type.id];
                        const presetCfg = getMcpPreset(preset);
                        mcpForm.reset({
                          preset,
                          url: presetCfg.defaultUrl ?? "",
                          transport: presetCfg.defaultTransport,
                          token: "",
                          name: "",
                          locationId: "",
                        });
                      }
                      setStep("connect");
                    }}
                    className="flex items-center gap-4 rounded-lg border p-4 text-left transition-colors hover:bg-accent disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-transparent"
                  >
                    <Icon className="h-8 w-16 shrink-0" />
                    <div className="flex flex-col gap-1">
                      <span className="font-medium">{type.name}</span>
                      <span className="text-sm text-muted-foreground">
                        {alreadyExists ? "Already configured" : type.description}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </>
        )}

        {/* Step 1: Connect (Web Search — simplified single-step) */}
        {step === "connect" && selectedType === "web-search" && (
          <>
            <DialogHeader>
              <DialogTitle>Connect Web Search (Brave)</DialogTitle>
              <DialogDescription>
                Enter your Brave Search API key to enable web search for agents.
              </DialogDescription>
            </DialogHeader>

            <Form {...webSearchForm}>
              <form
                onSubmit={webSearchForm.handleSubmit(onWebSearchTestAndSave)}
                method="post"
                className="space-y-4"
              >
                <FormField
                  control={webSearchForm.control}
                  name="apiKey"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>API Key</FormLabel>
                      <FormControl>
                        <PasswordInput placeholder="BSA..." {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {webSearchForm.formState.errors.root && (
                  <p className="text-sm text-destructive">
                    {webSearchForm.formState.errors.root.message}
                  </p>
                )}

                <p className="text-xs text-muted-foreground">
                  Get your API key from{" "}
                  <a
                    href="https://brave.com/search/api/"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="underline underline-offset-4 hover:text-foreground"
                  >
                    brave.com/search/api
                  </a>
                </p>

                <div className="flex justify-between pt-2">
                  <Button type="button" variant="ghost" onClick={handleBack}>
                    Back
                  </Button>
                  <div className="flex gap-2">
                    <Button type="button" variant="outline" onClick={() => handleClose(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={connecting}>
                      {connecting ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Connecting...
                        </>
                      ) : (
                        "Test & Save"
                      )}
                    </Button>
                  </div>
                </div>
              </form>
            </Form>
          </>
        )}

        {/* Step 1: Connect (Odoo) */}
        {step === "connect" && selectedType === "odoo" && (
          <>
            <DialogHeader>
              <DialogTitle>Connect Odoo</DialogTitle>
              <DialogDescription>
                Enter the connection details for your Odoo instance.
              </DialogDescription>
            </DialogHeader>

            <StepIndicator current={1} total={3} label="Connect" />

            <Form {...form}>
              <form onSubmit={form.handleSubmit(onConnect)} method="post" className="space-y-4">
                <FormField
                  control={form.control}
                  name="url"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>URL</FormLabel>
                      <FormControl>
                        <UrlInput
                          placeholder="odoo.example.com"
                          {...field}
                          onBlur={(e) => {
                            field.onBlur();
                            if (e.target.value) {
                              handleUrlBlur(e.target.value);
                            }
                          }}
                        />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="login"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Email</FormLabel>
                      <FormControl>
                        <Input placeholder="admin@example.com" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                <FormField
                  control={form.control}
                  name="apiKey"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>API Key</FormLabel>
                      <PasswordInput placeholder="Your API key" {...field} />
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {/* Database field: hidden by default, shown when multiple DBs found or fetch failed */}
                {dbFetchState === "failed" && (
                  <FormField
                    control={form.control}
                    name="db"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Database</FormLabel>
                        <FormControl>
                          <Input
                            placeholder="e.g. production"
                            {...field}
                            value={field.value ?? ""}
                          />
                        </FormControl>
                        {dbFetchError && <FormDescription>{dbFetchError}</FormDescription>}
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}

                {dbFetchState === "done" && fetchedDatabases.length > 1 && (
                  <FormField
                    control={form.control}
                    name="db"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>Database</FormLabel>
                        <FormControl>
                          <Select
                            value={field.value}
                            onValueChange={(value) => field.onChange(value)}
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder="Select a database" />
                            </SelectTrigger>
                            <SelectContent>
                              {fetchedDatabases.map((db) => (
                                <SelectItem key={db} value={db}>
                                  {db}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                )}

                {form.formState.errors.root && (
                  <p className="text-sm text-destructive">{form.formState.errors.root.message}</p>
                )}

                <div className="flex justify-between pt-2">
                  <Button type="button" variant="ghost" onClick={handleBack}>
                    Back
                  </Button>
                  <div className="flex gap-2">
                    <Button type="button" variant="outline" onClick={() => handleClose(false)}>
                      Cancel
                    </Button>
                    <Button type="submit" disabled={connecting}>
                      {connecting ? (
                        <>
                          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          Connecting...
                        </>
                      ) : (
                        "Connect"
                      )}
                    </Button>
                  </div>
                </div>
              </form>
            </Form>
          </>
        )}

        {/* Step 1: Connect (Google OAuth) */}
        {step === "connect" && selectedType === "google" && (
          <>
            <DialogHeader>
              <DialogTitle>Connect Google</DialogTitle>
              <DialogDescription>
                Sign in with your Google account to connect Gmail.
              </DialogDescription>
            </DialogHeader>

            <ProviderConnectStep
              descriptor={getOAuthProvider("google")!}
              isSecure={isSecure}
              onBack={handleBack}
              onCancel={() => handleClose(false)}
            />
          </>
        )}

        {/* Step 1: Connect (Microsoft OAuth) */}
        {step === "connect" && selectedType === "microsoft" && (
          <>
            <DialogHeader>
              <DialogTitle>Connect Microsoft</DialogTitle>
              <DialogDescription>
                Sign in with your Microsoft account to connect Outlook.
              </DialogDescription>
            </DialogHeader>

            <ProviderConnectStep
              descriptor={getOAuthProvider("microsoft")!}
              isSecure={isSecure}
              onBack={handleBack}
              onCancel={() => handleClose(false)}
            />
          </>
        )}

        {/* Step 1: Connect (IMAP / Other email) */}
        {step === "connect" && selectedType === "imap" && (
          <>
            <DialogHeader>
              <DialogTitle>Connect IMAP / Other email</DialogTitle>
              <DialogDescription>
                Enter your mailbox&apos;s IMAP and SMTP server details.
              </DialogDescription>
            </DialogHeader>

            <ImapConnectStep
              onSuccess={() => {
                handleClose(false);
                onSuccess();
              }}
              onBack={handleBack}
              onCancel={() => handleClose(false)}
            />
          </>
        )}

        {/* Step 1: Connect (MCP) — hidden when the MCP feature is off */}
        {step === "connect" && isMcpType(selectedType) && mcpEnabled && (
          <McpConnectStep
            form={mcpForm}
            isCustom={selectedType === "mcp-custom"}
            connecting={connecting}
            testing={mcpTesting}
            testTools={mcpTestTools}
            testError={mcpTestError}
            submitError={mcpSubmitError}
            onBack={handleBack}
            onCancel={() => handleClose(false)}
            onSubmit={onMcpConnect}
            onTestConnection={handleMcpTestConnection}
          />
        )}

        {/* Step 2: Sync Schema — shows loading, then results with category list */}
        {step === "sync" && (
          <>
            <DialogHeader>
              <DialogTitle>
                Connect {INTEGRATION_TYPES.find((t) => t.id === selectedType)?.name}
              </DialogTitle>
              <DialogDescription>
                {syncResult
                  ? "Here\u2019s what your agents can access."
                  : "Checking which data your Odoo user can access\u2026"}
              </DialogDescription>
            </DialogHeader>

            <StepIndicator current={2} total={3} label="Available Data" />

            <div className="space-y-4">
              {/* Loading */}
              {!syncError && !syncResult && (
                <div className="flex flex-col items-center gap-3 py-6">
                  <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
                  <p className="text-sm text-muted-foreground">Syncing models from Odoo...</p>
                </div>
              )}

              {/* Success — category grid */}
              {syncResult?.categories && (
                <>
                  <div className="max-h-56 overflow-y-auto rounded-lg border">
                    <div className="grid grid-cols-[1.5rem_6rem_1fr] gap-x-3">
                      {syncResult.categories
                        .filter((cat) => cat.accessible)
                        .map((cat) => (
                          <div
                            key={cat.id}
                            className="col-span-3 grid grid-cols-subgrid items-first-baseline border-b px-3 py-2 last:border-b-0"
                          >
                            <CheckCircle2 className="h-4 w-4 translate-y-[1px] text-green-600 dark:text-green-400" />
                            <span className="text-sm font-medium">{cat.label}</span>
                            <span className="text-xs leading-5 text-muted-foreground">
                              {cat.accessibleModels.join(", ")}
                            </span>
                          </div>
                        ))}
                      {syncResult.categories
                        .filter((cat) => !cat.accessible)
                        .map((cat) => (
                          <div
                            key={cat.id}
                            className="col-span-3 grid grid-cols-subgrid items-center border-b px-3 py-2 opacity-40 last:border-b-0"
                          >
                            <span className="text-center text-xs text-muted-foreground">
                              &mdash;
                            </span>
                            <span className="text-sm text-muted-foreground">{cat.label}</span>
                            <span className="text-xs text-muted-foreground">No access</span>
                          </div>
                        ))}
                    </div>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    These are the data types available to this connection. You can control which
                    data each agent can access in the agent&apos;s settings.
                  </p>
                  <div className="flex justify-end">
                    <Button
                      onClick={() => {
                        setConnectionName(generateConnectionName(form.getValues().url));
                        setStep("done");
                      }}
                    >
                      Continue
                    </Button>
                  </div>
                </>
              )}

              {/* Permission error */}
              {syncError && isPermissionError && (
                <>
                  <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 p-4 dark:border-amber-900 dark:bg-amber-950">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400" />
                    <div className="space-y-2">
                      <p className="font-medium text-amber-800 dark:text-amber-200">
                        Permission Error
                      </p>
                      <p className="text-sm text-amber-700 dark:text-amber-300">
                        Your Odoo user needs module access rights to sync data.
                      </p>
                      <div className="text-sm text-amber-700 dark:text-amber-300">
                        <p className="font-medium">How to fix:</p>
                        <ol className="mt-1 list-decimal pl-5 space-y-1">
                          <li>In Odoo, go to Settings &rarr; Users &amp; Companies &rarr; Users</li>
                          <li>Select the API user ({form.getValues().login})</li>
                          <li>
                            On the &quot;Access Rights&quot; tab, enable the modules you need (e.g.
                            Sales, Inventory, Contacts)
                          </li>
                          <li>Come back here and click &quot;Retry&quot;</li>
                        </ol>
                      </div>
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      onClick={() => {
                        if (!connectionResult) return;
                        setSyncError(null);
                        runSyncPreview(connectionResult.uid);
                      }}
                    >
                      Retry
                    </Button>
                  </div>
                </>
              )}

              {/* Generic error */}
              {syncError && !isPermissionError && (
                <>
                  <div className="flex items-start gap-3 rounded-lg border border-destructive/50 bg-destructive/10 p-4">
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" />
                    <div className="space-y-1">
                      <p className="font-medium text-destructive">Sync failed</p>
                      <p className="text-sm text-muted-foreground">{syncError}</p>
                    </div>
                  </div>
                  <div className="flex justify-end">
                    <Button
                      onClick={() => {
                        if (!connectionResult) return;
                        setSyncError(null);
                        runSyncPreview(connectionResult.uid);
                      }}
                    >
                      Retry
                    </Button>
                  </div>
                </>
              )}
            </div>
          </>
        )}

        {/* Step 3: Name & Save */}
        {step === "done" && (
          <>
            <DialogHeader>
              <DialogTitle>
                Connect {INTEGRATION_TYPES.find((t) => t.id === selectedType)?.name}
              </DialogTitle>
              <DialogDescription>Almost done — give your integration a name.</DialogDescription>
            </DialogHeader>

            <StepIndicator current={3} total={3} label="Save" />

            <div className="space-y-4">
              <div className="space-y-2">
                <label htmlFor="connection-name" className="text-sm font-medium">
                  Name this integration
                </label>
                <Input
                  id="connection-name"
                  value={connectionName}
                  onChange={(e) => setConnectionName(e.target.value)}
                />
                <p className="text-xs text-muted-foreground">
                  This name helps you and your agents identify the connection.
                </p>
              </div>

              <div className="flex justify-end">
                <Button onClick={handleDone} disabled={!connectionName.trim() || saving}>
                  {saving ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                      Saving...
                    </>
                  ) : (
                    "Save"
                  )}
                </Button>
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
