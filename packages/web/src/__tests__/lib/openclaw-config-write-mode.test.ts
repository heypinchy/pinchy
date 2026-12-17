import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, statSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Real filesystem on purpose: `writeFileSync(path, data, { mode })` applies the
// mode only when it creates the file, and a mocked fs cannot show that.
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pinchy-config-write-mode-"));
  vi.resetModules();
  vi.stubEnv("OPENCLAW_CONFIG_PATH", join(dir, "openclaw.json"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("writeConfigAtomic", () => {
  // A crash between write and rename leaves openclaw.json.tmp behind. Written
  // over in place it keeps its old mode, and the rename then publishes the
  // gateway token world-readable.
  it("writes openclaw.json 0600 even over a leftover world-readable .tmp", async () => {
    const tmpPath = join(dir, "openclaw.json.tmp");
    writeFileSync(tmpPath, "stale");
    chmodSync(tmpPath, 0o666);
    const { writeConfigAtomic } = await import("@/lib/openclaw-config/write");

    writeConfigAtomic('{"gateway":{"mode":"local"}}\n');

    const configPath = join(dir, "openclaw.json");
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(configPath, "utf8")).toBe('{"gateway":{"mode":"local"}}\n');
  });
});
