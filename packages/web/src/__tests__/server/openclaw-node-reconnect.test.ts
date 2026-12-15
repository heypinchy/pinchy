import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRequire } from "node:module";
import { OpenClawClient as EsmOpenClawClient } from "openclaw-node";

// The package ships two builds and the patch edits both: server.ts runs as
// CommonJS (`node --import tsx`) and loads dist/index.js, vitest loads
// dist/index.mjs. Each build gets the same assertions.
const CjsOpenClawClient = createRequire(import.meta.url)("openclaw-node")
  .OpenClawClient as typeof EsmOpenClawClient;

// Node 22.24 ships undici 6.29.2, whose WebSocket fires `close` after `error`
// on a failed connect. Unpatched openclaw-node 0.14.0 reconnects on both, so
// every failed connect started two reconnect chains, `this.ws` was overwritten
// without closing the old socket, and every gateway event then reached Pinchy
// once per live socket (duplicate chat replies). The fake below fires the
// same sequence on any Node version.
type Listener = (event?: unknown) => void;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static failOnConnect = true;
  readonly listeners = new Map<string, Listener[]>();
  readyState = 0;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
    if (FakeWebSocket.failOnConnect) {
      queueMicrotask(() => {
        this.fire("error", new Error("connect failed"));
        this.fire("close", { code: 1006, reason: "" });
      });
    }
  }

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  fire(type: string, event?: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  send() {}

  close() {
    this.readyState = 3;
  }
}

function newClient(OpenClawClient: typeof EsmOpenClawClient) {
  const client = new OpenClawClient({
    url: "ws://127.0.0.1:1",
    token: "t",
    reconnectIntervalMs: 30,
    maxReconnectAttempts: 10,
  });
  client.on("error", () => {});
  return client;
}

describe.each([
  ["esm", EsmOpenClawClient],
  ["cjs", CjsOpenClawClient],
] as const)("openclaw-node connection lifecycle (patched, %s build)", (_build, OpenClawClient) => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    FakeWebSocket.failOnConnect = true;
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("schedules exactly one reconnect when a failed connect fires error and then close", async () => {
    const client = newClient(OpenClawClient);
    client.connect().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // First reconnect is due at 30 ms, the next (after another failure) at 90 ms.
    await vi.advanceTimersByTimeAsync(60);

    expect(FakeWebSocket.instances).toHaveLength(2);
    await client.disconnect();
  });

  it("lets a superseded socket neither emit disconnected nor reconnect", async () => {
    FakeWebSocket.failOnConnect = false;
    const client = newClient(OpenClawClient);
    const disconnected = vi.fn();
    client.on("disconnected", disconnected);

    client.connect().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    client.connect().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const [stale, live] = FakeWebSocket.instances;
    expect(live).toBeDefined();

    stale.fire("close", { code: 1006, reason: "" });
    await vi.advanceTimersByTimeAsync(500);

    expect(disconnected).not.toHaveBeenCalled();
    expect(FakeWebSocket.instances).toHaveLength(2);
    await client.disconnect();
  });

  it("does not reconnect after disconnect() even with a reconnect pending", async () => {
    const client = newClient(OpenClawClient);
    client.connect().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(1);

    await client.disconnect();
    await vi.advanceTimersByTimeAsync(500);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
