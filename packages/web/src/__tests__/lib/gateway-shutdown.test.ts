import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// start-openclaw.sh is PID 1 in the OpenClaw container, and the kernel drops a
// SIGTERM that PID 1 has no handler for. So `docker compose stop` ran into its
// timeout and SIGKILLed the gateway, which left the gateway lock behind. Since
// OpenClaw 2026.12 a new container cannot tell that the owner is gone and waits
// for the lock's heartbeat to expire, reporting unhealthy meanwhile.
// config/gateway-shutdown.sh forwards the signal.

const REPO_ROOT = resolve(__dirname, "../../../../..");
const SCRIPT = resolve(REPO_ROOT, "config/gateway-shutdown.sh");

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "pinchy-gateway-shutdown-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("gateway-shutdown.sh", () => {
  it("passes SIGTERM on to the gateway and exits once it has stopped", async () => {
    const gateway = join(root, "fake-gateway");
    const ready = join(root, "ready");
    const stopped = join(root, "stopped");
    // Takes a moment to shut down, like the real one: the script has to wait.
    writeFileSync(
      gateway,
      `#!/bin/bash\ntrap "sleep 0.5; touch '${stopped}'; exit 0" TERM\ntouch '${ready}'\nwhile true; do sleep 0.1; done\n`
    );
    chmodSync(gateway, 0o755);

    const script = spawn(
      "bash",
      [
        "-c",
        `source '${SCRIPT}'; forward_shutdown_to_gateway; '${gateway}' & interruptible_sleep 30`,
      ],
      // The pattern is the fixture's own path, so the test can never signal a
      // real gateway running on the machine.
      { env: { ...process.env, GATEWAY_PROCESS_PATTERN: gateway }, stdio: "ignore" }
    );
    const exited = new Promise<number | null>((done) => script.on("exit", done));
    try {
      await expect.poll(() => existsSync(ready), { timeout: 5000 }).toBe(true);

      script.kill("SIGTERM");

      expect(await exited).toBe(0);
      expect(existsSync(stopped)).toBe(true);
    } finally {
      script.kill("SIGKILL");
    }
  }, 15_000);
});

describe("gateway-shutdown.sh — wiring", () => {
  const startScript = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");

  it("is installed before the first gateway start", () => {
    expect(startScript).toContain("source /gateway-shutdown.sh");
    const install = startScript.search(/^forward_shutdown_to_gateway$/m);
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(startScript.search(/^\s*openclaw gateway\b/m));
  });

  // bash runs a trap only after the foreground command returns, so a plain
  // `sleep 30` in the watchdog loop would outlast Docker's 10 s stop timeout.
  it("keeps the watchdog loop interruptible", () => {
    const loop = startScript.slice(startScript.lastIndexOf("while true; do"));
    expect(loop).toContain("interruptible_sleep 30");
    expect(loop).not.toMatch(/^\s*sleep\b/m);
  });

  it("is copied into the OpenClaw image", () => {
    const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile.openclaw"), "utf8");
    expect(dockerfile).toContain("COPY config/gateway-shutdown.sh /gateway-shutdown.sh");
  });
});
