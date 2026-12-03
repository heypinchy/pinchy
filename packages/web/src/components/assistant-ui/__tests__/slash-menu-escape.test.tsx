// @vitest-environment jsdom
// Escape has two owners in the composer: the slash menu (dismiss) and
// assistant-ui's input (cancel the running answer). The input listens on the
// document in the capture phase, so it runs before the menu's React handler and
// `stopPropagation` there cannot hold it back. Only a real runtime shows this;
// slash-command-menu.test.tsx mocks @assistant-ui/react.

import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { type FC } from "react";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { Composer } from "@/components/assistant-ui/thread";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

vi.mock("next/navigation", () => ({
  usePathname: () => "/chat/agent-1",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const NO_MESSAGES: ThreadMessageLike[] = [];

const Harness: FC<{ onCancel: () => Promise<void>; tooltipOpen?: boolean }> = ({
  onCancel,
  tooltipOpen,
}) => {
  const runtime = useExternalStoreRuntime({
    messages: NO_MESSAGES,
    isRunning: true,
    convertMessage: (m: ThreadMessageLike) => m,
    onNew: async () => {},
    onCancel,
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <TooltipProvider>
        <Composer />
        {tooltipOpen && (
          <Tooltip defaultOpen>
            <TooltipTrigger>hovered</TooltipTrigger>
            <TooltipContent>hint</TooltipContent>
          </Tooltip>
        )}
      </TooltipProvider>
    </AssistantRuntimeProvider>
  );
};

function renderStreaming({ tooltipOpen = false } = {}) {
  const onCancel = vi.fn(async () => {});
  render(<Harness onCancel={onCancel} tooltipOpen={tooltipOpen} />);
  const textarea = screen.getByLabelText<HTMLTextAreaElement>("Message input");
  textarea.focus();
  return { textarea, onCancel };
}

function type(textarea: HTMLTextAreaElement, text: string) {
  act(() => {
    fireEvent.change(textarea, { target: { value: text } });
  });
}

async function pressEscape(element: Element) {
  await act(async () => {
    fireEvent.keyDown(element, { key: "Escape" });
  });
}

describe("Escape in the composer while an answer is streaming", () => {
  it("only dismisses an open slash menu and keeps the answer running", async () => {
    const { textarea, onCancel } = renderStreaming();
    type(textarea, "/");
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    await pressEscape(textarea);

    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("cancels the answer on a second Escape, after the menu is gone", async () => {
    const { textarea, onCancel } = renderStreaming();
    type(textarea, "/");
    await pressEscape(textarea);
    onCancel.mockClear();

    await pressEscape(textarea);

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("cancels the answer when no menu was ever open", async () => {
    const { textarea, onCancel } = renderStreaming();

    await pressEscape(textarea);

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("only dismisses an open tooltip and keeps the answer running", async () => {
    const { textarea, onCancel } = renderStreaming({ tooltipOpen: true });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();

    await pressEscape(textarea);

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("leaves an Escape that belongs to the IME alone", async () => {
    const { textarea, onCancel } = renderStreaming();

    await act(async () => {
      fireEvent.keyDown(textarea, { key: "Escape", keyCode: 229 });
    });

    expect(onCancel).not.toHaveBeenCalled();
  });
});
