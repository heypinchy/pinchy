import { ImapFlow } from "imapflow";
import type { FetchMessageObject, ListResponse } from "imapflow";
import { simpleParser } from "mailparser";
import type { AddressObject, ParsedMail } from "mailparser";
import { connect as netConnect, type Socket } from "node:net";
import nodemailer from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer/index.js";
import { MAX_ATTACHMENT_BYTES, stripHtml } from "./email-adapter.js";
import type {
  EmailAdapter,
  EmailAttachment,
  EmailSummary,
  EmailFull,
  ListOptions,
  SearchOptions,
  ComposeOptions,
  Folder,
} from "./email-adapter.js";
import { splitMailbox } from "./recipient.js";
import { pinnedLookup, type PinnedTarget } from "./pinned-target.js";

export interface ImapAdapterOptions {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  username: string;
  password: string;
  security: "tls" | "starttls" | "none";
  // Optional display name so agent-sent mail arrives as
  // `Clemens Helm <clemens@example.com>` instead of a bare address. Passed to
  // nodemailer/MailComposer as the object form { name, address } rather than
  // string-concatenated, so RFC-2047 encoding/quoting of the display name
  // (umlauts, commas, etc.) is handled correctly by the library.
  senderName?: string;
  // The addresses Pinchy checked for imapHost / smtpHost when it handed out
  // these credentials (pinned-target.ts). The adapter connects to these and
  // never resolves the stored name itself — otherwise a resolver the name
  // points at could answer Pinchy's check with a public address and the
  // connect with an internal one (DNS rebinding). Missing means Pinchy checked
  // nothing, and the adapter refuses to connect (outside the mail-mock seam).
  imapTarget?: PinnedTarget;
  smtpTarget?: PinnedTarget;
  // Why Pinchy has no addresses for a host, when its lookup failed: the
  // refusal to connect then tells the agent whether to retry or to fix the
  // name. Absent on an older Pinchy that does not send the reason.
  lookupFailures?: MailLookupFailures;
}

export type MailLookupFailure = "no-answer" | "temporary";
export type MailLookupFailures = Partial<Record<"imapHost" | "smtpHost", MailLookupFailure>>;

export interface ImapMailbox {
  path: string;
  specialUse: string | undefined;
  flags: Set<string>;
}

// A single stored `security` field can't be simultaneously correct for IMAP
// (implicit-TLS 993) and SMTP (STARTTLS submission 587), so encryption mode is
// keyed off the standard port instead:
//   security === "none"        → TLS if offered    (secure:false, requireTLS:false)
//   implicit-TLS ports 993/465 → implicit TLS      (secure:true,  requireTLS:false)
//   any other port (143/587/25)→ STARTTLS required (secure:false, requireTLS:true)
// "none" only stops demanding encryption: a server that offers STARTTLS still
// gets it, and its certificate is checked like anywhere else.
const IMPLICIT_TLS_PORTS = new Set([993, 465]);
export function tlsModeForPort(
  port: number,
  security: string
): { secure: boolean; requireTLS: boolean } {
  if (security === "none") return { secure: false, requireTLS: false };
  const implicit = IMPLICIT_TLS_PORTS.has(port);
  return { secure: implicit, requireTLS: !implicit };
}

// IMAP UIDs are only unique within a single mailbox, so a message id must carry
// the mailbox path it belongs to — otherwise a UID from SENT looked up in INBOX
// resolves to the wrong message (or none). The mailbox path is base64url-encoded
// because real paths contain '.', '/', and spaces; the uid is a plain integer
// prefix so ids stay roughly human-readable.
export function encodeMessageId(mailboxPath: string, uid: number): string {
  return `${uid}@${Buffer.from(mailboxPath, "utf8").toString("base64url")}`;
}

