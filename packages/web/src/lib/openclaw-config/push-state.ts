// Process-wide state for `pushConfigInBackground` coroutines: how many are in
// flight, and which generation is the newest. Both must be shared by every
// module instance in the process, which is what puts them on globalThis (see
// the note at the bottom of this comment).
//
// Why: config pushes are fire-and-forget, and under OC 5.3's `config.apply`
// rate-limit (~3 calls / 45 s) a push coroutine can be PARKED for 33–53 s
// waiting out the advertised window. During that gap the config change — e.g.
// a freshly-granted `plugins.entries.pinchy-email.config.agents.<id>` block —
// is not yet in OC's runtime, but nothing observable said so: OC stays
// connected, `/api/health/openclaw` reports `connected: true`, the E2E
// stability gates pass, and the suite dispatches a chat whose run snapshots
// its tool list WITHOUT the pending change. The agent then answers
// "I can't use the tool email_list … it isn't available" (the email/odoo/web/
// telegram dispatch-probe flake class, sibling of heypinchy/pinchy#464).
//
// This tracker makes "a config push is still in flight" observable.
// `/api/health/openclaw` reports it as `configPushesPending`, and the E2E
// stability gates require it to be 0 before declaring OC stable.
//
// globalThis-backed for the same reason as `server/openclaw-client.ts`:
// Next.js API routes (which serve the health endpoint) and the custom server
// (which also triggers regenerates) load SEPARATE instances of this module, so
// a plain module-level counter would give the route a counter the server's
// pushes never touch.
//
// Measured, not assumed — a module-load probe in `write.ts` on the dev stack
// printed two instance ids under ONE pid: the first at server boot (custom
// server, `node --import tsx server.ts`), the second on the first request to an
// API route that imports it (Next's route registry). Same process, same
// globalThis, two module instances. That is why `generation` lives here too:
// with a module-level counter each instance mints 1, 2, 3… in private, so a
// route push cannot supersede a server push and both reach `config.apply` —
// the restart storm the generation guard exists to stop (#193).

import type { SecretsBundle } from "@/lib/openclaw-secrets";

interface ConfigPushState {
  pending: number;
  generation: number;
  /** Pending follow-up regenerate for a stranded shrink (see scheduleShrinkResume). */
  shrinkResume: ReturnType<typeof setTimeout> | undefined;
  /**
   * Start sequence of the newest full regenerate whose stranded shrink the
   * pending follow-up stands for (see cancelShrinkResume).
   */
  shrinkResumeSeq: number;
  /** Last start sequence handed out by nextRegenerateSequence. */
  regenerateSeq: number;
  /**
   * Calls to regenerateOpenClawConfig not yet served by a run, and whether all
   * of them were shrink follow-ups (see noteRegenerateCall).
   */
  unservedCalls: { followUpOnly: boolean } | undefined;
  /** See recordWrittenSecrets. */
  writtenSecretsShape: SecretsBundle | undefined;
  /** See last-good-bound.ts. Undefined until this process loaded it. */
  lastGoodBound: LastGoodBound | undefined;
  /**
   * Start sequence of the newest push that gave up on a change OpenClaw has to
   * hear about, 0 when none (see noteUndeliveredConfigChange).
   */
  undeliveredSeq: number;
  /**
   * Start sequence of the newest full regenerate whose config reached
   * OpenClaw, 0 before any (see noteFullRegenerateDelivered).
   */
  deliveredSeq: number;
  /** See noteFileOnlyDelivery. */
  fileOnlyDelivery: boolean;
  /** Generations of the push coroutines in flight (see newestPushInFlight). */
  inFlightGenerations: Set<number>;
  /** Pending follow-up regenerate for a file-only delivery (scheduleFileOnlyFollowUp). */
  fileOnlyFollowUp: ReturnType<typeof setTimeout> | undefined;
  /** Follow-ups fired for the pending file-only delivery (sets the backoff). */
  fileOnlyFollowUps: number;
  /** The config write a push has in flight, settled either way (see trackConfigWrite). */
  configWrite: Promise<void> | undefined;
  /** The config.get hash the write in flight was sent against (see trackConfigWrite). */
  configWriteBaseHash: string | undefined;
  /** Settles when the next generation is claimed (see nextGenerationClaimed). */
  generationClaimed: { promise: Promise<void>; resolve: () => void } | undefined;
}

