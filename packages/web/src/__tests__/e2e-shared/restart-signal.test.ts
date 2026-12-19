import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESTART_ACTIVITY, RESTART_LINE, restartCount } from "../../../e2e/shared/restart-markers";

const dist = join(__dirname, "../../../node_modules/openclaw/dist");

// The restart line as the installed OpenClaw words it: the signal it registers
// for restarting its gateway loop, in the message it logs on receiving one.
function installedRestartLine(): string | undefined {
  for (const file of readdirSync(dist).filter((name) => /^run-.*\.mjs$/.test(name))) {
    const source = readFileSync(join(dist, file), "utf8");
    const signal = source.match(/process\.on\(`(SIGUSR\d)`/)?.[1];
    const wording = source.match(/`received \$\{\w+\}(; )\$\{\w+\?`(\w+)`/);
    if (signal && wording) return `[gateway] received ${signal}${wording[1]}${wording[2]}`;
  }
}

describe("RESTART_LINE", () => {
  it("matches the line the installed OpenClaw prints for a restart", () => {
    const line = installedRestartLine();
    expect(line).toBeDefined();
    expect(line).toMatch(RESTART_LINE);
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

describe("RESTART_ACTIVITY", () => {
  // The quiet waits restart their window on any of these.
  it.each([
    "2026-12-14T10:40:56.040+00:00 [gateway] received SIGUSR2; restarting",
    "2026-12-14T10:40:56.040+00:00 [gateway] received SIGTERM; shutting down",
    "2026-12-14T10:40:56.040+00:00 [reload] config change requires gateway restart (env)",
    "2026-12-14T10:40:56.040+00:00 [gateway] ready",
  ])("matches %s", (line) => {
    expect(RESTART_ACTIVITY).toBeInstanceOf(RegExp);
    expect(line).toMatch(RESTART_ACTIVITY);
  });

  it("does not match an unrelated gateway line", () => {
    expect("[gateway] agent model: ollama/fake").not.toMatch(RESTART_ACTIVITY);
  });
});
