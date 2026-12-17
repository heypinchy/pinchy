import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/settings", () => ({
  getSettingIfDecryptable: vi.fn(),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/gateway-token-reader", () => ({
  readGatewayTokenUncached: vi.fn().mockReturnValue(""),
}));

describe("getOrCreateGatewayToken", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("returns an existing token from settings without generating a new one", async () => {
    const { getSettingIfDecryptable, setSetting } = await import("@/lib/settings");
    vi.mocked(getSettingIfDecryptable).mockResolvedValue({
      value: "existing-token-abc123deadbeef000000000000000000000000000000000000",
    });

    const { getOrCreateGatewayToken } = await import("@/lib/gateway-token-source");
    const token = await getOrCreateGatewayToken();

    expect(token).toBe("existing-token-abc123deadbeef000000000000000000000000000000000000");
    expect(setSetting).not.toHaveBeenCalled();
  });

  it("generates a 48-hex-char random token when none exists in settings", async () => {
    const { getSettingIfDecryptable, setSetting } = await import("@/lib/settings");
    vi.mocked(getSettingIfDecryptable).mockResolvedValue({ value: null });

    const { getOrCreateGatewayToken } = await import("@/lib/gateway-token-source");
    const token = await getOrCreateGatewayToken();

    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(setSetting).toHaveBeenCalledWith("openclaw_gateway_token", token, true);
  });

  it("persists the generated token under the openclaw_gateway_token settings key", async () => {
    const { getSettingIfDecryptable, setSetting } = await import("@/lib/settings");
    vi.mocked(getSettingIfDecryptable).mockResolvedValue({ value: null });

    const { getOrCreateGatewayToken } = await import("@/lib/gateway-token-source");
    const token = await getOrCreateGatewayToken();

    expect(setSetting).toHaveBeenCalledTimes(1);
    expect(setSetting).toHaveBeenCalledWith("openclaw_gateway_token", token, true);
  });

  it("adopts token from existing config when DB is empty (OpenClaw-generated token scenario)", async () => {
    const { getSettingIfDecryptable, setSetting } = await import("@/lib/settings");
    vi.mocked(getSettingIfDecryptable).mockResolvedValue({ value: null });

    const { readGatewayTokenUncached } = await import("@/lib/gateway-token-reader");
    vi.mocked(readGatewayTokenUncached).mockReturnValue("openclaw-generated-abc123def456ghi789jkl");

    const { getOrCreateGatewayToken } = await import("@/lib/gateway-token-source");
    const token = await getOrCreateGatewayToken();

    expect(token).toBe("openclaw-generated-abc123def456ghi789jkl");
    expect(setSetting).toHaveBeenCalledWith(
      "openclaw_gateway_token",
      "openclaw-generated-abc123def456ghi789jkl",
      true
    );
  });

  it("generates a new token when both DB and config file have no token", async () => {
    const { getSettingIfDecryptable, setSetting } = await import("@/lib/settings");
    vi.mocked(getSettingIfDecryptable).mockResolvedValue({ value: null });

    const { readGatewayTokenUncached } = await import("@/lib/gateway-token-reader");
    vi.mocked(readGatewayTokenUncached).mockReturnValue("");

    const { getOrCreateGatewayToken } = await import("@/lib/gateway-token-source");
    const token = await getOrCreateGatewayToken();

    expect(token).toMatch(/^[0-9a-f]{48}$/);
    expect(setSetting).toHaveBeenCalledWith("openclaw_gateway_token", token, true);
  });

  it("adopts the config token when the stored one can no longer be decrypted", async () => {
    // A lost or replaced encryption key makes the stored token unreadable.
    // openclaw.json still carries the token OpenClaw trusts, so adopting it
    // keeps Pinchy connected instead of failing every boot.
    const { getSettingIfDecryptable, setSetting } = await import("@/lib/settings");
    vi.mocked(getSettingIfDecryptable).mockResolvedValue({
      undecryptable: new Error("Unsupported state or unable to authenticate data"),
    });

    const { readGatewayTokenUncached } = await import("@/lib/gateway-token-reader");
    vi.mocked(readGatewayTokenUncached).mockReturnValue("token-openclaw-still-trusts");

    const { getOrCreateGatewayToken } = await import("@/lib/gateway-token-source");
    const token = await getOrCreateGatewayToken();

    expect(token).toBe("token-openclaw-still-trusts");
    expect(setSetting).toHaveBeenCalledWith(
      "openclaw_gateway_token",
      "token-openclaw-still-trusts",
      true
    );
  });

  // Before encryption a transient database error failed the boot loudly and
  // the next boot recovered. It must not be read as "cannot be decrypted",
  // which would replace the token OpenClaw trusts with a random one.
  it("lets a database error through without writing a token", async () => {
    const { getSettingIfDecryptable, setSetting } = await import("@/lib/settings");
    vi.mocked(getSettingIfDecryptable).mockRejectedValue(
      new Error("timeout exceeded when trying to connect")
    );

    const { getOrCreateGatewayToken } = await import("@/lib/gateway-token-source");

    await expect(getOrCreateGatewayToken()).rejects.toThrow("timeout exceeded");
    expect(setSetting).not.toHaveBeenCalled();
  });
});