// Inverse of encodeMessageId. BACKWARD-COMPAT: a bare integer string (no '@')
// is a legacy id from before folder-encoding (or a canned E2E id) and is
// treated as an INBOX uid. Splits on the FIRST '@' so the base64url tail is
// decoded intact.
export function decodeMessageId(id: string): {
  mailboxPath: string;
  uid: number;
} {
  const at = id.indexOf("@");
  if (at === -1) {
    return { mailboxPath: "INBOX", uid: Number(id) };
  }
  const uid = Number(id.slice(0, at));
  const mailboxPath = Buffer.from(id.slice(at + 1), "base64url").toString("utf8");
  return { mailboxPath, uid };
}

// RFC 6154 SPECIAL-USE attributes, mapped to our canonical folders. There is
// no \Inbox SPECIAL-USE flag — INBOX is always the literal mailbox path
// "INBOX", so it is handled separately below rather than through this table.
const SPECIAL_USE_TO_FOLDER: Record<string, Exclude<Folder, "INBOX">> = {
  "\\Sent": "SENT",
  "\\Drafts": "DRAFTS",
  "\\Trash": "TRASH",
  "\\Junk": "SPAM",
};

// Name heuristics for servers that don't advertise SPECIAL-USE, covering
// common English variants and a few localized (e.g. German) names.
const NAME_HEURISTICS: Record<Exclude<Folder, "INBOX">, RegExp> = {
  SENT: /^(sent|sent items|sent mail|gesendet)$/i,
  DRAFTS: /^(drafts?|entwürfe)$/i,
  TRASH: /^(trash|bin|deleted|deleted items|deleted messages|papierkorb)$/i,
  SPAM: /^(spam|junk|junk e-?mail)$/i,
};

// Resolves each canonical Folder to the real server mailbox path. Prefers
// RFC 6154 SPECIAL-USE flags (authoritative, server-declared intent) and
// falls back to a case-insensitive name match against common English and
// localized folder names. INBOX is always the literal "INBOX". A folder that
// matches neither is left unset rather than guessed — callers must handle a
// missing key explicitly instead of silently operating on the wrong mailbox.
export function resolveFolders(mailboxes: ImapMailbox[]): Partial<Record<Folder, string>> {
  const result: Partial<Record<Folder, string>> = { INBOX: "INBOX" };

  for (const box of mailboxes) {
    if (box.path.toUpperCase() === "INBOX") continue;

    const bySpecialUse = box.specialUse ? SPECIAL_USE_TO_FOLDER[box.specialUse] : undefined;
    if (bySpecialUse && !result[bySpecialUse]) {
      result[bySpecialUse] = box.path;
      continue;
    }
  }

  for (const box of mailboxes) {
    if (box.path.toUpperCase() === "INBOX") continue;

    // Match the LAST path segment, not the full path, so hierarchical/prefixed
    // mailboxes like Dovecot's "INBOX.Sent" or "INBOX/Sent Items" still match
    // the anchored heuristics. ImapMailbox carries only `path`, so split on
    // both common hierarchy delimiters ('.' and '/').
    const leaf = box.path.split(/[./]/).pop() ?? box.path;

    for (const folder of Object.keys(NAME_HEURISTICS) as Array<Exclude<Folder, "INBOX">>) {
      if (result[folder]) continue;
      if (NAME_HEURISTICS[folder].test(leaf)) {
        result[folder] = box.path;
      }
    }
  }

  return result;
}

const DEFAULT_LIMIT = 20;
const MS_PER_DAY = 86_400_000;