/**
 * The largest openclaw.json OpenClaw may still hold as last-known-good, in
 * UTF-8 bytes, and what the Pinchy-owned file that survives a restart says
 * (0: no such file). See last-good-bound.ts.
 */
export interface LastGoodBound {
  bytes: number;
  persistedBytes: number;
}

declare global {
  var __pinchyConfigPushState: ConfigPushState | undefined;
}

function state(): ConfigPushState {
  // Normalize the FIELDS, not just the object. globalThis outlives a module
  // reload — that is the whole reason this state lives here — so the object
  // found here can have been written by a PREVIOUS version of this module,
  // and `??=` leaves an existing object untouched. A dev server that was
  // already running when `generation` was added holds `{ pending: N }`; the
  // missing field then reads as undefined, `++undefined` is NaN, and
  // `NaN !== NaN` makes every push take the superseded branch on its very
  // first retry iteration. No config change reaches config.apply, none
  // reaches the file fallback either, for the life of the process — with a
  // `gen=NaN` log line as the only trace. Same shape in the other field: a
  // NaN pending count makes `/api/health/openclaw` serve
  // `configPushesPending: null` while the E2E stability gates wait for a 0
  // that can never arrive.
  const existing = globalThis.__pinchyConfigPushState as Partial<ConfigPushState> | undefined;
  if (!existing) {
    globalThis.__pinchyConfigPushState = {
      pending: 0,
      generation: 0,
      shrinkResume: undefined,
      shrinkResumeSeq: 0,
      regenerateSeq: 0,
      unservedCalls: undefined,
      writtenSecretsShape: undefined,
      lastGoodBound: undefined,
      undeliveredSeq: 0,
      deliveredSeq: 0,
      fileOnlyDelivery: false,
      inFlightGenerations: new Set(),
      fileOnlyFollowUp: undefined,
      fileOnlyFollowUps: 0,
      configWrite: undefined,
      configWriteBaseHash: undefined,
      generationClaimed: undefined,
    };
    return globalThis.__pinchyConfigPushState;
  }
  existing.pending ??= 0;
  existing.generation ??= 0;
  existing.shrinkResumeSeq ??= 0;
  existing.regenerateSeq ??= 0;
  existing.undeliveredSeq ??= 0;
  existing.deliveredSeq ??= 0;
  existing.fileOnlyDelivery ??= false;
  existing.inFlightGenerations ??= new Set();
  existing.fileOnlyFollowUps ??= 0;
  return existing as ConfigPushState;
}

/** Record that a `pushConfigInBackground` coroutine has started. */
export function trackConfigPushStarted(generation: number): void {
  const s = state();
  s.pending++;
  s.inFlightGenerations.add(generation);
}

/**
 * Record that a push coroutine reached a terminal state — applied via WS,
 * superseded by a newer push, or file-write fallback. A spurious double-settle
 * counts once; the floor keeps the counter from ever going negative.
 */
// `generation` is required so `.finally(trackConfigPushSettled)` cannot type-
// check: called with no argument, it would leave the generation in the set,
// and newestPushInFlight() would defer every reconnect to a push long gone.
export function trackConfigPushSettled(generation: number): void {
  const s = state();
  // A push _resetConfigPushState has forgotten is already off the count:
  // settling it again would take a newer push off instead.
  if (!s.inFlightGenerations.delete(generation)) return;
  s.pending = Math.max(0, s.pending - 1);
}

/**
 * Whether this push is still counted as in flight. In the app a running push
 * always is; only the test reset forgets one whose coroutine is still running,
 * and what that coroutine owes must not land in the next test.
 */
export function isConfigPushTracked(generation: number): boolean {
  return state().inFlightGenerations.has(generation);
}

/**
 * Whether the push holding the newest generation is still in flight. Unlike
 * the pending count, a push a newer one superseded does not count: it returns
 * without applying when it next wakes (see `getCurrentConfigPushGeneration`).
 */
export function newestPushInFlight(): boolean {
  const s = state();
  return s.inFlightGenerations.has(s.generation);
}

