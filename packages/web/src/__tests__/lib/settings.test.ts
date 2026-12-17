import { describe, it, expect, vi, beforeEach } from "vitest";

const { fromMock } = vi.hoisted(() => ({
  fromMock: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/db", () => ({
  db: {
    query: {
      settings: {
        findFirst: vi.fn(),
      },
    },
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
      }),
    }),
    delete: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    }),
    select: vi.fn().mockReturnValue({
      from: fromMock,
    }),
  },
}));

vi.mock("@/lib/encryption", () => ({
  encrypt: vi.fn((v: string) => `encrypted:${v}`),
  decrypt: vi.fn((v: string) => v.replace("encrypted:", "")),
}));

import { db } from "@/db";
import { encrypt, decrypt } from "@/lib/encryption";
import {
  getSetting,
  setSetting,
  deleteSetting,
  getAllSettings,
  getSettingsByPrefix,
  getSettingsByKeys,
  getSettingIfDecryptable,
  encryptSettingAtRest,
} from "@/lib/settings";

describe("getSetting", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns null when setting does not exist", async () => {
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce(undefined);
    expect(await getSetting("missing_key")).toBeNull();
  });

  it("returns plain value when not encrypted", async () => {
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce({
      key: "default_provider",
      value: "anthropic",
      encrypted: false,
    });
    expect(await getSetting("default_provider")).toBe("anthropic");
    expect(decrypt).not.toHaveBeenCalled();
  });

  it("decrypts value when encrypted flag is true", async () => {
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce({
      key: "anthropic_api_key",
      value: "encrypted:sk-ant-secret",
      encrypted: true,
    });
    const result = await getSetting("anthropic_api_key");
    expect(decrypt).toHaveBeenCalledWith("encrypted:sk-ant-secret");
    expect(result).toBe("sk-ant-secret");
  });
});

describe("getSettingIfDecryptable", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns the decrypted value", async () => {
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce({
      key: "openclaw_gateway_token",
      value: "encrypted:tok",
      encrypted: true,
    });
    expect(await getSettingIfDecryptable("openclaw_gateway_token")).toEqual({ value: "tok" });
  });

  it("returns a null value when the row is missing", async () => {
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce(undefined);
    expect(await getSettingIfDecryptable("openclaw_gateway_token")).toEqual({ value: null });
  });

  it("reports a row it cannot decrypt instead of throwing", async () => {
    const error = new Error("Unsupported state or unable to authenticate data");
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce({
      key: "openclaw_gateway_token",
      value: "iv:tag:ct",
      encrypted: true,
    });
    vi.mocked(decrypt).mockImplementationOnce(() => {
      throw error;
    });
    expect(await getSettingIfDecryptable("openclaw_gateway_token")).toEqual({
      undecryptable: error,
    });
  });

  // A pool timeout or a dropped connection says nothing about the stored
  // value. Treating it as undecryptable would let a caller replace the value.
  it("lets a database error through", async () => {
    vi.mocked(db.query.settings.findFirst).mockRejectedValueOnce(new Error("ECONNRESET"));
    await expect(getSettingIfDecryptable("openclaw_gateway_token")).rejects.toThrow("ECONNRESET");
  });
});

describe("encryptSettingAtRest", () => {
  beforeEach(() => vi.clearAllMocks());

  function updateReturning(rows: unknown[]) {
    const returning = vi.fn().mockResolvedValue(rows);
    const where = vi.fn().mockReturnValue({ returning });
    const set = vi.fn().mockReturnValue({ where });
    vi.mocked(db).update = vi.fn().mockReturnValue({ set }) as never;
    return { set };
  }

  it("encrypts a plaintext row and reports it", async () => {
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce({
      key: "openclaw_gateway_token",
      value: "plain-token",
      encrypted: false,
    });
    const { set } = updateReturning([{ key: "openclaw_gateway_token" }]);

    expect(await encryptSettingAtRest("openclaw_gateway_token")).toBe(true);
    expect(set).toHaveBeenCalledWith({ value: "encrypted:plain-token", encrypted: true });
  });

  it("leaves a missing or already encrypted row alone", async () => {
    const { set } = updateReturning([]);
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce(undefined);
    expect(await encryptSettingAtRest("openclaw_gateway_token")).toBe(false);

    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce({
      key: "openclaw_gateway_token",
      value: "encrypted:tok",
      encrypted: true,
    });
    expect(await encryptSettingAtRest("openclaw_gateway_token")).toBe(false);
    expect(set).not.toHaveBeenCalled();
  });

  // The update is conditioned on the plaintext it read. A write that landed in
  // between makes it match no row, and the newer value stays.
  it("reports false when a concurrent write changed the row first", async () => {
    vi.mocked(db.query.settings.findFirst).mockResolvedValueOnce({
      key: "openclaw_gateway_token",
      value: "plain-token",
      encrypted: false,
    });
    updateReturning([]);

    expect(await encryptSettingAtRest("openclaw_gateway_token")).toBe(false);
  });
});

