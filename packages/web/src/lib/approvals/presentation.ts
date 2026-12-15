/**
 * Every decision about how the card presents a text, made once, on the
 * server, while the summary is built: whether a value is drawn whole or
 * previewed, where its preview ends, and where each part "Show full text"
 * reveals ends. The summary charges the draw budget for exactly those cuts and
 * stores them in the value's node (`Previewed` in `display.ts`); the card
 * draws what the node says and decides nothing.
 *
 * Both questions need knowledge that differs between environments. Whether a
 * value is a URL is answered by a URL parser, and Chromium's and WebKit's
 * accept hosts we refuse (`xn--a`, any invalid punycode label); where a
 * character ends is answered by Intl.Segmenter, which browsers before Firefox
 * 125 lack. Asked in the approver's browser, every such difference is a card
 * that draws more than the summary charged — a value priced as a 200-character
 * preview, drawn whole at 8,000 characters. Asked here, there is one answer:
 * Node's, which is also the parser the tools that fetch a URL use — except
 * for a label that does not decode, which Node answers one way or the other
 * depending on its release and we always refuse (`hasUndecodableLabel`).
 */
import { domainToUnicode } from "node:url";
import {
  PREVIEW_LEN,
  WHOLE_MAX,
  displayScalar,
  drawCost,
  type Previewed,
  type Shown,
} from "./display";

/** An email address: no whitespace, one `@`, nothing that makes it a list. */
const EMAIL_SHAPED = /^[^\s@<>,;/]+@([^\s@<>,;/:?#]+)$/u;

/**
 * A display name and the address in angle brackets after it, as the mail tool
 * accepts one (`parseSingleRecipient` in pinchy-email): quoted, with no `@`,
 * quote, backslash or bracket inside; or bare, with none of the characters
 * that would make it a second mailbox, a comment or a group. No line break
 * either way: a mailbox is one line.
 */
const MAILBOX = /^(?:"[^"\\@<>[\]\p{Cc}]*"\s?|[^<>"@,;:()[\]\\\p{Cc}]*)<([^<>]*)>$/u;

/**
 * The address a value names when the whole value is one mailbox, read the way
 * the mail tool reads it: trimmed, and taken out of `Name <…>`. `null` for
 * anything else — free text that merely holds an address included.
 */
export function mailboxAddress(text: string): string | null {
  const trimmed = text.trim();
  const named = MAILBOX.exec(trimmed);
  const address = named ? named[1].trim() : trimmed;
  return EMAIL_SHAPED.test(address) ? address : null;
}

/** The schemes the URL parser gives a host to, and the only ones a tool fetches. */
const SPECIAL_SCHEMES: ReadonlySet<string> = new Set([
  "ftp:",
  "file:",
  "http:",
  "https:",
  "ws:",
  "wss:",
]);
/** What the URL parser strips from both ends of its input: C0 controls and space. */
const URL_PADDING = /^[\u0000-\u0020]+|[\u0000-\u0020]+$/g;

/** A value the URL parser accepts, as it reads it. */
export interface UrlRead {
  /** The host the parser resolves — the one a tool connects to. */
  host: string;
  /**
   * Does the text show that host, literally, right after `scheme://`, with no
   * userinfo in front of it? Only then does a person read the host the URL
   * reaches.
   */
  showsHost: boolean;
  /** No whitespace once the parser's own padding is stripped: the whole value is the URL. */
  oneToken: boolean;
}

/**
 * Does a host the URL parser resolved hold a label that starts `xn--` and does
 * not decode (`xn--a`)? Up to Node 24.13 the parser refuses such a host; by
 * 24.22 it accepts one that is all ASCII, as Chromium and WebKit do. So ask
 * for the decoding itself: `domainToUnicode` leaves such a label as it is.
 * pinchy-email's `recipient.ts` asks the same (`recipient-domain-drift.test.ts`).
 */
export function hasUndecodableLabel(host: string): boolean {
  return domainToUnicode(host)
    .split(".")
    .some((label) => label.startsWith("xn--"));
}

/**
 * Reads `text` as a URL with the parser the tools use (`new URL`, WHATWG, as
 * Node implements it) — not with a pattern. The parser accepts far more than
 * `scheme://host`: no slashes (`https:fіrma.at`), one, backslashes,
 * percent-encoding, a leading control character it strips, tabs and line
 * breaks it drops. Every one of those reaches a host the text does not show
 * after `//`. `null` for text the parser refuses, for a host with a label that
 * does not decode (`hasUndecodableLabel`; `urlHostAsWritten` reads that one),
 * and for a scheme without a host (`mailto:`, `urn:`), which no tool fetches.
 */