/** Number of push coroutines currently in flight (0 = config is settled). */
export function getPendingConfigPushCount(): number {
  return state().pending;
}

/**
 * Claim the next push generation. `pushConfigInBackground` stamps every
 * coroutine with one and abandons itself as soon as a newer one exists, so a
 * stale payload can never land on top of a newer one (#193).
 *
 * It lives here, next to the pending counter, for the same globalThis reason:
 * the custom server and Next's route bundles each hold their OWN instance of
 * `write.ts` (measured — one pid, two module-load probes), so a plain
 * module-level counter would let each mint generations 1, 2, 3… in private.
 * A route-triggered push then cannot supersede a server-triggered one: both
 * reach `config.apply`, which is the restart storm the counter exists to stop.
 */
export function nextConfigPushGeneration(): number {
  const s = state();
  const claimed = s.generationClaimed;
  s.generationClaimed = undefined;
  s.generation++;
  claimed?.resolve();
  return s.generation;
}

/**
 * Settles as soon as a newer push generation is claimed — the moment every
 * older push is superseded. Lets a push waiting for another one's config write
 * (write.ts) give up that wait at once instead of when the write is answered.
 */
export function nextGenerationClaimed(): Promise<void> {
  const s = state();
  if (!s.generationClaimed) {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    s.generationClaimed = { promise, resolve };
  }
  return s.generationClaimed.promise;
}

/** The newest generation any module instance in this process has claimed. */
export function getCurrentConfigPushGeneration(): number {
  return state().generation;
}

/**
 * Claim a start sequence for a full regenerate, BEFORE it reads any state.
 * Push order says when a regenerate's payload reached OpenClaw; this says what
 * it can have seen. A regenerate that started before a provider row was
 * deleted can still be pushing after the deletion's own regenerate — and its
 * payload still contains the provider (see cancelShrinkResume).
 */
export function nextRegenerateSequence(): number {
  return ++state().regenerateSeq;
}

/**
 * Record a call to regenerateOpenClawConfig before it joins the regenerate
 * queue (regenerate-queue.ts). Calls made while a run is in flight share the
 * next run, which takes them all with takeRegenerateRunIsFollowUpOnly when it
 * starts — synchronously, so no call is counted towards the wrong run.
 */
export function noteRegenerateCall({ shrinkFollowUp }: { shrinkFollowUp: boolean }): void {
  const s = state();
  s.unservedCalls = { followUpOnly: (s.unservedCalls?.followUpOnly ?? true) && shrinkFollowUp };
}

/**
 * Called by a regenerate run as it starts: true only when every call it serves
 * was a shrink follow-up. Then its push queues no follow-up of its own, so the
 * hand-off cannot recurse; a real change that shares the run keeps its right to
 * one.
 */
export function takeRegenerateRunIsFollowUpOnly(): boolean {
  const s = state();
  const followUpOnly = s.unservedCalls?.followUpOnly ?? false;
  s.unservedCalls = undefined;
  return followUpOnly;
}

/**
 * Cancel a queued follow-up regenerate (see scheduleShrinkResume). Called when
 * a full regenerate — the whole target config — has REACHED OpenClaw (applied,
 * or already in place), which makes a stranded shrink moot.
 *
 * Only a regenerate that STARTED after the stranded one: it read state after
 * the deletion, so its payload carries it. One that started earlier — a slow
 * regenerate that read the provider rows before the delete — can still land
 * later, and its payload puts the deleted provider back; it cancels nothing.
 *
 * Not when one merely starts: a full regenerate can still be superseded by a
 * partial writer before it delivers anything, and a follow-up cancelled at its
 * start would then be lost with OpenClaw still on the deleted provider's stub.
 */
export function cancelShrinkResume(deliveredBySeq: number): void {
  const s = state();
  if (deliveredBySeq <= s.shrinkResumeSeq) return;
  clearShrinkResume(s);
}

function clearShrinkResume(s: ConfigPushState): void {
  if (s.shrinkResume !== undefined) clearTimeout(s.shrinkResume);
  s.shrinkResume = undefined;
  s.shrinkResumeSeq = 0;
}

