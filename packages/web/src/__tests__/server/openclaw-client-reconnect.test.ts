import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OpenClawClient } from "openclaw-node";

import { startFakeGateway, type FakeGateway } from "@/test-helpers/fake-openclaw-gateway";

/**
 * What the real openclaw-node client does when its connection ends, on the
 * Node that runs this. Node's WebSocket reports a connection that fails or is
 * cut as `error` and then `close` (undici 7, Node 24); undici 6 (Node 22) sent
 * only one of the two for those. openclaw-node 0.14.0 reconnects on each, so a gateway
 * that died left two connections behind, the next one four, and every event
 * was handled once per connection. `patches/openclaw-node@0.14.0.patch` ends a
 * connection once.
 */
describe("openclaw-node when the gateway connection ends", () => {
  let gateway: FakeGateway;
  let client: OpenClawClient;
  let events: string[];

  function newClient(url: string, maxReconnectAttempts: number) {
    client = new OpenClawClient({
      url,
      token: "t",
      deviceIdentityPath: join(mkdtempSync(join(tmpdir(), "oc-reconnect-")), "device.json"),
      autoReconnect: true,
      reconnectIntervalMs: 20,
      maxReconnectAttempts,
    });
    // The client of the test before still reports its own end: not into this list.
    const heard: string[] = [];
    events = heard;
    client.on("connected", () => heard.push("connected"));
    client.on("disconnected", () => heard.push("disconnected"));
    client.on("error", (err: Error) => heard.push(`error: ${err.message}`));
    return client;
  }

  const connectedTimes = () => events.filter((event) => event === "connected").length;

  beforeEach(async () => {
    gateway = await startFakeGateway();
  });

  afterEach(async () => {
    await client.disconnect();
    await gateway.close();
  });

  it("reconnects once for each time it is cut", async () => {
    await newClient(gateway.url, 100).connect();
    for (let cut = 1; cut <= 3; cut++) {
      gateway.dropConnections();
      await vi.waitFor(() => expect(connectedTimes()).toBe(cut + 1));
      // A second connect would be armed with the first, at most twice as late.
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(gateway.connectionCount()).toBe(1);
    }
    expect(gateway.handshakes).toHaveLength(4);
  });

  it("reports an established connection that is cut as disconnected, not as an error", async () => {
    await newClient(gateway.url, 100).connect();
    gateway.dropConnections();
    await vi.waitFor(() => expect(connectedTimes()).toBe(2));
    expect(events).toEqual(["connected", "disconnected", "connected"]);
  });

  it("rejects the requests a cut connection leaves unanswered", async () => {
    await newClient(gateway.url, 100).connect();
    const request = client.request("never.answered");
    const rejected = expect(request).rejects.toThrow("Not connected to OpenClaw Gateway");
    gateway.dropConnections();
    await rejected;
  });

  it("counts a refused connection as one attempt", async () => {
    const { url } = gateway;
    await gateway.close();
    const connecting = newClient(url, 3).connect();
    await expect(connecting).rejects.toThrow("WebSocket connection failed");
    await vi.waitFor(() => expect(events).toContain("error: Max reconnect attempts reached"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    // The first attempt's error, then each of three retries' error and its
    // rejected connect; after the last one, the client gives up once.
    expect(events.filter((event) => event.includes("Max reconnect"))).toHaveLength(1);
    expect(events.filter((event) => event.includes("connection failed"))).toHaveLength(1 + 3 * 2);
    expect(events).not.toContain("disconnected");
  });

  describe("after disconnect() and connect() in a row, when the old socket ends late", () => {
    beforeEach(async () => {
      await newClient(gateway.url, 100).connect();
      await client.disconnect();
      await client.connect();
      await new Promise((resolve) => setTimeout(resolve, 150));
    });

    it("keeps the one new connection", () => {
      expect(gateway.handshakes).toHaveLength(2);
      expect(gateway.connectionCount()).toBe(1);
      expect(client.isConnected).toBe(true);
    });

    it("reports a cut of the new connection as disconnected, not as an error", async () => {
      events.length = 0;
      gateway.dropConnections();
      await vi.waitFor(() => expect(connectedTimes()).toBe(1));
      expect(events).toEqual(["disconnected", "connected"]);
    });
  });
});
