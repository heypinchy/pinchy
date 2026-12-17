// packages/web/src/__tests__/lib/manifest-replay-safe.test.ts
//
// `toolMetadata[tool].replaySafe` tells OpenClaw a tool may run twice without
// harm, and Pinchy's refusal fallback (server/chat-refusal-fallback.ts) reads
// the same declaration: it sends a refused turn again only when every tool the
// turn ran is replay-safe (getReplaySafePinchyToolNames). Without the
// declaration a knowledge-base agent, which searches before nearly every
// answer, could never fall back at all.
//
// Wrongly marking a tool replay-safe would let a refused turn repeat a write,
// a send or a delete. So the set is pinned here, tool by tool: widening it is a
// reviewed change to this list, not a one-line manifest edit.
import { describe, it, expect } from "vitest";
import { KNOWN_PINCHY_PLUGINS, loadManifest } from "./plugin-tool-extraction";
import { getReplaySafePinchyToolNames } from "@/lib/openclaw-config/plugin-manifest-loader";

// Read-only tools. Each one only reads, or does something that running twice
// leaves the same (email_read may set IMAP \Seen once; that is idempotent).
// Deliberately absent: every write, send, draft, create and delete tool;
// email_get_attachment (writes a file into the workspace); the web tools
// (a fetched URL is someone else's server, and a GET is not always harmless).
const REPLAY_SAFE: Record<string, string[]> = {
  "pinchy-docs": ["docs_list", "docs_read"],
  "pinchy-email": ["email_list", "email_read", "email_search"],
  "pinchy-files": ["pinchy_ls", "pinchy_read"],
  "pinchy-knowledge": ["knowledge_search"],
  "pinchy-odoo": [
    "odoo_list_models",
    "odoo_describe_model",
    "odoo_schema",
    "odoo_read",
    "odoo_count",
    "odoo_aggregate",
  ],
};

describe("manifest replay-safe tools", () => {
  for (const pluginId of KNOWN_PINCHY_PLUGINS) {
    it(`${pluginId}: declares exactly the reviewed read-only tools as replaySafe`, () => {
      const manifest = loadManifest(pluginId);
      const metadata = manifest.toolMetadata ?? {};
      const declared = Object.entries(metadata)
        .filter(([, meta]) => meta.replaySafe === true)
        .map(([tool]) => tool)
        .sort();

      expect(declared).toEqual([...(REPLAY_SAFE[pluginId] ?? [])].sort());

      // OpenClaw keys toolMetadata by tool name; a key that is not a declared
      // tool (a typo, a renamed tool) is silently ignored there.
      const tools = manifest.contracts?.tools ?? [];
      for (const tool of Object.keys(metadata)) {
        expect(tools, `${pluginId}: toolMetadata.${tool} names no tool`).toContain(tool);
      }
    });
  }

  it("is the set the refusal fallback reads at runtime", () => {
    expect([...getReplaySafePinchyToolNames()].sort()).toEqual(
      Object.values(REPLAY_SAFE).flat().sort()
    );
  });

  // The refusal fallback asks on every tool_use chunk of a streaming turn. The
  // manifests are bundled at build time, so the set is built once.
  it("is built once, not on every call", () => {
    expect(getReplaySafePinchyToolNames()).toBe(getReplaySafePinchyToolNames());
  });
});
