// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { toast } from "sonner";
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

import { DefaultAgentModelSettings } from "@/components/default-agent-model-settings";

const providers = [
  {
    id: "anthropic",
    name: "Anthropic",
    models: [
      { id: "anthropic/claude-sonnet-5", name: "Claude Sonnet 5" },
      { id: "anthropic/claude-haiku-5-5", name: "Claude Haiku 5.5" },
    ],
  },
];

function mockLoad(state: { model: string | null; problem: string | null }) {
  apiGetMock.mockImplementation(async (url: string) => {
    if (url === "/api/settings/providers/default-model") return state;
    if (url === "/api/providers/models") return { providers };
    throw new Error(`unexpected GET ${url}`);
  });
}

describe("DefaultAgentModelSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("says new agents get an automatic pick while no default is set", async () => {
    mockLoad({ model: null, problem: null });
    render(<DefaultAgentModelSettings />);

    expect(await screen.findByText(/picks a model for each new agent/i)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Default model" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /use automatic choice/i })).not.toBeInTheDocument();
  });

  it("saves the model the admin picks", async () => {
    mockLoad({ model: null, problem: null });
    apiPutMock.mockResolvedValue({ model: "anthropic/claude-haiku-5-5", problem: null });
    render(<DefaultAgentModelSettings />);

    await userEvent.click(await screen.findByRole("combobox", { name: "Default model" }));
    await userEvent.click(await screen.findByRole("option", { name: /Claude Haiku 5.5/ }));

    await waitFor(() =>
      expect(apiPutMock).toHaveBeenCalledWith("/api/settings/providers/default-model", {
        model: "anthropic/claude-haiku-5-5",
      })
    );
    expect(toast.success).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /use automatic choice/i })).toBeInTheDocument();
  });

  it("clears the default when the admin goes back to the automatic choice", async () => {
    mockLoad({ model: "anthropic/claude-haiku-5-5", problem: null });
    apiPutMock.mockResolvedValue({ model: null, problem: null });
    render(<DefaultAgentModelSettings />);

    await userEvent.click(await screen.findByRole("button", { name: /use automatic choice/i }));

    await waitFor(() =>
      expect(apiPutMock).toHaveBeenCalledWith("/api/settings/providers/default-model", {
        model: null,
      })
    );
    expect(screen.queryByRole("button", { name: /use automatic choice/i })).not.toBeInTheDocument();
  });

  it("shows the server's reason inline when the pick is rejected", async () => {
    mockLoad({ model: null, problem: null });
    apiPutMock.mockRejectedValue(
      new ApiError(400, "anthropic/claude-haiku-5-5 is not in the provider's model list")
    );
    render(<DefaultAgentModelSettings />);

    await userEvent.click(await screen.findByRole("combobox", { name: "Default model" }));
    await userEvent.click(await screen.findByRole("option", { name: /Claude Haiku 5.5/ }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/not in the provider's model list/);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("warns when the saved default can no longer be used", async () => {
    mockLoad({
      model: "anthropic/claude-haiku-5-5",
      problem: "anthropic/claude-haiku-5-5 is not in the provider's model list",
    });
    render(<DefaultAgentModelSettings />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /new agents get the automatic choice until you pick another model/i
    );
  });

  it("reloads when the providers change, without going back to loading", async () => {
    mockLoad({ model: "anthropic/claude-haiku-5-5", problem: null });
    const { rerender } = render(<DefaultAgentModelSettings providersVersion={0} />);
    await waitFor(() => expect(apiGetMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // The admin removed Anthropic in the form above the card.
    mockLoad({
      model: "anthropic/claude-haiku-5-5",
      problem: "Model anthropic/claude-haiku-5-5 is not available — its provider is not configured",
    });
    rerender(<DefaultAgentModelSettings providersVersion={1} />);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /new agents get the automatic choice until you pick another model/i
    );
    expect(apiGetMock).toHaveBeenCalledTimes(4);
    expect(screen.queryByText(/loading/i)).not.toBeInTheDocument();
  });

  it("recovers when a reload after a provider change works", async () => {
    apiGetMock.mockRejectedValue(new Error("boom"));
    const { rerender } = render(<DefaultAgentModelSettings providersVersion={0} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);

    mockLoad({ model: "anthropic/claude-haiku-5-5", problem: null });
    rerender(<DefaultAgentModelSettings providersVersion={1} />);

    expect(await screen.findByText(/every new agent starts on this model/i)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load/i)).not.toBeInTheDocument();
  });

  it("keeps a working card when a later reload fails", async () => {
    mockLoad({ model: "anthropic/claude-haiku-5-5", problem: null });
    const { rerender } = render(<DefaultAgentModelSettings providersVersion={0} />);
    expect(await screen.findByText(/every new agent starts on this model/i)).toBeInTheDocument();

    apiGetMock.mockRejectedValue(new Error("boom"));
    rerender(<DefaultAgentModelSettings providersVersion={1} />);
    await waitFor(() => expect(apiGetMock).toHaveBeenCalledTimes(4));

    expect(screen.getByText(/every new agent starts on this model/i)).toBeInTheDocument();
    expect(screen.queryByText(/couldn't load/i)).not.toBeInTheDocument();
  });

  it("says so when the settings cannot be loaded", async () => {
    apiGetMock.mockRejectedValue(new Error("boom"));
    render(<DefaultAgentModelSettings />);

    expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);
  });
});
