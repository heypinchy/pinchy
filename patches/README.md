# Dependency patches

`pnpm` applies every patch listed under `pnpm.patchedDependencies` in the root
`package.json` during install (including the production `Dockerfile.pinchy`
build). Patches are a last resort for upstream bugs we cannot wait on; each one
must be minimal, commented in-place, and tracked for removal.

## `@assistant-ui__react@0.15.38.patch`

**What:** moves the `if (isComposing) return;` guard **before** the
`setText(e.target.value)` call in `ComposerPrimitive.Input`'s `onChange`.

**Why:** the composer textarea is a controlled input (`value = composer.text`).
Upstream 0.14.x/0.15.x calls `setText` on every `onChange` _before_ the isComposing
guard, so the runtime text — and therefore the controlled value — mutates while
an IME composition is active. Writing a controlled value back into the DOM
mid-composition aborts the browser's composition session and **freezes the chat
input**: typing an accented character via a dead-key sequence (e.g. `´` then `e`
→ `é`) leaves the field stuck, refusing further input and deletion.

0.12.x returned before `setText` and was safe. The regression rode in with the
0.12.26 → 0.14.11 bump (commit `f7823d907`) and is still present in 0.15.38
(reconfirmed when bumping to 0.15.38 — the `setText` call, now
`aui.composer.setText(…, { origin: "user" })`, still precedes the guard). The patch keeps
0.14's stale-ref recovery line intact, so dead keys that never emit
`compositionend` still sync. Re-patched from `0.14.24` to `0.15.38`; only the hunk offset and the renamed
`aui.composer.setText` call changed.

**Regression guard:** `packages/web/src/components/assistant-ui/__tests__/composer-ime-composition.test.tsx`
renders the real (un-mocked) primitive and asserts the runtime text is not
mutated during an active composition. It goes red on the unpatched dependency.

**Remove when:** assistant-ui ships a release where `onChange` does not call
`setText` during composition. Then bump to that version, delete this patch and
its `pnpm.patchedDependencies` entry, and keep the test as a guard. Tracked in
[#449](https://github.com/heypinchy/pinchy/issues/449).

**Upstream:** this is a regression from the fix for
[assistant-ui#3923](https://github.com/assistant-ui/assistant-ui/issues/3923)
(which made the mid-composition `setText` unconditional to recover dropped
`compositionend` events). The same code is on assistant-ui `main` at
`packages/react/src/primitives/composer/ComposerInput.tsx`. An upstream issue
proposing the guard reorder is pending.

## `openclaw-node@0.14.0.patch`

**What:** lets the `caps` client option through to the `connect` handshake
(`caps: this.options.caps || []` instead of a hard-coded `caps: []`), and adds
`caps?: string[]` to `OpenClawClientOptions`. Also ends a connection once: a
socket's `error` and `close` are one end, a socket that was open ends with its
`close`, and a socket a newer `connect()` replaced ends without touching the
new connection.

**Why:** OpenClaw 2026.9 hands a plugin approval only to a gateway client that
announced it can take one — the `plugin-approvals` capability, or one of
OpenClaw's own client ids (`canDeliverApprovals`). 2026.7 asked for the admin
or approvals scope alone. With no client announcing it, OpenClaw expires every
request on the spot, and each tool call pinchy-approvals gates fails with
"Plugin approval unavailable (no approval route)". Pinchy's options live in
`packages/web/src/server/openclaw-client-options.ts`.

Node's own WebSocket (undici 7, Node 24) reports a connection that is refused
or cut as `error` and then `close`; undici 6 (Node 22) sent only one of the
two for those. Unpatched, the client reconnects on each, so a gateway that dies leaves
two connections, the next time four, every event is handled once per
connection, and a client without an `error` listener throws.

**Regression guard:** `packages/web/src/__tests__/server/openclaw-client-options.test.ts`
connects the real client to a fake gateway and asserts the handshake carries
`caps: ["plugin-approvals"]`;
`packages/web/src/__tests__/server/openclaw-client-reconnect.test.ts` cuts and
refuses its connection and counts what reconnects. Both go red on the
unpatched dependency.

**Remove when:** openclaw-node ships a release with a `caps` option that also
ends a connection once (we maintain it). Then bump to that version, delete this
patch and its `pnpm.patchedDependencies` entry, and keep the tests as guards.
