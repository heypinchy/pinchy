// @vitest-environment node
//
// resolvePluginApproval against the real openclaw-node client (see
// helpers/fake-gateway.ts for why the client is not mocked). The outcome
// decides what the user is told and what the audit row records, so "OpenClaw
// said no" and "we could not ask" must stay apart.
import { describe, it, expect, afterEach } from "vitest";

import { resolvePluginApproval } from "@/server/resolve-plugin-approval";
import { startFakeGateway, type GatewayReply } from "@/__tests__/helpers/fake-gateway";

let gateway: Awaited<ReturnType<typeof startFakeGateway>> | undefined;

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

async function resolveAgainst(reply: GatewayReply) {
  gateway = await startFakeGateway(reply);
  const { client } = gateway;
  return resolvePluginApproval(
    { approvalId: "plugin:abc", decision: "approve" },
    { getClient: () => client }
  );
}

describe("resolvePluginApproval against openclaw-node", () => {
  it("reports a delivered decision", async () => {
    await expect(resolveAgainst(() => ({ ok: true }))).resolves.toEqual({ delivered: true });
  });

  it("reports OpenClaw's refusal as refused", async () => {
    const outcome = await resolveAgainst(() => ({
      ok: false,
      error: { code: "INVALID_REQUEST", message: "unknown or expired approval id" },
    }));

    expect(outcome).toEqual({
      delivered: false,
      reason: "refused",
      detail: "unknown or expired approval id",
    });
  });

  it("reports a connection that drops mid-request as unreachable", async () => {
    const outcome = await resolveAgainst((_req, socket) => {
      socket.close();
      return undefined;
    });

    expect(outcome).toMatchObject({ delivered: false, reason: "unreachable" });
  });

  it("reports a client that is not connected as unreachable", async () => {
    gateway = await startFakeGateway(() => ({ ok: true }));
    const { client } = gateway;
    client.disconnect();

    const outcome = await resolvePluginApproval(
      { approvalId: "plugin:abc", decision: "approve" },
      { getClient: () => client }
    );

    expect(outcome).toMatchObject({ delivered: false, reason: "unreachable" });
  });
});