// Bounds what fetchParsed() will pull over the wire. `{ source: true }`
// downloads the ENTIRE RFC822 message — every attachment's bytes included —
// and hands it to mailparser, so without a cap a single huge message can
// exhaust the plugin's memory (#1093). Graph (Content-Length) and Gmail (the
// part-listing `size` field) can price one attachment before downloading it;
// IMAP can only price the whole message, via RFC822.SIZE. So this gate is
// coarser: a message over the cap is refused even when the attachment
// actually being requested is 1 KB. Matching a BODYSTRUCTURE node back to the
// id mailparser assigns in `parsed.attachments` is the finer fix, tracked in
// #1093 rather than attempted here. Both read() and getAttachment() go
// through fetchParsed(), so one gate covers both.
//
// TWICE MAX_ATTACHMENT_BYTES, and the factor is the point: RFC822.SIZE counts
// bytes on the wire while MAX_ATTACHMENT_BYTES counts DECODED ones. base64
// inflates an attachment to ~1.37× (4/3 plus CRLF folding) and the message
// carries headers and a body on top, so a cap equal to MAX_ATTACHMENT_BYTES
// would refuse a 20 MB PDF that the Gmail and Graph paths both deliver.
//
// Best-effort, like the sibling adapters' prechecks: a missing RFC822.SIZE
// falls straight through to the real fetch, and index.ts's post-download
// check on the returned buffer stays the authoritative per-attachment guard.
export const MAX_MESSAGE_BYTES = MAX_ATTACHMENT_BYTES * 2;

// Maps the structured SearchOptions DSL to an imapflow SearchObject. Pure and
// deterministic: `now` is supplied by the caller (never read internally via
// Date.now()/new Date()) so `sinceDays` resolves to an exact, testable date.
// `folder` and `limit` are NOT search criteria — they drive mailbox selection
// and result slicing in the search()/list() methods, not the IMAP SEARCH
// command itself.
export function buildImapSearch(opts: SearchOptions, now: Date): Record<string, unknown> {
  const criteria: Record<string, unknown> = {};
  if (opts.from) criteria.from = opts.from;
  if (opts.to) criteria.to = opts.to;
  if (opts.subject) criteria.subject = opts.subject;
  if (opts.text) criteria.body = opts.text;
  if (opts.unread === true) criteria.seen = false;
  if (opts.unread === false) criteria.seen = true;
  if (opts.sinceDays != null) {
    criteria.since = new Date(now.getTime() - opts.sinceDays * MS_PER_DAY);
  }
  return criteria;
}

const SNIPPET_LENGTH = 200;

// mailparser types to/cc as a single AddressObject OR an array of them (one
// per repeated To:/Cc: header line). Both siblings only ever see a single
// combined address string from their provider APIs, so this collapses either
// shape into the same ".text" rendering convention used elsewhere.
function addressText(addr: AddressObject | AddressObject[] | undefined): string {
  if (!addr) return "";
  return Array.isArray(addr) ? addr.map((a) => a.text).join(", ") : addr.text;
}

// First ~200 chars of the body, whitespace-collapsed onto a single line —
// matches the short, single-line preview shape Gmail's snippet and Graph's
// bodyPreview already give us natively.
function makeSnippet(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  return collapsed.slice(0, SNIPPET_LENGTH);
}

function extractBody(parsed: ParsedMail): string {
  if (parsed.text) return parsed.text;
  if (parsed.html) return stripHtml(parsed.html);
  return "";
}

function toAttachments(parsed: ParsedMail): EmailAttachment[] {
  return parsed.attachments.map((a, i) => ({
    id: a.contentId ?? a.cid ?? String(i),
    filename: a.filename ?? "",
    mimeType: a.contentType,
    size: a.size,
  }));
}

// Guards against MIME/SMTP header injection via CR/LF in a header value —
// e.g. `to: "victim@example.com\r\nBcc: attacker@evil.com"` could otherwise
// inject an extra header line. The Gmail adapter's buildRawMessage() strips
// CR/LF/NUL silently before composing its raw message; IMAP instead throws a
// clear error so a caller passing attacker-controlled input finds out rather
// than having it silently rewritten out from under it.
function assertNoHeaderInjection(field: string, value: string): void {
  if (/[\r\n]/.test(value)) {
    throw new Error(
      `${field} contains a line break, which is not allowed (possible header injection attempt)`
    );
  }
}

