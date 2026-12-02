import { afterEach, describe, expect, it, vi } from "vitest";

import { e2eDbUrl } from "../../../e2e/shared/e2e-db";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("e2eDbUrl", () => {
  it("points at port 5433 by default", () => {
    vi.stubEnv("E2E_DB_PORT", undefined);

    expect(e2eDbUrl()).toBe("postgresql://pinchy:pinchy_dev@localhost:5433/pinchy_test");
  });

  it("treats an empty E2E_DB_PORT as unset", () => {
    vi.stubEnv("E2E_DB_PORT", "");

    expect(e2eDbUrl()).toBe("postgresql://pinchy:pinchy_dev@localhost:5433/pinchy_test");
  });

  it("moves to E2E_DB_PORT, for the admin database too", () => {
    vi.stubEnv("E2E_DB_PORT", "6543");

    expect(e2eDbUrl()).toBe("postgresql://pinchy:pinchy_dev@localhost:6543/pinchy_test");
    expect(e2eDbUrl("postgres")).toBe("postgresql://pinchy:pinchy_dev@localhost:6543/postgres");
  });

  // Falling back to 5433 would drop a database on the very server the override
  // was meant to avoid.
  it.each(["abc", "0", "70000", "5433x", "54.33", "-1"])(
    "refuses E2E_DB_PORT=%s instead of falling back",
    (value) => {
      vi.stubEnv("E2E_DB_PORT", value);

      expect(() => e2eDbUrl()).toThrow(/E2E_DB_PORT/);
    }
  );
});

describe("standard Playwright config", () => {
  it("starts the web server against E2E_DB_PORT", async () => {
    vi.stubEnv("E2E_DB_PORT", "6543");
    vi.resetModules();

    const { default: config } = await import("../../../playwright.config");
    const { webServer } = config;

    if (!webServer || Array.isArray(webServer)) throw new Error("expected one webServer");
    expect(webServer.command).toContain(
      " DATABASE_URL=postgresql://pinchy:pinchy_dev@localhost:6543/pinchy_test "
    );
  });
});
