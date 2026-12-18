// audit-exempt: transparent MCP transport proxy called by OpenClaw (gateway-token
// authed), not a user-facing action. Tool-level audit is emitted by OpenClaw's
// before_tool_call/after_tool_call hooks via the pinchy-audit plugin — auditing
// here would double-count and lack tool semantics.
//
// Credential-injecting MCP reverse proxy. OpenClaw's native `mcp.servers.<id>`
// points at this route (authed with the gateway bootstrap token) instead of the
// third-party MCP server directly. We look up the connection, decrypt its bearer
// token IN MEMORY, inject `Authorization: Bearer <token>`, and transparently
// stream the MCP request/response to/from the real upstream. The third-party
// token therefore never lands in openclaw.json — it lives only in Pinchy's
// encrypted DB + this process's memory. OpenClaw's bundled MCP SDK speaks the
// protocol; this route forwards it byte for byte and only swaps auth, with two
// exceptions:
// - a tools/call for an ungranted tool is refused before it leaves, and
// - every tool list the upstream sends back is cut to the tools from the last
//   sync. OpenClaw derives each tool's safe name (and renames clashes `-2`,
//   `-3`, …) from that live list, while Pinchy's tools.allow and the ambiguity
//   guard come from the synced one. A tool the upstream added since the sync
//   could shift those names and make an allow entry resolve to a tool its agent
//   was never granted. Showing OpenClaw only the synced set keeps the names it
//   computes the names Pinchy checked; new tools reach agents after a sync.
//
// The tool list is recognised by its shape (a JSON-RPC result whose `tools` is
// an array), not by the id of the tools/list request: when OpenClaw resumes an
// SSE stream over GET, the replayed answer is matched to its request by the
// client, whatever id the upstream put on it. So every SSE stream, POST or GET,
// runs through the same event parser OpenClaw's MCP client uses
// (eventsource-parser) and is re-emitted event by event as it arrives — nothing
// is held back waiting for the stream to end. A JSON body is buffered only when
// the request asked for a tool list, and only up to the size OpenClaw itself
// accepts for one. A JSON answer to any other request is streamed through
// untouched: a server that answers one request with the result of another is
// not drifting but misbehaving, and such a server already controls every tool
// result it returns. Buffering every tools/call answer to guard against it
// would cost far more than it protects.
import { NextRequest, NextResponse } from "next/server";
import { validateGatewayToken } from "@/lib/gateway-auth";
import { db } from "@/db";
import { activeAgents, agentConnectionPermissions, integrationConnections } from "@/db/schema";
import { and, eq, inArray } from "drizzle-orm";
import { decrypt } from "@/lib/encryption";
import { resolveExternalUrlTarget } from "@/lib/integrations/url-validation";
import { pinnedFetch } from "@/lib/pinned-connection";
import { isMcpEnabled } from "@/lib/feature-flags";
import { sanitiseExtraHeaders } from "@/lib/integrations/mcp-client";
import { ambiguousMcpToolNames } from "@/lib/openclaw-config/native-mcp";
import type { McpIntegrationData } from "@/lib/integrations/types";
import { createParser, type EventSourceMessage } from "eventsource-parser";

// Request headers we must NOT copy verbatim to the upstream (this is OpenClaw's
// own request to *this* route, not the third-party server):
// - authorization: the gateway bootstrap token, meaningless upstream — replaced
//   with the real third-party token below
// - host: must reflect the upstream, not the Pinchy proxy
// - content-length/connection/transfer-encoding: hop-by-hop, let fetch set them
//
// This is a DIFFERENT list from mcp-client.ts's RESERVED_HEADERS on purpose:
// the two filter different header *sources*. STRIP_REQUEST_HEADERS filters
// what OpenClaw itself sent us before we copy it upstream (transport-layer
// hygiene — host/hop-by-hop headers only make sense in that direction).
// RESERVED_HEADERS filters connection.data.extraHeaders — admin-configured
// config data layered on top — and only needs to cover names that would
// corrupt the JSON-RPC protocol or leak the real token
// (authorization/content-type/accept). Nobody legitimately configures a
// per-server "Connection" or "Host" override via extraHeaders, and even if
// they did, fetch/undici own that layer regardless of what's in the Headers
// object — widening RESERVED_HEADERS to match this set would add filtering
// with nothing real to defend against. Kept as two lists, not merged.
const STRIP_REQUEST_HEADERS = new Set([
  "authorization",
  "host",
  "content-length",
  "connection",
  "transfer-encoding",
]);