// The recipient as nodemailer/MailComposer take it: `{ name, address }` when
// there is a display name, so the library encodes the name (RFC 2047) instead
// of re-parsing `Name <address>` as an address list; the bare address otherwise.
function recipientField(to: string): string | { name: string; address: string } {
  const { name, address } = splitMailbox(to);
  return name ? { name, address } : address;
}

function assertComposeOptionsSafe(opts: ComposeOptions): void {
  assertNoHeaderInjection("to", opts.to);
  assertNoHeaderInjection("subject", opts.subject);
  // replyTo is model/agent-controllable and flows into the In-Reply-To header,
  // so it gets the same throw-don't-rewrite treatment as to/subject.
  if (opts.replyTo !== undefined) {
    assertNoHeaderInjection("replyTo", opts.replyTo);
  }
}

function toSummary(m: FetchMessageObject, path: string): EmailSummary {
  const envelope = m.envelope;
  return {
    id: encodeMessageId(path, m.uid),
    from: envelope?.from?.[0]?.address ?? "",
    to: envelope?.to?.map((a) => a.address ?? "").join(", ") ?? "",
    subject: envelope?.subject ?? "",
    date: toIsoDate(envelope?.date),
    snippet: "",
    unread: !(m.flags?.has("\\Seen") ?? false),
  };
}

// imapflow passes a Date header it could not parse through as its raw string;
// a blank date beats a RangeError that fails the whole listing.
function toIsoDate(value: Date | string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

// Default IMAP/SMTP ports for the GreenMail E2E mock, used only when the
// corresponding _MOCK_HOST env var is set but its _MOCK_PORT sibling isn't.
const DEFAULT_IMAP_MOCK_PORT = 3143;
const DEFAULT_SMTP_MOCK_PORT = 3025;

// Resolved connection settings for a single protocol (IMAP or SMTP): host,
// port, and TLS mode, after applying an env-based mock override on top of
// this.opts. OFF by default — production always uses the stored host/port with
// port-derived TLS; the override only fires when the matching *_MOCK_HOST env
// var AND the explicit PINCHY_INSECURE_MAIL_MOCK opt-in flag are both set
// (e.g. by the E2E GreenMail compose overlay).
interface ResolvedConnection {
  host: string;
  port: number;
  secure: boolean;
  // Require the STARTTLS upgrade instead of continuing in plaintext when the
  // server does not offer it (imapflow's default is opportunistic).
  doSTARTTLS: boolean | undefined;
  // Where the socket goes; the name above stays the TLS SNI and certificate
  // name. Undefined only on the mail-mock seam, which never connects to the
  // stored host.
  target?: PinnedTarget;
}

const CONNECTION_TIMEOUT_MS = 10_000;

function requireTarget(
  target: PinnedTarget | undefined,
  field: string,
  host: string,
  failure: MailLookupFailure | undefined
) {
  if (target) return target;
  const refusal = `so the email tools will not connect to ${field} "${host}".`;
  if (failure === "temporary") {
    throw new Error(
      `pinchy-email: Pinchy's DNS lookup for ${field} "${host}" failed for a moment, ` +
        `${refusal} Try again shortly.`
    );
  }
  if (failure === "no-answer") {
    throw new Error(
      `pinchy-email: ${field} "${host}" does not resolve for Pinchy, ${refusal} ` +
        "Check the host name in the connection's settings."
    );
  }
  // Neither addresses nor a reason: a Pinchy older than this plugin, which
  // sends neither.
  throw new Error(
    `pinchy-email: Pinchy did not send the addresses it checked for ${field} "${host}", ` +
      `${refusal} Pinchy and its agent runtime (the openclaw container) are most likely on ` +
      "different versions — run both from the same Pinchy release."
  );
}

// nodemailer resolves the host itself (resolve4/resolve6, then lookup) and
// has no lookup hook, so the plugin opens the socket for it: to the checked
// addresses, with Node's per-address fallback across the set. The socket is
// handed over plain — nodemailer runs implicit TLS or STARTTLS on top of it
// itself, with the host name as SNI, exactly as for a socket it opened.
function pinnedSmtpSocket(target: PinnedTarget) {
  return (
    options: { host?: string; port?: number | string },
    callback: (err: Error | null, socketOptions?: { connection: Socket }) => void
  ): void => {
    const socket = netConnect({
      host: options.host,
      // nodemailer always fills the port in (its default for the mode) before
      // it asks for a socket.
      port: Number(options.port),
      lookup: pinnedLookup(target) as never,
      autoSelectFamily: true,
    });
    let settled = false;
    const settle = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("error", settle);
      if (err) {
        socket.destroy();
        callback(err);
      } else {
        callback(null, { connection: socket });
      }
    };
    const timer = setTimeout(
      () => settle(new Error(`Connection timeout to ${options.host}:${options.port}`)),
      CONNECTION_TIMEOUT_MS
    );
    socket.once("connect", () => settle(null));
    socket.on("error", settle);
  };
}

