import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeAgentSettings } from "@/lib/openclaw-config/agent-settings";

describe("writeAgentSettings", () => {
  let stateDir: string;
  let settingsPath: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "pinchy-agent-settings-"));
    settingsPath = join(stateDir, "agents", "agent-1", "agent", "settings.json");
  });

  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  const read = () => JSON.parse(readFileSync(settingsPath, "utf-8"));

  function seed(content: string) {
    mkdirSync(dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, content);
  }

  // OpenClaw 2026.12 retries a rate-limited model call up to 15 times with up
  // to 60 s between attempts, so the user saw the error after about 9 minutes.
  it("bounds OpenClaw's model-call retries in the agent's own settings.json", () => {
    writeAgentSettings("agent-1", stateDir);

    expect(read()).toEqual({ retry: { provider: { maxRetries: 3 } } });
  });

  it("keeps every other setting already in the file", () => {
    seed(
      JSON.stringify({
        theme: "dark",
        retry: { enabled: true, provider: { timeoutMs: 1000, maxRetries: 15 } },
      })
    );

    writeAgentSettings("agent-1", stateDir);

    expect(read()).toEqual({
      theme: "dark",
      retry: { enabled: true, provider: { timeoutMs: 1000, maxRetries: 3 } },
    });
  });

  it.each([["{ not json"], ["[1, 2]"]])("replaces a file OpenClaw would ignore (%s)", (content) => {
    seed(content);

    writeAgentSettings("agent-1", stateDir);

    expect(read()).toEqual({ retry: { provider: { maxRetries: 3 } } });
  });

  it("does not rewrite a file that already says so", () => {
    writeAgentSettings("agent-1", stateDir);
    const before = statSync(settingsPath).ino;

    writeAgentSettings("agent-1", stateDir);

    expect(statSync(settingsPath).ino).toBe(before);
  });
});
