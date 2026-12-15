import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";

async function devCacheSetting(): Promise<boolean | undefined> {
  vi.resetModules();
  const { default: config } = await import("../../../next.config");
  return config.experimental?.turbopackFileSystemCacheForDev;
}

describe("Turbopack's dev filesystem cache", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is off for a server started with PINCHY_DEV_FILESYSTEM_CACHE=off", async () => {
    vi.stubEnv("PINCHY_DEV_FILESYSTEM_CACHE", "off");
    expect(await devCacheSetting()).toBe(false);
  });

  it("is on for everyone else, so restarting a dev stack stays fast", async () => {
    vi.stubEnv("PINCHY_DEV_FILESYSTEM_CACHE", undefined);
    expect(await devCacheSetting()).toBe(true);
  });

  it("is off in the host-run E2E suite, whose dev server the write stalls", () => {
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../../playwright.config.ts"),
      "utf8"
    );
    expect(source).toMatch(/^\s*PINCHY_DEV_FILESYSTEM_CACHE: "off",$/m);
  });
});
