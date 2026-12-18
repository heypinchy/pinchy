import { describe, it, expect, vi } from "vitest";
import { readdirSync } from "fs";
import { join } from "path";
import {
  ambiguousMcpToolNames,
  buildNativeMcp,
  mcpProxyUrl,
  mcpServerKey,
  nativeMcpToolName,
  type NativeMcpConnectionInput,
} from "@/lib/openclaw-config/native-mcp";

describe("mcpServerKey", () => {
  it("produces a safe, letter-initial, ≤30-char key (OpenClaw sanitizer identity)", () => {
    // Short test ids: dashes stripped, "m" prefix.
    expect(mcpServerKey("gh-1")).toBe("mgh1");
    expect(mcpServerKey("conn-abc")).toBe("mconnabc");
  });

  it("keeps a 36-char UUID within OpenClaw's 30-char server-name budget", () => {
    const key = mcpServerKey("7bbfbc51-68f2-4122-882c-76ce6eff64cd");
    expect(key.length).toBeLessThanOrEqual(30);
    expect(key).toMatch(/^[A-Za-z][A-Za-z0-9_-]*$/); // letter-initial, safe charset
    expect(key.startsWith("m")).toBe(true);
  });
});

describe("nativeMcpToolName", () => {
  it("namespaces a tool as <serverKey>__<tool>", () => {
    expect(nativeMcpToolName("gh-1", "pull_request_read")).toBe("mgh1__pull_request_read");
  });
});

describe("mcpProxyUrl", () => {
  it("builds the Pinchy proxy URL for a connection (trims trailing slash on base)", () => {
    expect(mcpProxyUrl("http://pinchy:7777", "conn-abc")).toBe(
      "http://pinchy:7777/api/internal/mcp-proxy/conn-abc"
    );
    expect(mcpProxyUrl("http://pinchy:7777/", "conn-abc")).toBe(
      "http://pinchy:7777/api/internal/mcp-proxy/conn-abc"
    );
  });
});

describe("buildNativeMcp", () => {
  const opts = { proxyBaseUrl: "http://pinchy:7777", gatewayToken: "gw-bootstrap-token" };
  const conns: NativeMcpConnectionInput[] = [
    {
      id: "gh-1",
      transport: "http" as const,
      agentTools: { "agent-a": ["pull_request_read", "list_pull_requests"] },
      connectionTools: ["pull_request_read", "list_pull_requests"],
    },
    {
      id: "ghl-1",
      transport: "sse" as const,
      agentTools: { "agent-a": ["contacts_get"], "agent-b": ["contacts_get"] },
      connectionTools: ["contacts_get"],
    },
  ];

  const out = buildNativeMcp(conns, opts);

  it("keys servers by the sanitized server key, NOT the raw connectionId", () => {
    expect(out.servers["mgh1"]).toBeDefined();
    expect(out.servers["gh-1"]).toBeUndefined();
  });

  it("points every server at the Pinchy proxy (with the raw connectionId), NOT the third-party server", () => {
    expect(out.servers["mgh1"].url).toBe("http://pinchy:7777/api/internal/mcp-proxy/gh-1");
    expect(out.servers["mghl1"].url).toBe("http://pinchy:7777/api/internal/mcp-proxy/ghl-1");
  });

  it("normalizes transport (http → streamable-http), preserves sse", () => {
    expect(out.servers["mgh1"].transport).toBe("streamable-http");
    expect(out.servers["mghl1"].transport).toBe("sse");
  });

  it("emits ONLY the gateway token in headers — no third-party credential, no env template", () => {
    expect(out.servers["mgh1"].headers.Authorization).toBe("Bearer gw-bootstrap-token");
    expect(out.servers["mgh1"].headers.Authorization).not.toContain("${");
    expect(Object.keys(out.servers["mgh1"].headers)).toEqual(["Authorization"]);
  });

  it("builds per-agent tools.allow as the materialized <serverKey>__<tool> name", () => {
    expect(out.toolAllowByAgent["agent-a"].sort()).toEqual(
      ["mgh1__list_pull_requests", "mgh1__pull_request_read", "mghl1__contacts_get"].sort()
    );
    expect(out.toolAllowByAgent["agent-b"]).toEqual(["mghl1__contacts_get"]);
  });

  it("returns empty structures for no connections", () => {
    expect(buildNativeMcp([], opts)).toEqual({ servers: {}, toolAllowByAgent: {} });
  });

  it("throws loudly on a server-key collision instead of silently mis-gating tools", () => {
    // Two distinct connectionIds that sanitize to the SAME mcpServerKey (only
    // alphanumerics survive the sanitizer, and the key is truncated to 30
    // chars) — e.g. one id carrying extra punctuation that another doesn't.
    // Per the module doc comment: a silent collision would let one
    // connection's proxy URL and headers overwrite another's, while
    // tools.allow entries for BOTH connections would resolve against
    // whichever server happened to win the object-key write — a fail-open
    // authorization mix-up. buildNativeMcp must fail loudly instead.
    const collidingConns: NativeMcpConnectionInput[] = [
      {
        id: "conn-abc",
        transport: "http" as const,
        agentTools: { "agent-a": ["tool_one"] },
        connectionTools: ["tool_one"],
      },
      {
        id: "conn--abc",
        transport: "http" as const,
        agentTools: { "agent-b": ["tool_two"] },
        connectionTools: ["tool_two"],
      },
    ];
    expect(mcpServerKey("conn-abc")).toBe(mcpServerKey("conn--abc")); // sanity: same key
    expect(() => buildNativeMcp(collidingConns, opts)).toThrow(/Duplicate MCP server key/);
  });
});

