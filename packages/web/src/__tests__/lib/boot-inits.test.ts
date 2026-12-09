import { describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  migrateSessionKeys: vi.fn(),
  loadDomainCache: vi.fn().mockResolvedValue(undefined),
  migrateToSecretRef: vi.fn(),
  migrateGatewayTokenToDb: vi.fn().mockResolvedValue(undefined),
  sanitizeOpenClawConfig: vi.fn().mockReturnValue(false),
  isSetupComplete: vi.fn().mockResolvedValue(true),
  migrateExistingSmithers: vi.fn().mockResolvedValue(undefined),
  migrateSmithersSoul: vi.fn().mockResolvedValue(undefined),
  regenerateOpenClawConfig: vi.fn().mockResolvedValue(undefined),
  markOpenClawConfigReady: vi.fn(),
  checkSecretsVolumeWritable: vi.fn().mockReturnValue({ ok: true }),
  recordConfigRegenSuccess: vi.fn(),
  recordConfigRegenFailure: vi.fn(),
  reportUnknownOriginUsers: vi.fn().mockResolvedValue(0),
  stripUngrantablePaths: vi.fn().mockResolvedValue(0),
  emptyLegacyInstructions: vi.fn().mockResolvedValue(0),
}));

vi.mock("@/lib/session-migration", () => ({ migrateSessionKeys: mocks.migrateSessionKeys }));
vi.mock("@/lib/domain", () => ({ loadDomainCache: mocks.loadDomainCache }));
vi.mock("@/lib/openclaw-migration", () => ({ migrateToSecretRef: mocks.migrateToSecretRef }));
vi.mock("@/lib/migrate-gateway-token", () => ({
  migrateGatewayTokenToDb: mocks.migrateGatewayTokenToDb,
}));
vi.mock("@/lib/openclaw-config", () => ({
  sanitizeOpenClawConfig: mocks.sanitizeOpenClawConfig,
  regenerateOpenClawConfig: mocks.regenerateOpenClawConfig,
}));
vi.mock("@/lib/setup", () => ({ isSetupComplete: mocks.isSetupComplete }));
vi.mock("@/lib/migrate-onboarding", () => ({
  migrateExistingSmithers: mocks.migrateExistingSmithers,
}));
vi.mock("@/lib/migrate-smithers-soul", () => ({
  migrateSmithersSoul: mocks.migrateSmithersSoul,
}));
vi.mock("@/lib/openclaw-config-ready", () => ({
  markOpenClawConfigReady: mocks.markOpenClawConfigReady,
}));
vi.mock("@/lib/openclaw-secrets", () => ({
  checkSecretsVolumeWritable: mocks.checkSecretsVolumeWritable,
}));
vi.mock("@/lib/openclaw-config-health", () => ({
  recordConfigRegenSuccess: mocks.recordConfigRegenSuccess,
  recordConfigRegenFailure: mocks.recordConfigRegenFailure,
}));

vi.mock("@/lib/user-provenance", () => ({
  reportUnknownOriginUsers: mocks.reportUnknownOriginUsers,
}));

vi.mock("@/lib/empty-legacy-instructions", () => ({
  emptyLegacyInstructions: mocks.emptyLegacyInstructions,
}));

vi.mock("@/lib/strip-ungrantable-paths", () => ({
  stripUngrantablePaths: mocks.stripUngrantablePaths,
}));