// SMTP-specific resolved connection: adds requireTLS (STARTTLS), which has
// no IMAP equivalent.
interface ResolvedSmtpConnection extends Omit<ResolvedConnection, "doSTARTTLS"> {
  requireTLS: boolean;
}

export class ImapAdapter implements EmailAdapter {
  constructor(private opts: ImapAdapterOptions) {}

  // Builds the From value for sendMail()/MailComposer(): an { name, address }
  // object when a sender display name is configured, or the bare username
  // string otherwise. The object form is required (not string concatenation)
  // so nodemailer/MailComposer RFC-2047-encode and quote the display name
  // correctly (umlauts, commas, etc.).
  private fromField(): string | { name: string; address: string } {
    if (!this.opts.senderName) return this.opts.username;
    assertNoHeaderInjection("senderName", this.opts.senderName);
    return { name: this.opts.senderName, address: this.opts.username };
  }

  // Resolves the effective IMAP connection: this.opts, unless the insecure mock
  // seam is explicitly opted into. The seam fires ONLY when BOTH IMAP_MOCK_HOST
  // AND PINCHY_INSECURE_MAIL_MOCK==="1" are set — then host/port come from
  // IMAP_MOCK_HOST/IMAP_MOCK_PORT (defaulting to GreenMail's 3143) and secure is
  // forced to false (GreenMail's plain IMAP listener has no TLS). The explicit
  // flag prevents a stray *_MOCK_HOST in production from silently downgrading
  // TLS and redirecting credentials to an attacker-controlled host; a mock host
  // WITHOUT the flag is ignored and the real stored connection is used.
  private resolveImapConnection(): ResolvedConnection {
    const mockHost = process.env.IMAP_MOCK_HOST;
    if (mockHost && process.env.PINCHY_INSECURE_MAIL_MOCK === "1") {
      return {
        host: mockHost,
        port: Number(process.env.IMAP_MOCK_PORT ?? DEFAULT_IMAP_MOCK_PORT),
        secure: false,
        doSTARTTLS: false,
      };
    }
    const mode = tlsModeForPort(this.opts.imapPort, this.opts.security);
    return {
      host: this.opts.imapHost,
      port: this.opts.imapPort,
      secure: mode.secure,
      // undefined (not false) keeps STARTTLS opportunistic where it is not required.
      doSTARTTLS: mode.requireTLS ? true : undefined,
      target: requireTarget(
        this.opts.imapTarget,
        "the IMAP host",
        this.opts.imapHost,
        this.opts.lookupFailures?.imapHost
      ),
    };
  }

