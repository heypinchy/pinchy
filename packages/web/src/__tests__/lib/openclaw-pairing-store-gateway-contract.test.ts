// @vitest-environment node
//
// callPairingStore against the real openclaw-node client and a gateway on a
// local socket. A mocked `request` only repeats what we believe the client does
// with an error response; we once believed it resolved it, and a fix that read
// the resolved shape never ran.
import { OpenClawClient } from "openclaw-node";
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { WebSocketServer, type AddressInfo } from "ws";

const { holder } = vi.hoisted(() => ({ holder: { client: undefined as unknown } }));
vi.mock("@/server/openclaw-client", () => ({ getOpenClawClient: () => holder.client }));

import {
  callPairingStore,
  OpenClawPairingStoreNotLoadedError,
  PAIRING_SET_ALLOW_FROM_METHOD,
} from "@/lib/openclaw-pairing-store";

let wss: WebSocketServer;
let client: OpenClawClient;
let refusal = { code: "", message: "" };

beforeAll(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (socket) => {
    const send = (msg: object) => socket.send(JSON.stringify(msg));
    socket.on("message", (data) => {
      const { id, method } = JSON.parse(String(data));
      if (method === "connect") {
        send({ type: "res", id, ok: true, payload: { type: "hello-ok" } });
      } else {
        send({ type: "res", id, ok: false, error: refusal });
      }
    });
    send({ type: "event", event: "connect.challenge", payload: { nonce: "n" } });
  });
  await new Promise((resolve) => wss.once("listening", resolve));
  const { port } = wss.address() as AddressInfo;
  client = new OpenClawClient({
    url: `ws://127.0.0.1:${port}`,
    token: "test",
    autoReconnect: false,
  });
  await client.connect();
  holder.client = client;
});

afterAll(async () => {
  client.disconnect();
  await new Promise((resolve) => wss.close(resolve));
});

const write = () =>
  callPairingStore(PAIRING_SET_ALLOW_FROM_METHOD, { allowFrom: {}, replaceAll: true });

describe("callPairingStore against openclaw-node", () => {
  it("tells a plugin that is not loaded apart from a failed write", async () => {
    refusal = { code: "INVALID_REQUEST", message: "unknown method: pinchy.pairing.setAllowFrom" };

    await expect(write()).rejects.toBeInstanceOf(OpenClawPairingStoreNotLoadedError);
  });

  it("passes on any other refusal as a failure", async () => {
    refusal = { code: "UNAVAILABLE", message: "database is locked" };

    const call = write();
    await expect(call).rejects.toThrow(/database is locked/);
    await expect(call).rejects.not.toBeInstanceOf(OpenClawPairingStoreNotLoadedError);
  });
});