/** How long a stranded shrink waits before its follow-up regenerate runs. */
export const SHRINK_RESUME_DELAY_MS = 2_000;
/**
 * While other pushes are still in flight the follow-up waits for them (a
 * targeted write can sit out a 45 s rate-limit window), re-checking every
 * SHRINK_RESUME_DELAY_MS — but at most this often, then it runs regardless.
 */
const SHRINK_RESUME_MAX_RECHECKS = 60;

/**
 * Queue one follow-up full regenerate for a provider deletion that stopped
 * short of its target — superseded before it finished, or dropped for a
 * transient reason (rate limit, retries exhausted, OpenClaw unreachable) or
 * after OpenClaw had already accepted a step. OpenClaw then sits on the old
 * config or on an intermediate one carrying the deleted provider's stub, and
 * nothing else would finish the job before the next config change.
 *
 * Debounced and coalesced process-wide: one pending follow-up at most, the
 * latest caller's `resume` wins, and a full regenerate that started after the
 * stranded one and reaches OpenClaw in the meantime cancels it
 * (cancelShrinkResume). It waits for pushes still in
 * flight so it does not supersede them. Not recursive by itself: `resume` is a
 * regenerate whose own push must not pass a `resume` of its own (build.ts).
 */
export function scheduleShrinkResume(resume: () => void, strandedSeq: number): void {
  const s = state();
  if (s.shrinkResume !== undefined) clearTimeout(s.shrinkResume);
  // Coalesced: the follow-up stands for the newest stranded regenerate, so only
  // a regenerate that started after that one may cancel it.
  s.shrinkResumeSeq = Math.max(s.shrinkResumeSeq, strandedSeq);
  let rechecks = 0;
  const fire = () => {
    if (getPendingConfigPushCount() > 0 && rechecks < SHRINK_RESUME_MAX_RECHECKS) {
      rechecks++;
      s.shrinkResume = setTimeout(fire, SHRINK_RESUME_DELAY_MS);
      s.shrinkResume.unref?.();
      return;
    }
    s.shrinkResume = undefined;
    s.shrinkResumeSeq = 0;
    resume();
  };
  s.shrinkResume = setTimeout(fire, SHRINK_RESUME_DELAY_MS);
  s.shrinkResume.unref?.();
}

/**
 * Record that a push gave up on a change OpenClaw has to hear about, because
 * OpenClaw could not be reached: its file write fell under OpenClaw's
 * read-side line (last-good-bound.ts), or its provider deletion could not
 * reach a running OpenClaw. Nothing in the push resends it — a targeted
 * writer's push queues no follow-up, and a follow-up regenerate none of its
 * own — so OpenClaw's next connect owes a full regenerate
 * (server/openclaw-connect-regenerate.ts), which rebuilds every change from
 * the database.
 *
 * `seq` is the push's start sequence (`regenerateSeq` in write.ts): claimed
 * after the change it carries was made. Coalesced like scheduleShrinkResume:
 * the debt stands for the newest change that gave up.
 *
 * Process-wide only, not persisted: after a Pinchy restart the first connect
 * regenerates anyway, which is everything this would have asked for.
 */
export function noteUndeliveredConfigChange(seq: number): void {
  const s = state();
  s.undeliveredSeq = Math.max(s.undeliveredSeq, seq);
}

/** Whether OpenClaw's next connect owes a regenerate (noteUndeliveredConfigChange). */
export function undeliveredConfigChange(): boolean {
  return state().undeliveredSeq !== 0;
}

/**
 * A full regenerate's config reached OpenClaw (applied, written, or already
 * in place). It settles the debt only when it STARTED after the newest push
 * that gave up — only then did it read the state that push carried.
 */
export function settleUndeliveredConfigChange(deliveredBySeq: number): void {
  const s = state();
  if (deliveredBySeq > s.undeliveredSeq) s.undeliveredSeq = 0;
}

/**
 * A full regenerate's config reached OpenClaw: pushed (applied, or already in
 * OpenClaw's runtime), or found already in openclaw.json by the regenerate
 * itself (build.ts). Cancels a follow-up and settles a debt that a regenerate
 * started before this one left (cancelShrinkResume,
 * settleUndeliveredConfigChange), and remembers the sequence so a push that
 * started earlier and gives up only afterwards owes nothing
 * (fullRegenerateDeliveredSince).
 */
