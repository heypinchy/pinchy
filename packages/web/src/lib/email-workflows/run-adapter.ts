import type { ChatOptions, OpenClawClient } from "openclaw-node";

import { RunDeferredError } from "@/lib/email-workflows/dispatch";
import type { RunAgent, RunAgentResult, WorkflowForDispatch } from "@/lib/email-workflows/dispatch";
import { parseInboxReport } from "@/lib/email-workflows/report";
import type { DispatchableEmail } from "@/lib/email-workflows/types";
import { inboxSessionKey } from "@/lib/session-key";
import { stripFinalEnvelope } from "@/server/silent-reply-buffer";

/**
 * The production RunAgent (#139): one isolated OpenClaw run per claimed email.
 *
 * Native capabilities only, on the current OpenClaw pin — no version bump:
 * - Isolation via the session model: each run lives at
 *   `agent:<id>:inbox:<ledgerId>` (see {@link inboxSessionKey}), so it never
 *   surfaces as a user chat. Once the run is over the session is retired
 *   ({@link OpenClawRunAgentDeps.retireSession}): nothing else removes it.
 * - The task rides in as a normal chat turn; the agent reads the full email
 *   itself through its email tools, so its own permissions govern the run.
 * - The result comes back as the final assistant text ending in one fenced
 *   JSON block ({@link parseInboxReport}). NOT a tool call: real Gateways do
 *   not emit `tool_use` chunks through `chat()`, so a report tool would be
 *   invisible here — the final text is the native result channel.
 *
 * Failure semantics match the dispatcher's contract: any throw is a *run*
 * failure (finalize `failed` + failure notification), never a stuck ledger row.
 * A hung run is aborted via `chatAbort` after `timeoutMs` so a wedged provider
 * can't stall the whole batch. One verified Gateway gotcha is load-bearing:
 * `done` is also emitted AFTER `error`, so success is keyed on "no error chunk
 * seen", never on `done`.
 */
export interface OpenClawRunAgentDeps {
  /** The gateway client; only the chat/abort seam is used. */
  client: Pick<OpenClawClient, "chat" | "chatAbort">;
  /**
   * The agent's `provider/model` ref from Pinchy's DB. Passed explicitly to
   * the Gateway because its `agent` RPC otherwise resolves capability checks
   * against the gateway-wide default model (#324).
   */
  loadAgentModel: (agentId: string) => Promise<string | null>;
  /**
   * Runtime-readiness gate (`waitForAgentInRuntime`): a config reload can lag
   * behind the DB, and dispatching into that window fails with "unknown agent
   * id" — which would terminally fail the email instead of retrying.
   */
  waitForAgentReady: (agentId: string) => Promise<boolean>;
  /**
   * Is a used-up blocking cost budget (#36) stopping this agent right now? A
   * budget pauses a workflow, it does not break it: the loader skips paused
   * workflows at batch start, and a budget crossed mid-batch is refused by
   * pinchy-audit's runtime gate. Both must defer the email, never fail it.
   */
  isBudgetBlocked: (agentId: string) => Promise<boolean>;
  /**
   * Removes the run's session once the run is over: it produced a report,
   * failed, or was stopped by the budget gate mid-turn. That deferral's retry
   * runs under a new ledger row, so in a new session: this one would be left
   * behind. Not called for a timed-out run (chat.abort can answer before the
   * run's trajectory is flushed, so its usage is not readable yet): the
   * session is removed by the backlog sweep at the next gateway connect (and
   * its 1/5/30-minute retries), once its ledger row is final or gone. Pinchy
   * keeps interactive sessions forever (`session.maintenance.preserveRecent`) and OpenClaw's maintenance only
   * treats cron, hook, sub-agent and heartbeat keys as disposable, so without
   * this every processed email would leave a session behind. A failure here is
   * logged and never changes the run's result.
   */
  retireSession?: (run: { agentId: string; sessionKey: string }) => Promise<void>;
  /** Watchdog for a single turn; default 5 minutes. */
  timeoutMs?: number;
}

