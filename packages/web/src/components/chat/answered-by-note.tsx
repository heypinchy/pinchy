import type { AnsweredBy } from "@/hooks/mark-answered-by";

/** "anthropic/claude-sonnet-5" → "claude-sonnet-5": the provider adds nothing a reader needs here. */
function shortModel(model: string): string {
  const slash = model.indexOf("/");
  return slash === -1 ? model : model.slice(slash + 1);
}

/**
 * Shown under an answer the agent's own model did not write: it refused the
 * request, and Pinchy asked the refusal fallback model an admin set instead.
 * Same text a CISO reads in the audit row `chat.refusal_fallback`.
 */
export function AnsweredByNote({ answeredBy }: { answeredBy: AnsweredBy }) {
  const declined = answeredBy.fromModel ? shortModel(answeredBy.fromModel) : "this agent's model";
  return (
    <p role="note" className="mt-2 px-2 text-xs text-muted-foreground">
      Answered by {shortModel(answeredBy.toModel)}: {declined} declined this request.
    </p>
  );
}