describe("bootInits", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadDomainCache.mockResolvedValue(undefined);
    mocks.migrateGatewayTokenToDb.mockResolvedValue(undefined);
    mocks.sanitizeOpenClawConfig.mockReturnValue(false);
    mocks.isSetupComplete.mockResolvedValue(true);
    mocks.migrateExistingSmithers.mockResolvedValue(undefined);
    mocks.migrateSmithersSoul.mockResolvedValue(undefined);
    mocks.regenerateOpenClawConfig.mockResolvedValue(undefined);
    mocks.checkSecretsVolumeWritable.mockReturnValue({ ok: true });
    mocks.reportUnknownOriginUsers.mockResolvedValue(0);
    mocks.stripUngrantablePaths.mockResolvedValue(0);
    mocks.emptyLegacyInstructions.mockResolvedValue(0);
  });

  // #1272: rows written before the v0.9.0 lockdown can grant folders outside
  // /data. The cleanup must run before the boot regenerate, so the config
  // OpenClaw starts with is built from rows that no longer carry them.
  it("removes pre-lockdown grants outside /data before regenerating the config", async () => {
    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.stripUngrantablePaths).toHaveBeenCalledOnce();
    expect(mocks.stripUngrantablePaths.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.regenerateOpenClawConfig.mock.invocationCallOrder[0]
    );
  });

  it("still regenerates the config when the grant cleanup throws", async () => {
    mocks.stripUngrantablePaths.mockRejectedValue(new Error("db hiccup"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { bootInits } = await import("@/lib/boot-inits");
    const result = await bootInits();

    expect(result).toBe(true);
    expect(mocks.regenerateOpenClawConfig).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith(
      "[pinchy] Failed to remove file-access grants outside /data:",
      "db hiccup"
    );
    errorSpy.mockRestore();
  });

  it("reports accounts of unknown origin on every boot once setup is complete", async () => {
    // Accounts self-registered through the formerly open sign-up endpoint
    // survive the upgrade that closed it. The boot is where an upgrade first
    // runs, so that is where they get reported (once each — the function is
    // idempotent, see user-provenance.integration.test.ts).
    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.reportUnknownOriginUsers).toHaveBeenCalledOnce();
  });

  it("does not look for unknown-origin accounts before setup", async () => {
    // Without a setup admin every account would read as unknown.
    mocks.isSetupComplete.mockResolvedValue(false);

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.reportUnknownOriginUsers).not.toHaveBeenCalled();
  });

  it("still regenerates the config when the unknown-origin report throws", async () => {
    mocks.reportUnknownOriginUsers.mockRejectedValue(new Error("db hiccup"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { bootInits } = await import("@/lib/boot-inits");
    const result = await bootInits();
    // The report runs in the background; let its rejection land.
    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith(
        "[pinchy] Failed to check account provenance:",
        "db hiccup"
      )
    );

    expect(result).toBe(true);
    expect(mocks.regenerateOpenClawConfig).toHaveBeenCalledOnce();
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it("runs the unknown-origin report only after readiness is signalled", async () => {
    // The report scans every account and writes an audit row per flagged one.
    // On an instance a bot filled with sign-ups that is minutes of work, and
    // OpenClaw's container waits on markOpenClawConfigReady() to start.
    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.reportUnknownOriginUsers).toHaveBeenCalledOnce();
    expect(mocks.markOpenClawConfigReady.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.reportUnknownOriginUsers.mock.invocationCallOrder[0]
    );
    expect(mocks.regenerateOpenClawConfig.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.reportUnknownOriginUsers.mock.invocationCallOrder[0]
    );
  });

  it("does not wait for the unknown-origin report to finish", async () => {
    mocks.reportUnknownOriginUsers.mockReturnValue(new Promise<number>(() => {}));

    const { bootInits } = await import("@/lib/boot-inits");
    const outcome = await Promise.race([
      bootInits(),
      new Promise((resolve) => setTimeout(() => resolve("blocked"), 1000)),
    ]);

    expect(outcome).toBe(true);
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();
  });

  it("still reports unknown-origin accounts when the config regeneration fails", async () => {
    // Setup is complete either way; a broken config is no reason to stay
    // quiet about accounts nobody invited.
    mocks.regenerateOpenClawConfig.mockRejectedValue(new Error("EACCES"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.reportUnknownOriginUsers).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it("runs all boot inits when setup is complete", async () => {
    const { bootInits } = await import("@/lib/boot-inits");
    const result = await bootInits();

    expect(result).toBe(true);
    expect(mocks.migrateSessionKeys).toHaveBeenCalledOnce();
    expect(mocks.loadDomainCache).toHaveBeenCalledOnce();
    expect(mocks.migrateToSecretRef).toHaveBeenCalledOnce();
    expect(mocks.migrateGatewayTokenToDb).toHaveBeenCalledOnce();
    expect(mocks.sanitizeOpenClawConfig).toHaveBeenCalledOnce();
    expect(mocks.migrateExistingSmithers).toHaveBeenCalledOnce();
    expect(mocks.migrateSmithersSoul).toHaveBeenCalledOnce();
    expect(mocks.regenerateOpenClawConfig).toHaveBeenCalledOnce();
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();
  });

  it("calls migrateExistingSmithers before regenerateOpenClawConfig", async () => {
    const callOrder: string[] = [];
    mocks.migrateExistingSmithers.mockImplementation(async () => {
      callOrder.push("migrateExistingSmithers");
    });
    mocks.migrateSmithersSoul.mockImplementation(async () => {
      callOrder.push("migrateSmithersSoul");
    });
    mocks.regenerateOpenClawConfig.mockImplementation(async () => {
      callOrder.push("regenerateOpenClawConfig");
    });

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(callOrder).toEqual([
      "migrateExistingSmithers",
      "migrateSmithersSoul",
      "regenerateOpenClawConfig",
    ]);
  });

  it("still regenerates the config when the soul migration throws", async () => {
    // SOUL.md drift is cosmetic next to a stale openclaw.json. The soul
    // migration gets its own try/catch precisely so a broken workspace volume
    // cannot cost the instance its config regeneration — and with it a working
    // OpenClaw. Without the nested catch, `result` here would be false.
    mocks.migrateSmithersSoul.mockRejectedValue(new Error("workspace volume gone"));

    const { bootInits } = await import("@/lib/boot-inits");
    const result = await bootInits();

    expect(result).toBe(true);
    expect(mocks.regenerateOpenClawConfig).toHaveBeenCalledOnce();
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();
  });

  it("empties old instruction placeholders, and a failure there still regenerates", async () => {
    mocks.emptyLegacyInstructions.mockRejectedValue(new Error("workspace volume gone"));

    const { bootInits } = await import("@/lib/boot-inits");
    const result = await bootInits();

    expect(mocks.emptyLegacyInstructions).toHaveBeenCalledOnce();
    expect(result).toBe(true);
    expect(mocks.regenerateOpenClawConfig).toHaveBeenCalledOnce();
  });

  it("calls regenerateOpenClawConfig exactly once", async () => {
    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.regenerateOpenClawConfig).toHaveBeenCalledTimes(1);
  });

  it("returns false and skips regenerate when setup is incomplete, but still marks ready", async () => {
    // markOpenClawConfigReady() must be called unconditionally so that the
    // Docker Compose healthcheck can pass and OpenClaw can start even on a
    // fresh install that hasn't run setup yet.
    mocks.isSetupComplete.mockResolvedValue(false);

    const { bootInits } = await import("@/lib/boot-inits");
    const result = await bootInits();

    expect(result).toBe(false);
    expect(mocks.migrateExistingSmithers).not.toHaveBeenCalled();
    expect(mocks.migrateSmithersSoul).not.toHaveBeenCalled();
    expect(mocks.regenerateOpenClawConfig).not.toHaveBeenCalled();
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();
  });

  it("still calls markOpenClawConfigReady when regenerateOpenClawConfig throws", async () => {
    mocks.regenerateOpenClawConfig.mockRejectedValue(new Error("EACCES: permission denied"));

    const { bootInits } = await import("@/lib/boot-inits");
    const result = await bootInits();

    expect(result).toBe(false);
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();
  });

  // #879: readiness is marked even when the boot regenerate throws (OpenClaw
  // must be able to start), so the failure must be recorded separately for
  // /api/health — otherwise the instance reports healthy while its config
  // generation is broken.
  it("records a config-regeneration failure when regenerate throws, without blocking readiness", async () => {
    mocks.regenerateOpenClawConfig.mockRejectedValue(new Error("EACCES: permission denied"));

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.recordConfigRegenFailure).toHaveBeenCalledWith(
      expect.stringContaining("EACCES: permission denied")
    );
    expect(mocks.recordConfigRegenSuccess).not.toHaveBeenCalled();
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();
  });

  it("records a config-regeneration success when the boot regenerate completes", async () => {
    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.recordConfigRegenSuccess).toHaveBeenCalledOnce();
    expect(mocks.recordConfigRegenFailure).not.toHaveBeenCalled();
  });

  it("records a config-regeneration failure when the secrets-volume preflight fails", async () => {
    // Even with setup incomplete (regenerate skipped), a broken volume must
    // surface in health — the preflight records it directly.
    mocks.isSetupComplete.mockResolvedValue(false);
    mocks.checkSecretsVolumeWritable.mockReturnValue({
      ok: false,
      message: "docker-compose.yml is missing the openclaw-secrets volume",
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.recordConfigRegenFailure).toHaveBeenCalledWith(
      expect.stringContaining("openclaw-secrets volume")
    );
    expect(mocks.regenerateOpenClawConfig).not.toHaveBeenCalled();
    expect(mocks.recordConfigRegenSuccess).not.toHaveBeenCalled();

    errorSpy.mockRestore();
  });

  it("logs the actionable secrets-volume message loudly when the volume is not writable", async () => {
    // #878: an image-only upgrade drops the openclaw-secrets mount. The preflight
    // must surface the actionable cause, not let the bare EACCES hide inside the
    // generic "Failed to regenerate" catch.
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.checkSecretsVolumeWritable.mockReturnValue({
      ok: false,
      message: "your docker-compose.yml is missing the openclaw-secrets volume",
    });

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    const logged = errorSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).toMatch(/OpenClaw secrets volume is not writable/);
    expect(logged).toMatch(/docker-compose\.yml is missing the openclaw-secrets volume/);
    // Preflight is a loud warning, not a boot-blocker: the instance still comes
    // up so the operator can fix the compose file and OpenClaw can start.
    expect(mocks.markOpenClawConfigReady).toHaveBeenCalledOnce();

    errorSpy.mockRestore();
  });

  it("does not log the secrets-volume error when the volume is writable", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    const logged = errorSpy.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(logged).not.toMatch(/OpenClaw secrets volume is not writable/);

    errorSpy.mockRestore();
  });

  it("still runs non-critical migrations when setup is incomplete", async () => {
    mocks.isSetupComplete.mockResolvedValue(false);

    const { bootInits } = await import("@/lib/boot-inits");
    await bootInits();

    expect(mocks.migrateSessionKeys).toHaveBeenCalledOnce();
    expect(mocks.loadDomainCache).toHaveBeenCalledOnce();
    expect(mocks.migrateGatewayTokenToDb).toHaveBeenCalledOnce();
    expect(mocks.sanitizeOpenClawConfig).toHaveBeenCalledOnce();
  });
});