/**
 * Watchdog for a single inbox run. Exported because the reconciliation sweep's
 * stuck-claim grace period is derived from it: the grace MUST exceed the run
 * timeout, so the two must not drift apart (see `DEFAULT_STUCK_GRACE_MS`).
 */
export const DEFAULT_RUN_TIMEOUT_MS = 5 * 60_000;

const REPORT_CONTRACT = `You are executing an automated inbox workflow run. No human reads this conversation or can answer questions — decide and act using your tools.
End your reply with exactly one fenced \`\`\`json code block of this shape:
{"status": "done" | "no_action", "title": "<short headline for the activity feed>", "content": "<what you did or found>", "outcome": {"odooModel": "<model>", "odooId": <record id>, "link": "<url>", "note": "<text>"}}
Use "status": "no_action" when the email needs nothing done. "outcome" is optional — include it when you created or changed a record. The JSON block must be the last thing in your reply.`;

export function createOpenClawRunAgent(deps: OpenClawRunAgentDeps): RunAgent {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;

  return async ({ workflow, email, ledgerId }) => {
    const model = await deps.loadAgentModel(workflow.agentId);
    if (!model) {
      throw new Error(`agent ${workflow.agentId} has no model configured`);
    }
    if (!(await deps.waitForAgentReady(workflow.agentId))) {
      // Transient: the agent hasn't landed in the runtime yet (a config reload
      // lagging a restart). Defer, don't fail, and let the next pass retry.
      throw new RunDeferredError(`agent ${workflow.agentId} is not in the OpenClaw runtime yet`, {
        retryNextPass: true,
      });
    }
    if (await budgetBlocks(deps, workflow.agentId)) {
      throw budgetDeferral(workflow.agentId);
    }
    const sessionKey = inboxSessionKey(workflow.agentId, ledgerId);
    let result: RunAgentResult;
    try {
      result = await runTurns(deps.client, workflow, email, ledgerId, model, timeoutMs);
    } catch (err) {
      // The runtime gate refuses a turn as an error chunk or as replacement
      // text with no report — neither names the budget in a form worth
      // parsing. Asking the budget again is the reliable reading.
      const blocked = await budgetBlocks(deps, workflow.agentId);
      // A timed-out run's session stays until the backlog sweep at the next
      // gateway connect: its usage may not be readable yet.
      if (!(err instanceof RunTimedOutError)) {
        await retire(deps, workflow.agentId, sessionKey);
      }
      throw blocked ? budgetDeferral(workflow.agentId) : err;
    }
    await retire(deps, workflow.agentId, sessionKey);
    return result;
  };
}

async function retire(
  deps: OpenClawRunAgentDeps,
  agentId: string,
  sessionKey: string
): Promise<void> {
  if (!deps.retireSession) return;
  try {
    await deps.retireSession({ agentId, sessionKey });
  } catch (err) {
    console.warn(
      "[inbox-run]",
      `could not remove the run session ${sessionKey}:`,
      err instanceof Error ? err.message : String(err)
    );
  }
}

async function budgetBlocks(deps: OpenClawRunAgentDeps, agentId: string): Promise<boolean> {
  try {
    return await deps.isBudgetBlocked(agentId);
  } catch {
    // An unanswerable budget question must not fail an email: run as usual.
    return false;
  }
}

function budgetDeferral(agentId: string): RunDeferredError {
  return new RunDeferredError(
    `agent ${agentId} has used its monthly budget; the email waits until the budget reopens`
  );
}

