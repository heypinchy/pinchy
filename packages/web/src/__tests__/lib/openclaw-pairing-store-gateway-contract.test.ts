// @vitest-environment node
//
// callPairingStore against the real openclaw-node client and a gateway on a
// local socket (see helpers/fake-gateway.ts for why the client is not mocked).
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

const { holder } = vi.hoisted(() => ({ holder: { client: undefined as unknown } }));
vi.mock("@/server/openclaw-client", () => ({ getOpenClawClient: () => holder.client }));

import {
  callPairingStore,
  OpenClawPairingStoreNotLoadedError,
  PAIRING_SET_ALLOW_FROM_METHOD,
} from "@/lib/openclaw-pairing-store";
import { startFakeGateway } from "@/__tests__/helpers/fake-gateway";

let gateway: Awaited<ReturnType<typeof startFakeGateway>>;
let refusal = { code: "", message: "" };

beforeAll(async () => {
  gateway = await startFakeGateway(() => ({ ok: false, error: refusal }));
  holder.client = gateway.client;
});

afterAll(() => gateway.close());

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