export function noteFullRegenerateDelivered(seq: number): void {
  const s = state();
  s.deliveredSeq = Math.max(s.deliveredSeq, seq);
  cancelShrinkResume(seq);
  settleUndeliveredConfigChange(seq);
}

/**
 * Whether a full regenerate that started after `seq` has reached OpenClaw
 * (noteFullRegenerateDelivered). It read the state the push with sequence
 * `seq` carried, so that push stopping short leaves nothing to resend.
 */
export function fullRegenerateDeliveredSince(seq: number): boolean {
  return state().deliveredSeq > seq;
}

/**
 * Record that a push over a WS client gave up on config.apply and wrote
 * openclaw.json instead (the file fallbacks in write.ts). The file then holds
 * the newest config, but nothing says OpenClaw's runtime does: OpenClaw may
 * have been running all along, only not connected to Pinchy yet — and a
 * running OpenClaw does not reliably reload a file Pinchy renames into place
 * (#464). CI run 41906476538 is that shape: the setup wizard's push waited out
 * OpenClaw's restart, wrote the file 0.3 s before Pinchy reconnected, and
 * Smithers stayed out of the runtime.
 *
 * Until a config.apply lands (settleFileOnlyDelivery), openclaw.json is no
 * proof of what OpenClaw runs: a regenerate that finds its target there still
 * pushes it (build.ts), the push's no-op guard stands down — config.get reads
 * that same file (write.ts) — and a reconnect regenerates
 * (server/openclaw-connect-regenerate.ts).
 *
 * Every fallback except OpenClaw refusing the config itself gets a follow-up
 * regenerate one rate-limit window later (scheduleFileOnlyFollowUp) — the one
 * delivery there is when no reconnect is coming: the rate-limit retries ran
 * out, or config.apply timed out, while OpenClaw stayed connected, the shapes
 * a fresh install's first restarts can produce.
 *
 * Gap, stated rather than closed here: the no-client write at boot does not
 * set this, so a Pinchy restart that changes openclaw.json while OpenClaw
 * keeps running relies on OpenClaw reloading the file. Setting it would cost
 * one config.apply (a rate-limit slot) on every boot that changed the file,
 * also where OpenClaw then starts on that file anyway — a trade that needs
 * its own evidence.
 *
 * Process-wide only, not persisted, and that is a second gap: a Pinchy restart
 * drops a pending delivery, and the first connect's regenerate then takes an
 * unchanged openclaw.json for the runtime again.
 */
export function noteFileOnlyDelivery(): void {
  state().fileOnlyDelivery = true;
}

/** Whether openclaw.json may hold a config OpenClaw's runtime never loaded (noteFileOnlyDelivery). */
export function fileOnlyDeliveryPending(): boolean {
  return state().fileOnlyDelivery;
}

/**
 * Whether a follow-up is still coming for a file-only delivery, i.e. whether it
 * can be expected to reach OpenClaw's runtime by itself. False after OpenClaw
 * refused the config (cancelFileOnlyFollowUp): the delivery stays pending
 * (fileOnlyDeliveryPending), but nothing is on its way, so waiting for it
 * would only hide the error it leaves behind.
 */
export function fileOnlyFollowUpPending(): boolean {
  const s = state();
  return s.fileOnlyDelivery && s.fileOnlyFollowUp !== undefined;
}

/**
 * The newest push was applied over config.apply, so OpenClaw's runtime now
 * holds everything the file does.
 */
export function settleFileOnlyDelivery(): void {
  const s = state();
  s.fileOnlyDelivery = false;
  s.fileOnlyFollowUps = 0;
  clearFileOnlyFollowUp(s);
}

/**
 * Stop the follow-up chain, leaving the delivery pending: OpenClaw refused the
 * config itself (write.ts), so a retry would be refused the same way. The next
 * change, or a reconnect, still delivers what the file holds. Until one lands,
 * every regenerate — an unchanged one too — and every reconnect pushes
 * (config.get, its refused applies, a file rewrite — and for "Config write
 * rejected" one more openclaw.json.rejected.<ts> file on OpenClaw's side per
 * attempt) instead of taking the build.ts fast path; nothing schedules those,
 * so it is bounded by them.
 */