async function runTurns(
  client: OpenClawRunAgentDeps["client"],
  workflow: WorkflowForDispatch,
  email: DispatchableEmail,
  ledgerId: string,
  model: string,
  timeoutMs: number
): Promise<RunAgentResult> {
  const sessionKey = inboxSessionKey(workflow.agentId, ledgerId);
  const options: ChatOptions = {
    sessionKey,
    agentId: workflow.agentId,
    extraSystemPrompt: REPORT_CONTRACT,
  };
  // Split on the FIRST '/' only: provider before, model after — model ids can
  // themselves contain '/' (same convention as the WS router, #324).
  const slashIdx = model.indexOf("/");
  if (slashIdx > 0 && slashIdx < model.length - 1) {
    options.provider = model.slice(0, slashIdx);
    options.model = model.slice(slashIdx + 1);
  }

  const first = await collectTurn(client, taskMessage(workflow, email), options, {
    sessionKey,
    timeoutMs,
  });
  let runId = first.runId;
  let parsed = parseInboxReport(first.text);

  if (!parsed.ok) {
    // One correction turn in the SAME session — the model keeps its context
    // and only has to restate the result in the required shape.
    const second = await collectTurn(client, correctionMessage(parsed.error), options, {
      sessionKey,
      timeoutMs,
    });
    runId = second.runId ?? runId;
    parsed = parseInboxReport(second.text);
    if (!parsed.ok) {
      throw new Error(`run did not produce a valid report: ${parsed.error}`);
    }
  }

  return {
    status: parsed.report.status,
    title: parsed.report.title,
    content: parsed.report.content,
    outcome: parsed.report.outcome,
    runId,
  };
}

function taskMessage(workflow: WorkflowForDispatch, email: DispatchableEmail): string {
  const attachments =
    email.attachments.length === 0
      ? "none"
      : email.attachments
          .map((a) => (a.filename ? `${a.filename} (${a.contentType})` : a.contentType))
          .join(", ");
  return `Automated inbox workflow "${workflow.name}".

Task: ${workflow.action}

Email to process — read the full message with your email tools using the provider message id:
- Provider message id: ${email.providerMessageId}
- From: ${email.from}
- Subject: ${email.subject}
- Received: ${email.receivedAt.toISOString()}
- Folder: ${email.folder ?? "unknown"}
- Attachments: ${attachments}`;
}

function correctionMessage(parseError: string): string {
  return `Your last reply did not contain a valid report. ${parseError}
Reply with ONLY the fenced \`\`\`json report block — no other text.`;
}

/** Sentinel so the watchdog is distinguishable from stream errors. */
class TurnTimeout extends Error {}

/** A turn the watchdog aborted; its session is left for the backlog sweep at the next gateway connect. */
class RunTimedOutError extends Error {}

/**
 * Drain one chat turn: accumulate text, capture the runId, remember a terminal
 * error chunk. The stream is consumed to completion (`done` also follows
 * `error`), then the error — if any — is thrown.
 */
async function collectTurn(
  client: Pick<OpenClawClient, "chat" | "chatAbort">,
  message: string,
  options: ChatOptions,
  run: { sessionKey: string; timeoutMs: number }
): Promise<{ text: string; runId?: string }> {
  const generator = client.chat(message, options);
  let buffer = "";
  let runId: string | undefined;
  let errorText: string | null = null;

  const consume = async () => {
    for await (const chunk of generator) {
      runId ??= chunk.runId;
      if (chunk.type === "text") {
        buffer += chunk.text;
      } else if (chunk.type === "error") {
        errorText = chunk.text || "OpenClaw run failed";
      }
    }
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchdog = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TurnTimeout()), run.timeoutMs);
  });

  try {
    await Promise.race([consume(), watchdog]);
  } catch (err) {
    if (err instanceof TurnTimeout) {
      // Kill the zombie run server-side; the local generator is abandoned.
      try {
        await client.chatAbort(run.sessionKey, runId);
      } catch {
        // Best-effort: the run may already be gone.
      }
      throw new RunTimedOutError(`inbox run timed out after ${run.timeoutMs} ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }

  if (errorText !== null) {
    throw new Error(errorText);
  }
  return { text: stripFinalEnvelope(buffer), runId };
}