export function readUrl(text: string): UrlRead | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!SPECIAL_SCHEMES.has(url.protocol) || hasUndecodableLabel(url.hostname)) return null;
  const stripped = text.replace(URL_PADDING, "");
  const shown = `${url.protocol}//${url.hostname}`;
  // ASCII case only: a non-ASCII letter that lowercases to an ASCII one (the
  // Kelvin sign) is not the letter it imitates.
  const head = stripped.slice(0, shown.length).replace(/[A-Z]/g, (c) => c.toLowerCase());
  const next = stripped.charAt(shown.length);
  return {
    host: url.hostname,
    showsHost:
      !url.username && !url.password && head === shown && (next === "" || "/?#:".includes(next)),
    oneToken: !/\s/u.test(stripped),
  };
}

/**
 * What a URL parser refuses in a host once it is percent-decoded: the
 * forbidden domain code points of the WHATWG URL standard.
 */
const FORBIDDEN_IN_HOST = /[\u0000-\u0020#%/:<>?@[\\\]^|\u007f]/;

/**
 * The host a URL spells that `readUrl` refuses but a browser opens. `readUrl`
 * refuses a host with a label that does not decode (`xn--a`); Chromium's,
 * WebKit's and newer Nodes' parsers check no such label in a host that is all
 * ASCII, so a link to it opens the host it spells. Read the way the parser reads
 * one — the WHATWG URL standard: padding stripped from both ends, every tab
 * and line break deleted, a scheme that has a host, then past any slashes
 * and backslashes and any userinfo, up to the port, path, query or fragment.
 * What follows the host does not matter: a space in the path, or words after
 * it, still opens it. Percent-decoded, as the parser decodes it. `null` for
 * anything else, and for a host a browser refuses too — one with a character
 * no host may hold, a port that is no number, or a non-ASCII letter, which
 * sends a browser through the full IDNA check that refuses `xn--a` as well.
 */
export function urlHostAsWritten(text: string): string | null {
  const input = text.replace(URL_PADDING, "").replace(/[\t\n\r]/g, "");
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(input);
  if (!scheme || !SPECIAL_SCHEMES.has(`${scheme[1].toLowerCase()}:`)) return null;
  const rest = input.slice(scheme[0].length);
  let host: string;
  if (scheme[1].toLowerCase() === "file") {
    // A file URL has a host only after exactly two slashes, and no userinfo
    // or port: an `@` or `:` in it is refused below.
    const file = /^[\\/]{2}([^\\/?#]*)/.exec(rest);
    if (!file || /^[A-Za-z][:|]$/.test(file[1])) return null;
    host = file[1];
  } else {
    const authority = /^[\\/]*([^\\/?#]*)/.exec(rest)![1];
    const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
    const colon = hostAndPort.indexOf(":");
    const port = colon === -1 ? "" : hostAndPort.slice(colon + 1);
    if (!/^[0-9]*$/.test(port) || Number(port) > 65_535) return null;
    host = colon === -1 ? hostAndPort : hostAndPort.slice(0, colon);
  }
  const decoded = host.replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) =>
    String.fromCharCode(parseInt(hex, 16))
  );
  if (decoded === "" || !/^[\x00-\x7f]*$/.test(decoded) || FORBIDDEN_IN_HOST.test(decoded)) {
    return null;
  }
  // Everything else Node checks as a browser does — a last label that reads
  // as a number makes the host an IPv4 address that must parse — so ask it,
  // with each label it would refuse to decode replaced by one it accepts.
  const decodable = decoded
    .split(".")
    .map((label) => (/^xn--/i.test(label) ? "a" : label))
    .join(".");
  return URL.canParse(`https://${decodable}/`) ? decoded : null;
}

/**
 * Is this value an email address or a URL — the shapes whose host is the
 * decision? Such a value is drawn whole up to WHOLE_MAX: a 217-character
 * address whose `@evil.com` sits past the cut reads as the familiar name its
 * local part spells. Only when the WHOLE value is one: a URL the parser
 * accepts with nothing after it (`readUrl`), or one mailbox
 * (`mailboxAddress`). Free text that merely begins with a URL — "https://… —
 * the new site is live" — is previewed like any text. Tested on the value's
 * own text: the note naming its host is a separate node (`SummaryNode`).
 */
export function isAddressShaped(text: string): boolean {
  return readUrl(text)?.oneToken === true || mailboxAddress(text) !== null;
}

/**
 * Is this text previewed, its end behind "Show full text"? `text` is a summary
 * string as stored — markers included — and `full` says whether it sits under
 * a recipient or target key (`FULL_VIEW_KEYS`), at any depth. Counted as
 * drawn: quoted where it would read as a literal (`displayScalar`). Any text
 * longer than PREVIEW_LEN is; a target, a recipient or an address only past
 * WHOLE_MAX.
 */
export function previewed(text: string, full: boolean): boolean {
  const length = [...displayScalar(text)].length;
  if (length <= PREVIEW_LEN) return false;
  return !((full || isAddressShaped(text)) && length <= WHOLE_MAX);
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** Nothing is drawn across these: no letter joins, no mark or flag reaches over one. */
const SPACING = new Set([" ", "\t", "\n"]);

/** Where the characters of a text, as a person reads them, begin. */
interface Characters {
  /** Does a character begin at offset `at` (0 < at < length)? */
  startsAt(at: number): boolean;
  /** The last offset after `floor` and at or before `at` where one begins, or -1. */
  lastStart(at: number, floor: number): number;
  /** Is offset `at` inside a `⟨…⟩` marker? Every `⟨` opens one Pinchy wrote. */
  insideMarker(at: number): boolean;
}

/**
 * The characters of `text` as a person reads them: its grapheme clusters
 * (UAX #29), read with the WHOLE text — never with a part of it. Whether two
 * regional indicators are one flag depends on how many stand before them in
 * their run, wherever before the part it began.
 *
 * Read once, front to back, into one flag per offset. Asked per offset
 * (`segments.containing`), the segmenter walks a run of regional indicators
 * back to its start on every question, and one 200,000-character run takes
 * 1.9 s to cut — on the server's one event loop.
 */
function characters(text: string): Characters {
  const starts = new Uint8Array(text.length + 1);
  for (const { index } of GRAPHEMES.segment(text)) starts[index] = 1;
  const marked = new Uint8Array(text.length + 1);
  let open = false;
  for (let at = 1; at <= text.length; at++) {
    const char = text.charAt(at - 1);
    if (char === "⟨") open = true;
    else if (char === "⟩") open = false;
    marked[at] = open ? 1 : 0;
  }
  return {
    startsAt: (at) => starts[at] === 1,
    lastStart(at, floor) {
      for (let index = at; index > floor; index--) if (starts[index] === 1) return index;
      return -1;
    },
    insideMarker: (at) => marked[at] === 1,
  };
}

/** Is the code point at `at` a regional indicator — half of a flag? */
function isIndicator(text: string, at: number): boolean {
  const code = text.codePointAt(at)!;
  return code >= 0x1f1e6 && code <= 0x1f1ff;
}

/**
 * Where a stretch of `text` from `start` that may reach as far as `limit`
 * (start < limit < text.length) ends. THE RULE: a cut changes nothing about
 * how the text on either side of it is drawn — each side draws exactly the
 * characters the whole text draws there, so what the parts show, one after
 * the other, is what the whole shows, and no part shows a sign the whole does
 * not. A cut between the two regional indicators of a flag would pair every
 * later indicator with the wrong partner: 🇦🇹🇩🇪🇺🇸 would read 🇹🇩 (Chad), 🇪🇺
 * and a lone S. So a stretch ends:
 *
 * 1. with `afterSpace`, after the last space, tab or line break that fits:
 *    nothing is drawn across one — no Arabic letter joins over it, no
 *    conjunct, accent or flag reaches over it. A cut inside a word changes
 *    the forms of the letters at it.
 * 2. Else between two characters as a person reads them (`characters`): a
 *    flag and its two indicators, a letter and its accents, a Hangul syllable
 *    and its jamo, a conjunct, an emoji with its skin tone stay together, as
 *    the whole text has them. Only a word longer than a part is cut here, and
 *    letters that join across the cut, as Arabic ones do, take the forms they
 *    have where a word ends and begins: the same letters, with the card's `…`
 *    beside them saying the word goes on.
 * 3. Else — one character alone costs more than a part, thousands of accents
 *    on one letter — inside it, at the last code point that fits, and never
 *    between the two indicators of a flag: it counts the indicators back to
 *    the start of their run, before `start` too, so the ones after the cut
 *    pair as they do in the whole text. Its two pieces still draw differently
 *    from the whole character, so the node records the cut as `inside`.
 *
 * Never inside a `⟨…⟩` marker. Right-to-left words need nothing here: the
 * card draws one part at a time, each held in stored order on its own
 * (`inStoredOrder`), so no reordering reaches across a cut.
 */
function partEnd(
  text: string,
  start: number,
  limit: number,
  chars: Characters,
  afterSpace: boolean
): number {
  if (afterSpace) {
    for (let at = limit; at > start; at--) {
      const spaced = SPACING.has(text.charAt(at - 1));
      if (spaced && chars.startsAt(at) && !chars.insideMarker(at)) return at;
    }
  }
  for (let at = chars.lastStart(limit, start); at > start; at = chars.lastStart(at - 1, start)) {
    if (!chars.insideMarker(at)) return at;
  }
  let end = limit;
  if (chars.insideMarker(end)) {
    const open = text.lastIndexOf("⟨", end - 1);
    if (open > start) end = open;
  }
  let indicators = 0;
  while (end - 2 * indicators >= 2 && isIndicator(text, end - 2 * indicators - 2)) indicators++;
  return indicators % 2 === 1 && end - 2 > start ? end - 2 : end;
}

/** A text as `displayScalar` draws it, without the quotes around it. */
function escaped(text: string, literal: boolean): string {
  return literal ? JSON.stringify(text).slice(1, -1) : text;
}

/**
 * The offset as far as which the code points of `text` from `start` fit in
 * `budget`, each costing `cost` of its drawn form — at least one code point,
 * so a stretch never comes out empty. Escaped per code point, so no cut falls
 * inside an escape of a text drawn quoted.
 */
function fit(
  text: string,
  start: number,
  budget: number,
  literal: boolean,
  cost: (drawn: string) => number
): number {
  let end = start;
  while (end < text.length) {
    const width = text.codePointAt(end)! > 0xffff ? 2 : 1;
    const spent = cost(escaped(text.slice(end, end + width), literal));
    if (spent > budget && end > start) break;
    budget -= spent;
    end += width;
  }
  return end;
}

/**
 * The text as the card shows it (`Shown`): the string itself where it is
 * drawn whole, or a `Previewed` node with every cut the card makes in it.
 *
 * - The preview is as much of the text as PREVIEW_LEN characters drawn hold
 *   (the opening quote of a text drawn quoted counts), cut back to a boundary
 *   between two characters as a person reads them (`partEnd`), so the preview
 *   of `Café` never ends `Cafe`, nor a flag in a lone regional indicator.
 * - Each part "Show full text" reveals is as much as one target drawn whole
 *   may cost, its characters at most WHOLE_MAX (`drawCost`), ending after a
 *   space where one fits. Drawn whole, one 200,000-character value of
 *   alternating Hebrew letters and digits blocked Chromium for 13–28 s, and
 *   again on every relayout.
 * - `inside` names every one of those cuts that falls inside one character —
 *   a character that alone costs more than the preview or a part — since its
 *   two pieces draw differently than the whole character, and the card says
 *   so.
 *
 * A text whose preview would hold all of it — one that grows past PREVIEW_LEN
 * only by the closing quote it is drawn with — is drawn whole.
 */
export function shownAs(text: string, full: boolean): Shown {
  if (!previewed(text, full)) return text;
  const literal = displayScalar(text) !== text;
  const quotes = literal ? 1 : 0;
  const limit = fit(text, 0, PREVIEW_LEN - quotes, literal, (drawn) => [...drawn].length);
  if (limit >= text.length) return text;
  const chars = characters(text);
  const preview = partEnd(text, 0, limit, chars, false);
  const parts: number[] = [];
  for (let start = 0; start < text.length; start = parts[parts.length - 1]) {
    const end = fit(text, start, WHOLE_MAX - 2 * quotes, literal, (drawn) => drawCost(drawn) - 1);
    parts.push(end < text.length ? partEnd(text, start, end, chars, true) : end);
  }
  const cuts = new Set([preview, ...parts.slice(0, -1)]);
  const inside = [...cuts].filter((at) => !chars.startsAt(at)).sort((a, b) => a - b);
  return { "@": "previewed", text, preview, parts, inside } satisfies Previewed;
}
