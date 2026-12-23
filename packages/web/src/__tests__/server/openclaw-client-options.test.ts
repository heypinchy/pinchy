import { describe, it, expect, afterEach } from "vitest";

import { openClawClientOptions } from "@/server/openclaw-client-options";
import { startFakeGateway, type FakeGateway } from "@/test-helpers/fake-openclaw-gateway";

describe("openClawClientOptions", () => {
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

    await gateway.connectClient(options);

    expect(gateway.handshakes).toHaveLength(1);
    expect(gateway.handshakes[0].caps).toEqual(["plugin-approvals"]);
    expect(gateway.handshakes[0].scopes).toEqual(["operator.admin"]);
  });

  // openclaw-node doubles the reconnect delay per attempt up to a cap. Its
  // default cap is 30 s: after a full gateway restart (20-45 s) the next
  // attempt could come up to half a minute late, and chat stayed dead while
  // OpenClaw was already back. 0.16.0 made the cap an option; Pinchy asks for 5 s.
  it("caps the reconnect delay at 5 seconds", () => {
    const options = openClawClientOptions({
      url: "ws://unused",
      token: "t",
      deviceIdentityPath: "/unused",
    });

    expect(options.maxReconnectDelayMs).toBe(5000);
  });
});
