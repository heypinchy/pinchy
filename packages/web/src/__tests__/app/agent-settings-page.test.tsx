// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { AgentSettingsPageContent as AgentSettingsPage } from "@/components/agent-settings-page-content";
import { jsonResponse } from "@/test-helpers/fetch";
import { useSearchParams } from "next/navigation";
import { readonlySearchParams } from "@/test-helpers/navigation";

// Capture onChange callbacks from tab components
let capturedOnChangeGeneral: ((v: unknown, isDirty: boolean) => void) | undefined;
let capturedOnChangePersonality: ((v: unknown, isDirty: boolean) => void) | undefined;
let capturedOnChangeInstructions: ((v: string, isDirty: boolean) => void) | undefined;
let _capturedOnChangePermissions: ((v: unknown, isDirty: boolean) => void) | undefined;
let capturedMcpEnabled: boolean | undefined;

vi.mock("@/components/agent-settings-general", () => ({
  AgentSettingsGeneral: (props: { onChange: (v: unknown, isDirty: boolean) => void }) => {
    capturedOnChangeGeneral = props.onChange;
    return <div data-testid="general-tab">General</div>;
  },
}));

vi.mock("@/components/agent-settings-personality", () => ({
  AgentSettingsPersonality: (props: { onChange: (v: unknown, isDirty: boolean) => void }) => {
    capturedOnChangePersonality = props.onChange;
    return <div data-testid="personality-tab">Personality</div>;
  },
}));

vi.mock("@/components/agent-settings-file", () => ({
  AgentSettingsFile: (props: { onChange: (v: string, isDirty: boolean) => void }) => {
    capturedOnChangeInstructions = props.onChange;
    return <div data-testid="instructions-tab">Instructions</div>;
  },
}));

vi.mock("@/components/agent-settings-permissions", () => ({
  AgentSettingsPermissions: (props: {
    onChange: (v: unknown, isDirty: boolean) => void;
    mcpEnabled?: boolean;
  }) => {
    _capturedOnChangePermissions = props.onChange;
    capturedMcpEnabled = props.mcpEnabled;
    return <div data-testid="permissions-tab">Permissions</div>;
  },
}));

vi.mock("@/components/agent-settings-diagnostics", () => ({
  AgentSettingsDiagnostics: () => <div data-testid="diagnostics-tab">Diagnostics</div>,
}));

const mockTriggerRestart = vi.fn();
vi.mock("@/components/restart-provider", () => ({
  useRestart: () => ({ triggerRestart: mockTriggerRestart }),
}));

vi.mock("next/navigation", () => ({
  useParams: vi.fn().mockReturnValue({ agentId: "agent-1" }),
  useRouter: vi.fn().mockReturnValue({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  useSearchParams: vi.fn().mockReturnValue(new URLSearchParams()),
  usePathname: vi.fn().mockReturnValue("/chat/agent-1/settings"),
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: vi.fn().mockReturnValue({
      data: { user: { id: "1", email: "admin@test.com", role: "admin" } },
      isPending: false,
    }),
  },
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() },
}));

const agentData = {
  id: "agent-1",
  name: "Test Agent",
  model: "anthropic/claude-sonnet-4-6",
  isPersonal: false,
  allowedTools: [],
  pluginConfig: null,
  tagline: "A test agent",
  avatarSeed: "seed-1",
  personalityPresetId: "the-butler",
};

function mockFetchResponses() {
  return vi.spyOn(global, "fetch").mockImplementation(async (url) => {
    const urlStr = typeof url === "string" ? url : url.toString();
    if (urlStr.includes("/api/agents/agent-1/files/SOUL.md")) {
      return jsonResponse({ content: "# Soul" });
    }
    if (urlStr.includes("/api/agents/agent-1/files/AGENTS.md")) {
      return jsonResponse({ content: "# Agents" });
    }
    if (urlStr.includes("/api/agents/agent-1") && !urlStr.includes("/files/")) {
      return jsonResponse(agentData);
    }
    if (urlStr.includes("/api/providers/models")) {
      return jsonResponse({ providers: [] });
    }
    if (urlStr.includes("/api/data-directories")) {
      return jsonResponse({ directories: [] });
    }
    return jsonResponse({});
  });
}

