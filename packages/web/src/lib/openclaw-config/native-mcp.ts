/**
 * Transforms Pinchy's active MCP connections + per-agent tool grants into the
 * pieces OpenClaw's NATIVE remote-MCP support consumes — pointed at Pinchy's
 * credential-injecting proxy:
 *
 *   - `servers`: a `mcp.servers.<serverKey>` map whose `url` is the PINCHY
 *     proxy (`<proxyBaseUrl>/api/internal/mcp-proxy/<connectionId>`), NOT the
 *     third-party server. The only header is the gateway bootstrap token
 *     (already in openclaw.json as a Pattern-C credential, see AGENTS.md §
 *     Secret Handling) — never a third-party secret. OpenClaw connects to the
 *     proxy; the proxy decrypts + injects the real token at request time and
 *     forwards to the upstream. So no third-party credential ever lands in
 *     openclaw.json, and no OpenClaw restart is needed to add or rotate a
 *     connection.
 *   - `toolAllowByAgent`: native MCP tools are named `<serverKey>__<toolName>`
 *     (OpenClaw's buildSafeToolName); per-agent gating rides the standard tool
 *     policy `agents.list[].tools.allow` — the caller (build.ts) appends these
 *     names AFTER computeAllowedTools()'s fail-closed base, never replacing it.
 *
 * The server KEY is a sanitized, stable, unique, ≤30-char, letter-initial id —
 * NOT the raw connectionId. OpenClaw rewrites mcp.servers keys into model-facing
 * tool prefixes (agent-bundle-mcp-names: `/[^A-Za-z0-9_-]/ → "-"`, an "mcp-"
 * prefix for non-letter-initial names, truncation to 30 chars, plus a stateful
 * collision suffix). A raw 36-char UUID — usually digit-initial — would be both
 * prefixed AND truncated, so the materialized tool name (`<safeServerName>__…`)
 * would no longer equal what we emit into `tools.allow`, silently denying every
 * MCP tool. By keying with an already-safe id we make OpenClaw's sanitizer an
 * identity, so `tools.allow` matches the materialized name exactly. The proxy
 * URL still carries the real connectionId, so the key needn't be reversible.
 * `buildNativeMcp` asserts global key uniqueness itself (see below) and throws
 * loudly on a collision rather than silently mis-gating tools.
 *
 * Callers own the DRIFT FILTER: `agentTools` below must already be the
 * intersection of what an agent was granted (agent_connection_permissions,
 * model:"mcp") with what the connection currently exposes (data.tools) — a
 * re-sync (POST .../sync) can drop a tool from data.tools after the grant row
 * was written, and the write-time check in the permissions route only guards
 * the moment of granting, not later drift. This module has no DB access and
 * cannot perform that intersection itself; build.ts must pass it in already
 * filtered, or a revoked tool stays silently allowed.
 *
 * Pure + deterministic so it's unit-testable away from build.ts / the DB.
 */

// Mirrors OpenClaw's TOOL_NAME_SAFE_RE / length limits (agent-bundle-mcp-names).
const TOOL_NAME_SAFE_RE = /[^A-Za-z0-9_-]/g;
const TOOL_NAME_MAX_PREFIX = 30; // server-name (prefix) budget
const TOOL_NAME_MAX_TOTAL = 64; // full `<server>__<tool>` budget

export interface NativeMcpConnectionInput {
  id: string;
  /** Transport OpenClaw must speak to reach the (proxied) server. */
  transport: "http" | "sse" | "streamable-http";
  /** agentId → granted (drift-filtered) tool names for this connection. */
  agentTools: Record<string, string[]>;
  /**
   * Every tool name the connection currently exposes (full synced data.tools),
   * granted or not: a tool is ambiguous because of its SIBLINGS, so the check
   * cannot run on the granted subset alone.
   */
  connectionTools: string[];
}

export interface NativeMcpOptions {
  /** Base URL OpenClaw uses to reach Pinchy (e.g. http://pinchy:7777). */
  proxyBaseUrl: string;
  /** Gateway bootstrap token OpenClaw presents to the Pinchy proxy. */
  gatewayToken: string;
}

export interface NativeMcpConfig {
  servers: Record<string, { url: string; transport: string; headers: Record<string, string> }>;
  toolAllowByAgent: Record<string, string[]>;
}

/**
 * Stable, sanitized, ≤30-char, letter-initial `mcp.servers` key for a
 * connection. `"m"` prefix guarantees a letter start (so OpenClaw adds no
 * "mcp-" prefix); stripping non-alphanumerics keeps it in the safe set; the
 * 30-char slice avoids OpenClaw's truncation. For UUID connectionIds this
 * preserves ~116 bits — collision-safe — and `buildNativeMcp` additionally
 * asserts global uniqueness so a (vanishingly unlikely) clash fails loudly
 * instead of silently mis-gating tools.
 */
export function mcpServerKey(connectionId: string): string {
  return `m${connectionId.replace(/[^A-Za-z0-9]/g, "")}`.slice(0, TOOL_NAME_MAX_PREFIX);
}

/** Replicates OpenClaw's sanitizeToolName (fragment-level, no truncation). */
function sanitizeToolFragment(raw: string): string {
  const normalized = raw.trim().replace(TOOL_NAME_SAFE_RE, "-") || "tool";
  return /^[A-Za-z]/.test(normalized) ? normalized : `tool-${normalized}`;
}

