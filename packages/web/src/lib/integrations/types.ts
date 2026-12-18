export type McpTool = {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
};

export type McpIntegrationData = {
  type: "mcp";
  preset:
    | "github"
    | "linear"
    | "atlassian"
    | "stripe"
    | "cloudflare"
    | "intercom"
    | "highlevel"
    | "generic";
  // "sse" is legacy: no longer creatable, but rows written before the API
  // dropped it still carry it. The column is untyped jsonb, so reading one is safe.
  transport: "http" | "sse";
  url: string;
  tools: McpTool[];
  lastSyncAt: string; // ISO 8601
  // Per-connection metadata (NOT a secret) the MCP credential proxy injects as
  // extra request headers when forwarding to the upstream. Today only HighLevel
  // uses this (`locationId` Sub-Account ID, required header alongside
  // Authorization: Bearer pit-…). Generic shape so future presets can extend
  // without another schema change.
  extraHeaders?: Record<string, string>;
};

export type IntegrationData = McpIntegrationData;

export interface IntegrationConnection {
  id: string;
  type: string;
  name: string;
  description: string;
  credentials:
    | {
        url: string;
        db: string;
        login: string;
      }
    | string
    | null;
  data: {
    lastSyncAt?: string;
    models?: Array<{ model: string; name: string }>;
    categories?: unknown[];
    emailAddress?: string;
    provider?: string;
    connectedAt?: string;
    /** MCP connections: provider preset discriminator (github, linear, …). */
    preset?: string;
  } | null;
  status: "active" | "pending" | "auth_failed";
  lastError: string | null;
  lastErrorAt: string | null;
  createdAt: string;
  updatedAt: string;
  cannotDecrypt: boolean;
}

/**
 * Why a stored legacy `sse` MCP connection is inactive. Legacy HTTP+SSE needs
 * the client to POST to an `endpoint` URL the server announces in the stream,
 * which Pinchy's credential proxy cannot map back to the upstream.
 */
export const LEGACY_SSE_UNSUPPORTED_MESSAGE =
  "This connection uses the legacy HTTP+SSE transport, which is not supported. Reconnect the server over Streamable HTTP.";
