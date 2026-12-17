# A second try on another model when the provider refuses

Design record, 2026-12-17. Builds on the refusal error class (#1552).

## The problem

Small, cheap models carry the same safety classifiers as their larger siblings,
and they fire on harmless questions. A knowledge-base agent on Claude Haiku 5.5
answered lab and microbiology questions all day and got five refusals
(`stop_reason: "refusal"`, category `bio`) for ordinary food-safety questions in
one day. Each refusal ends the turn: the user is told the provider declined and
has to rephrase or ask an admin to switch the agent to a larger model, which
then costs twenty times as much for every question, not only the refused ones.

What admins want: the cheap model for almost all traffic, and a stronger model
only for the turns the cheap one refuses.

## What OpenClaw does with a refusal (verified against 2026.12.1)

Read in `dist/redact-*.mjs`, `dist/failover-reasons-*.mjs`,
`dist/agent-request-preflight-*.mjs` and `dist/attempt-execution.runtime-*.mjs`:

- A refusal is a **terminal outcome**. OpenClaw renders it as
  `The provider refused this request (category: X). Revise the request and try again.`
  and does not retry.
- `FAILOVER_REASONS` has no `refusal` entry, so the agent's
  `model.fallbacks` chain never fires for it. This is the native mechanism we
  would have used; it is not reachable today.
- `category: misalignment` gets a different text,
  `Chat stopped as a precaution. Review the findings in chat before continuing.`
  That is a deliberate stop on the provider's side, and we do **not** send it to
  another model: that would be routing around the safeguard.
- When a tool ran that OpenClaw cannot prove harmless, it appends "Note: some
  tool actions may have already been executed — please verify before
  retrying." A plugin tool counts as harmless when its manifest declares
  `toolMetadata.<tool>.replaySafe: true` and not `sideEffecting: true`. The
  note goes only into the reply payload (the missing-reply builder of the
  embedded agent). The lifecycle `phase: "error"` event, which openclaw-node
  turns into the error chunk Pinchy sees, is formatted in `handleAgentEnd`
  without it. So Pinchy cannot rely on the note.
- `chat.send` accepts `suppressPromptPersistence`, but openclaw-node's `chat()`
  does not forward it.

## Decision: one re-dispatch from Pinchy, until OpenClaw can do it

`server/chat-refusal-fallback.ts` wraps the chat call in `client-router.ts`.
When the stream ends in a refusal, it sends the same message once more with a
per-turn model override. It only does so when **all** of these hold:

1. The error is a refusal (`PROVIDER_REFUSAL_PATTERN`), not misalignment.
2. Nothing was streamed to the user yet. A half-answer followed by a second
   answer from another model would be worse than the refusal.
3. Every tool the refused attempt ran is replay-safe. The wrapper reads the
   `tool_use` chunks off the stream (openclaw-node puts the tool name in
   `text`) and checks each name against the `replaySafe` declarations in the
   Pinchy plugin manifests (`getReplaySafePinchyToolNames`). Any other tool,
   including one openclaw-node could only call "unknown", blocks the second
   try. A turn that already sent an email or wrote an Odoo record is never run
   twice. The side-effects note blocks it too, should it ever reach the stream.
4. The user did not press Stop. The wrapper reads Stop at the refusal and
   again after each wait before the second try: the rest of the refused
   attempt, the fallback lookup and the audit write. A Stop in the last of
   these leaves a `chat.refusal_fallback` row for a second try that never ran;
   the row records the decision. The chat gets no `model_switch` frame then,
   so a stopped turn never shows "Answered by" on an answer that never came.
5. A fallback model is configured, differs from the turn's model, passes
   `validateAgentModel`, and supports vision when the turn carries an image.
6. It is on the same provider, **or** the admin explicitly allowed other
   providers. Data residency is the admin's decision; naming a fallback model
   must never move a request to a provider the agent was not set up to use.

Exactly one retry. If the fallback refuses too, the user sees that refusal.

### Why read-only plugin tools are now `replaySafe`

The knowledge-base agent calls `knowledge_search` before every answer. Without a
declaration, condition 3 would block the fallback after every lookup, on
exactly the turns it exists for. We
declare the read-only tools of `pinchy-docs`, `pinchy-email` (list, read,
search), `pinchy-files`, `pinchy-knowledge` and `pinchy-odoo` replay-safe.
`email_get_attachment` (writes into the workspace) and the web tools (outbound
requests) are not. `manifest-replay-safe.test.ts` pins the set.

This also changes OpenClaw's own recovery for turns that used only these tools:
it may now retry them after a transient failure where it used to stop. That is
the intended meaning of `replaySafe` and correct for read-only tools.

### Configuration: one org-wide setting

`Settings → AI Provider → When the provider refuses` holds one model and one
"also for agents on other providers" switch, which is off and only shown when
more than one provider is configured. A per-agent setting was considered and
left out: the question an admin answers is "which model do we trust for the
hard cases", and that answer does not change per agent. A per-agent override
can come later without changing the stored setting.

The switch is consent for one provider. When the admin picks a fallback on
another provider, the card sends it as off, and the route drops a stored
consent that a client sends along with a model on a new provider. Consent
given in the same request (the switch was off before) stands.

Settings keys: `refusal_fallback_model`, `refusal_fallback_cross_provider`.
Route: `GET/PUT /api/settings/providers/refusal-fallback`, audited as
`config.changed` / `refusal_fallback_changed`.

### Audit and cost

- Every switch writes `chat.refusal_fallback` with the agent, the chat, the
  model it came from, the model it went to, the reason and the refusal
  category.
- Usage needs no change: OpenClaw writes a `model.completed` trajectory event
  per run, with that run's provider and model, including the refused run. Both
  attempts appear as separate turns, each priced at its own model's rate.

## Known limits

- The refused turn and the re-sent user message both stay in the OpenClaw
  transcript, so the session shows the question twice. A manual Retry does the
  same today. Forwarding `suppressPromptPersistence` from openclaw-node would
  fix it.
- Whether the refused assistant turn stays in the context the fallback model
  sees is not verified. If it does, the fallback model reads "the provider
  refused" before answering. A live check against Haiku 5.5 is still open.
- The "Answered by …" note in the chat lives only on the client: the
  `model_switch` frame is not stored. It survives a history re-pull (window
  focus, poke, reconnect), which carries it to the answer with the same text
  (`carryAnsweredByOverHistory`), but not a page reload. The audit trail is
  the lasting record.
- Channels other than the web chat (Telegram, email workflows) do not get the
  fallback: they do not pass through `client-router.ts`. The native OpenClaw
  path below would cover them.

## The native path: upstream issue draft

Not filed. Text for an issue on OpenClaw:

> **Title:** Treat provider refusals as a failover reason
>
> Anthropic models answer some requests with `stop_reason: "refusal"`. The
> smaller models (Haiku) refuse noticeably more often on harmless technical
> questions, for example food microbiology, than the larger ones on the same
> prompt. OpenClaw treats a refusal as terminal (`formatProviderRefusalText`),
> and `FAILOVER_REASONS` has no entry for it, so an agent's
> `model.fallbacks` never kicks in.
>
> **Proposal:** add `refusal` as an opt-in failover reason, for example
> `model.failoverOn: ["refusal"]` or a per-fallback `reasons` list, so that a
> refused turn is retried once on the next fallback model. Suggested rules:
>
> - only when the refused attempt produced no visible output and every tool it
>   ran is `replaySafe` (the same check that drives
>   `POSSIBLE_TOOL_SIDE_EFFECTS_NOTE`);
> - never for `category: misalignment`;
> - record the switch in the trajectory (`model.failover` with
>   `reason: "refusal"` and the category) so operators can audit it;
> - do not persist the refused attempt into the session transcript, so the
>   fallback model sees the original user turn, not the refusal.
>
> **Related:** `chat.send` supports `suppressPromptPersistence`; client
> libraries that re-dispatch a turn need it to avoid a duplicated user message.
>
> Workaround today: the client watches for the refusal text and re-sends the
> turn with a model override, which only works for clients that own the
> dispatch and leaves the duplicate in the transcript.

Once this lands, `chat-refusal-fallback.ts` goes and the setting maps onto the
agent's fallback list.