/**
 * OpenClaw's materialized tool id: `<serverKey>__<sanitizedTool>`, with the
 * tool fragment truncated to the remaining budget (buildSafeToolName).
 */
export function nativeMcpToolName(connectionId: string, toolName: string): string {
  const key = mcpServerKey(connectionId);
  const maxToolChars = Math.max(1, TOOL_NAME_MAX_TOTAL - key.length - 2);
  return `${key}__${sanitizeToolFragment(toolName).slice(0, maxToolChars)}`;
}

/**
 * Raw tool names of one connection that cannot be gated safely: their
 * materialized name equals (case-insensitively) another tool's. OpenClaw's
 * buildSafeToolName resolves such a clash statefully — it keeps `X` for one
 * tool and renames the other `X-2` — while this module emits the stateless `X`
 * for both, so an agent granted only one of them could be handed the other
 * (and the proxy authorizes by the union of raw names granted on the
 * connection). Fail closed: neither is ever allowed or grantable.
 * Clashes come from sanitizing (`a.b` / `a-b`), case (`getIssue` / `getissue`)
 * and truncation to the tool budget.
 */
export function ambiguousMcpToolNames(connectionId: string, toolNames: string[]): Set<string> {
  const unique = [...new Set(toolNames)];
  const budget = Math.max(1, TOOL_NAME_MAX_TOTAL - mcpServerKey(connectionId).length - 2);
  const fragment = (raw: string) => sanitizeToolFragment(raw).slice(0, budget).toLowerCase();

  const byName = new Map<string, string[]>();
  for (const raw of unique) {
    const key = fragment(raw);
    byName.set(key, [...(byName.get(key) ?? []), raw]);
  }
  const ambiguous = new Set<string>();
  for (const group of byName.values()) {
    if (group.length > 1) group.forEach((raw) => ambiguous.add(raw));
  }

  // Rename chains. OpenClaw renames the loser of a clash to `X-2`, `X-3`, … from
  // one shared reserved set, so a renamed tool can land on the plain name of a
  // sibling that has no clash of its own (`list`, `List`, `list-2`: `List` becomes
  // `list-2`'s name, `list-2` moves to `list-2-2`). A tool is only ever renamed
  // when it clashes or when another renamed tool took its name, so: flag every
  // tool whose own name is `<flagged tool's name>-N`, until nothing new is
  // flagged. Independent of OpenClaw's sort order, hence safe for any of them.
  let grew = true;
  while (grew) {
    grew = false;
    for (const raw of unique) {
      if (ambiguous.has(raw)) continue;
      const mine = fragment(raw);
      const suffix = /-\d+$/.exec(mine)?.[0];
      if (!suffix) continue;
      const takenByRename = [...ambiguous].some(
        (other) =>
          other !== raw &&
          fragment(other).slice(0, Math.max(1, budget - suffix.length)) + suffix === mine
      );
      if (takenByRename) {
        ambiguous.add(raw);
        grew = true;
      }
    }
  }
  return ambiguous;
}

/** Pinchy proxy URL for a connection — OpenClaw points its mcp.server here. */
export function mcpProxyUrl(proxyBaseUrl: string, connectionId: string): string {
  return `${proxyBaseUrl.replace(/\/$/, "")}/api/internal/mcp-proxy/${connectionId}`;
}

function normalizeTransport(transport: string): string {
  // OpenClaw canonicalizes CLI `type: "http"` to `streamable-http`.
  return transport === "http" ? "streamable-http" : transport;
}

export function buildNativeMcp(
  connections: NativeMcpConnectionInput[],
  opts: NativeMcpOptions
): NativeMcpConfig {
  const servers: NativeMcpConfig["servers"] = {};
  const toolAllowByAgent: Record<string, string[]> = {};

  for (const conn of connections) {
    const key = mcpServerKey(conn.id);
    if (Object.prototype.hasOwnProperty.call(servers, key)) {
      // Two connectionIds collapsed to the same sanitized key — astronomically
      // unlikely for UUIDs, but fail loudly rather than silently mis-gate tools
      // (see the module doc comment on why key identity matters for gating).
      throw new Error(`Duplicate MCP server key "${key}" — connectionId collision`);
    }

    servers[key] = {
      url: mcpProxyUrl(opts.proxyBaseUrl, conn.id),
      transport: normalizeTransport(conn.transport),
      headers: {
        Authorization: `Bearer ${opts.gatewayToken}`,
      },
    };

    const ambiguous = ambiguousMcpToolNames(conn.id, conn.connectionTools);
    const dropped = new Set(
      Object.values(conn.agentTools)
        .flat()
        .filter((t) => ambiguous.has(t))
    );
    if (dropped.size > 0) {
      console.warn(
        `[mcp] connection ${conn.id}: tools whose safe names collide are never allowed: ${[...dropped].join(", ")}`
      );
    }

    for (const [agentId, tools] of Object.entries(conn.agentTools)) {
      const names = tools
        .filter((t) => !ambiguous.has(t))
        .map((t) => nativeMcpToolName(conn.id, t));
      toolAllowByAgent[agentId] = [...(toolAllowByAgent[agentId] ?? []), ...names];
    }
  }

  return { servers, toolAllowByAgent };
}