export function cancelFileOnlyFollowUp(): void {
  clearFileOnlyFollowUp(state());
}

function clearFileOnlyFollowUp(s: ConfigPushState): void {
  if (s.fileOnlyFollowUp !== undefined) clearTimeout(s.fileOnlyFollowUp);
  s.fileOnlyFollowUp = undefined;
}

/**
 * How long a file-only delivery waits before its follow-up regenerate: one
 * window of OpenClaw's control-plane write limit (3 per 60 s in the pinned
 * OpenClaw, per e2e/shared/dispatch-probe.ts; write.ts's older notes say
 * ~45 s for OC 5.3), so the apply it sends is not refused by the same limit
 * that caused the fallback.
 */
export const FILE_ONLY_FOLLOW_UP_DELAY_MS = 60_000;
/** While the newest push is in flight, the follow-up re-checks this often. */
const FILE_ONLY_FOLLOW_UP_RECHECK_MS = 2_000;
/**
 * The longest a follow-up waits; each one fired doubles the wait up to this.
 * The chain does not stop while a delivery is pending — a cap would strand the
 * next change exactly like the bug it fixes. Each fire costs a full regenerate
 * (database reads, secrets.json and auth-profile writes) and its push's
 * config.get/config.apply attempts. A fallback after OpenClaw refused the
 * config itself starts none and ends a running one (cancelFileOnlyFollowUp in
 * write.ts); any other cause is one that passes. A landed apply resets the
 * backoff (settleFileOnlyDelivery); until then it stays where it got to, so a
 * later fallback in the same pending delivery waits that long too.
 */
export const FILE_ONLY_FOLLOW_UP_MAX_DELAY_MS = 600_000;

/**
 * Queue one follow-up regenerate for a file-only delivery (noteFileOnlyDelivery).
 * The flag makes that regenerate push past openclaw.json, and its landed apply
 * settles the delivery.
 *
 * Coalesced process-wide: one pending at most, the latest caller's
 * `regenerate` wins, and a new fallback restarts the wait. Cancelled when an
 * apply lands, skipped when none is pending any more, and deferred while the
 * newest push is in flight — that one settles the delivery itself, and a
 * regenerate would only supersede it. Backs off per follow-up fired
 * (FILE_ONLY_FOLLOW_UP_MAX_DELAY_MS).
 */
export function scheduleFileOnlyFollowUp(regenerate: () => void): void {
  const s = state();
  const backoffMs = () =>
    Math.min(
      FILE_ONLY_FOLLOW_UP_DELAY_MS * 2 ** Math.min(s.fileOnlyFollowUps, 16),
      FILE_ONLY_FOLLOW_UP_MAX_DELAY_MS
    );
  const arm = (delayMs: number) => {
    clearFileOnlyFollowUp(s);
    s.fileOnlyFollowUp = setTimeout(fire, delayMs);
    s.fileOnlyFollowUp.unref?.();
  };
  const fire = () => {
    s.fileOnlyFollowUp = undefined;
    if (!s.fileOnlyDelivery) return;
    if (newestPushInFlight()) {
      arm(FILE_ONLY_FOLLOW_UP_RECHECK_MS);
      return;
    }
    s.fileOnlyFollowUps++;
    // The timer owns the chain: re-armed before the regenerate, so a push that
    // ends without an apply AND without a fallback (a refused write, a
    // regenerate that bails out) does not end it. A landed apply clears it, a
    // fallback's own call replaces it.
    arm(backoffMs());
    regenerate();
  };
  arm(backoffMs());
}

/** `value` with every string replaced by "": which SecretRefs it resolves, and nothing else. */
function shapeOf<T>(value: T): T {
  if (typeof value === "string") return "" as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, shapeOf(child)])
  ) as T;
}

/**
 * Record the bundle a regenerate just wrote to secrets.json — its shape only,
 * every value replaced by "". It answers "would OpenClaw resolve this
 * SecretRef?" for the push's file fallback (unresolvedSecretRefs in
 * keyless-bridge.ts) without reading secrets.json, which Pinchy cannot read in
 * production, and without keeping a secret in memory past the regenerate that
 * built it. Here, on globalThis, because the regenerate that writes it and the
 * push that reads it (a targeted writer's, say) can sit in different module
 * instances.
 */
