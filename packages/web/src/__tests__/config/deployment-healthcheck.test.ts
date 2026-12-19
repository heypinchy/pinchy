import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/domain-cache", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/domain-cache")>();
  return {
    ...actual,
    getCachedDomain: vi.fn(),
  };
});

import { getCachedDomain } from "@/lib/domain-cache";
import { isHostAllowed } from "@/server/host-check";

const composePath = resolve(__dirname, "../../../../../docker-compose.yml");
const compose = readFileSync(composePath, "utf-8");

function extractPinchyHealthcheckPath(): string {
  const match = compose.match(/http:\/\/localhost:7777([^'"`)\s]+)/);
  if (!match?.[1]) {
    throw new Error("Could not find the Pinchy localhost healthcheck URL in docker-compose.yml");
  }
  return match[1];
}

/** Seconds a starting OpenClaw container may go without answering before Docker calls it unhealthy. */
function openClawStartToleranceSeconds(): number {
  // openclaw is the only service exposing 18789; its healthcheck follows that line.
  const service = compose.slice(compose.indexOf('- "18789"'));
  const startPeriod = service.match(/start_period: (\d+)s/)?.[1];
  const interval = service.match(/interval: (\d+)s/)?.[1];
  const retries = service.match(/retries: (\d+)/)?.[1];
  if (!startPeriod || !interval || !retries) {
    throw new Error("Could not find the OpenClaw healthcheck timings in docker-compose.yml");
  }
  return Number(startPeriod) + Number(interval) * Number(retries);
}

describe("deployment healthcheck smoke", () => {
  beforeEach(() => {
    vi.mocked(getCachedDomain).mockReset();
  });

  it("keeps the Compose healthcheck compatible with Domain Lock", () => {
    // Regression guard for #283: production Compose probes Pinchy via
    // localhost from inside the container. If the healthcheck path is not
    // exempt from Domain Lock, a locked instance returns 403, Pinchy is marked
    // unhealthy, and OpenClaw never starts.
    const healthcheckPath = extractPinchyHealthcheckPath();

    vi.mocked(getCachedDomain).mockReturnValue("pinchy.example.com");

    expect(healthcheckPath).toBe("/api/internal/openclaw-config-ready");
    expect(isHostAllowed("localhost:7777", healthcheckPath)).toBe(true);
  });

  it("keeps OpenClaw gated on the Pinchy healthcheck", () => {
    expect(compose).toMatch(
      /openclaw:[\s\S]*depends_on:[\s\S]*pinchy:[\s\S]*condition: service_healthy/
    );
  });

  it("does not call a slow OpenClaw start unhealthy", () => {
    // On a small production host the gateway opened its port 100 s after the
    // container started. The check gave up after about 65 s, so `docker compose
    // up --wait` failed although the gateway came up by itself. Keep three times
    // the observed start as headroom.
    expect(openClawStartToleranceSeconds()).toBeGreaterThanOrEqual(300);
  });
});
