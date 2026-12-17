import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  existsSyncMock,
  readFileSyncMock,
  mockedGetSettingIfDecryptable,
  mockedSetSetting,
  mockedEncryptSettingAtRest,
} = vi.hoisted(() => ({
  existsSyncMock: vi.fn(),
  readFileSyncMock: vi.fn(),
  mockedGetSettingIfDecryptable: vi.fn(),
  mockedSetSetting: vi.fn().mockResolvedValue(undefined),
  mockedEncryptSettingAtRest: vi.fn().mockResolvedValue(false),
}));

vi.mock("fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs")>();
  return {
    ...actual,
    default: { ...actual, existsSync: existsSyncMock, readFileSync: readFileSyncMock },
    existsSync: existsSyncMock,
    readFileSync: readFileSyncMock,
  };
});

vi.mock("@/lib/settings", () => ({
  getSettingIfDecryptable: mockedGetSettingIfDecryptable,
  setSetting: mockedSetSetting,
  encryptSettingAtRest: mockedEncryptSettingAtRest,
}));

import { migrateGatewayTokenToDb } from "@/lib/migrate-gateway-token";

describe("migrateGatewayTokenToDb", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("copies gateway token from existing openclaw.json into settings when DB has none", async () => {
    mockedGetSettingIfDecryptable.mockResolvedValue({ value: null });
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockReturnValue(
      JSON.stringify({ gateway: { auth: { token: "abc123-gateway-token" } } })
    );

    await migrateGatewayTokenToDb();

    expect(mockedSetSetting).toHaveBeenCalledWith(
      "openclaw_gateway_token",
      "abc123-gateway-token",
      true
    );
  });

  it("is a no-op when openclaw_gateway_token is already in DB (DB wins)", async () => {
    mockedGetSettingIfDecryptable.mockResolvedValue({ value: "existing-db-token" });
    existsSyncMock.mockReturnValue(true);

    await migrateGatewayTokenToDb();

    expect(mockedSetSetting).not.toHaveBeenCalled();
  });

  it("is a no-op when openclaw.json does not exist on disk", async () => {
    mockedGetSettingIfDecryptable.mockResolvedValue({ value: null });
    existsSyncMock.mockReturnValue(false);

    await migrateGatewayTokenToDb();

    expect(mockedSetSetting).not.toHaveBeenCalled();
  });

  it("is a no-op when openclaw.json has no gateway.auth.token", async () => {
    mockedGetSettingIfDecryptable.mockResolvedValue({ value: null });
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockReturnValue(JSON.stringify({ gateway: { mode: "local" } }));

    await migrateGatewayTokenToDb();

    expect(mockedSetSetting).not.toHaveBeenCalled();
  });

  it("encrypts a token an earlier version stored in plaintext", async () => {
    mockedGetSettingIfDecryptable.mockResolvedValue({ value: "existing-db-token" });

    await migrateGatewayTokenToDb();

    expect(mockedEncryptSettingAtRest).toHaveBeenCalledWith("openclaw_gateway_token");
  });

  // A lost or replaced encryption key. getOrCreateGatewayToken replaces the
  // row; the migration has nothing to do and must not fail the boot step.
  it("returns quietly when the stored token cannot be decrypted", async () => {
    mockedGetSettingIfDecryptable.mockResolvedValue({
      undecryptable: new Error("Unsupported state or unable to authenticate data"),
    });
    existsSyncMock.mockReturnValue(true);
    readFileSyncMock.mockReturnValue(
      JSON.stringify({ gateway: { auth: { token: "abc123-gateway-token" } } })
    );

    await expect(migrateGatewayTokenToDb()).resolves.toBeUndefined();
    expect(mockedSetSetting).not.toHaveBeenCalled();
  });
});
