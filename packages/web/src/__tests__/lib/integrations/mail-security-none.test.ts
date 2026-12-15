// @vitest-environment node
/**
 * What security "none" does on the wire, against a real server and the real
 * imapflow and nodemailer: it does not demand encryption, but it uses TLS when
 * the server offers it, and it checks the certificate then. Four places open a
 * mail connection and have to agree: the connection test, the inbox sweep's
 * port, the system mailer and the agent's adapter in pinchy-email.
 */
import { createSecureContext, getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const LOOPBACK = vi.hoisted(() => [{ address: "127.0.0.1", family: 4 as const }]);

// The host guard refuses loopback, always. Only its answer is replaced; the
// pinned connection it feeds stays the real one.
vi.mock("@/lib/integrations/mail-host-guard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/integrations/mail-host-guard")>()),
  resolveAllowedMailHost: vi.fn().mockResolvedValue(LOOPBACK),
}));

import {
  FAKE_MAIL_CERT,
  FAKE_MAIL_HOST,
  startFakeMailServer,
  type FakeMailServer,
} from "@/test-helpers/fake-mail-server";
import {
  classifyProbeError,
  friendlyError,
  testImapLogin,
  testSmtpVerify,
} from "@/lib/integrations/imap-probe";
import { createImapPort } from "@/lib/email-workflows/ports/imap";
import { verifySystemMail } from "@/lib/system-mail/transport";
import { classifyMailError } from "@/lib/system-mail/errors";
import { ImapAdapter } from "../../../../../plugins/pinchy-email/imap-adapter";

let server: FakeMailServer;

function mailbox(host: string) {
  return {
    imapHost: host,
    imapPort: server.port,
    smtpHost: host,
    smtpPort: server.port,
    username: "agent@fake.test",
    password: "secret",
    security: "none" as const,
  };
}

// One protocol per server: without an IMAP target, sending skips the copy to
// the Sent folder instead of waiting for an IMAP greeting from an SMTP server.
const adapter = (host: string, protocol: "imap" | "smtp") =>
  new ImapAdapter({ ...mailbox(host), [`${protocol}Target`]: LOOPBACK });

const CONNECTIONS = [
  ["connection test, IMAP", "imap", (host) => testImapLogin(mailbox(host))],
  ["connection test, SMTP", "smtp", (host) => testSmtpVerify(mailbox(host))],
  [
    "inbox sweep, IMAP",
    "imap",
    async (host) => {
      const port = createImapPort(mailbox(host));
      try {
        await port.search({ folder: "INBOX", limit: 1 });
      } finally {
        await port.close?.();
      }
    },
  ],
  [
    "system mailer, SMTP",
    "smtp",
    (host) =>
      verifySystemMail({
        host,
        port: server.port,
        security: "none",
        username: "pinchy@fake.test",
        password: "secret",
        fromAddress: "pinchy@fake.test",
      }),
  ],
  ["agent adapter, IMAP", "imap", (host) => adapter(host, "imap").list({ folder: "INBOX" })],
  [
    "agent adapter, SMTP",
    "smtp",
    (host) => adapter(host, "smtp").send({ to: "someone@example.com", subject: "s", body: "b" }),
  ],
] as const satisfies ReadonlyArray<
  readonly [string, "imap" | "smtp", (host: string) => Promise<unknown>]
>;

// A process's first TLS context loads the trusted certificates, which can take
// seconds on macOS and must not count against the first connection's timeout.
let trusted: string[];
beforeAll(() => {
  createSecureContext();
  trusted = getCACertificates("default");
}, 60_000);

afterEach(async () => {
  // Restore the trusted set first: a failed close must not leak the fake CA
  // into the next test.
  setDefaultCACertificates(trusted);
  await server?.close();
});

describe.each(CONNECTIONS)('security "none" (%s)', (_name, protocol, connect) => {
  it("encrypts the login when the server offers STARTTLS", async () => {
    server = await startFakeMailServer(protocol, { offersStartTls: true });
    // What NODE_EXTRA_CA_CERTS does at process start.
    setDefaultCACertificates([...trusted, FAKE_MAIL_CERT]);

    await connect(FAKE_MAIL_HOST);

    expect(server.logins).toEqual(["encrypted"]);
  });

  it("does not log in when the certificate is not trusted", async () => {
    server = await startFakeMailServer(protocol, { offersStartTls: true });

    await expect(connect(FAKE_MAIL_HOST)).rejects.toThrow(/self-signed certificate/);

    expect(server.logins).toEqual([]);
  });

  it("does not log in when the certificate is for another name", async () => {
    server = await startFakeMailServer(protocol, { offersStartTls: true });
    setDefaultCACertificates([...trusted, FAKE_MAIL_CERT]);

    await expect(connect("smtp-auth.other.test")).rejects.toThrow(/altnames/);

    expect(server.logins).toEqual([]);
  });

  it("logs in without encryption when the server offers none", async () => {
    server = await startFakeMailServer(protocol, { offersStartTls: false });

    await connect(FAKE_MAIL_HOST);

    expect(server.logins).toEqual(["plaintext"]);
  });
});

// The wording depends on error codes the libraries set, so it is checked on
// the errors they really throw.
describe.each([
  ["imap", (host: string) => testImapLogin(mailbox(host))],
  ["smtp", (host: string) => testSmtpVerify(mailbox(host))],
] as const)("a refused certificate is named as the cause (%s)", (protocol, connect) => {
  it.each([
    [FAKE_MAIL_HOST, false, "DEPTH_ZERO_SELF_SIGNED_CERT"],
    // "auth" in the host name must not turn this into a wrong password.
    ["smtp-auth.other.test", true, "ERR_TLS_CERT_ALTNAME_INVALID"],
  ])("%s", async (host, trustCertificate, code) => {
    server = await startFakeMailServer(protocol, { offersStartTls: true });
    if (trustCertificate) setDefaultCACertificates([...trusted, FAKE_MAIL_CERT]);

    const error: unknown = await connect(host).catch((e: unknown) => e);

    const message =
      `Could not establish a secure connection — Pinchy did not accept the server's certificate (${code}). ` +
      "Check that it is valid for this host name, not expired, and issued by an authority Pinchy trusts";
    expect(classifyProbeError(error)).toEqual({ code: "tls", message });
    expect(friendlyError(error)).toBe(message);
    expect(classifyMailError(error)).toBe(message);
  });
});
