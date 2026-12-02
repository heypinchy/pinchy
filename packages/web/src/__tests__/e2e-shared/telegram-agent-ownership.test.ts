// Contract of the Telegram E2E helpers that flip an agent between personal and
// shared by writing the `agents` row directly.
//
// `openclaw.json` depends on that ownership (`pinchy-docs` and `pinchy-context`
// are emitted for personal agents only), so a bare SQL write leaves OpenClaw
// running the old plugin set. The NEXT config push, wherever it comes from,
// then reloads OpenClaw's plugins in the middle of a test. When that reload
// overlaps OpenClaw's channel health check, the gateway restarts and every
// request needing it answers 502 (Telegram E2E, chats.spec.ts "/new resets ONLY
// Telegram"). Each helper therefore has to push the change itself, where the
// setup's stability gate can wait for it.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { events } = vi.hoisted(() => ({ events: [] as string[] }));

vi.mock("postgres", () => ({
  default: () => {
    const sql = async (strings: TemplateStringsArray) => {
      const query = strings.join("?").replace(/\s+/g, " ").trim();
      if (query.startsWith("SELECT")) return [{ id: "admin-1" }];
      events.push("sql:update-agent");
      return [{ name: "Smithers" }];
    };
    sql.end = async () => {};
    return sql;
  },
}));

vi.mock("../../../e2e/shared/dispatch-probe", () => ({
  settleOpenClawBestEffort: async () => {
    events.push("settle");
    return true;
  },
}));

import { makeAgentShared, setAgentPersonalOwnedByAdmin } from "../../../e2e/telegram/helpers";

describe.each([
  ["makeAgentShared", makeAgentShared],
  ["setAgentPersonalOwnedByAdmin", setAgentPersonalOwnedByAdmin],
] as const)("%s", (_name, flipOwnership) => {
  let status: number;

  beforeEach(() => {
    events.length = 0;
    status = 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        events.push(`${init?.method ?? "GET"} ${new URL(url).pathname} ${String(init?.body)}`);
        return new Response("{}", { status });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("pushes the new ownership to the runtime and waits for it to settle", async () => {
    await flipOwnership("agent-1");

    expect(events).toEqual([
      "sql:update-agent",
      'PATCH /api/agents/agent-1 {"name":"Smithers"}',
      "settle",
    ]);
  });

  it("fails when Pinchy rejects the push", async () => {
    status = 500;

    await expect(flipOwnership("agent-1")).rejects.toThrow("500");
  });
});