describe("setSetting", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Re-wire insert mock after clearAllMocks
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn().mockReturnValue({
        onConflictDoUpdate: vi.fn().mockResolvedValue(undefined),
      }),
    } as never);
  });

  it("stores plain value when encrypted=false", async () => {
    await setSetting("default_provider", "openai", false);
    expect(encrypt).not.toHaveBeenCalled();
    expect(db.insert).toHaveBeenCalled();
  });

  it("encrypts value when encrypted=true", async () => {
    await setSetting("anthropic_api_key", "sk-ant-secret", true);
    expect(encrypt).toHaveBeenCalledWith("sk-ant-secret");
    // verify the encrypted value is what gets stored
    const valuesMock = vi.mocked(db.insert("" as never).values);
    expect(valuesMock).toHaveBeenCalledWith(
      expect.objectContaining({ value: "encrypted:sk-ant-secret" })
    );
    expect(db.insert).toHaveBeenCalled();
  });

  it("defaults to unencrypted when encrypted param omitted", async () => {
    await setSetting("some_key", "some_value");
    expect(encrypt).not.toHaveBeenCalled();
  });
});

describe("deleteSetting", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    // Re-wire delete mock after clearAllMocks
    vi.mocked(db.delete).mockReturnValue({
      where: vi.fn().mockResolvedValue(undefined),
    } as never);
  });

  it("calls db.delete with the correct key", async () => {
    await deleteSetting("anthropic_api_key");
    const whereMock = vi.mocked(db.delete("" as never).where);
    expect(db.delete).toHaveBeenCalled();
    expect(whereMock).toHaveBeenCalled();
  });
});

describe("getAllSettings", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns all settings rows", async () => {
    const rows = [
      { key: "default_provider", value: "anthropic", encrypted: false },
      { key: "anthropic_api_key", value: "encrypted:...", encrypted: true },
    ];
    fromMock.mockResolvedValueOnce(rows);
    const result = await getAllSettings();
    expect(result).toEqual(rows);
  });
});

describe("getSettingsByPrefix", () => {
  beforeEach(() => vi.clearAllMocks());

  it("returns only the settings whose key starts with the prefix, decrypted, in one query (#261)", async () => {
    fromMock.mockResolvedValueOnce([
      { key: "telegram_bot_token:agent-1", value: "tok-1", encrypted: false },
      { key: "telegram_bot_token:agent-2", value: "encrypted:tok-2", encrypted: true },
      { key: "telegram_bot_username:agent-1", value: "botone", encrypted: false },
      { key: "default_provider", value: "anthropic", encrypted: false },
    ]);
    const map = await getSettingsByPrefix("telegram_bot_token:");
    // Single select — no N+1 findFirst calls.
    expect(db.select).toHaveBeenCalledTimes(1);
    expect(map.size).toBe(2);
    expect(map.get("telegram_bot_token:agent-1")).toBe("tok-1");
    // Encrypted row is decrypted.
    expect(map.get("telegram_bot_token:agent-2")).toBe("tok-2");
    expect(decrypt).toHaveBeenCalledWith("encrypted:tok-2");
    // Non-matching keys are excluded.
    expect(map.has("telegram_bot_username:agent-1")).toBe(false);
    expect(map.has("default_provider")).toBe(false);
  });

  it("returns an empty map when nothing matches", async () => {
    fromMock.mockResolvedValueOnce([
      { key: "default_provider", value: "anthropic", encrypted: false },
    ]);
    const map = await getSettingsByPrefix("telegram_bot_token:");
    expect(map.size).toBe(0);
  });
});

describe("getSettingsByKeys", () => {
  beforeEach(() => vi.clearAllMocks());

  it("asks the database for the named keys only and decrypts what comes back", async () => {
    const whereMock = vi.fn().mockResolvedValue([
      { key: "policy.member_personal_agents", value: "false", encrypted: false },
      { key: "policy.member_automations", value: "encrypted:true", encrypted: true },
    ]);
    fromMock.mockReturnValueOnce({ where: whereMock });

    const map = await getSettingsByKeys([
      "policy.member_personal_agents",
      "policy.member_automations",
    ]);

    expect(whereMock).toHaveBeenCalledTimes(1);
    expect(map.get("policy.member_personal_agents")).toBe("false");
    expect(map.get("policy.member_automations")).toBe("true");
  });

  it("does not query at all for an empty key list", async () => {
    const map = await getSettingsByKeys([]);
    expect(db.select).not.toHaveBeenCalled();
    expect(map.size).toBe(0);
  });
});