describe("ambiguousMcpToolNames", () => {
  it("flags tools whose sanitized name collides on '.' vs '-'", () => {
    expect(ambiguousMcpToolNames("c1", ["foo.bar", "foo-bar", "other"])).toEqual(
      new Set(["foo.bar", "foo-bar"])
    );
  });

  it("flags tools that differ only by case (OpenClaw reserves names case-insensitively)", () => {
    expect(ambiguousMcpToolNames("c1", ["getIssue", "getissue", "other"])).toEqual(
      new Set(["getIssue", "getissue"])
    );
  });

  it("flags tools that collide only after truncation to the tool budget", () => {
    const budget = 64 - mcpServerKey("c1").length - 2;
    const a = "a".repeat(budget) + "_one";
    const b = "a".repeat(budget) + "_two";
    expect(ambiguousMcpToolNames("c1", [a, b, "short"])).toEqual(new Set([a, b]));
  });

  it("returns an empty set when every materialized name is unique", () => {
    expect(ambiguousMcpToolNames("c1", ["list_issues", "create_issue"])).toEqual(new Set());
  });
});

describe("buildNativeMcp with ambiguous tools", () => {
  it("never emits an ambiguous tool, but keeps an unambiguous sibling", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = buildNativeMcp(
      [
        {
          id: "c1",
          transport: "http",
          agentTools: { a: ["foo.bar", "list_issues"], b: ["foo-bar"] },
          connectionTools: ["foo.bar", "foo-bar", "list_issues"],
        },
      ],
      { proxyBaseUrl: "http://pinchy:7777", gatewayToken: "t" }
    );
    expect(cfg.toolAllowByAgent.a).toEqual([nativeMcpToolName("c1", "list_issues")]);
    expect(cfg.toolAllowByAgent.b ?? []).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("c1"));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("foo.bar"));
    warn.mockRestore();
  });
});

// Parity with the pinned OpenClaw: if its sanitize/truncate drifts from ours,
// tools.allow stops matching the materialized name (silent deny) or, worse,
// the collision rule above stops describing what OpenClaw does.
describe("parity with OpenClaw's safeToolNameCandidate (attempt 1)", () => {
  const dist = join(process.cwd(), "node_modules/openclaw/dist");

  async function loadCandidate(): Promise<
    (a: { serverName: string; toolName: string; attempt: number }) => string
  > {
    const file = readdirSync(dist).find((n) => /^agent-bundle-mcp-names-.*\.mjs$/.test(n));
    if (!file) throw new Error(`no agent-bundle-mcp-names chunk in ${dist}`);
    const mod = await import(/* @vite-ignore */ join(dist, file));
    // The bundler renames exports; find the one that builds a candidate.
    const fn = Object.values(mod).find(
      (f) =>
        typeof f === "function" &&
        (f as (a: unknown) => unknown).length === 1 &&
        (() => {
          try {
            return (
              (f as (a: unknown) => unknown)({ serverName: "s", toolName: "t", attempt: 1 }) ===
              "s__t"
            );
          } catch {
            return false;
          }
        })()
    );
    if (!fn) throw new Error("safeToolNameCandidate not found in the OpenClaw chunk");
    return fn as never;
  }

  it("materializes the same name as nativeMcpToolName for awkward tool names", async () => {
    const candidate = await loadCandidate();
    const names = [
      "list_issues",
      "foo.bar",
      "getIssue",
      "9lives",
      "",
      "  spaced name  ",
      "ünïcode/tool",
      "x".repeat(100),
    ];
    for (const id of ["gh-1", "7bbfbc51-68f2-4122-882c-76ce6eff64cd"]) {
      for (const tool of names) {
        expect(nativeMcpToolName(id, tool)).toBe(
          candidate({ serverName: mcpServerKey(id), toolName: tool, attempt: 1 })
        );
      }
    }
  });
});
