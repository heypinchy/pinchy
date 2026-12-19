// Unit test for e2e/shared/restart-markers.ts, used by the cold-start cascade
// check in e2e/integration/00-config-idempotency.spec.ts. The log lines are
// the ones OpenClaw 2026.12 and start-openclaw.sh print.
import { describe, it, expect } from "vitest";
import { unexplainedShutdowns } from "../../../e2e/shared/restart-markers";

const SECRETS_RESTART =
  "[secrets-watcher] first-time secrets.json detected, restarting gateway to reinitialize secrets-provider";
const SHUTDOWN = "2026-12-14T11:09:47.202+00:00 [gateway] received SIGTERM; shutting down";
const IGNORED =
  "2026-12-14T11:09:47.369+00:00 [gateway] received SIGTERM during shutdown; ignoring";
const STOPPED =
  "OpenClaw Gateway stopped (process gone, or port 18789 not responding), restarting...";
const FENCE = "2026-12-14T11:09:47.126+00:00 [admission] closed: restart-signal fence";
const READY = "2026-12-14T11:10:09.439+00:00 [gateway] ready";

describe("unexplainedShutdowns", () => {
  it("counts nothing for a log without a shutdown", () => {
    expect(unexplainedShutdowns("[gateway] ready")).toBe(0);
  });

  it("does not count the secrets watcher's own restart, nor the line OpenClaw prints for it", () => {
    const logs = [SECRETS_RESTART, SHUTDOWN, IGNORED, STOPPED].join("\n");
    expect(unexplainedShutdowns(logs)).toBe(0);
  });

  it("counts a shutdown nothing in Pinchy asked for", () => {
    expect(unexplainedShutdowns([SHUTDOWN, IGNORED].join("\n"))).toBe(1);
  });

  it.each([
    "received SIGTERM; restarting",
    "received SIGTERM during shutdown; finishing shutdown without restart",
    "received SIGTERM; overriding pending startup restart with shutdown",
  ])("counts `%s`, which is a shutdown of its own", (message) => {
    expect(unexplainedShutdowns(`[gateway] ${message}`)).toBe(1);
  });

  it("counts the shutdown beyond the one the secrets watcher explains", () => {
    const logs = [SECRETS_RESTART, SHUTDOWN, IGNORED, SHUTDOWN, IGNORED].join("\n");
    expect(unexplainedShutdowns(logs)).toBe(1);
  });

  // An announcement explains the shutdown that follows it, not any shutdown in
  // the window. The watcher also announces when its pkill finds no process.
  it.each([
    ["before the announcement", [SHUTDOWN, SECRETS_RESTART]],
    [
      "after an announcement made while the gateway was down",
      [SECRETS_RESTART, SHUTDOWN, STOPPED, SECRETS_RESTART, READY, SHUTDOWN],
    ],
    ["after an announcement no gateway was there to receive", [SECRETS_RESTART, STOPPED, SHUTDOWN]],
    ["after a booted gateway outlived the announcement", [SECRETS_RESTART, READY, SHUTDOWN]],
  ])("counts a shutdown %s", (_, lines) => {
    expect(unexplainedShutdowns(lines.join("\n"))).toBe(1);
  });

  it("keeps the announcement when the booting gateway gets ready just after the signal", () => {
    const logs = [SECRETS_RESTART, FENCE, READY, SHUTDOWN].join("\n");
    expect(unexplainedShutdowns(logs)).toBe(0);
  });
});
