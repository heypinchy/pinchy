// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach, onTestFinished } from "vitest";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { useRouter, useSearchParams } from "next/navigation";
import { SettingsPageContent as SettingsPage } from "@/components/settings-page-content";
import { jsonResponse } from "@/test-helpers/fetch";
import { readonlySearchParams } from "@/test-helpers/navigation";

const mockToastError = vi.fn();
vi.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args), success: vi.fn() },
}));

let capturedProviderProps: {
  onSuccess?: () => void;
  submitLabel?: string;
  configuredProviders?: Record<string, { configured: boolean }>;
  defaultProvider?: string | null;
  manageCustomProviders?: boolean;
} = {};

let capturedOnDirtyChangeProvider: ((isDirty: boolean) => void) | undefined;
let capturedOnDirtyChangeContext: ((isDirty: boolean) => void) | undefined;
let capturedOnDirtyChangeProfile: ((isDirty: boolean) => void) | undefined;

vi.mock("@/components/provider-key-form", () => ({
  ProviderKeyForm: (props: {
    onSuccess: () => void;
    submitLabel?: string;
    configuredProviders?: Record<string, { configured: boolean }>;
    defaultProvider?: string | null;
    onDirtyChange?: (isDirty: boolean) => void;
    manageCustomProviders?: boolean;
  }) => {
    capturedProviderProps = props;
    capturedOnDirtyChangeProvider = props.onDirtyChange;
    return (
      <button onClick={props.onSuccess} data-testid="mock-provider-form">
        {props.submitLabel || "Continue"}
      </button>
    );
  },
}));

let capturedUsersRefreshKey: number | undefined;
vi.mock("@/components/settings-users", () => ({
  SettingsUsers: ({
    currentUserId,
    refreshKey,
  }: {
    currentUserId: string;
    refreshKey?: number;
  }) => {
    capturedUsersRefreshKey = refreshKey;
    return (
      <div data-testid="mock-settings-users">
        Users (currentUserId: {currentUserId}, refreshKey: {refreshKey})
      </div>
    );
  },
}));

let capturedOnEnterpriseActivated: (() => void) | undefined;
vi.mock("@/components/settings-license", () => ({
  SettingsLicense: ({ onEnterpriseActivated }: { onEnterpriseActivated?: () => void }) => {
    capturedOnEnterpriseActivated = onEnterpriseActivated;
    return <div data-testid="mock-settings-license">License</div>;
  },
}));

let capturedGroupsRefreshKey: number | undefined;
vi.mock("@/components/settings-groups", () => ({
  SettingsGroups: ({ refreshKey }: { refreshKey?: number }) => {
    capturedGroupsRefreshKey = refreshKey;
    return <div data-testid="mock-settings-groups">Groups (refreshKey: {refreshKey})</div>;
  },
}));

vi.mock("@/components/timezone-settings", () => ({
  TimezoneSettings: ({ onSaved }: { onSaved?: (timezone: string) => void }) => (
    <div data-testid="mock-timezone-settings">
      Timezone
      <button onClick={() => onSaved?.("America/New_York")}>mock-save-timezone</button>
    </div>
  ),
}));

vi.mock("@/components/knowledge-index-schedule-settings", () => ({
  KnowledgeIndexScheduleSettings: ({ refreshKey }: { refreshKey?: number }) => (
    <div data-testid="mock-knowledge-index-schedule" data-refresh-key={refreshKey}>
      Knowledge Base Indexing
    </div>
  ),
}));

vi.mock("@/components/refusal-fallback-settings", () => ({
  RefusalFallbackSettings: ({ refreshKey }: { refreshKey?: number }) => (
    <div data-testid="mock-refusal-fallback-settings" data-refresh-key={refreshKey}>
      When the provider refuses
    </div>
  ),
}));

vi.mock("@/components/default-agent-model-settings", () => ({
  DefaultAgentModelSettings: (props: { providersVersion?: number }) => (
    <div
      data-testid="mock-default-agent-model-settings"
      data-providers-version={props.providersVersion}
    >
      Default model for new agents
    </div>
  ),
}));

vi.mock("@/components/email-delivery-settings", () => ({
  EmailDeliverySettings: () => <div data-testid="mock-email-delivery-settings">Email delivery</div>,
}));