// Response headers we must NOT copy back (hop-by-hop / would corrupt the stream).
const STRIP_RESPONSE_HEADERS = new Set([
  "content-encoding",
  "content-length",
  "connection",
  "transfer-encoding",
]);

// MCP's error code for an unknown tool (spec: "Unknown tools: -32602").
const JSONRPC_INVALID_PARAMS = -32602;

// JSON-RPC's code for an internal error, used for a tool list that cannot be read.
const JSONRPC_INTERNAL_ERROR = -32603;

// OpenClaw refuses a tool catalog larger than this (MCP_CATALOG_MAX_BYTES), so
// a bigger JSON answer to a tools/list is not worth buffering.
const MAX_TOOL_LIST_BYTES = 10 * 1024 * 1024;

function isToolsListRequest(message: unknown): boolean {
  return (
    !!message &&
    typeof message === "object" &&
    (message as { method?: unknown }).method === "tools/list"
  );
}

function toolCallName(message: unknown): { isCall: boolean; name?: string } {
  if (!message || typeof message !== "object") return { isCall: false };
  const m = message as { method?: unknown; params?: { name?: unknown } };
  if (m.method !== "tools/call") return { isCall: false };
  const name = m.params?.name;
  return { isCall: true, name: typeof name === "string" ? name : undefined };
}

/**
 * Returns a response that refuses the request when it carries a tools/call for
 * a tool outside `granted`, or null to let it through. A single call gets a
 * JSON-RPC error with its own id, so the agent sees a tool error and the MCP
 * session stays usable. A batch with one refused call is refused whole —
 * forwarding the rest would need re-serialising the payload, and no MCP client
 * Pinchy ships batches tool calls.
 */
function checkToolCalls(payload: unknown, granted: ReadonlySet<string>): Response | null {
  const messages = Array.isArray(payload) ? payload : [payload];
  const refused = messages
    .map(toolCallName)
    .filter((c) => c.isCall && !(c.name !== undefined && granted.has(c.name)));
  if (refused.length === 0) return null;

  if (Array.isArray(payload)) {
    return NextResponse.json(
      { error: "Batch contains a call for a tool no agent is granted" },
      { status: 403 }
    );
  }
  // A notification has no id, so JSON-RPC allows no response to it. 202 with an
  // empty body is how MCP acknowledges one.
  if (!("id" in (payload as object))) return new Response(null, { status: 202 });
  const id = (payload as { id?: unknown }).id ?? null;
  const name = refused[0].name;
  return NextResponse.json({
    jsonrpc: "2.0",
    id,
    error: {
      code: JSONRPC_INVALID_PARAMS,
      message:
        name === undefined
          ? "tools/call without a tool name"
          : `Tool "${name}" is not granted to any agent on this connection`,
    },
  });
}

/**
 * Cuts a tool list to the tools in `synced`, each name once, first occurrence
 * kept. Any JSON-RPC message whose result carries a `tools` array is treated as
 * a tool list — only a tools/list result has that shape. A `tools` value that
 * is not an array cannot be checked, so the message is replaced by a JSON-RPC
 * error for the same id instead of being forwarded. Returns the message itself
 * when nothing changes, so unchanged bodies can be passed on as they came.
 */
function restrictToolList(message: unknown, synced: ReadonlySet<string>): unknown {
  if (!message || typeof message !== "object" || Array.isArray(message)) return message;
  const m = message as { id?: unknown; result?: unknown };
  const result = m.result;
  if (!result || typeof result !== "object" || Array.isArray(result) || !("tools" in result)) {
    return message;
  }
  const tools = (result as { tools: unknown }).tools;
  if (!Array.isArray(tools)) {
    const id = typeof m.id === "string" || typeof m.id === "number" ? m.id : null;
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: JSONRPC_INTERNAL_ERROR,
        message: "The MCP server sent a tool list Pinchy could not read",
      },
    };
  }
  const seen = new Set<string>();
  const kept = tools.filter((t) => {
    const name = (t as { name?: unknown } | null)?.name;
    if (typeof name !== "string" || !synced.has(name) || seen.has(name)) return false;
    seen.add(name);
    return true;
  });
  if (kept.length === tools.length) return message;
  return { ...m, result: { ...result, tools: kept } };
}