export function recordWrittenSecrets(bundle: SecretsBundle): void {
  state().writtenSecretsShape = shapeOf(bundle);
}

/** The shape recordWrittenSecrets last recorded, or undefined before the first. */
export function writtenSecretsShape(): SecretsBundle | undefined {
  return state().writtenSecretsShape;
}

/** The bound last-good-bound.ts keeps, or undefined before this process loaded it. */
export function lastGoodBound(): LastGoodBound | undefined {
  return state().lastGoodBound;
}

/** Set by last-good-bound.ts only. */
export function setLastGoodBound(bound: LastGoodBound): void {
  state().lastGoodBound = bound;
}

/**
 * Record a config write a push sent to OpenClaw — config.apply or
 * agents.delete — until OpenClaw answers it. The returned promise settles as
 * `write` does, with the record already cleared.
 *
 * OpenClaw 2026.9 answers config.apply only after its hot reload, and part of
 * that reload republishes the prepared model runtime. A second write landing
 * in that window supersedes the publication, and OpenClaw books the superseded
 * publication as a failed reload: "prepared model runtime reload failed after
 * config supersession … recovery deferred to the newer config". That debt is
 * kept across config changes and paid by the next reload OpenClaw accepts —
 * with an in-process gateway restart that drops every running chat for ~15 s
 * (staging, 2026-11-14: a burst of agent creates and a delete). So a push
 * waits for the write in flight before it reads and sends (configWriteInFlight).
 *
 * `baseHash` is the config.get hash a config.apply was sent against. Once
 * openclaw.json has moved past it, config.get tells whether the runtime holds
 * the file — the reload finished — without waiting for the answer, which 2026.9
 * often withholds until the next write (configWriteBaseHash).
 *
 * On globalThis for the same reason as the generation counter: route bundles
 * and the custom server each load their own copy of write.ts.
 */
export function trackConfigWrite<T>(write: Promise<T>, baseHash?: string): Promise<T> {
  const s = state();
  const tracked = write.finally(() => {
    if (s.configWrite === settled) {
      s.configWrite = undefined;
      s.configWriteBaseHash = undefined;
    }
  });
  const settled: Promise<void> = tracked.then(
    () => undefined,
    () => undefined
  );
  s.configWrite = settled;
  s.configWriteBaseHash = baseHash;
  return tracked;
}

/**
 * The config.get hash the write in flight was sent against, undefined when
 * there is none or the write was not a config.apply (trackConfigWrite).
 */
export function configWriteBaseHash(): string | undefined {
  return state().configWriteBaseHash;
}

/** The config write in flight (trackConfigWrite); it never rejects. */
export function configWriteInFlight(): Promise<void> | undefined {
  return state().configWrite;
}

/**
 * Test-only: reset the pending counter, the recorded secrets shape, the
 * last-known-good bound (reloaded from disk on next use), an undelivered
 * change and the newest delivered regenerate, and drop a queued follow-up
 * regenerate between tests. A push still running is forgotten: when it ends it
 * touches neither the count nor the follow-ups. Do not call in app code.
 */
export function _resetConfigPushState(): void {
  const s = state();
  s.pending = 0;
  s.undeliveredSeq = 0;
  s.deliveredSeq = 0;
  s.fileOnlyDelivery = false;
  s.fileOnlyFollowUps = 0;
  clearFileOnlyFollowUp(s);
  s.inFlightGenerations.clear();
  s.configWrite = undefined;
  s.configWriteBaseHash = undefined;
  s.unservedCalls = undefined;
  s.writtenSecretsShape = undefined;
  s.lastGoodBound = undefined;
  clearShrinkResume(s);
}

// There is deliberately NO reset for `generation`. It is a cancellation token
// whose only guarantee is monotonicity — a number minted once must never be
// minted again, or a coroutine parked at gen 1 compares equal to a later
// push's gen 1 and sails through the supersede check (see
// `_supersedePendingPushes` in write.ts, and the flake it was written for).
// Now that the counter is process-wide, a reset would recycle tokens held by
// the other module instance's coroutines as well. Tests that need a known
// starting value seed the globalThis object directly, which is what a
// contract test for this cell should be doing anyway.
