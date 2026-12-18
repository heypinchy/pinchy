/**
 * The MCP proxy parses SSE with the same parser as OpenClaw's MCP client.
 *
 * The proxy re-emits each SSE event after cutting its tool list to the synced
 * tools (src/app/api/internal/mcp-proxy/[connectionId]/route.ts). That is only
 * safe while both sides split the stream into the same events: an event the
 * client reads but the proxy does not would reach OpenClaw unfiltered. So the
 * proxy's eventsource-parser must be the exact version the gateway's
 * @modelcontextprotocol/client resolves, and a bump on either side fails here
 * until the other follows.
 */

import { describe, it, expect } from "vitest";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(__dirname, "../../../../..");
const WEB_ROOT = join(REPO_ROOT, "packages/web");
const RUNTIME_OPENCLAW = join(REPO_ROOT, "packages/openclaw-runtime/node_modules/openclaw");

/** Node's lookup: the nearest node_modules/<name> from `fromDir` upwards. */
function packageDir(fromDir: string, name: string): string {
  for (let dir = fromDir; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    // eslint-disable-next-line security/detect-non-literal-fs-filename -- Node's own lookup path, built from repo constants
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    if (dirname(dir) === dir) throw new Error(`${name} not resolvable from ${fromDir}`);
  }
}

function version(dir: string): string {
  // eslint-disable-next-line security/detect-non-literal-fs-filename -- a package directory resolved above
  return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string })
    .version;
}

describe("MCP proxy SSE parser", () => {
  it("is pinned exactly in packages/web", () => {
    const manifest = JSON.parse(readFileSync(join(WEB_ROOT, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies["eventsource-parser"]).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("is the version OpenClaw's MCP client parses with", () => {
    const client = packageDir(realpathSync(RUNTIME_OPENCLAW), "@modelcontextprotocol/client");
    const clientParser = version(packageDir(client, "eventsource-parser"));
    const proxyParser = version(packageDir(WEB_ROOT, "eventsource-parser"));
    expect(proxyParser).toBe(clientParser);
  });
});