vi.mock("@/components/member-access-settings", () => ({
  MemberAccessSettings: () => <div data-testid="mock-member-access-settings">Member access</div>,
}));

vi.mock("@/components/settings-context", () => ({
  SettingsContext: ({
    userContext,
    orgContext,
    userContextFailed,
    orgContextFailed,
    isAdmin,
    onDirtyChange,
  }: {
    userContext: string | null;
    orgContext: string | null;
    userContextFailed?: boolean;
    orgContextFailed?: boolean;
    isAdmin: boolean;
    onDirtyChange?: (isDirty: boolean) => void;
  }) => {
    capturedOnDirtyChangeContext = onDirtyChange;
    return (
      <div data-testid="mock-settings-context">
        Context (isAdmin: {String(isAdmin)}, userContext: {userContext}, orgContext: {orgContext}
        {userContextFailed && ", userContextFailed"}
        {orgContextFailed && ", orgContextFailed"})
      </div>
    );
  },
}));

vi.mock("@/components/settings-profile", () => ({
  SettingsProfile: ({
    userName,
    onDirtyChange,
  }: {
    userName: string;
    onDirtyChange?: (isDirty: boolean) => void;
  }) => {
    capturedOnDirtyChangeProfile = onDirtyChange;
    return <div data-testid="mock-settings-profile">Profile (userName: {userName})</div>;
  },
}));

vi.mock("next/navigation", () => ({
  useRouter: vi.fn().mockReturnValue({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: vi.fn().mockReturnValue(new URLSearchParams()),
  usePathname: vi.fn().mockReturnValue("/settings"),
}));

const mockUseSession = vi.fn();
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => mockUseSession(),
  },
}));

