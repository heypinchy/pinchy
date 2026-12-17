// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { ApiError } from "@/lib/api-client";

const { apiGetMock, apiPutMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPutMock: vi.fn(),
}));

vi.mock("@/lib/api-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-client")>()),
  apiGet: apiGetMock,
  apiPut: apiPutMock,
}));

vi.mock("@/hooks/use-model-capabilities", () => ({
  useModelCapabilities: () => ({
    data: undefined,
    isLoading: false,
    error: undefined,
    refetch: vi.fn(),
  }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { RefusalFallbackSettings } from "@/components/refusal-fallback-settings";

const URL = "/api/settings/providers/refusal-fallback";

const anthropic = {
  id: "anthropic",
  name: "Anthropic",
  models: [
    { id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "anthropic/claude-haiku-5-5", name: "Claude Haiku 5.5" },
  ],
};
const openai = { id: "openai", name: "OpenAI", models: [{ id: "openai/gpt-5", name: "GPT-5" }] };

type State = { model: string | null; allowCrossProvider: boolean; problem: string | null };

function mockLoad(state: State, providers = [anthropic]) {
  apiGetMock.mockImplementation(async (url: string) => {
    if (url === URL) return state;
    if (url === "/api/providers/models") return { providers };
    throw new Error(`unexpected GET ${url}`);
  });
}

const off: State = { model: null, allowCrossProvider: false, problem: null };
const sonnet: State = {
  model: "anthropic/claude-sonnet-5",
  allowCrossProvider: false,
  problem: null,
};

describe("RefusalFallbackSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("explains that refused requests fail today and offers only the model picker", async () => {
    mockLoad(off, [anthropic, openai]);
    render(<RefusalFallbackSettings />);

    expect(await screen.findByText(/the request fails/i)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Fallback model" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /turn off/i })).not.toBeInTheDocument();
  });

  it("saves the picked model without consenting to another provider", async () => {
    mockLoad(off);
    apiPutMock.mockResolvedValue(sonnet);
    render(<RefusalFallbackSettings />);

    await userEvent.click(await screen.findByRole("combobox", { name: "Fallback model" }));
    await userEvent.click(await screen.findByRole("option", { name: /Claude Sonnet 5/ }));

    await waitFor(() =>
      expect(apiPutMock).toHaveBeenCalledWith(URL, {
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: false,
      })
    );
  });

  it("asks about other providers only when more than one is configured", async () => {
    mockLoad(sonnet, [anthropic]);
    const { unmount } = render(<RefusalFallbackSettings />);
    await screen.findByRole("combobox", { name: "Fallback model" });
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    unmount();

    mockLoad(sonnet, [anthropic, openai]);
    apiPutMock.mockResolvedValue({ ...sonnet, allowCrossProvider: true });
    render(<RefusalFallbackSettings />);

    const box = await screen.findByRole("checkbox", { name: /other providers/i });
    expect(box).not.toBeChecked();
    await userEvent.click(box);

    await waitFor(() =>
      expect(apiPutMock).toHaveBeenCalledWith(URL, {
        model: "anthropic/claude-sonnet-5",
        allowCrossProvider: true,
      })
    );
  });

  it("asks again for consent when the model moves to another provider", async () => {
    mockLoad({ ...sonnet, allowCrossProvider: true }, [anthropic, openai]);
    apiPutMock.mockResolvedValue({
      model: "openai/gpt-5",
      allowCrossProvider: false,
      problem: null,
    });
    render(<RefusalFallbackSettings />);

    await userEvent.click(await screen.findByRole("combobox", { name: "Fallback model" }));
    await userEvent.click(await screen.findByRole("option", { name: /GPT-5/ }));

    await waitFor(() =>
      expect(apiPutMock).toHaveBeenCalledWith(URL, {
        model: "openai/gpt-5",
        allowCrossProvider: false,
      })
    );
  });

  it("keeps the consent when the model stays on the same provider", async () => {
    mockLoad({ ...sonnet, allowCrossProvider: true }, [anthropic, openai]);
    apiPutMock.mockResolvedValue({
      model: "anthropic/claude-haiku-5-5",
      allowCrossProvider: true,
      problem: null,
    });
    render(<RefusalFallbackSettings />);

    await userEvent.click(await screen.findByRole("combobox", { name: "Fallback model" }));
    await userEvent.click(await screen.findByRole("option", { name: /Claude Haiku 5.5/ }));

    await waitFor(() =>
      expect(apiPutMock).toHaveBeenCalledWith(URL, {
        model: "anthropic/claude-haiku-5-5",
        allowCrossProvider: true,
      })
    );
  });

  it("turns the fallback off", async () => {
    mockLoad(sonnet);
    apiPutMock.mockResolvedValue(off);
    render(<RefusalFallbackSettings />);

    await userEvent.click(await screen.findByRole("button", { name: /turn off/i }));

    await waitFor(() =>
      expect(apiPutMock).toHaveBeenCalledWith(URL, { model: null, allowCrossProvider: false })
    );
  });

  it("warns when the saved fallback can no longer be used", async () => {
    mockLoad({ ...sonnet, problem: "Model anthropic/claude-sonnet-5 is not available." });
    render(<RefusalFallbackSettings />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /not available\. Refused requests fail until you pick another model/
    );
  });

  it("shows the server's reason inline when saving fails", async () => {
    mockLoad(off);
    apiPutMock.mockRejectedValue(new ApiError(400, "Model x is blocked for tool use"));
    render(<RefusalFallbackSettings />);

    await userEvent.click(await screen.findByRole("combobox", { name: "Fallback model" }));
    await userEvent.click(await screen.findByRole("option", { name: /Claude Haiku 5.5/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent("Model x is blocked for tool use");
  });

  // A provider added or removed in the form above on the same tab changes
  // what this card can say: whether the saved model still has a provider, and
  // whether there is another provider to cross to. The page bumps refreshKey.
  it("reads again when a provider was added or removed on the page", async () => {
    mockLoad(sonnet, [anthropic]);
    const { rerender } = render(<RefusalFallbackSettings refreshKey={0} />);
    await screen.findByRole("combobox", { name: "Fallback model" });
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();

    mockLoad({ ...sonnet, problem: "Model anthropic/claude-sonnet-5 is not available." }, [
      anthropic,
      openai,
    ]);
    rerender(<RefusalFallbackSettings refreshKey={1} />);

    // The card keeps what it shows while it reads again.
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
    expect(await screen.findByRole("alert")).toHaveTextContent(/not available/);
    expect(screen.getByRole("checkbox", { name: /other providers/i })).toBeInTheDocument();
  });

  it("says so when the settings cannot be loaded", async () => {
    apiGetMock.mockRejectedValue(new Error("offline"));
    render(<RefusalFallbackSettings />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);
  });
});
