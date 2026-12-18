import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:net";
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

  // A function called in `$(...)` or a pipeline runs in a forked subshell that
  // keeps this shell's command line until it execs, and pgrep -f matches it. On
  // Linux that made the shell see itself as a running gateway forever. macOS
  // pgrep does not match the fork, so only a Linux run can fail this test.
  it("does not count the shell or its subshells as a gateway when its command line carries the pattern", async () => {
    const pattern = join(root, "no-such-gateway");
    const script = spawn(
      "bash",
      [
        "-c",
        `source '${SCRIPT}'; echo "pids=[$(gateway_pids)]"; if gateway_running; then echo running; else echo stopped; fi # ${pattern}`,
      ],
      {
        env: { ...process.env, GATEWAY_PROCESS_PATTERN: pattern },
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    let output = "";
    script.stdout?.on("data", (chunk) => (output += chunk));
    await new Promise((done) => script.on("exit", done));

    expect(output).toBe("pids=[]\nstopped\n");
  });
});

// The watchdog loop used to look at the port every 30 s and then wait another
// 10 s, so a gateway that was gone (the first-time secrets.json restart kills it
// on purpose) stayed down for up to 40 s before the next one even started. On
// OpenClaw 2026.12 the whole restart cycle then no longer fit the setup-wizard
// E2E's 60 s settle budget.
describe("gateway-shutdown.sh — wait_until_gateway_needs_restart", () => {
  const children: ChildProcess[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) child.kill("SIGKILL");
    await Promise.all(
      servers.splice(0).map((server) => new Promise<void>((done) => server.close(() => done())))
    );
  });

  const startFakeGateway = async ({ ignoreTerm = false }: { ignoreTerm?: boolean } = {}): Promise<{
    gateway: string;
    process: ChildProcess;
  }> => {
    const gateway = join(root, "fake-gateway");
    const ready = join(root, "gateway-ready");
    const trap = ignoreTerm ? "trap '' TERM\n" : "";
    writeFileSync(
      gateway,
      `#!/bin/bash\n${trap}touch '${ready}'\nwhile true; do sleep 0.1; done\n`
    );
    chmodSync(gateway, 0o755);
    const process = spawn(gateway, [], { stdio: "ignore" });
    children.push(process);
    await expect.poll(() => existsSync(ready), { timeout: 5000 }).toBe(true);
    return { gateway, process };
  };

  // The watchdog only connects to see that something answers; closing at once
  // keeps `server.close()` in the cleanup from waiting on an unread socket.
  const answeringServer = (): Server => {
    const server = createServer((socket) => socket.destroy());
    servers.push(server);
    return server;
  };

  // Resolves once the watchdog has connected: from then on it has seen the port
  // open, with no fixed sleep that a loaded runner could outlast.
  const firstConnection = (server: Server) =>
    new Promise<void>((done) => server.once("connection", () => done()));

  // A port that answers, or one that does not (bound once, then released).
  const listeningPort = async (): Promise<number> => {
    const server = answeringServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    return (server.address() as { port: number }).port;
  };
  const closedPort = async (): Promise<number> => {
    const server = createServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    await new Promise<void>((done) => server.close(() => done()));
    return port;
  };

  const runWatchdog = (gateway: string, env: Record<string, string>) => {
    const returned = join(root, "watchdog-returned");
    // The trailing comment puts the pattern on the watchdog's own command line,
    // as a shell started by `bash -c '... openclaw gateway ...'` carries it.
    const watchdog = spawn(
      "bash",
      [
        "-c",
        `source '${SCRIPT}'; wait_until_gateway_needs_restart; touch '${returned}' # ${gateway}`,
      ],
      {
        env: { ...process.env, GATEWAY_PROCESS_PATTERN: gateway, ...env },
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
    let output = "";
    watchdog.stdout?.on("data", (chunk) => (output += chunk));
    children.push(watchdog);
    return { returned: () => existsSync(returned), output: () => output };
  };

  it("returns within a few seconds of the gateway process ending, with the shipped defaults", async () => {
    const { gateway, process: fake } = await startFakeGateway();
    const watchdog = runWatchdog(gateway, {});

    await new Promise((done) => setTimeout(done, 1500));
    expect(watchdog.returned()).toBe(false);

    fake.kill("SIGKILL");
    await expect.poll(watchdog.returned, { timeout: 5000, interval: 100 }).toBe(true);
  }, 15_000);

  it("keeps waiting while the gateway runs and its port answers", async () => {
    const { gateway, process: fake } = await startFakeGateway();
    const port = await listeningPort();
    const watchdog = runWatchdog(gateway, {
      GATEWAY_PORT: String(port),
      GATEWAY_WATCH_TICK: "0.1",
      GATEWAY_PORT_CHECK_EVERY: "3",
      GATEWAY_PORT_RECHECK_DELAY: "0.3",
    });

    await new Promise((done) => setTimeout(done, 2500));
    expect(watchdog.returned()).toBe(false);

    fake.kill("SIGKILL");
    await expect.poll(watchdog.returned, { timeout: 5000, interval: 100 }).toBe(true);
  }, 15_000);

  // A gateway that never opened its port is starting, not stuck: on the first
  // start after an upgrade OpenClaw migrates its state for 70-80 s on a small
  // VPS before it listens. A second gateway started beside it dies on the state
  // lock the first one holds, after growing to ~600 MB.
  it("does not report a live gateway whose port has never opened, before the startup grace", async () => {
    const { gateway } = await startFakeGateway();
    const watchdog = runWatchdog(gateway, {
      GATEWAY_PORT: String(await closedPort()),
      GATEWAY_WATCH_TICK: "0.1",
      GATEWAY_PORT_CHECK_EVERY: "3",
      GATEWAY_PORT_RECHECK_DELAY: "0.3",
      GATEWAY_STARTUP_GRACE: "600",
    });
    await new Promise((done) => setTimeout(done, 2500));
    expect(watchdog.returned()).toBe(false);
  }, 15_000);

  // A restart that leaves the old gateway alive can never work: it holds the
  // state lock, so the new one always fails. The stuck one is stopped first.
  it("stops the live gateway before returning once its port was open and then stays closed", async () => {
    const { gateway, process: fake } = await startFakeGateway();
    let fakeEnded = false;
    fake.on("exit", () => (fakeEnded = true));
    const server = answeringServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const connected = firstConnection(server);
    const watchdog = runWatchdog(gateway, {
      GATEWAY_PORT: String(port),
      GATEWAY_WATCH_TICK: "0.1",
      GATEWAY_PORT_CHECK_EVERY: "3",
      GATEWAY_PORT_RECHECK_DELAY: "0.3",
      GATEWAY_STARTUP_GRACE: "600",
    });
    await connected;
    expect(watchdog.returned()).toBe(false);

    await new Promise<void>((done) => server.close(() => done()));
    await expect.poll(watchdog.returned, { timeout: 8000, interval: 100 }).toBe(true);
    expect(fakeEnded).toBe(true);
  }, 20_000);

  // A gateway hung during startup must still be recovered eventually.
  it("stops and reports a never-opened live gateway after the startup grace", async () => {
    const { gateway, process: fake } = await startFakeGateway();
    let fakeEnded = false;
    fake.on("exit", () => (fakeEnded = true));
    const watchdog = runWatchdog(gateway, {
      GATEWAY_PORT: String(await closedPort()),
      GATEWAY_WATCH_TICK: "0.1",
      GATEWAY_PORT_CHECK_EVERY: "3",
      GATEWAY_PORT_RECHECK_DELAY: "0.3",
      GATEWAY_STARTUP_GRACE: "2",
    });
    await expect.poll(watchdog.returned, { timeout: 8000, interval: 100 }).toBe(true);
    expect(fakeEnded).toBe(true);
    // An operator must be able to tell this from a gateway that stopped serving.
    expect(watchdog.output()).toMatch(/never opened port \d+ within 2s/);
  }, 20_000);

  // A gateway that ignores TERM would hold the state lock forever; the restart
  // must not wait for it for ever.
  it("kills a stuck gateway that ignores SIGTERM, then returns", async () => {
    const { gateway, process: fake } = await startFakeGateway({ ignoreTerm: true });
    const ended = new Promise<NodeJS.Signals | null>((done) =>
      fake.on("exit", (_code, signal) => done(signal))
    );
    const watchdog = runWatchdog(gateway, {
      GATEWAY_PORT: String(await closedPort()),
      GATEWAY_WATCH_TICK: "0.1",
      GATEWAY_PORT_CHECK_EVERY: "3",
      GATEWAY_PORT_RECHECK_DELAY: "0.3",
      GATEWAY_STARTUP_GRACE: "1",
      GATEWAY_STOP_TIMEOUT: "0.4",
    });
    await expect.poll(watchdog.returned, { timeout: 10_000, interval: 100 }).toBe(true);
    expect(await ended).toBe("SIGKILL");
  }, 20_000);

  // The reason the recheck exists: OpenClaw's own in-process restart closes the
  // port for a few seconds while the process stays up.
  it("does not return when the port is back by the recheck", async () => {
    const { gateway } = await startFakeGateway();
    const server = answeringServer();
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const { port } = server.address() as { port: number };
    const connected = firstConnection(server);
    const watchdog = runWatchdog(gateway, {
      GATEWAY_PORT: String(port),
      GATEWAY_WATCH_TICK: "0.1",
      GATEWAY_PORT_CHECK_EVERY: "5",
      GATEWAY_PORT_RECHECK_DELAY: "3",
    });
    // Once the watchdog has seen the port open, the periodic check (every 0.5 s)
    // may call a closed port stuck; the recheck then waits 3 s.
    await connected;
    await new Promise<void>((done) => server.close(() => done()));
    await new Promise((done) => setTimeout(done, 1200));
    const reopened = answeringServer();
    await new Promise<void>((done) => reopened.listen(port, "127.0.0.1", done));

    await new Promise((done) => setTimeout(done, 4500));
    expect(watchdog.returned()).toBe(false);
  }, 20_000);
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
  // `sleep` anywhere in the watchdog would outlast Docker's 10 s stop timeout.
  it("keeps the watchdog loop interruptible", () => {
    const loop = startScript.slice(startScript.lastIndexOf("while true; do"));
    expect(loop).toContain("wait_until_gateway_needs_restart");
    expect(loop).not.toMatch(/^\s*sleep\b/m);

    const helpers = readFileSync(SCRIPT, "utf8");
    const watchdog = helpers.slice(helpers.indexOf("wait_until_gateway_needs_restart()"));
    expect(watchdog).toContain("interruptible_sleep");
    expect(watchdog).not.toMatch(/^\s*sleep\b/m);
  });

  // A KILLed gateway cannot stop the detached llama-server it spawned; the next
  // gateway would reuse that server, so the restart loop clears it first.
  it("clears a leftover llama-server before the watchdog restarts the gateway", () => {
    const loop = startScript.slice(startScript.lastIndexOf("while true; do"));
    const cleanup = loop.indexOf("stop_leftover_llama_server");
    expect(cleanup).toBeGreaterThan(-1);
    expect(cleanup).toBeLessThan(loop.search(/^\s*openclaw gateway\b/m));
    // The function comes from this file; without it the call fails under
    // `set -e` and the container would crash-loop instead of restarting.
    const source = startScript.search(/^source \/heal-memory-indexes\.sh$/m);
    expect(source).toBeGreaterThan(-1);
    expect(source).toBeLessThan(startScript.lastIndexOf("while true; do"));
  });

  it("is copied into the OpenClaw image", () => {
    const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile.openclaw"), "utf8");
    expect(dockerfile).toContain("COPY config/gateway-shutdown.sh /gateway-shutdown.sh");
  });
});
