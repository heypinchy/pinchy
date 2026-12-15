// A gateway on a local socket for the real openclaw-node client. A mocked
// `request` only repeats what we believe the client does with an error
// response; we once believed it resolved it, and fixes that read the resolved
// shape never ran.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenClawClient } from "openclaw-node";
import { WebSocketServer, type AddressInfo, type WebSocket } from "ws";

export type GatewayReply = (
  req: { id: string; method: string },
  socket: WebSocket
) => object | undefined;

export async function startFakeGateway(reply: GatewayReply) {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  wss.on("connection", (socket) => {
    const send = (msg: object) => socket.send(JSON.stringify(msg));
    socket.on("message", (data) => {
      const req = JSON.parse(String(data));
      if (req.method === "connect") {
        send({ type: "res", id: req.id, ok: true, payload: { type: "hello-ok" } });
        return;
      }
      const response = reply(req, socket);
      if (response) send({ type: "res", id: req.id, ...response });
    });
    send({ type: "event", event: "connect.challenge", payload: { nonce: "n" } });
  });
  await new Promise((resolve) => wss.once("listening", resolve));
  const { port } = wss.address() as AddressInfo;
  const client = new OpenClawClient({
    url: `ws://127.0.0.1:${port}`,
    token: "test",
    autoReconnect: false,
    // Without a path openclaw-node reads and rewrites ~/.openclaw/device-identity.json.
    deviceIdentityPath: join(mkdtempSync(join(tmpdir(), "fake-gw-")), "device.json"),
  });
  await client.connect();

  return {
    client,
    async close() {
      client.disconnect();
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}