/** Applies restrictToolList to a JSON-RPC message or batch; null when unchanged. */
function restrictPayload(payload: unknown, synced: ReadonlySet<string>): unknown | null {
  if (Array.isArray(payload)) {
    let changed = false;
    const out = payload.map((m) => {
      const restricted = restrictToolList(m, synced);
      if (restricted !== m) changed = true;
      return restricted;
    });
    return changed ? out : null;
  }
  const out = restrictToolList(payload, synced);
  return out === payload ? null : out;
}

function restrictEventData(data: string, synced: ReadonlySet<string>): string {
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return data; // not JSON-RPC, so not a tool list
  }
  const out = restrictPayload(payload, synced);
  return out === null ? data : JSON.stringify(out);
}

function serializeEvent(event: EventSourceMessage, data: string): string {
  const id = event.id !== undefined ? `id: ${event.id}\n` : "";
  const type = event.event !== undefined ? `event: ${event.event}\n` : "";
  const lines = data
    .split("\n")
    .map((line) => `data: ${line}\n`)
    .join("");
  return `${id}${type}${lines}\n`;
}

/**
 * Re-emits an SSE stream event by event, each tool list cut to `synced`. It is
 * parsed with the parser OpenClaw's MCP client uses, so the proxy sees exactly
 * the events the client will, framing quirks included. An event the upstream
 * never finishes is dropped, as the client drops it too.
 */
function restrictSseStream(
  body: ReadableStream<Uint8Array>,
  synced: ReadonlySet<string>
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let parser: ReturnType<typeof createParser>;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        const emit = (text: string) => controller.enqueue(encoder.encode(text));
        parser = createParser({
          onEvent: (event) => emit(serializeEvent(event, restrictEventData(event.data, synced))),
          onRetry: (ms) => emit(`retry: ${ms}\n`),
          onComment: (comment) => emit(`: ${comment}\n`),
        });
      },
      transform(chunk) {
        parser.feed(decoder.decode(chunk, { stream: true }));
      },
    })
  );
}

class ToolListTooLarge extends Error {}

async function readCapped(body: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new ToolListTooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }
}