describe("Settings Page", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let isCurrentTestAdmin = true;

  const adminSession = {
    data: {
      user: { id: "admin-1", name: "Admin Alice", role: "admin" },
    },
    isPending: false,
  };

  const userSession = {
    data: {
      user: { id: "user-1", name: "Regular Bob", role: "member" },
    },
    isPending: false,
  };

  function mockContextFetches() {
    return jsonResponse({ content: "" });
  }

  function setupAdminFetchMocks(providerData?: object) {
    const pd = providerData ?? {
      defaultProvider: null,
      providers: {
        anthropic: { configured: false },
        openai: { configured: false },
        google: { configured: false },
      },
    };
    vi.mocked(global.fetch).mockImplementation(async (url) => {
      const path = typeof url === "string" ? url : url.toString();
      if (path === "/api/settings/providers") {
        return jsonResponse(pd);
      }
      if (path === "/api/users/me/context" || path === "/api/settings/context") {
        return mockContextFetches();
      }
      return { ok: false } as Response;
    });
  }

  beforeEach(() => {
    fetchSpy = vi.spyOn(global, "fetch").mockImplementation(vi.fn());
    vi.clearAllMocks();
    vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams());
    capturedProviderProps = {};
    capturedOnDirtyChangeProvider = undefined;
    capturedOnDirtyChangeContext = undefined;
    capturedOnDirtyChangeProfile = undefined;
    capturedOnEnterpriseActivated = undefined;
    capturedGroupsRefreshKey = undefined;
    capturedUsersRefreshKey = undefined;
    isCurrentTestAdmin = true;
    mockUseSession.mockReturnValue(adminSession);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    // Tab clicks write jsdom's history for real now; the location must not
    // carry into the next test.
    // Through the prototype: a test's own replaceState spy is restored only
    // after afterEach runs (onTestFinished), and would swallow this call.
    History.prototype.replaceState.call(window.history, null, "", "/");
  });

  // The nightly reindex is read in the org timezone, so it lives next to it.
  it("shows the nightly knowledge-base reindex on the Organization tab, beside the timezone", async () => {
    vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=organization"));
    setupAdminFetchMocks();

    render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

    expect(await screen.findByTestId("mock-knowledge-index-schedule")).toBeInTheDocument();
    expect(screen.getByTestId("mock-timezone-settings")).toBeInTheDocument();
  });

  // The reindex card shows its time in the org timezone; saving a new zone in
  // the card above must make it read again rather than keep the old label.
  it("has the nightly reindex card reload after the timezone is saved", async () => {
    vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=organization"));
    setupAdminFetchMocks();

    render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
    const card = await screen.findByTestId("mock-knowledge-index-schedule");
    const before = card.getAttribute("data-refresh-key");

    fireEvent.click(screen.getByText("mock-save-timezone"));

    await waitFor(() =>
      expect(
        screen.getByTestId("mock-knowledge-index-schedule").getAttribute("data-refresh-key")
      ).not.toBe(before)
    );
  });

  it("should render the page title", async () => {
    setupAdminFetchMocks();

    render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

    await waitFor(() => {
      expect(screen.getByText("Settings")).toBeInTheDocument();
    });
  });

  describe("Admin user", () => {
    beforeEach(() => {
      mockUseSession.mockReturnValue(adminSession);
    });

    it("puts Member access in the Organization tab, beside the timezone", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
      await userEvent.click(await screen.findByRole("tab", { name: "Organization" }));

      expect(screen.getByTestId("mock-member-access-settings")).toBeInTheDocument();
      expect(screen.getByTestId("mock-timezone-settings")).toBeInTheDocument();
    });

    it("puts Email delivery in the Organization tab (#1309)", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
      await userEvent.click(await screen.findByRole("tab", { name: "Organization" }));

      expect(screen.getByTestId("mock-email-delivery-settings")).toBeInTheDocument();
    });

    it("puts the default model for new agents in the AI Provider tab", async () => {
      setupAdminFetchMocks();
      vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=provider"));

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      expect(await screen.findByTestId("mock-default-agent-model-settings")).toBeInTheDocument();
    });

    it("puts the refusal fallback in the AI Provider tab", async () => {
      setupAdminFetchMocks();
      vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=provider"));

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      expect(await screen.findByTestId("mock-refusal-fallback-settings")).toBeInTheDocument();
    });

    it("should render AI Provider, Users, Context, and Profile tabs", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => {
        // The LLM provider tab is labelled "AI Provider" to disambiguate it from
        // OAuth "providers" (Google/Microsoft). The underlying tab value stays
        // "provider" (asserted below via the tab= link check) so no links break.
        expect(screen.getByRole("tab", { name: "AI Provider" })).toBeInTheDocument();
        expect(screen.queryByRole("tab", { name: "Provider" })).not.toBeInTheDocument();
        expect(screen.getByRole("tab", { name: "Users" })).toBeInTheDocument();
        expect(screen.getByRole("tab", { name: "Context" })).toBeInTheDocument();
        expect(screen.getByRole("tab", { name: "Profile" })).toBeInTheDocument();
      });
    });

    it("should show Context tab content by default for admin", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => {
        expect(screen.getByTestId("mock-settings-context")).toBeInTheDocument();
      });

      const contextTab = screen.getByRole("tab", { name: /context/i });
      expect(contextTab).toHaveAttribute("data-state", "active");
    });

    it("should render AI Provider section with ProviderKeyForm", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => {
        expect(screen.getByTestId("mock-provider-form")).toBeInTheDocument();
      });

      // The card heading must agree with the tab label and with the chat
      // error hint ("Go to Settings > AI Provider…"), which both already say
      // "AI Provider". 3966c06b renamed the tab and missed this heading, so a
      // user following that hint landed on a card still titled "LLM Provider".
      // Scoped to the card that holds the provider form — several tabs stay
      // mounted, so the first card-title in the container is not necessarily
      // this one.
      const providerCard = screen.getByTestId("mock-provider-form").closest('[data-slot="card"]');
      expect(providerCard?.querySelector('[data-slot="card-title"]')).toHaveTextContent(
        "AI Provider"
      );
    });

    it("should show loading state while fetching provider status", () => {
      vi.mocked(global.fetch).mockImplementation(async (url) => {
        const path = typeof url === "string" ? url : url.toString();
        if (path === "/api/settings/providers") {
          return new Promise(() => {}) as unknown as Response;
        }
        return mockContextFetches();
      });

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      expect(screen.getAllByText("Loading...").length).toBeGreaterThanOrEqual(1);
    });

    it("should pass configuredProviders and defaultProvider to ProviderKeyForm after fetch", async () => {
      const providerData = {
        defaultProvider: "anthropic",
        providers: {
          anthropic: { configured: true },
          openai: { configured: false },
          google: { configured: false },
        },
      };

      setupAdminFetchMocks(providerData);

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => {
        expect(screen.getByTestId("mock-provider-form")).toBeInTheDocument();
      });

      expect(capturedProviderProps.configuredProviders).toEqual(providerData.providers);
      expect(capturedProviderProps.defaultProvider).toBe("anthropic");
    });

    it("should only contain links to valid settings tabs", async () => {
      setupAdminFetchMocks();

      const { container } = render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => screen.getByTestId("mock-provider-form"));

      const allLinks = container.querySelectorAll("a[href*='tab=']");
      const adminTabs = ["context", "profile", "provider", "users", "groups", "license"];

      allLinks.forEach((link) => {
        const href = link.getAttribute("href") ?? "";
        const url = new URL(href, "http://localhost");
        const tab = url.searchParams.get("tab");
        expect(adminTabs.includes(tab ?? ""), `Found link to unknown tab "${tab}": ${href}`).toBe(
          true
        );
      });
    });

    // #894 settings redesign: the AI-Provider tab renders ONE unified grid via
    // ProviderKeyForm's `manageCustomProviders` mode — the separate
    // `OpenAiCompatibleProvidersSection` card was removed entirely.
    it("should render ProviderKeyForm in manageCustomProviders mode and not a separate OpenAI-compatible providers card", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => {
        expect(screen.getByTestId("mock-provider-form")).toBeInTheDocument();
      });

      expect(capturedProviderProps.manageCustomProviders).toBe(true);
      expect(screen.queryByText("OpenAI-compatible providers")).not.toBeInTheDocument();
    });

    it("should re-fetch provider status after onSuccess", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => {
        expect(screen.getByTestId("mock-provider-form")).toBeInTheDocument();
      });

      const providerLoads = () =>
        vi.mocked(global.fetch).mock.calls.filter(([url]) => url === "/api/settings/providers")
          .length;
      const before = providerLoads();
      capturedProviderProps.onSuccess!();

      await waitFor(() => {
        expect(providerLoads()).toBe(before + 1);
      });
    });

    it("tells the default-model card that the providers changed", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      const card = await screen.findByTestId("mock-default-agent-model-settings");
      expect(card.dataset.providersVersion).toBe("0");
      act(() => capturedProviderProps.onSuccess!());

      await waitFor(() => {
        expect(card.dataset.providersVersion).toBe("1");
      });
    });
  });

  // A provider added or removed in the form changes what the refusal fallback
  // card can say (is the saved model still usable, is there another provider
  // to cross to), so it reads again.
  it("has the refusal fallback card reload after the provider form saved", async () => {
    setupAdminFetchMocks();

    render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
    await waitFor(() => {
      expect(screen.getByTestId("mock-provider-form")).toBeInTheDocument();
    });
    const before = screen
      .getByTestId("mock-refusal-fallback-settings")
      .getAttribute("data-refresh-key");

    act(() => capturedProviderProps.onSuccess!());

    await waitFor(() =>
      expect(
        screen.getByTestId("mock-refusal-fallback-settings").getAttribute("data-refresh-key")
      ).not.toBe(before)
    );
  });

  describe("enterprise activation", () => {
    it("should increment SettingsGroups refreshKey when license is activated", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => screen.getByTestId("mock-settings-license"));

      const initialRefreshKey = capturedGroupsRefreshKey;

      act(() => {
        capturedOnEnterpriseActivated?.();
      });

      await waitFor(() => {
        expect(capturedGroupsRefreshKey).toBeGreaterThan(initialRefreshKey ?? -1);
      });
    });

    it("should increment SettingsUsers refreshKey when license is activated", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => screen.getByTestId("mock-settings-license"));

      const initialRefreshKey = capturedUsersRefreshKey;

      act(() => {
        capturedOnEnterpriseActivated?.();
      });

      await waitFor(() => {
        expect(capturedUsersRefreshKey).toBeGreaterThan(initialRefreshKey ?? -1);
      });
    });
  });

  it("should default to Context tab for admin even when session loads async", async () => {
    // Simulate: first render has no session, then session loads
    const pendingSession = { data: null, isPending: true };
    mockUseSession.mockReturnValue(pendingSession);
    setupAdminFetchMocks();

    const { rerender } = render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

    // Session loads → admin
    mockUseSession.mockReturnValue(adminSession);
    rerender(<SettingsPage isAdmin={isCurrentTestAdmin} />);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Context" })).toBeInTheDocument();
    });

    // Context tab should be the active/selected one
    const contextTab = screen.getByRole("tab", { name: "Context" });
    expect(contextTab).toHaveAttribute("data-state", "active");
  });

  describe("Tab state preservation (keepMounted)", () => {
    beforeEach(() => {
      mockUseSession.mockReturnValue(adminSession);
    });

    it("should keep Context tab content mounted when switching away", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      // Wait for the page to finish loading (tabs become available)
      await waitFor(() => screen.getByRole("tab", { name: "Context" }));

      // Switch to Context tab
      await userEvent.click(screen.getByRole("tab", { name: "Context" }));
      await waitFor(() => screen.getByTestId("mock-settings-context"));

      // Switch to Profile tab
      await userEvent.click(screen.getByRole("tab", { name: "Profile" }));

      // Context tab content should still be in the DOM (keepMounted)
      expect(screen.getByTestId("mock-settings-context")).toBeInTheDocument();
    });
  });

  describe("dirty dot indicators", () => {
    it("should show dirty dot on Provider tab when ProviderKeyForm reports dirty", async () => {
      setupAdminFetchMocks();
      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
      await waitFor(() => screen.getByTestId("mock-provider-form"));

      act(() => {
        capturedOnDirtyChangeProvider?.(true);
      });

      await waitFor(() => {
        const providerTab = screen.getByRole("tab", { name: /provider/i });
        expect(providerTab.querySelector("[aria-label='unsaved changes']")).toBeInTheDocument();
      });
    });

    it("should show dirty dot on Context tab when SettingsContext reports dirty", async () => {
      setupAdminFetchMocks();
      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
      await waitFor(() => screen.getByRole("tab", { name: "Context" }));

      act(() => {
        capturedOnDirtyChangeContext?.(true);
      });

      await waitFor(() => {
        const contextTab = screen.getByRole("tab", { name: /context/i });
        expect(contextTab.querySelector("[aria-label='unsaved changes']")).toBeInTheDocument();
      });
    });

    it("should show dirty dot on Profile tab when SettingsProfile reports dirty", async () => {
      setupAdminFetchMocks();
      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
      await waitFor(() => screen.getByRole("tab", { name: "Profile" }));

      act(() => {
        capturedOnDirtyChangeProfile?.(true);
      });

      await waitFor(() => {
        const profileTab = screen.getByRole("tab", { name: /profile/i });
        expect(profileTab.querySelector("[aria-label='unsaved changes']")).toBeInTheDocument();
      });
    });

    it("should remove dirty dot when tab reports clean again", async () => {
      setupAdminFetchMocks();
      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);
      await waitFor(() => screen.getByTestId("mock-provider-form"));

      act(() => {
        capturedOnDirtyChangeProvider?.(true);
      });
      await waitFor(() => {
        expect(
          screen
            .getByRole("tab", { name: /provider/i })
            .querySelector("[aria-label='unsaved changes']")
        ).toBeInTheDocument();
      });

      act(() => {
        capturedOnDirtyChangeProvider?.(false);
      });
      await waitFor(() => {
        expect(
          screen
            .getByRole("tab", { name: /provider/i })
            .querySelector("[aria-label='unsaved changes']")
        ).not.toBeInTheDocument();
      });
    });
  });

  describe("Regular user", () => {
    beforeEach(() => {
      isCurrentTestAdmin = false;
      mockUseSession.mockReturnValue(userSession);
    });

    it("never renders the Member access switches for a member", () => {
      vi.mocked(global.fetch).mockImplementation(async () => mockContextFetches());

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      expect(screen.queryByTestId("mock-member-access-settings")).not.toBeInTheDocument();
      expect(screen.queryByTestId("mock-email-delivery-settings")).not.toBeInTheDocument();
      expect(screen.queryByTestId("mock-refusal-fallback-settings")).not.toBeInTheDocument();
      expect(screen.queryByTestId("mock-default-agent-model-settings")).not.toBeInTheDocument();
    });

    it("should show Context and Profile tabs but not Provider or Users", () => {
      vi.mocked(global.fetch).mockImplementation(async () => mockContextFetches());

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      expect(screen.getByRole("tab", { name: "Context" })).toBeInTheDocument();
      expect(screen.getByRole("tab", { name: "Profile" })).toBeInTheDocument();
      expect(screen.queryByRole("tab", { name: "Provider" })).not.toBeInTheDocument();
      expect(screen.queryByRole("tab", { name: "Users" })).not.toBeInTheDocument();
    });

    it("should show Context tab content by default", () => {
      vi.mocked(global.fetch).mockImplementation(async () => mockContextFetches());

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      expect(screen.getByTestId("mock-settings-context")).toBeInTheDocument();
    });

    it("should not render any links to admin-only tabs", () => {
      vi.mocked(global.fetch).mockImplementation(async () => mockContextFetches());

      const { container } = render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      const allLinks = container.querySelectorAll("a[href*='tab=']");
      const memberTabs = ["context", "profile"];

      allLinks.forEach((link) => {
        const href = link.getAttribute("href") ?? "";
        const url = new URL(href, "http://localhost");
        const tab = url.searchParams.get("tab");
        expect(
          memberTabs.includes(tab ?? ""),
          `Found link to admin-only tab "${tab}": ${href}`
        ).toBe(true);
      });
    });

    it("should fetch user context but not provider status", async () => {
      vi.mocked(global.fetch).mockImplementation(async () => mockContextFetches());

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      // By URL: the loads pass a second argument (method, signal), and a
      // `not.toHaveBeenCalledWith(url)` would pass for any call that has one.
      const fetchedUrls = () => vi.mocked(global.fetch).mock.calls.map(([url]) => String(url));
      await waitFor(() => {
        expect(fetchedUrls()).toContain("/api/users/me/context");
      });
      expect(fetchedUrls()).not.toContain("/api/settings/providers");
    });
  });

  describe("Mobile drill-down navigation", () => {
    it("does not show a back control when no tab is explicitly selected", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => screen.getByTestId("mock-settings-context"));
      expect(screen.queryByRole("button", { name: /back to settings/i })).not.toBeInTheDocument();
    });

    it("shows a back control when a tab is explicitly selected via the URL param", async () => {
      vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=profile"));
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      await waitFor(() => {
        expect(screen.getByRole("button", { name: /back to settings/i })).toBeInTheDocument();
      });
    });

    it("clears the tab param when the back control is clicked", async () => {
      const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
      onTestFinished(() => replaceState.mockRestore());
      vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=profile"));
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      const backButton = await screen.findByRole("button", { name: /back to settings/i });
      await userEvent.click(backButton);

      // Native replaceState, not router.replace: a router navigation waits on
      // a server round trip before the menu shows (#1271).
      expect(replaceState).toHaveBeenCalledWith(null, "", "/settings");
      expect(useRouter().replace).not.toHaveBeenCalled();
    });

    it("preserves unrelated query params when the back control is clicked", async () => {
      const replaceState = vi.spyOn(window.history, "replaceState").mockImplementation(() => {});
      onTestFinished(() => replaceState.mockRestore());
      vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=profile&foo=bar"));
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      const backButton = await screen.findByRole("button", { name: /back to settings/i });
      await userEvent.click(backButton);

      // Native replaceState, not router.replace: a router navigation waits on
      // a server round trip before the menu shows (#1271).
      expect(replaceState).toHaveBeenCalledWith(null, "", "/settings?foo=bar");
      expect(useRouter().replace).not.toHaveBeenCalled();
    });

    it("keeps the active tab indicator on the sidebar variant", async () => {
      setupAdminFetchMocks();

      render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      const contextTab = await screen.findByRole("tab", { name: /context/i });
      expect(contextTab).toHaveAttribute("data-state", "active");
    });

    // Drift guard: the mobile back-header label (from TAB_LABELS) must match the
    // active sidebar trigger's text, so renaming a tab can't leave a stale label.
    // Covers the "AI Provider" disambiguation, the trickiest label.
    it.each([
      ["profile", "Profile"],
      ["provider", "AI Provider"],
    ])("mobile back header label matches the '%s' tab trigger", async (tab, expected) => {
      vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams(`tab=${tab}`));
      setupAdminFetchMocks();

      const { container } = render(<SettingsPage isAdmin={isCurrentTestAdmin} />);

      const backButton = await screen.findByRole("button", { name: /back to settings/i });
      const headerLabel = backButton.parentElement?.querySelector("span")?.textContent?.trim();
      const activeTrigger = container
        .querySelector('[role="tab"][data-state="active"]')
        ?.textContent?.trim();

      expect(headerLabel).toBe(expected);
      expect(headerLabel).toBe(activeTrigger);
    });
  });

  // Every load on this page runs from an effect that awaits nothing. Before
  // they caught, a failed one left its card silently empty — and an empty
  // context editor's Save replaced the stored context.
  describe("load failure", () => {
    function stubLoads(failing: string, response: () => Promise<Response>) {
      vi.mocked(global.fetch).mockImplementation(async (url) => {
        const path = String(url);
        if (path === failing) return response();
        if (path === "/api/settings/providers") {
          return jsonResponse({ defaultProvider: null, providers: {} });
        }
        if (path === "/api/users/me/context") return jsonResponse({ content: "Mine" });
        if (path === "/api/settings/context") return jsonResponse({ content: "Ours" });
        // The integrations tab mounts in the background and shows its own
        // alert for a failed list; only the load under test may fail here.
        if (path === "/api/integrations") return jsonResponse([]);
        return jsonResponse(undefined, { status: 404 });
      });
    }

    const failures = [
      ["rejects", () => Promise.reject(new TypeError("Failed to fetch"))],
      ["answers 500", async () => jsonResponse({}, { status: 500 })],
    ] as const;

    it.each(failures)(
      "tells the context editor the org context failed when its load %s",
      async (_label, response) => {
        stubLoads("/api/settings/context", response);
        render(<SettingsPage isAdmin={true} />);

        await waitFor(() => {
          expect(screen.getByTestId("mock-settings-context")).toHaveTextContent("orgContextFailed");
        });
        expect(screen.getByTestId("mock-settings-context")).toHaveTextContent("userContext: Mine");
      }
    );

    it.each(failures)(
      "tells the context editor the user context failed when its load %s",
      async (_label, response) => {
        stubLoads("/api/users/me/context", response);
        render(<SettingsPage isAdmin={false} />);

        await waitFor(() => {
          expect(screen.getByTestId("mock-settings-context")).toHaveTextContent(
            "userContextFailed"
          );
        });
      }
    );

    it.each(failures)(
      "shows why there is no provider form when the status load %s",
      async (_label, response) => {
        vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=provider"));
        stubLoads("/api/settings/providers", response);
        render(<SettingsPage isAdmin={true} />);

        expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);
        expect(screen.queryByTestId("mock-provider-form")).not.toBeInTheDocument();
      }
    );

    // The refresh after a provider save is not the first load: the form the
    // admin just used stays, and the failure is said once in a toast.
    it("keeps the provider form and toasts when the refresh after a save fails", async () => {
      vi.mocked(useSearchParams).mockReturnValue(readonlySearchParams("tab=provider"));
      stubLoads("/api/none", async () => jsonResponse({}));
      render(<SettingsPage isAdmin={true} />);
      await screen.findByTestId("mock-provider-form");

      stubLoads("/api/settings/providers", async () => jsonResponse({}, { status: 500 }));
      act(() => capturedProviderProps.onSuccess!());

      await waitFor(() =>
        expect(mockToastError).toHaveBeenCalledWith(
          "We couldn't refresh your provider settings. Reload the page to see the latest."
        )
      );
      expect(screen.getByTestId("mock-provider-form")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("cancels its loads when it unmounts mid-flight", async () => {
      const loads = ["/api/settings/providers", "/api/users/me/context", "/api/settings/context"];
      const signals = new Map<string, AbortSignal | undefined>();
      vi.mocked(global.fetch).mockImplementation(async (url, init) => {
        if (loads.includes(String(url))) signals.set(String(url), init?.signal ?? undefined);
        return new Promise<Response>(() => {});
      });
      const { unmount } = render(<SettingsPage isAdmin={true} />);

      await waitFor(() => expect(signals.size).toBe(3));
      unmount();

      for (const load of loads) expect(signals.get(load)?.aborted, load).toBe(true);
    });
  });
});
