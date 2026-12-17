// A refused turn that Pinchy re-sent to the admin's fallback model (#1558):
// the server's `model_switch` frame names the model that wrote the answer, and
// the chat shows it on that answer. The frame arrives before the answer's first
// chunk, so it lands the way an early delivered file does (attach-delivered-file.ts):
// on the message with this id, else on the in-flight placeholder, else on a new
// content-less assistant message the chunks then fill.

export interface AnsweredBy {
  fromModel: string | null;
  toModel: string;
  reason: "provider_refusal";
}

export function markAnsweredBy<
  T extends { id: string; role: string; content: string; error?: unknown; answeredBy?: AnsweredBy },
>(messages: T[], id: string, answeredBy: AnsweredBy): T[] {
  const existingIdx = messages.findIndex((m) => m.role === "assistant" && m.id === id);
  if (existingIdx !== -1) {
    const updated = messages.slice();
    updated[existingIdx] = { ...updated[existingIdx], answeredBy };
    return updated;
  }

  const last = messages[messages.length - 1];
  if (last && last.role === "assistant" && last.content === "" && !last.error) {
    return [...messages.slice(0, -1), { ...last, id, answeredBy }];
  }

  return [...messages, { id, role: "assistant", content: "", answeredBy } as unknown as T];
}