async function proxy(request: NextRequest, connectionId: string): Promise<Response> {
  if (!validateGatewayToken(request.headers)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Kill switch: with the flag off, the entire MCP surface is absent —
  // consistent with the create/sync routes (T3), which return this same
  // shape before touching the DB. In steady state no mcp.servers config is
  // ever emitted while the flag is off (build.ts, T6), so this route is
  // otherwise unreachable; this is defense in depth for an admin flipping
  // the flag off while MCP connections still exist on disk, and it avoids
  // leaking whether a given connectionId exists while the feature is off.
  if (!isMcpEnabled()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const rows = await db
    .select()
    .from(integrationConnections)
    .where(eq(integrationConnections.id, connectionId))
    .limit(1);

  if (rows.length === 0) {
    // The plugins surface this body.error into the agent's tool error, so a
    // bare "Connection not found" reaches the user as an opaque "technical
    // problem (error 404)". Make it actionable and provider-generic, mirroring
    // .../internal/integrations/[connectionId]/credentials/route.ts: the
    // connection was removed or replaced (e.g. deleted + re-added, which mints
    // a new id and orphans this reference), and an admin fixes it under
    // Settings → Integrations.
    return NextResponse.json(
      {
        error:
          "This integration is no longer connected — it may have been removed or replaced. An admin can reconnect it under Settings → Integrations.",
      },
      { status: 404 }
    );
  }

  const connection = rows[0];

  if (connection.type !== "mcp") {
    // A different failure mode from the Gone-Contract above: the connectionId
    // is real but not (or no longer) an MCP connection — a config/programming
    // error (e.g. stale mcp.servers config after a connection was retyped),
    // not something a user hits organically. Keep it terse; reusing the
    // actionable wording above would misdirect an admin toward reconnecting
    // something that was never MCP in the first place.
    return NextResponse.json({ error: "Not an MCP connection" }, { status: 404 });
  }
  // Mirror build.ts: it emits an mcp.servers entry only for an ACTIVE
  // connection with at least one live agent holding a grant on a tool the
  // connection still has. Anything else has no legitimate caller, so the stored
  // token must not reach the upstream on its behalf — not for a pending or
  // auth_failed connection, and not after the last grant was revoked or the
  // last granting agent deleted while an OpenClaw session still holds the old
  // server entry.
  if (connection.status !== "active") {
    return NextResponse.json({ error: "Connection not active" }, { status: 403 });
  }

  const data = (connection.data ?? {}) as McpIntegrationData;

  // A legacy sse row is never emitted into openclaw.json, so any caller here
  // holds a stale config or a hand-made request: don't inject the token.
  if (data.transport === "sse") {
    return NextResponse.json({ error: "Connection not active" }, { status: 403 });
  }

  const syncedToolNames = (data.tools ?? []).map((t) => t.name);
  const grants =
    syncedToolNames.length === 0
      ? []
      : await db
          .select({ operation: agentConnectionPermissions.operation })
          .from(agentConnectionPermissions)
          .innerJoin(activeAgents, eq(activeAgents.id, agentConnectionPermissions.agentId))
          .where(
            and(
              eq(agentConnectionPermissions.connectionId, connectionId),
              eq(agentConnectionPermissions.model, "mcp"),
              inArray(agentConnectionPermissions.operation, syncedToolNames)
            )
          );
  // The DB already filters by tool name; re-check here so a stale row can never
  // count as a grant on a tool the connection no longer has.
  // Also drop tools whose safe names collide with a sibling's: build.ts never
  // allows them, and a grant row written before that guard must not let a call
  // reach whichever tool OpenClaw's case-insensitive matcher resolves it to.
  const synced = new Set(syncedToolNames);
  const ambiguous = ambiguousMcpToolNames(connectionId, syncedToolNames);
  const grantedTools = new Set(
    grants.map((g) => g.operation).filter((op) => synced.has(op) && !ambiguous.has(op))
  );
  if (grantedTools.size === 0) {
    return NextResponse.json({ error: "No agent is granted this connection" }, { status: 403 });
  }

  const method = request.method;
  const hasBody = method !== "GET" && method !== "HEAD";
  const body = hasBody ? await request.arrayBuffer() : undefined;

  // Per-tool gate. OpenClaw advertises each agent only its granted tools
  // (tools.allow), but that filter lives in the OpenClaw container, and the
  // token this proxy injects covers the whole upstream connection. So a
  // tools/call for a tool no live agent is granted stops here as well.
  //
  // This is the one place the proxy reads the JSON-RPC payload; everything
  // else is still forwarded byte for byte. The gate is the union of every live
  // agent's grants on this connection: OpenClaw shares one mcp.servers entry
  // per connection, so the proxy cannot tell which agent is calling — telling
  // agents apart stays OpenClaw's tools.allow.
  let listRequested = false;
  if (body && body.byteLength > 0) {
    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      // An unreadable body cannot be checked, so it is not forwarded either.
      return NextResponse.json({ error: "MCP request body is not JSON" }, { status: 400 });
    }
    const verdict = checkToolCalls(payload, grantedTools);
    if (verdict) return verdict;
    listRequested = (Array.isArray(payload) ? payload : [payload]).some(isToolsListRequest);
  }
  const upstreamUrl = data.url;
  if (!upstreamUrl) {
    return NextResponse.json({ error: "Connection has no URL" }, { status: 422 });
  }

  // SSRF guard — re-validate at request time (honors ALLOW_PRIVATE_URLS=1 for
  // self-hosted internal MCP servers). The URL was already validated at create
  // time, but data.url could have changed since (or the guard's rules could
  // have tightened) — never forward to a private/internal host unless the
  // operator opted in right now.
  //
  // The upstream request is then pinned to the addresses this check
  // classified. Without the pin, fetch would resolve the host a second time,
  // and a resolver can answer a public address for the check and 127.0.0.1
  // or the metadata service for the connect (DNS rebinding).
  const validation = await resolveExternalUrlTarget(upstreamUrl);
  if (!validation.valid) {
    return NextResponse.json(
      { error: `Upstream URL rejected: ${validation.error}` },
      { status: 502 }
    );
  }

  let token: string;
  try {
    token = (JSON.parse(decrypt(connection.credentials)) as { token?: string }).token ?? "";
  } catch {
    // Never echo the credential payload — only a generic failure.
    return NextResponse.json({ error: "Failed to decrypt credentials" }, { status: 500 });
  }

  // Build upstream headers: forward OpenClaw's request headers (Mcp-Session-Id,
  // Accept, Content-Type, Last-Event-Id, …) but replace Authorization with the
  // real token and drop host/hop-by-hop. Inject the connection's non-secret
  // extraHeaders (e.g. HighLevel's locationId) that OpenClaw doesn't know about.
  const headers = new Headers();
  for (const [key, value] of request.headers) {
    if (STRIP_REQUEST_HEADERS.has(key.toLowerCase())) continue;
    headers.set(key, value);
  }
  // extraHeaders is applied BEFORE Authorization, and sanitised with the same
  // sanitiseExtraHeaders() the discovery path (mcp-client.ts) uses to strip
  // authorization/content-type/accept — the very set that would otherwise
  // clobber the JSON-RPC protocol or the real token. Setting Authorization
  // last is a second, structural guarantee on top of that sanitisation: even
  // if sanitiseExtraHeaders ever regressed, extraHeaders still could not win
  // the Authorization slot that carries the real bearer token.
  for (const [key, value] of Object.entries(sanitiseExtraHeaders(data.extraHeaders))) {
    headers.set(key, value);
  }
  headers.set("Authorization", `Bearer ${token}`);

  let upstream: Response;
  try {
    upstream = await pinnedFetch(
      upstreamUrl,
      {
        method,
        headers,
        body,
        signal: request.signal,
        // Do not auto-follow redirects: a redirect Location could point at an
        // internal host (SSRF) or bypass the proxy entirely. Known MCP servers
        // don't redirect the JSON-RPC endpoint; reject if one does.
        redirect: "manual",
      },
      validation.target
    );
  } catch (err) {
    // fetch (undici) rejects an aborted request with a DOMException named
    // "AbortError". Check `.name` directly rather than gating on
    // `instanceof Error` first — DOMException does not reliably extend Error
    // across realms/environments (confirmed by this file's own test suite
    // under jsdom, where the global DOMException does NOT satisfy
    // `instanceof Error` even though it does in a plain Node process). A
    // class-identity check here would make the abort → 499 mapping fragile
    // in a way `.name` isn't.
    if (err && typeof err === "object" && "name" in err && err.name === "AbortError") {
      // Client (OpenClaw) closed the connection — nothing to return.
      return new NextResponse(null, { status: 499 });
    }
    return NextResponse.json({ error: "Upstream MCP request failed" }, { status: 502 });
  }

  if (upstream.status >= 300 && upstream.status < 400) {
    return NextResponse.json(
      { error: "Upstream MCP server attempted a redirect, which is not supported" },
      { status: 502 }
    );
  }

  // Forward upstream headers (Mcp-Session-Id, Content-Type, …) minus hop-by-hop.
  // content-length is among them: a rewritten body has another length, and the
  // Response built below sets the right one.
  const responseHeaders = new Headers();
  for (const [key, value] of upstream.headers) {
    if (STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) continue;
    responseHeaders.set(key, value);
  }

  // Tool lists are cut to the synced set (see the header comment). An SSE
  // stream is rewritten event by event as it flows; a JSON body only needs
  // reading when this request asked for a tool list.
  //
  // What counts as SSE follows the MCP client: it reads every successful GET
  // body as SSE whatever its content type, and on a POST compares the media
  // type without its parameters and case-insensitively. Deciding it any other
  // way would let a stream through that the client parses as events.
  const mediaType = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  const isSse =
    mediaType === "text/event-stream" ||
    (request.method === "GET" && upstream.status >= 200 && upstream.status < 300);
  if (upstream.body && isSse) {
    return new Response(restrictSseStream(upstream.body, synced), {
      status: upstream.status,
      headers: responseHeaders,
    });
  }
  if (listRequested && upstream.status >= 200 && upstream.status < 300) {
    try {
      const text = await readCapped(upstream.body, MAX_TOOL_LIST_BYTES);
      const restricted = text.trim() === "" ? null : restrictPayload(JSON.parse(text), synced);
      const out = restricted === null ? text : JSON.stringify(restricted);
      responseHeaders.set("content-length", String(new TextEncoder().encode(out).byteLength));
      return new Response(out, { status: upstream.status, headers: responseHeaders });
    } catch (err) {
      if (err && typeof err === "object" && "name" in err && err.name === "AbortError") {
        return new NextResponse(null, { status: 499 });
      }
      // Unreadable or too large: the unchecked list is not forwarded.
      return NextResponse.json(
        { error: "Upstream MCP tool list could not be read" },
        { status: 502 }
      );
    }
  }

  return new Response(upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string }> }
) {
  const { connectionId } = await params;
  return proxy(request, connectionId);
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string }> }
) {
  const { connectionId } = await params;
  return proxy(request, connectionId);
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ connectionId: string }> }
) {
  const { connectionId } = await params;
  return proxy(request, connectionId);
}
