import { X509Certificate, generateKeyPairSync, sign } from "node:crypto";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { TLSSocket } from "node:tls";

/**
 * A small IMAP or SMTP server on plain TCP, with or without STARTTLS, that
 * completes the TLS handshake and records whether a login reached it, and how.
 * For tests of what a real imapflow or nodemailer does, not what we pass them.
 */

/** The name `FAKE_MAIL_CERT` is valid for. */
export const FAKE_MAIL_HOST = "mail.fake.test";

/** One DER element: tag, length, content. */
function der(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  const n = body.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}
const sequence = (...parts: Buffer[]) => der(0x30, ...parts);
const oid = (hex: string) => der(0x06, Buffer.from(hex, "hex"));

/**
 * A self-signed certificate for `host`. Made per run, because a committed
 * private key is what the secret scan looks for, and by hand, because Node
 * cannot issue certificates and the openssl CLI differs between machines.
 */
function selfSignedCertificate(host: string): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const ecdsaWithSha256 = sequence(oid("2a8648ce3d040302"));
  const commonName = sequence(oid("550403"), der(0x0c, Buffer.from(host)));
  const name = sequence(der(0x31, commonName));
  const utcTime = (year: string) => der(0x17, Buffer.from(`${year}0101000000Z`));
  const altNames = sequence(der(0x82, Buffer.from(host)));
  const tbs = sequence(
    der(0xa0, der(0x02, Buffer.from([2]))), // version 3
    der(0x02, Buffer.from([1])), // serial number
    ecdsaWithSha256,
    name, // issuer
    sequence(utcTime("20"), utcTime("49")), // 2020 to 2049
    name, // subject
    publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, sequence(sequence(oid("551d11"), der(0x04, altNames))))
  );
  const signature = der(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey));
  const certificate = new X509Certificate(sequence(tbs, ecdsaWithSha256, signature));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: certificate.toString(),
  };
}

const { key: FAKE_MAIL_KEY, cert: certificate } = selfSignedCertificate(FAKE_MAIL_HOST);
/** Self-signed, valid for FAKE_MAIL_HOST. */
export const FAKE_MAIL_CERT = certificate;

export interface FakeMailServer {
  port: number;
  /** One entry per login that arrived. */
  logins: Array<"encrypted" | "plaintext">;
  close(): Promise<void>;
}

export async function startFakeMailServer(
  protocol: "imap" | "smtp",
  { offersStartTls }: { offersStartTls: boolean }
): Promise<FakeMailServer> {
  const logins: FakeMailServer["logins"] = [];
  const sockets = new Set<Socket>();

  const server: Server = createServer((plain) => {
    sockets.add(plain);
    plain.on("close", () => sockets.delete(plain));
    plain.on("error", () => {});

    let current: Socket = plain;
    let encrypted = false;
    let buffered = "";
    const send = (line: string) => current.write(`${line}\r\n`);
    const recordLogin = () => logins.push(encrypted ? "encrypted" : "plaintext");

    const onData = (chunk: Buffer) => {
      buffered += chunk.toString("latin1");
      let end: number;
      while ((end = buffered.indexOf("\r\n")) !== -1) {
        const line = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        if (protocol === "imap") imapLine(line);
        else smtpLine(line);
      }
    };

    const upgrade = () => {
      plain.removeListener("data", onData);
      buffered = "";
      const secure = new TLSSocket(plain, {
        isServer: true,
        key: FAKE_MAIL_KEY,
        cert: FAKE_MAIL_CERT,
      });
      // A client that rejects the certificate aborts the handshake.
      secure.on("error", () => {});
      secure.on("data", onData);
      current = secure;
      encrypted = true;
    };

    const imapLine = (line: string) => {
      const [tag, verb = ""] = line.split(" ");
      switch (verb.toUpperCase()) {
        case "CAPABILITY":
          send(
            `* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR${offersStartTls && !encrypted ? " STARTTLS" : ""}`
          );
          return send(`${tag} OK`);
        case "STARTTLS":
          send(`${tag} OK go`);
          return upgrade();
        case "AUTHENTICATE":
        case "LOGIN":
          recordLogin();
          return send(`${tag} OK`);
        case "LOGOUT":
          send("* BYE");
          return send(`${tag} OK`);
        case "LIST":
          send('* LIST () "/" "INBOX"');
          return send(`${tag} OK`);
        case "SELECT":
        case "EXAMINE":
          send("* 0 EXISTS");
          return send(`${tag} OK [READ-WRITE] done`);
        case "SEARCH":
        case "UID":
          send("* SEARCH");
          return send(`${tag} OK`);
        default:
          return send(`${tag} OK`);
      }
    };

    let receivingMessage = false;
    const smtpLine = (line: string) => {
      if (receivingMessage) {
        if (line !== ".") return;
        receivingMessage = false;
        return send("250 queued");
      }
      switch (line.split(" ")[0].toUpperCase()) {
        case "EHLO":
          send("250-fake.smtp");
          if (offersStartTls && !encrypted) send("250-STARTTLS");
          return send("250 AUTH PLAIN");
        case "STARTTLS":
          send("220 go");
          return upgrade();
        case "AUTH":
          recordLogin();
          return send("235 ok");
        case "DATA":
          receivingMessage = true;
          return send("354 go");
        case "QUIT":
          send("221 bye");
          return current.end();
        default:
          return send("250 ok");
      }
    };

    plain.on("data", onData);
    send(protocol === "imap" ? "* OK ready" : "220 fake.smtp ESMTP");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    logins,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
