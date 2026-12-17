// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import { AnsweredByNote } from "@/components/chat/answered-by-note";

describe("AnsweredByNote", () => {
  it("names the model that answered and why the agent's own model did not", () => {
    render(
      <AnsweredByNote
        answeredBy={{
          fromModel: "anthropic/claude-haiku-5-5",
          toModel: "anthropic/claude-sonnet-5",
          reason: "provider_refusal",
        }}
      />
    );

    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("Answered by claude-sonnet-5");
    expect(note).toHaveTextContent("claude-haiku-5-5 declined this request");
  });

  it("still says why when the agent's model is unknown", () => {
    render(
      <AnsweredByNote
        answeredBy={{
          fromModel: null,
          toModel: "anthropic/claude-sonnet-5",
          reason: "provider_refusal",
        }}
      />
    );

    expect(screen.getByRole("note")).toHaveTextContent(
      "Answered by claude-sonnet-5: this agent's model declined this request"
    );
  });
});
