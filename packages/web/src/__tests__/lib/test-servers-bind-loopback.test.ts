// A test server on an ephemeral port must name the address it binds.
//
// `new WebSocketServer({ port: 0 })` and `server.listen(0)` bind the wildcard
// address. The tests then connect to `127.0.0.1:<port>`. If another process
// on the machine holds that same port on 127.0.0.1 specifically, the kernel
// gives the connection to that process, not to the test. The test then talks
// to a stranger: `user-sockets.test.ts` failed once that way with
// "Unexpected server response: 404", a status `ws` never sends. Binding
// 127.0.0.1 lets the kernel pick a port that is free on the address the test
// actually connects to, so no other listener can shadow it.
//
// `0.0.0.0` stays allowed: it is a deliberate choice (a container must reach
// the server, or a test needs the wildcard), and it is written down.

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "fs";
import path from "path";

const repoRoot = path.resolve(__dirname, "../../../../..");
const roots = ["packages/web/src", "packages/web/e2e", "packages/plugins"];
const SELF = path.relative(repoRoot, __filename);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Ephemeral-port binds that leave the address to the default (the wildcard). */
export function findUnboundEphemeralListeners(source: string): string[] {
  const hits: string[] = [];
  // new WebSocketServer({ port: 0 }) without a `host`
  for (const m of source.matchAll(/new WebSocketServer\(\{([^}]*)\}/g)) {
    if (/\bport:\s*0\b/.test(m[1]) && !/\bhost:/.test(m[1])) hits.push(m[0]);
  }
  // .listen(0), .listen(0, cb) — anything but a string-literal host second
  for (const m of source.matchAll(/\.listen\(\s*0\s*(\)|,\s*([^,)]*))/g)) {
    const second = m[2]?.trim();
    if (second === undefined || !/^["'`]/.test(second)) hits.push(m[0]);
  }
  return hits;
}

describe("test servers bind an explicit address", () => {
  it("recognizes the wildcard forms and lets an explicit host through", () => {
    expect(findUnboundEphemeralListeners("new WebSocketServer({ port: 0 })")).toHaveLength(1);
    expect(findUnboundEphemeralListeners("s.listen(0)")).toHaveLength(1);
    expect(findUnboundEphemeralListeners("s.listen(0, resolve)")).toHaveLength(1);
    expect(findUnboundEphemeralListeners("s.listen(0, () => go())")).toHaveLength(1);
    expect(
      findUnboundEphemeralListeners('new WebSocketServer({ port: 0, host: "127.0.0.1" })')
    ).toEqual([]);
    expect(findUnboundEphemeralListeners('s.listen(0, "127.0.0.1", resolve)')).toEqual([]);
    expect(findUnboundEphemeralListeners('s.listen(0, "0.0.0.0", resolve)')).toEqual([]);
    expect(findUnboundEphemeralListeners("s.listen(port, resolve)")).toEqual([]);
  });

  it("finds no ephemeral listener that binds the wildcard by default", () => {
    const files = roots.flatMap((r) => walk(path.join(repoRoot, r)));
    let ephemeral = 0;
    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(repoRoot, file);
      if (rel === SELF) continue;
      const source = readFileSync(file, "utf8");
      ephemeral += (source.match(/\.listen\(\s*0\b|\bport:\s*0\b/g) ?? []).length;
      for (const hit of findUnboundEphemeralListeners(source)) offenders.push(`${rel}: ${hit}`);
    }
    // A walker that finds nothing would pass in silence.
    expect(ephemeral).toBeGreaterThan(20);
    expect(offenders).toEqual([]);
  });
});