  // Resolves the effective SMTP connection: this.opts, unless the insecure mock
  // seam is explicitly opted into. The seam fires ONLY when BOTH SMTP_MOCK_HOST
  // AND PINCHY_INSECURE_MAIL_MOCK==="1" are set — then host/port come from
  // SMTP_MOCK_HOST/SMTP_MOCK_PORT (defaulting to GreenMail's 3025) and
  // secure/requireTLS are both forced off (GreenMail's plain SMTP listener has
  // no TLS/STARTTLS). The explicit flag prevents a stray *_MOCK_HOST in
  // production from silently downgrading TLS and redirecting credentials; a
  // mock host WITHOUT the flag is ignored and the real stored connection used.
  private resolveSmtpConnection(): ResolvedSmtpConnection {
    const mockHost = process.env.SMTP_MOCK_HOST;
    if (mockHost && process.env.PINCHY_INSECURE_MAIL_MOCK === "1") {
      return {
        host: mockHost,
        port: Number(process.env.SMTP_MOCK_PORT ?? DEFAULT_SMTP_MOCK_PORT),
        secure: false,
        requireTLS: false,
      };
    }
    return {
      host: this.opts.smtpHost,
      port: this.opts.smtpPort,
      ...tlsModeForPort(this.opts.smtpPort, this.opts.security),
      target: requireTarget(
        this.opts.smtpTarget,
        "the SMTP host",
        this.opts.smtpHost,
        this.opts.lookupFailures?.smtpHost
      ),
    };
  }

