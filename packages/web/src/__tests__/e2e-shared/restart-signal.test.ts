import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESTART_LINE, restartCount } from "../../../e2e/shared/restart-markers";

const dist = join(__dirname, "../../../node_modules/openclaw/dist");

// The signal the installed OpenClaw registers for restarting its gateway loop.
function installedRestartSignal(): string | undefined {
  for (const file of readdirSync(dist).filter((name) => /^run-.*\.mjs$/.test(name))) {
    const match = readFileSync(join(dist, file), "utf8").match(/process\.on\(`(SIGUSR\d)`/);
    if (match) return match[1];
  }
}

describe("RESTART_LINE", () => {
  it("matches the line the installed OpenClaw prints for a restart", () => {
    const signal = installedRestartSignal();
    expect(signal).toBeDefined();
    expect(`[gateway] received ${signal}; restarting`).toMatch(RESTART_LINE);
  });

  it("counts each restart once, not the signals ignored while one is running", () => {
    const logs = [
      "[gateway] received SIGUSR2; restarting",
      "[gateway] received SIGUSR2 during shutdown; ignoring",
      "[gateway] received SIGUSR2; restarting",
    ].join("\n");
    expect(restartCount(logs)).toBe(2);
  });
});
