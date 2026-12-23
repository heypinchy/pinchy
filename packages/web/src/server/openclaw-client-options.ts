import type { OpenClawClient } from "openclaw-node";

type OpenClawClientOptions = ConstructorParameters<typeof OpenClawClient>[0];

/**
 * How Pinchy's one gateway connection identifies itself to OpenClaw.
 *
 * `caps: ["plugin-approvals"]`: since 2026.9 OpenClaw hands a plugin approval
 * only to a client that announced it can take one (`canDeliverApprovals`); an
 * admin scope alone no longer counts. Without it, every tool call that
 * pinchy-approvals gates ended "Plugin approval unavailable (no approval
 * route)" before Pinchy ever saw the request. openclaw-node up to 0.14.0 always sent
 * `caps: []`; from 0.15.0 the option reaches the handshake.
 *
 * `maxReconnectDelayMs: 5000`: the wait between reconnects doubles from
 * `reconnectIntervalMs` up to this cap (openclaw-node 0.16.0; its default is
 * 30 s). A full gateway restart takes 20-45 s; by then the default wait has
 * grown to 16-30 s, so Pinchy noticed OpenClaw was back up to half a minute
 * late. With the cap, attempts run 1 s, 2 s, 4 s, then every 5 s.
 *
 * The cost: while the gateway token is wrong, Pinchy now fails about 12 auth
 * attempts a minute instead of 2, enough to trip OpenClaw's auth rate limiter
 * (10 failures a minute, then a 5-minute lockout; only loopback is exempt).
 * Restarting the gateway clears it, since the limiter lives in memory.
 */
export function openClawClientOptions(params: {
  url: string;
  token: string;
  deviceIdentityPath: string;
}): OpenClawClientOptions {
  return {
    url: params.url,
    token: params.token,
    clientId: "gateway-client",
    clientVersion: "0.1.0",
    scopes: ["operator.admin"],
    caps: ["plugin-approvals"],
    deviceIdentityPath: params.deviceIdentityPath,
    autoReconnect: true,
    reconnectIntervalMs: 1000,
    maxReconnectDelayMs: 5000,
    maxReconnectAttempts: Infinity,
  };
}