  private async withClient<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const conn = this.resolveImapConnection();
    const client = new ImapFlow({
      host: conn.host,
      port: conn.port,
      secure: conn.secure,
      doSTARTTLS: conn.doSTARTTLS,
      auth: {
        user: this.opts.username,
        pass: this.opts.password,
      },
      logger: false,
      // Bound the connection so a firewalled/dead host can't hang an agent tool
      // call on imapflow's ~90s default — same bounds as the test-connection
      // probe (packages/web/src/lib/integrations/imap-probe.ts).
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      // imapflow does no DNS of its own: it passes these to net/tls.connect,
      // whose lookup then answers the checked addresses. The host name stays
      // the servername (SNI and certificate check).
      ...(conn.target
        ? { tls: { lookup: pinnedLookup(conn.target), autoSelectFamily: true } as never }
        : {}),
    });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.logout();
    }
  }

  // Resolves a canonical Folder to a real mailbox path on the server. Throws
  // when the folder can't be resolved rather than silently falling back to
  // the wrong mailbox — INBOX always resolves via resolveFolders().
  private async resolveMailboxPath(client: ImapFlow, folder: Folder): Promise<string> {
    const mailboxes = (await client.list()) as ListResponse[];
    const resolved = resolveFolders(
      mailboxes.map((box) => ({
        path: box.path,
        specialUse: box.specialUse,
        flags: box.flags,
      }))
    );
    const path = resolved[folder];
    if (!path) {
      throw new Error(`folder ${folder} not found on server`);
    }
    return path;
  }

  private async fetchSummaries(
    client: ImapFlow,
    path: string,
    criteria: Record<string, unknown>,
    limit: number
  ): Promise<EmailSummary[]> {
    await client.mailboxOpen(path);
    const uids = await client.search(criteria, { uid: true });
    if (!uids || uids.length === 0) return [];

    // Newest first: UIDs generally increase with arrival order, and the
    // sibling adapters (Gmail/Graph) both return newest-first by default.
    const sorted = [...uids].sort((a, b) => b - a);
    const wanted = sorted.slice(0, limit);

    const summaries: EmailSummary[] = [];
    for await (const msg of client.fetch(wanted, { envelope: true, flags: true }, { uid: true })) {
      summaries.push(toSummary(msg, path));
    }
    // Ids are now folder-encoded, so sort on the decoded uid (newest first)
    // rather than the raw id string.
    summaries.sort((a, b) => decodeMessageId(b.id).uid - decodeMessageId(a.id).uid);
    return summaries.slice(0, limit);
  }

  async list(opts: ListOptions): Promise<EmailSummary[]> {
    const folder = opts.folder ?? "INBOX";
    const limit = opts.limit ?? DEFAULT_LIMIT;
    const criteria: Record<string, unknown> = opts.unreadOnly ? { seen: false } : { all: true };
    return this.withClient(async (client) => {
      const path = await this.resolveMailboxPath(client, folder);
      return this.fetchSummaries(client, path, criteria, limit);
    });
  }

  // Fetches and parses a message by its folder-encoded id. The id carries the
  // mailbox path (IMAP UIDs are only unique within a mailbox), so this opens
  // the message's own mailbox rather than hardcoding INBOX — a UID from SENT
  // must be looked up in SENT, not INBOX. Legacy bare-integer ids decode to
  // INBOX for backward compatibility (see decodeMessageId).
  private async fetchParsed(
    client: ImapFlow,
    id: string
  ): Promise<{ parsed: ParsedMail; unread: boolean }> {
    const decoded = decodeMessageId(id);
    await client.mailboxOpen(decoded.mailboxPath);

    // Price the message before paying for `{ source: true }` below, which
    // downloads and fully parses the ENTIRE message — every attachment's
    // bytes included — into memory. This costs one extra FETCH round-trip on
    // every read: asking for RFC822.SIZE is the only way to learn a message's
    // size without downloading it, and a combined fetch would already have
    // paid for the body. See MAX_MESSAGE_BYTES above for why the gate is
    // message-level rather than per-attachment, and why it's best-effort.
    const sizeCheck = await client.fetchOne(decoded.uid, { size: true }, { uid: true });
    if (sizeCheck && sizeCheck.size != null && sizeCheck.size > MAX_MESSAGE_BYTES) {
      const declaredMb = (sizeCheck.size / 1024 / 1024).toFixed(1);
      const maxMb = (MAX_MESSAGE_BYTES / 1024 / 1024).toFixed(1);
      // There is nothing to retry here, so say what still works instead of
      // leaving the model to guess: list/search read envelopes, not bodies,
      // and are unaffected by the message's size.
      throw new Error(
        `Message ${id} is too large to fetch: ${declaredMb} MB on the wire, and the limit ` +
          `is ${maxMb} MB. Its sender, subject and date are still available through ` +
          `email_list and email_search.`
      );
    }

    const msg = await client.fetchOne(decoded.uid, { source: true, flags: true }, { uid: true });
    if (!msg || !msg.source) {
      throw new Error(`message ${id} not found`);
    }
    const parsed = await simpleParser(msg.source);
    const unread = !(msg.flags?.has("\\Seen") ?? false);
    return { parsed, unread };
  }

  async read(id: string): Promise<EmailFull> {
    return this.withClient(async (client) => {
      const { parsed, unread } = await this.fetchParsed(client, id);
      const body = extractBody(parsed);
      return {
        id,
        from: parsed.from?.text ?? "",
        to: addressText(parsed.to),
        cc: addressText(parsed.cc),
        subject: parsed.subject ?? "",
        date: parsed.date?.toISOString() ?? "",
        snippet: makeSnippet(body),
        unread,
        body,
        attachments: toAttachments(parsed),
      };
    });
  }

  async search(opts: SearchOptions): Promise<EmailSummary[]> {
    const folder = opts.folder ?? "INBOX";
    const limit = opts.limit ?? DEFAULT_LIMIT;
    const criteria = buildImapSearch(opts, new Date());
    return this.withClient(async (client) => {
      const path = await this.resolveMailboxPath(client, folder);
      return this.fetchSummaries(client, path, criteria, limit);
    });
  }

  // Builds a draft as a raw RFC822 message and APPENDs it directly to the
  // server's DRAFTS mailbox with the \Draft flag — there is no IMAP "create
  // draft" verb, APPEND is how every IMAP client does this. Unlike Gmail/
  // Graph, an unresolvable DRAFTS folder is a hard error (v1 behavior): we
  // don't guess at a fallback mailbox to file a draft into.
  async draft(opts: ComposeOptions): Promise<{ draftId: string }> {
    assertComposeOptionsSafe(opts);
    const from = this.fromField();

    const raw = await new MailComposer({
      from,
      to: recipientField(opts.to),
      subject: opts.subject,
      text: opts.body,
      ...(opts.replyTo ? { inReplyTo: opts.replyTo } : {}),
    })
      .compile()
      .build();

    return this.withClient(async (client) => {
      const draftsPath = await this.resolveMailboxPath(client, "DRAFTS");
      const res = await client.append(draftsPath, raw, ["\\Draft"]);
      // imapflow's append() resolves to `AppendResponseObject | false`; `uid`
      // is only present when the server advertises the UIDPLUS extension. Fall
      // back to a stable non-empty id (the destination path) rather than
      // fabricating a fake numeric uid when the server doesn't report one.
      const uid = res && typeof res === "object" ? res.uid : undefined;
      return { draftId: uid != null ? String(uid) : draftsPath };
    });
  }

  // Sends via SMTP using nodemailer, independent of the IMAP connection used
  // by the other methods (IMAP has no "send" verb — SMTP is the wire protocol
  // that actually delivers mail).
  async send(opts: ComposeOptions): Promise<{ messageId: string | null }> {
    assertComposeOptionsSafe(opts);
    const from = this.fromField();

    const conn = this.resolveSmtpConnection();
    const transport = nodemailer.createTransport({
      host: conn.host,
      port: conn.port,
      secure: conn.secure,
      requireTLS: conn.requireTLS,
      auth: {
        user: this.opts.username,
        pass: this.opts.password,
      },
      // Bound the SMTP send so a dead host can't hang an agent tool call on
      // nodemailer's ~2min default — mirrors imap-probe.ts.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      ...(conn.target ? { getSocket: pinnedSmtpSocket(conn.target) } : {}),
    });
    let messageId: string | null;
    try {
      const info = await transport.sendMail({
        from,
        to: recipientField(opts.to),
        subject: opts.subject,
        text: opts.body,
        ...(opts.replyTo ? { inReplyTo: opts.replyTo } : {}),
      });
      messageId = info.messageId ?? null;
    } finally {
      transport.close?.();
    }

    // Best-effort: file a copy of the sent message into the Sent mailbox so
    // agent-sent mail appears in Sent and in search({folder:"SENT"}) — IMAP
    // APPEND is the standard way clients do this (there is no server-side "save
    // to Sent" hook on the SMTP path). Wrapped in try/catch because it must
    // never fail or alter the send: an unresolvable Sent folder or a rejected
    // APPEND leaves the already-delivered message untouched.
    try {
      const raw = await new MailComposer({
        from,
        to: recipientField(opts.to),
        subject: opts.subject,
        text: opts.body,
        ...(opts.replyTo ? { inReplyTo: opts.replyTo } : {}),
      })
        .compile()
        .build();

      await this.withClient(async (client) => {
        const sentPath = await this.resolveMailboxPath(client, "SENT");
        await client.append(sentPath, raw, ["\\Seen"]);
      });
    } catch {
      // Swallow: archiving to Sent is best-effort and must not fail the send.
    }

    return { messageId };
  }

  // No per-attachment size precheck is possible here, unlike Graph and Gmail:
  // by the time fetchParsed() returns, mailparser has already decoded every
  // part. Learning one part's size beforehand would mean walking BODYSTRUCTURE
  // and matching a node back to the id mailparser assigns below — see #1093.
  // The message-level gate in fetchParsed() (MAX_MESSAGE_BYTES) is what bounds
  // this path; index.ts's post-download `data.length` check stays the
  // authoritative per-attachment guard.
  async getAttachment(
    messageId: string,
    attachmentId: string
  ): Promise<{ filename: string; mimeType: string; data: Buffer }> {
    return this.withClient(async (client) => {
      const { parsed } = await this.fetchParsed(client, messageId);
      const match = parsed.attachments.find(
        (a, i) => (a.contentId ?? a.cid ?? String(i)) === attachmentId
      );
      if (!match) {
        throw new Error(`attachment ${attachmentId} not found`);
      }
      return {
        filename: match.filename ?? "",
        mimeType: match.contentType,
        data: match.content,
      };
    });
  }
}
