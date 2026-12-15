import { describe, it, expect, afterEach } from "vitest";
import { createRequire } from "node:module";
import { OpenClawClient as EsmOpenClawClient } from "openclaw-node";

import { openClawClientOptions } from "@/server/openclaw-client-options";
import { startFakeGateway, type FakeGateway } from "@/test-helpers/fake-openclaw-gateway";

// server.ts runs as CommonJS and loads dist/index.js; vitest loads dist/index.mjs.
// The patch edits both, so the guard runs against both.
const CjsOpenClawClient = createRequire(import.meta.url)("openclaw-node")
  .OpenClawClient as typeof EsmOpenClawClient;

describe.each([
  ["esm", EsmOpenClawClient],
  ["cjs", CjsOpenClawClient],
] as const)("openClawClientOptions (%s build)", (_build, OpenClawClient) => {
  let gateway: FakeGateway | undefined;

  afterEach(async () => {
    await gateway?.close();
    gateway = undefined;
  });

  // OpenClaw 2026.9 hands a plugin approval only to a client that announced
  // it can take one. Without the capability every gated tool call ended
  // "Plugin approval unavailable (no approval route)" before Pinchy saw it.
  // Driven through the real openclaw-node client: the option is useless
  // unless the client puts it on the wire.
  it("announces the plugin-approvals capability in the connect handshake", async () => {
    gateway = await startFakeGateway();
    const {
      url: _url,
      deviceIdentityPath: _path,
      ...options
    } = openClawClientOptions({
      url: gateway.url,
      token: "t",
      deviceIdentityPath: "/unused",
    });

    const client = new OpenClawClient({ ...options, url: gateway.url, autoReconnect: false });
    await client.connect();

    expect(gateway.handshakes).toHaveLength(1);
    expect(gateway.handshakes[0].caps).toEqual(["plugin-approvals"]);
    expect(gateway.handshakes[0].scopes).toEqual(["operator.admin"]);
    await client.disconnect();
  });
});