describe("AgentSettingsPage", () => {
  // `ReturnType<typeof vi.spyOn>` erases the concrete `fetch` signature (spyOn
  // is generic/overloaded), which made every `fetchSpy.mock.calls` element
  // implicitly `any`. `mockFetchResponses` is a concrete (non-generic) call to
  // `vi.spyOn(global, "fetch")`, so its return type carries the real signature.
  let fetchSpy: ReturnType<typeof mockFetchResponses>;

  beforeEach(() => {
    capturedOnChangeGeneral = undefined;
    capturedOnChangePersonality = undefined;
    capturedOnChangeInstructions = undefined;
    _capturedOnChangePermissions = undefined;
    capturedMcpEnabled = undefined;
    mockTriggerRestart.mockClear();
    vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams());
    fetchSpy = mockFetchResponses();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    vi.clearAllMocks();
  });

  it("should render all tab labels", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    expect(screen.getByRole("tab", { name: /general/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /personality/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /instructions/i })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: /permissions/i })).toBeInTheDocument();
  });

  it("should show a disabled save button when nothing is dirty", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    expect(screen.getByRole("button", { name: /save/i })).toBeDisabled();
    expect(screen.getByText("All changes saved")).toBeInTheDocument();
  });

  // Diagnostics, Telegram and Automations act immediately — nothing there is a
  // draft. A bar reading "All changes saved" beside a Save button promised a
  // step those sections do not have.
  it("shows no save bar on a live section with nothing unsaved", async () => {
    vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=diagnostics"));
    render(<AgentSettingsPage />);
    await screen.findByTestId("diagnostics-tab");

    expect(screen.queryByText("All changes saved")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^save/i })).not.toBeInTheDocument();
  });

  // It cannot simply vanish on live sections: an unsaved edit in General must
  // stay in view, and savable, while the user looks at Diagnostics.
  it("keeps the save bar on a live section while another section has unsaved changes", async () => {
    vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=diagnostics"));
    render(<AgentSettingsPage />);
    await screen.findByTestId("diagnostics-tab");

    // General stays mounted (keepMounted), so its draft can be dirty while
    // another section is showing — exactly a user's half-finished edit.
    act(() => {
      capturedOnChangeGeneral?.({ name: "Renamed" }, true);
    });

    expect(screen.getByText("Unsaved changes")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save/i })).toBeEnabled();
  });

  it("should show 'Save' button (not restart) when only non-restart tab is dirty", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    // Simulate personality tab reporting dirty
    act(() => {
      capturedOnChangePersonality?.(
        { avatarSeed: "new-seed", presetId: null, soulContent: "New soul" },
        true
      );
    });

    await waitFor(() => {
      const btn = screen.getByRole("button", { name: /save/i });
      expect(btn).toBeInTheDocument();
      expect(btn).not.toHaveTextContent(/restart/i);
    });
  });

  it("should show 'Save & Restart' button when a restart-requiring tab is dirty", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    // Simulate general tab reporting dirty
    act(() => {
      capturedOnChangeGeneral?.(
        {
          name: "New Name",
          tagline: "tagline",
          model: "anthropic/claude-sonnet-4-6",
          starterPrompts: [],
        },
        true
      );
    });

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /save & restart/i })).toBeInTheDocument();
    });
  });

  it("should show dot indicator on dirty tab", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    act(() => {
      capturedOnChangePersonality?.(
        { avatarSeed: "new-seed", presetId: null, soulContent: "changed" },
        true
      );
    });

    await waitFor(() => {
      // The personality tab trigger should have a dirty indicator
      const personalityTab = screen.getByRole("tab", { name: /personality/i });
      expect(personalityTab.querySelector("[aria-label='unsaved changes']")).toBeInTheDocument();
    });
  });

  it("should call PATCH and file PUT APIs on Save", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    // Mark personality and instructions dirty
    act(() => {
      capturedOnChangePersonality?.(
        { avatarSeed: "new-seed", presetId: null, soulContent: "New soul" },
        true
      );
      capturedOnChangeInstructions?.("New instructions", true);
    });

    await waitFor(() => screen.getByRole("button", { name: /save/i }));

    fetchSpy.mockClear();
    await userEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => {
      const calls = fetchSpy.mock.calls.map(([url, opts]) => ({
        url: typeof url === "string" ? url : url.toString(),
        method: (opts as RequestInit)?.method,
        body: (opts as RequestInit)?.body,
      }));

      expect(calls.some((c) => c.url.includes("SOUL.md") && c.method === "PUT")).toBe(true);
      expect(calls.some((c) => c.url.includes("AGENTS.md") && c.method === "PUT")).toBe(true);
    });
  });

  it("should show confirmation dialog before Save & Restart", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    act(() => {
      capturedOnChangeGeneral?.(
        { name: "New Name", tagline: "", model: "anthropic/claude-sonnet-4-6", starterPrompts: [] },
        true
      );
    });

    await waitFor(() => screen.getByRole("button", { name: /save & restart/i }));
    await userEvent.click(screen.getByRole("button", { name: /save & restart/i }));

    await waitFor(() => {
      expect(screen.getByText(/apply changes and restart/i)).toBeInTheDocument();
    });
  });

  it("should call triggerRestart after confirming Save & Restart", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    act(() => {
      capturedOnChangeGeneral?.(
        { name: "New Name", tagline: "", model: "anthropic/claude-sonnet-4-6", starterPrompts: [] },
        true
      );
    });

    await waitFor(() => screen.getByRole("button", { name: /save & restart/i }));

    fetchSpy.mockClear();
    await userEvent.click(screen.getByRole("button", { name: /save & restart/i }));

    // Confirm in the dialog — the AlertDialogAction button
    await waitFor(() => screen.getByText(/apply changes and restart/i));
    const confirmButtons = screen.getAllByRole("button", { name: /save & restart/i });
    // The dialog's confirm button is the last one rendered
    await userEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(mockTriggerRestart).toHaveBeenCalled();
    });
  });

  it("should set window.onbeforeunload when there are dirty tabs", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    expect(window.onbeforeunload).toBeNull();

    act(() => {
      capturedOnChangeGeneral?.(
        { name: "Changed", tagline: "", model: "anthropic/claude-sonnet-4-6", starterPrompts: [] },
        true
      );
    });

    await waitFor(() => {
      expect(window.onbeforeunload).not.toBeNull();
    });
  });

  it("should clear window.onbeforeunload when dirty tabs are cleared after save", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    act(() => {
      capturedOnChangePersonality?.(
        { avatarSeed: "new", presetId: null, soulContent: "changed" },
        true
      );
    });

    await waitFor(() => screen.getByRole("button", { name: /save/i }));

    fetchSpy.mockClear();
    await userEvent.click(screen.getByRole("button", { name: /save/i }));

    await waitFor(() => {
      expect(window.onbeforeunload).toBeNull();
    });
  });

  it("should call DELETE on integrations endpoint when permissions dirty with empty integrations", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    // Simulate permissions tab dirty with empty integrations (no connections configured)
    act(() => {
      _capturedOnChangePermissions?.(
        { allowedTools: [], allowedPaths: [], integrations: [], integrationsLoaded: true },
        true
      );
    });

    await waitFor(() => screen.getByRole("button", { name: /save & restart/i }));

    fetchSpy.mockClear();
    await userEvent.click(screen.getByRole("button", { name: /save & restart/i }));

    // Confirm in the dialog
    await waitFor(() => screen.getByText(/apply changes and restart/i));
    const confirmButtons = screen.getAllByRole("button", { name: /save & restart/i });
    await userEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      const calls = fetchSpy.mock.calls.map(([url, opts]) => ({
        url: typeof url === "string" ? url : url.toString(),
        method: (opts as RequestInit)?.method,
      }));

      expect(
        calls.some(
          (c) => c.url.includes("/api/agents/agent-1/integrations") && c.method === "DELETE"
        )
      ).toBe(true);
    });
  });

  it("should NOT call DELETE on integrations endpoint when permissions dirty with integrations set", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    // Simulate permissions tab dirty with integrations set (connection configured)
    act(() => {
      _capturedOnChangePermissions?.(
        {
          allowedTools: [],
          allowedPaths: [],
          integrations: [
            {
              connectionId: "conn-1",
              permissions: [{ model: "res.partner", operation: "read" }],
            },
          ],
        },
        true
      );
    });

    await waitFor(() => screen.getByRole("button", { name: /save & restart/i }));

    fetchSpy.mockClear();
    await userEvent.click(screen.getByRole("button", { name: /save & restart/i }));

    // Confirm in the dialog
    await waitFor(() => screen.getByText(/apply changes and restart/i));
    const confirmButtons = screen.getAllByRole("button", { name: /save & restart/i });
    await userEvent.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      const calls = fetchSpy.mock.calls.map(([url, opts]) => ({
        url: typeof url === "string" ? url : url.toString(),
        method: (opts as RequestInit)?.method,
      }));

      // Should call PUT, not DELETE
      expect(
        calls.some((c) => c.url.includes("/api/agents/agent-1/integrations") && c.method === "PUT")
      ).toBe(true);
      expect(
        calls.some(
          (c) => c.url.includes("/api/agents/agent-1/integrations") && c.method === "DELETE"
        )
      ).toBe(false);
    });
  });

  it("should save integrations before agent PATCH so config regen reads updated permissions", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    act(() => {
      _capturedOnChangePermissions?.(
        {
          allowedTools: ["email_draft"],
          allowedPaths: [],
          integrations: [
            {
              connectionId: "conn-1",
              permissions: [{ model: "email", operation: "draft" }],
            },
          ],
        },
        true
      );
    });

    await waitFor(() => screen.getByRole("button", { name: /save & restart/i }));

    // Track whether agent PATCH starts before integration PUT finishes.
    // If they run in parallel, the PATCH would start while the PUT is still pending.
    let integrationPutResolved = false;
    let patchStartedBeforePutResolved = false;

    // Hold the PUT pending on a controllable deferred instead of a real
    // wall-clock setTimeout — gives a deterministic window for detecting
    // parallelism without slowing the suite or relying on CI scheduling.
    let resolveIntegrationPut!: () => void;
    const integrationPutPending = new Promise<void>((r) => {
      resolveIntegrationPut = r;
    });

    fetchSpy.mockImplementation(async (url, opts) => {
      const urlStr = typeof url === "string" ? url : url.toString();
      const method = (opts as RequestInit)?.method ?? "GET";
      if (urlStr.includes("/api/agents/agent-1/integrations") && method === "PUT") {
        await integrationPutPending;
        integrationPutResolved = true;
      } else if (urlStr.includes("/api/agents/agent-1") && method === "PATCH") {
        // Invariant: this branch must run synchronously up to `return` —
        // no `await` before the flag check. The detection logic relies on
        // the PATCH mock body executing fully in the same synchronous
        // invocation as the fetch call, so that "PATCH in parallel with
        // PUT" produces a deterministic flag set before the test code
        // resumes after the `waitFor(PUT was called)` below.
        if (!integrationPutResolved) {
          patchStartedBeforePutResolved = true;
        }
      }
      return jsonResponse({});
    });

    await userEvent.click(screen.getByRole("button", { name: /save & restart/i }));
    await waitFor(() => screen.getByText(/apply changes and restart/i));
    const confirmButtons = screen.getAllByRole("button", { name: /save & restart/i });
    await userEvent.click(confirmButtons[confirmButtons.length - 1]);

    // Wait until the PUT has been dispatched (and is now suspended on the
    // deferred). If the save handler dispatches in parallel, the PATCH
    // would also have been called by this point and the flag would be set;
    // sequential dispatch leaves PATCH unfired until we resolve the PUT.
    await waitFor(() =>
      expect(fetchSpy).toHaveBeenCalledWith(
        expect.stringContaining("/api/agents/agent-1/integrations"),
        expect.objectContaining({ method: "PUT" })
      )
    );

    resolveIntegrationPut();

    await waitFor(() => {
      expect(integrationPutResolved).toBe(true);
      expect(patchStartedBeforePutResolved).toBe(false);
    });
  });

  it("should show nav warning dialog when clicking Back to Chat with dirty state", async () => {
    render(<AgentSettingsPage />);
    await waitFor(() => screen.getByText("Agent Settings"));

    act(() => {
      capturedOnChangePersonality?.(
        { avatarSeed: "new-seed", presetId: null, soulContent: "changed" },
        true
      );
    });

    await waitFor(() => screen.getByRole("button", { name: /save/i }));

    await userEvent.click(screen.getByRole("button", { name: /← back to chat/i }));

    await waitFor(() => {
      expect(screen.getByText(/leave without saving/i)).toBeInTheDocument();
    });
  });

  describe("mcpEnabled prop threading", () => {
    it("defaults mcpEnabled to false when the caller doesn't pass it (fail closed)", async () => {
      render(<AgentSettingsPage />);
      await waitFor(() => screen.getByText("Agent Settings"));

      expect(capturedMcpEnabled).toBe(false);
    });

    it("passes mcpEnabled through to AgentSettingsPermissions when the caller sets it", async () => {
      render(<AgentSettingsPage mcpEnabled={true} />);
      await waitFor(() => screen.getByText("Agent Settings"));

      expect(capturedMcpEnabled).toBe(true);
    });
  });

  // The six loads run from an effect that awaits nothing. Before it caught, a
  // network failure rendered "Agent not found." for an agent that exists, and
  // a failed SOUL.md or AGENTS.md load opened its editor empty — whose Save
  // replaced the real file.
  describe("load failure", () => {
    function failLoad(failing: string, response: () => Promise<Response>) {
      const inner = fetchSpy.getMockImplementation()!;
      fetchSpy.mockImplementation(async (url, init) =>
        String(url) === failing ? response() : inner(url, init)
      );
    }

    it.each([
      ["the agent", "/api/agents/agent-1"],
      ["SOUL.md", "/api/agents/agent-1/files/SOUL.md"],
      ["AGENTS.md", "/api/agents/agent-1/files/AGENTS.md"],
      ["the models", "/api/providers/models"],
    ])("says the settings could not be loaded when %s fails to load", async (_label, failing) => {
      failLoad(failing, () => Promise.reject(new TypeError("Failed to fetch")));
      render(<AgentSettingsPage />);

      expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);
      expect(screen.queryByText("Agent not found.")).not.toBeInTheDocument();
      expect(screen.queryByText("Agent Settings")).not.toBeInTheDocument();
    });

    it("surfaces a 500 the same way", async () => {
      failLoad("/api/agents/agent-1/files/SOUL.md", async () => jsonResponse({}, { status: 500 }));
      render(<AgentSettingsPage />);

      expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);
      expect(screen.queryByText("Agent Settings")).not.toBeInTheDocument();
    });

    it("still says the agent was not found for a 404", async () => {
      failLoad("/api/agents/agent-1", async () =>
        jsonResponse({ error: "Agent not found" }, { status: 404 })
      );
      render(<AgentSettingsPage />);

      expect(await screen.findByText("Agent not found.")).toBeInTheDocument();
    });

    // The integrations list is admin-only: a member's own personal agent gets
    // a 403 for it, which is "no integrations", not a failed page.
    it("renders the settings when the integrations list answers 403", async () => {
      failLoad("/api/integrations", async () =>
        jsonResponse({ error: "Forbidden" }, { status: 403 })
      );
      render(<AgentSettingsPage />);

      expect(await screen.findByText("Agent Settings")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    // Any other integrations failure leaves the list unknown: the permissions
    // tab says so and keeps the saved grants, but the rest of the page loads.
    it("renders the settings when the integrations list fails", async () => {
      failLoad("/api/integrations", async () => jsonResponse({}, { status: 500 }));
      render(<AgentSettingsPage />);

      expect(await screen.findByText("Agent Settings")).toBeInTheDocument();
      expect(screen.queryByText(/couldn't load this agent's settings/i)).not.toBeInTheDocument();
    });

    // A refusal the route explains (personal agents switched off: 403) is not
    // fixed by reloading; the page says what the route said.
    it("shows the route's own reason when it refuses the agent", async () => {
      failLoad("/api/agents/agent-1", async () =>
        jsonResponse({ error: "Personal agents are turned off on this instance." }, { status: 403 })
      );
      render(<AgentSettingsPage />);

      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Personal agents are turned off on this instance.");
      expect(alert).not.toHaveTextContent(/reload the page/i);
    });

    // An expired session is fixed by reloading: that is what sends it to login.
    it("still says to reload when the session has expired", async () => {
      failLoad("/api/agents/agent-1", async () =>
        jsonResponse({ error: "Unauthorized" }, { status: 401 })
      );
      render(<AgentSettingsPage />);

      expect(await screen.findByRole("alert")).toHaveTextContent(/reload the page/i);
    });

    // The reload after a save passes no signal: its failure must leave the
    // saved page in place and say so in a toast, not replace it with an alert.
    it("keeps the page and toasts when the reload after a save fails", async () => {
      const { toast } = await import("sonner");
      render(<AgentSettingsPage />);
      await screen.findByText("Agent Settings");

      const inner = fetchSpy.getMockImplementation()!;
      fetchSpy.mockImplementation(async (url, init) =>
        String(url) === "/api/agents/agent-1" && init?.method === "GET"
          ? Promise.reject(new TypeError("Failed to fetch"))
          : inner(url, init)
      );
      act(() => {
        capturedOnChangeGeneral?.(
          {
            name: "New Name",
            tagline: "",
            model: "anthropic/claude-sonnet-4-6",
            starterPrompts: [],
          },
          true
        );
      });
      await userEvent.click(await screen.findByRole("button", { name: /save & restart/i }));
      await screen.findByText(/apply changes and restart/i);
      const confirmButtons = screen.getAllByRole("button", { name: /save & restart/i });
      await userEvent.click(confirmButtons[confirmButtons.length - 1]);

      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Failed to reload agent settings")
      );
      expect(screen.getByText("Agent Settings")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("cancels its loads when it unmounts mid-flight", async () => {
      const signals: (AbortSignal | undefined)[] = [];
      fetchSpy.mockImplementation(async (_url, init) => {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>(() => {});
      });
      const { unmount } = render(<AgentSettingsPage />);

      await waitFor(() => expect(signals).toHaveLength(6));
      unmount();

      expect(signals.every((signal) => signal?.aborted)).toBe(true);
    });
  });
});
