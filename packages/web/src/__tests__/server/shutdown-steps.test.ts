import { describe, it, expect, vi } from "vitest";
import { buildShutdownSteps, type ShutdownDeps } from "@/server/shutdown-steps";

// ws readyState constants (avoid importing the real "ws" package for a pure
// unit test): CONNECTING=0, OPEN=1, CLOSING=2, CLOSED=3.
const WS_CONNECTING = 0;
const WS_OPEN = 1;
const WS_CLOSED = 3;

function makeFakeClient(readyState: number) {
  return { readyState, close: vi.fn() };
}

// 0-based positions in the array buildShutdownSteps returns. The steps before
// these are the stop*() calls, which the order test below covers by name;
// these four have no `calls` entry of their own, so they are driven by index.
// Named here so inserting a step is one edit rather than a hunt for magic
// numbers.
const STEP_OPENCLAW_DISCONNECT = 9;
const STEP_WS_DRAIN = 10;
const STEP_CLOSE_HTTP_SERVER = 11;
const STEP_CLOSE_DB = 12;

function makeDeps(overrides: Partial<ShutdownDeps> = {}, calls: string[] = []): ShutdownDeps {
  const wssClose = vi.fn((cb: () => void) => cb());
  return {
    stopUploadGc: vi.fn(async () => {
      calls.push("stopUploadGc");
    }),
    stopChatErrorGc: vi.fn(async () => {
      calls.push("stopChatErrorGc");
    }),
    stopApprovalSweep: vi.fn(async () => {
      calls.push("stopApprovalSweep");
    }),
    stopAuditVerifyJob: vi.fn(async () => {
      calls.push("stopAuditVerifyJob");
    }),
    stopKbIndexScheduler: vi.fn(async () => {
      calls.push("stopKbIndexScheduler");
    }),
    stopKbIndexWorker: vi.fn(async () => {
      calls.push("stopKbIndexWorker");
    }),
    stopUsagePoller: vi.fn(async () => {
      calls.push("stopUsagePoller");
    }),
    stopMemoryAuditWatcher: vi.fn(async () => {
      calls.push("stopMemoryAuditWatcher");
    }),
    stopInboxBacklogRetry: vi.fn(() => {
      calls.push("stopInboxBacklogRetry");
    }),
    getOpenclawClient: vi.fn(() => null),
    wss: {
      clients: new Set(),
      close: wssClose,
    },
    closeHttpServer: vi.fn(async () => {
      calls.push("closeHttpServer");
    }),
    closeDb: vi.fn(async () => {
      calls.push("closeDb");
    }),
    ...overrides,
  };
}

describe("buildShutdownSteps (#263)", () => {
  it("returns exactly 13 steps in the documented order", async () => {
    const calls: string[] = [];
    const deps = makeDeps({}, calls);
    const steps = buildShutdownSteps(deps);

    expect(steps).toHaveLength(13);

    for (const step of steps) {
      await step();
    }

    expect(calls).toEqual([
      "stopUploadGc",
      "stopChatErrorGc",
      "stopApprovalSweep",
      "stopAuditVerifyJob",
      // Scheduler before worker: a sweep must not queue a job into a worker
      // that is already gone.
      "stopKbIndexScheduler",
      "stopKbIndexWorker",
      "stopUsagePoller",
      "stopMemoryAuditWatcher",
      "stopInboxBacklogRetry",
      // disconnect + WS drain + closeHttpServer produce no `calls` entry by
      // default (getOpenclawClient -> null, no fake ws clients), so the next
      // recorded entries are:
      "closeHttpServer",
      "closeDb",
    ]);
  });

  it("invokes each step's own dependency call in array order", async () => {
    const client = { disconnect: vi.fn(async () => {}) };
    const calls: string[] = [];
    const deps = makeDeps(
      {
        getOpenclawClient: vi.fn(() => client),
      },
      calls
    );
    const steps = buildShutdownSteps(deps);

    for (const step of steps) {
      await step();
    }

    expect(deps.stopUploadGc).toHaveBeenCalledTimes(1);
    expect(deps.stopChatErrorGc).toHaveBeenCalledTimes(1);
    expect(deps.stopApprovalSweep).toHaveBeenCalledTimes(1);
    expect(deps.stopAuditVerifyJob).toHaveBeenCalledTimes(1);
    expect(deps.stopUsagePoller).toHaveBeenCalledTimes(1);
    expect(deps.stopMemoryAuditWatcher).toHaveBeenCalledTimes(1);
    expect(deps.stopInboxBacklogRetry).toHaveBeenCalledTimes(1);
    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(deps.wss.close).toHaveBeenCalledTimes(1);
    expect(deps.closeHttpServer).toHaveBeenCalledTimes(1);
    expect(deps.closeDb).toHaveBeenCalledTimes(1);

    // closeDb must be the very last step, and stopUploadGc the very first.
    expect(steps[0]).toBeTypeOf("function");
    expect(calls[0]).toBe("stopUploadGc");
    expect(calls[calls.length - 1]).toBe("closeDb");
  });

  describe("OpenClaw disconnect step", () => {
    it("calls disconnect on the client returned by getOpenclawClient", async () => {
      const client = { disconnect: vi.fn(async () => {}) };
      const deps = makeDeps({ getOpenclawClient: vi.fn(() => client) });
      const steps = buildShutdownSteps(deps);

      await steps[STEP_OPENCLAW_DISCONNECT]();

      expect(client.disconnect).toHaveBeenCalledTimes(1);
    });

    it("is a no-op that still resolves when getOpenclawClient returns null", async () => {
      const deps = makeDeps({ getOpenclawClient: vi.fn(() => null) });
      const steps = buildShutdownSteps(deps);

      await expect(steps[STEP_OPENCLAW_DISCONNECT]()).resolves.toBeUndefined();
    });
  });

  describe("WS drain step", () => {
    it("closes only OPEN clients with code 1001, leaves others untouched, then closes wss", async () => {
      const openClient = makeFakeClient(WS_OPEN);
      const closedClient = makeFakeClient(WS_CLOSED);
      const connectingClient = makeFakeClient(WS_CONNECTING);

      const wssClose = vi.fn((cb: () => void) => cb());
      const deps = makeDeps({
        wss: {
          clients: new Set([openClient, closedClient, connectingClient]) as never,
          close: wssClose,
        },
      });
      const steps = buildShutdownSteps(deps);

      await steps[STEP_WS_DRAIN]();

      expect(openClient.close).toHaveBeenCalledWith(1001, "server shutting down");
      expect(closedClient.close).not.toHaveBeenCalled();
      expect(connectingClient.close).not.toHaveBeenCalled();
      expect(wssClose).toHaveBeenCalledTimes(1);
    });

    it("resolves once wss.close's callback fires (does not hang)", async () => {
      const deps = makeDeps();
      const steps = buildShutdownSteps(deps);

      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error("WS drain step hung")), 500)
      );

      await expect(Promise.race([steps[STEP_WS_DRAIN](), timeout])).resolves.toBeUndefined();
    });
  });

  describe("closeHttpServer and closeDb steps", () => {
    it("calls the injected closeHttpServer", async () => {
      const deps = makeDeps();
      const steps = buildShutdownSteps(deps);

      await steps[STEP_CLOSE_HTTP_SERVER]();

      expect(deps.closeHttpServer).toHaveBeenCalledTimes(1);
    });

    it("calls closeDb last", async () => {
      const deps = makeDeps();
      const steps = buildShutdownSteps(deps);

      await steps[STEP_CLOSE_DB]();

      expect(deps.closeDb).toHaveBeenCalledTimes(1);
    });
  });
});
