import { describe, it, expect, vi, beforeEach } from "vitest";

// The domain lock is read from the database, not the in-memory domain cache:
// route bundles load src/lib as a second module instance whose cache is never
// filled at boot, so a cache read there says "no lock" on every locked install.
vi.mock("@/lib/domain", () => ({ getDomain: vi.fn() }));

import { getDomain } from "@/lib/domain";
import { resolveLinkOrigin } from "@/lib/link-origin";

function req(headers: Record<string, string>) {
  return new Request("http://pinchy:7777/api/users/invite", { method: "POST", headers });
}

// Next's own server is started without a hostname/port (server.ts), so a route
// handler's request.url is always http://localhost:3000<path> — whatever the
// admin actually browsed. Only the Host header carries the real address.
function nextReq(headers: Record<string, string>) {
  return new Request("http://localhost:3000/api/users/invite", { method: "POST", headers });
}

describe("resolveLinkOrigin", () => {
  beforeEach(() => vi.mocked(getDomain).mockResolvedValue(null));

  it("uses the locked domain when one is set, regardless of the request's headers", async () => {
    vi.mocked(getDomain).mockResolvedValue("pinchy.example.com");
    expect(
      await resolveLinkOrigin(
        req({ "x-forwarded-proto": "https", "x-forwarded-host": "evil.test" })
      )
    ).toBe("https://pinchy.example.com");
  });

  it("otherwise uses the host the admin is browsing, behind a proxy", async () => {
    expect(
      await resolveLinkOrigin(
        req({ "x-forwarded-proto": "https", "x-forwarded-host": "pinchy.acme.io" })
      )
    ).toBe("https://pinchy.acme.io");
  });

  it("takes the public hop of a multi-hop forwarded host (CDN in front of Caddy)", async () => {
    expect(
      await resolveLinkOrigin(
        req({
          "x-forwarded-proto": "https, http",
          "x-forwarded-host": "pinchy.acme.io, caddy:443",
        })
      )
    ).toBe("https://pinchy.acme.io");
  });

  it("uses the Host the admin browsed when there is no proxy and no lock", async () => {
    expect(await resolveLinkOrigin(nextReq({ host: "10.0.0.5:7777" }))).toBe(
      "http://10.0.0.5:7777"
    );
    expect(await resolveLinkOrigin(nextReq({ host: "localhost:7777" }))).toBe(
      "http://localhost:7777"
    );
  });

  it("falls back to the request URL when Host isn't a usable host", async () => {
    expect(await resolveLinkOrigin(nextReq({ host: "a b" }))).toBe("http://localhost:3000");
    expect(await resolveLinkOrigin(req({}))).toBe("http://pinchy:7777");
  });

  it("falls back to the request URL when the forwarded host isn't a usable host", async () => {
    expect(
      await resolveLinkOrigin(req({ "x-forwarded-proto": "https", "x-forwarded-host": "a b" }))
    ).toBe("http://pinchy:7777");
  });
});
