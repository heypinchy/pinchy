# Dependency patches

`pnpm` applies every patch listed under `pnpm.patchedDependencies` in the root
`package.json` during install (including the production `Dockerfile.pinchy`
build). Patches are a last resort for upstream bugs we cannot wait on; each one
must be minimal, commented in-place, and tracked for removal.

## `@assistant-ui__react@0.14.24.patch`

**What:** moves the `if (isComposing) return;` guard **before** the
`setText(e.target.value)` call in `ComposerPrimitive.Input`'s `onChange`.

**Why:** the composer textarea is a controlled input (`value = composer.text`).
Upstream 0.14.x calls `setText` on every `onChange` _before_ the isComposing
guard, so the runtime text — and therefore the controlled value — mutates while
an IME composition is active. Writing a controlled value back into the DOM
mid-composition aborts the browser's composition session and **freezes the chat
input**: typing an accented character via a dead-key sequence (e.g. `´` then `e`
→ `é`) leaves the field stuck, refusing further input and deletion.

0.12.x returned before `setText` and was safe. The regression rode in with the
0.12.26 → 0.14.11 bump (commit `f7823d907`) and is still present in 0.14.24
(reconfirmed during the 2026-06-30 dependency sweep — the `setText` call still
precedes the guard, just under minifier-renamed locals). The patch keeps
0.14's stale-ref recovery line intact, so dead keys that never emit
`compositionend` still sync. Re-patched from `0.14.11` to `0.14.24` in that
sweep; no other changes were needed beyond following the renamed locals.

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

**What:** two changes.

1. Lets the `caps` client option through to the `connect` handshake
   (`caps: this.options.caps || []` instead of a hard-coded `caps: []`), and adds
   `caps?: string[]` to `OpenClawClientOptions`.
2. Ends a failed gateway connection once. Node 22.24 (undici 6.29.2) fires
   `close` after `error` on a failed connect, and 0.14.0 reconnects on both, so
   each failure started two reconnect chains and left N live sockets: every
   gateway event reached Pinchy N times (duplicate chat replies) and a stale
   socket's `close` rejected requests pending on the live one. This is the
   `connect()` lifecycle of openclaw-node 0.15.1, ported to `dist/index.js` and
   `dist/index.mjs`: a per-socket `ended` flag (only the first of `error`/`close`
   is handled; an `error` after `open` is left to its `close`), `isSuperseded()`
   (a stale socket's `error`/`close` neither emits nor reconnects; its messages
   are not guarded, here or in 0.15.1), and a single `reconnectTimer`
   cleared by `cancelReconnect()` in `connect()`, `maybeReconnect()` and
   `disconnect()`. 0.15.1's other behaviour changes are deliberately not
   ported.

**Why:** OpenClaw 2026.9 hands a plugin approval only to a gateway client that
announced it can take one — the `plugin-approvals` capability, or one of
OpenClaw's own client ids (`canDeliverApprovals`). 2026.7 asked for the admin
or approvals scope alone. With no client announcing it, OpenClaw expires every
request on the spot, and each tool call pinchy-approvals gates fails with
"Plugin approval unavailable (no approval route)". Pinchy's options live in
`packages/web/src/server/openclaw-client-options.ts`.

**Regression guard:** `packages/web/src/__tests__/server/openclaw-client-options.test.ts`
connects the real client to a fake gateway and asserts the handshake carries
`caps: ["plugin-approvals"]`. It goes red on the unpatched dependency.
`packages/web/src/__tests__/server/openclaw-node-reconnect.test.ts` drives the
client with a WebSocket that fires `error` then `close`, and asserts one
reconnect, no events from a superseded socket, and no reconnect after
`disconnect()`.

**Remove when:** the branch moves to openclaw-node 0.15.1 or later (`main`
already has). Then delete this patch and its `pnpm.patchedDependencies` entry,
and keep the tests as guards.
