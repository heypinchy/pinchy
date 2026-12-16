// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentTelegramSettings } from "@/components/agent-telegram-settings";
import { jsonResponse } from "@/test-helpers/fetch";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/restart-provider", () => ({
  useRestart: () => ({ triggerRestart: vi.fn() }),
}));

function mockFetch(response: object) {
  return vi.fn().mockImplementation((url: string) => {
    if (typeof url === "string" && url.includes("/channels/telegram")) {
      return Promise.resolve(jsonResponse(response));
    }
    return Promise.resolve(jsonResponse(undefined, { status: 400 }));
  });
}

describe("AgentTelegramSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders empty state when main bot is not configured", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: false });

    render(<AgentTelegramSettings agentId="agent-1" />);

    await waitFor(() => {
      expect(screen.getByText(/Telegram isn't set up yet/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/Pinchy's main bot needs to be configured first/i)).toBeInTheDocument();
  });

  it("empty state has a link to the global Telegram settings page", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: false });

    render(<AgentTelegramSettings agentId="agent-1" />);

    await waitFor(() => {
      const link = screen.getByRole("link", { name: /Go to Telegram Settings/i });
      expect(link).toHaveAttribute("href", "/settings?tab=telegram");
    });
  });

  it("does not render the BotFather setup form in the empty state", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: false });

    render(<AgentTelegramSettings agentId="agent-1" />);

    await waitFor(() => {
      expect(screen.getByText(/Telegram isn't set up yet/i)).toBeInTheDocument();
    });
    expect(screen.queryByLabelText(/Bot Token/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Connect$/i })).not.toBeInTheDocument();
  });

  it("renders the setup form when main bot is configured and agent has no bot", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="agent-1" />);

    await waitFor(() => {
      expect(screen.getByLabelText(/Bot Token/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Telegram isn't set up yet/i)).not.toBeInTheDocument();
  });

  it("shows a one-bot-per-environment hint near the token field in the setup form", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="agent-1" />);

    await waitFor(() => {
      expect(screen.getByLabelText(/Bot Token/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/Use a separate bot token for each environment/i)).toBeInTheDocument();
  });

  it("renders the connected state when agent has its own bot, regardless of main bot flag", async () => {
    // Defensive: this combination shouldn't happen in production, but the UI
    // must not regress to empty state if it does.
    global.fetch = mockFetch({
      configured: true,
      hint: "xY9z",
      mainBotConfigured: false,
    });

    render(<AgentTelegramSettings agentId="agent-1" />);

    await waitFor(() => {
      expect(screen.getByText(/Connected/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Telegram isn't set up yet/i)).not.toBeInTheDocument();
  });

  it("renders the setup form for Smithers even when main bot is not configured", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: false });

    render(<AgentTelegramSettings agentId="smithers-1" isSmithers />);

    await waitFor(() => {
      expect(screen.getByLabelText(/Bot Token/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/Telegram isn't set up yet/i)).not.toBeInTheDocument();
  });

  // #476 gap 2: a non-admin owner can DISCONNECT their personal bot, but the
  // connect path stays admin-only. So a non-admin must not be shown a bot-token
  // form they cannot submit (POST would 403) — show an ask-your-admin note.
  it("shows an ask-your-admin note instead of the connect form for non-admins", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="smithers-1" isSmithers isAdmin={false} />);

    await waitFor(() => {
      expect(screen.getByText(/administrator/i)).toBeInTheDocument();
    });
    expect(screen.queryByLabelText(/Bot Token/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Connect$/i })).not.toBeInTheDocument();
  });

  it("still renders the connect form when isAdmin is not specified (default)", async () => {
    global.fetch = mockFetch({ configured: false, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="agent-1" />);

    await waitFor(() => {
      expect(screen.getByLabelText(/Bot Token/i)).toBeInTheDocument();
    });
  });

  // 14px text needs 4.5:1. On white, green-600 is 3.22:1, green-700 4.95:1.
  it("keeps the 'Connected to' confirmation readable", async () => {
    global.fetch = vi
      .fn()
      .mockImplementation((_url: string, init?: RequestInit) =>
        Promise.resolve(
          jsonResponse(
            init?.method === "POST"
              ? { botUsername: "acme_bot" }
              : { configured: false, mainBotConfigured: false }
          )
        )
      );

    render(<AgentTelegramSettings agentId="smithers-1" isSmithers />);
    await userEvent.type(await screen.findByLabelText(/Bot Token/i), "123:abc");
    await userEvent.click(screen.getByRole("button", { name: /^Connect$/i }));

    expect(await screen.findByText(/Connected to @acme_bot/)).toHaveClass(
      "text-green-700",
      "dark:text-green-600"
    );
  });

  // #477 layer 2: an account auto-disabled after a sustained getUpdates-409
  // conflict must show a PERSISTENT inline actionable state (not a toast —
  // this is a permanent condition per the project's error/notification
  // policy), with a way to re-enable it.
  describe("conflict auto-disabled state (#477 layer 2)", () => {
    it("renders a persistent disabled message with a Reconnect button when conflictDisabled is true", async () => {
      global.fetch = mockFetch({
        configured: true,
        hint: "xY9z",
        mainBotConfigured: true,
        conflictDisabled: true,
        lastError: "Conflict: terminated by other getUpdates request",
      });

      render(<AgentTelegramSettings agentId="agent-1" />);

      await waitFor(() => {
        expect(screen.getByText(/disabled/i)).toBeInTheDocument();
      });
      expect(
        screen.getByText(/another deployment|separate token|stopped it there/i)
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /reconnect/i })).toBeInTheDocument();
    });

    it("does not render the disabled banner when conflictDisabled is false", async () => {
      global.fetch = mockFetch({
        configured: true,
        hint: "xY9z",
        mainBotConfigured: true,
        conflictDisabled: false,
      });

      render(<AgentTelegramSettings agentId="agent-1" />);

      await waitFor(() => {
        expect(screen.getByText(/Connected/i)).toBeInTheDocument();
      });
      expect(screen.queryByRole("button", { name: /reconnect/i })).not.toBeInTheDocument();
    });

    it("clicking Reconnect reveals the connect flow so the user can re-submit a token", async () => {
      global.fetch = mockFetch({
        configured: true,
        hint: "xY9z",
        mainBotConfigured: true,
        conflictDisabled: true,
        lastError: "Conflict: terminated by other getUpdates request",
      });

      render(<AgentTelegramSettings agentId="agent-1" />);

      const reconnectButton = await screen.findByRole("button", { name: /reconnect/i });
      await userEvent.click(reconnectButton);

      expect(screen.getByLabelText(/Bot Token/i)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Connect$/i })).toBeInTheDocument();
    });

    it("shows the Connected confirmation (not a fresh empty connect form) after a successful reconnect", async () => {
      // First GET → auto-disabled. POST connect → success. The follow-up
      // fetchConfig GET → no longer disabled (marker cleared server-side). The
      // user must land on the Connected state, not back on an empty token form:
      // regression where `showReconnectForm` stayed true forever after Reconnect.
      let telegramGetCount = 0;
      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (typeof url === "string" && url.includes("/channels/telegram")) {
          if (init?.method === "POST") {
            return Promise.resolve(jsonResponse({ botUsername: "acme_bot", botId: "123" }));
          }
          telegramGetCount++;
          const disabled = telegramGetCount === 1;
          return Promise.resolve(
            jsonResponse({
              configured: true,
              hint: "xY9z",
              mainBotConfigured: true,
              conflictDisabled: disabled,
              ...(disabled
                ? { lastError: "Conflict: terminated by other getUpdates request" }
                : {}),
            })
          );
        }
        return Promise.resolve(jsonResponse(undefined, { status: 400 }));
      });

      render(<AgentTelegramSettings agentId="agent-1" />);

      const reconnectButton = await screen.findByRole("button", { name: /reconnect/i });
      await userEvent.click(reconnectButton);

      await userEvent.type(screen.getByLabelText(/Bot Token/i), "123456:ABC-fresh-token");
      await userEvent.click(screen.getByRole("button", { name: /^Connect$/i }));

      // The connected state owns the Disconnect action; the empty connect form
      // owns the Bot Token field. After a successful reconnect the user must be
      // back on the connected view, not stranded on the token form.
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /disconnect/i })).toBeInTheDocument();
      });
      expect(screen.queryByLabelText(/Bot Token/i)).not.toBeInTheDocument();
    });
  });

  describe("as a personal agent's owner without admin rights (#476 gap 2)", () => {
    it("offers Disconnect for the connected bot", async () => {
      global.fetch = mockFetch({
        configured: true,
        mainBotConfigured: true,
        conflictDisabled: false,
      });

      render(<AgentTelegramSettings agentId="smithers-1" isSmithers isAdmin={false} />);

      expect(await screen.findByRole("button", { name: "Disconnect" })).toBeInTheDocument();
    });

    it("does not poll the admin-only channel health", async () => {
      global.fetch = mockFetch({
        configured: true,
        mainBotConfigured: true,
        conflictDisabled: false,
      });

      render(<AgentTelegramSettings agentId="smithers-1" isSmithers isAdmin={false} />);
      await screen.findByText("Connected");

      const urls = vi.mocked(global.fetch).mock.calls.map(([url]) => String(url));
      expect(urls.filter((url) => url.includes("channelHealth"))).toEqual([]);
    });

    it("offers Disconnect but no Reconnect for an auto-disabled bot", async () => {
      global.fetch = mockFetch({
        configured: true,
        mainBotConfigured: true,
        conflictDisabled: true,
      });

      render(<AgentTelegramSettings agentId="smithers-1" isSmithers isAdmin={false} />);

      expect(await screen.findByRole("button", { name: "Disconnect" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /reconnect/i })).not.toBeInTheDocument();
      expect(screen.getByText(/need admin rights to reconnect it yourself/i)).toBeInTheDocument();
    });
  });

  it("points a non-admin owner without a bot at linking their account", async () => {
    // No admin can connect a bot to somebody else's personal agent, so "ask an
    // administrator to set it up" would send the owner down a dead end.
    global.fetch = mockFetch({ configured: false, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="smithers-1" isSmithers isAdmin={false} />);

    expect(await screen.findByRole("link", { name: /link your account/i })).toHaveAttribute(
      "href",
      "/settings?tab=telegram"
    );
  });

  it("says before disconnecting that losing the last bot unlinks everyone", async () => {
    global.fetch = mockFetch({ configured: true, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="smithers-1" isSmithers isAdmin={false} />);
    await userEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      /last Telegram bot.*everyone/i
    );
  });

  it("says before disconnecting Smithers' bot that everyone's own Smithers goes with it", async () => {
    // Every linked user reaches their own Smithers through this one bot, so
    // "this agent" would understate what its owner is about to take away.
    global.fetch = mockFetch({ configured: true, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="smithers-1" isSmithers isAdmin={false} />);
    await userEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      /everyone who chats with their own Smithers through it/i
    );
  });

  it("speaks only of this agent when a shared agent's bot is disconnected", async () => {
    global.fetch = mockFetch({ configured: true, mainBotConfigured: true });

    render(<AgentTelegramSettings agentId="agent-1" isAdmin />);
    await userEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent(/chat with the agent via Telegram/i);
    expect(dialog).not.toHaveTextContent(/own Smithers/i);
  });

  it("lets an admin disconnect an auto-disabled bot instead of reconnecting it", async () => {
    let configured = true;
    global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (!url.includes("/channels/telegram")) {
        return Promise.resolve(jsonResponse(undefined, { status: 400 }));
      }
      if (init?.method === "DELETE") {
        configured = false;
        return Promise.resolve(jsonResponse({ success: true }));
      }
      return Promise.resolve(
        jsonResponse(
          configured
            ? { configured: true, hint: "xY9z", mainBotConfigured: true, conflictDisabled: true }
            : { configured: false, mainBotConfigured: true }
        )
      );
    });

    render(<AgentTelegramSettings agentId="agent-1" isAdmin />);

    await userEvent.click(await screen.findByRole("button", { name: "Disconnect" }));
    await userEvent.click(await screen.findByRole("button", { name: "Disconnect" }));

    expect(await screen.findByLabelText(/Bot Token/i)).toBeInTheDocument();
  });

  describe("when the bot's state can't be loaded", () => {
    it.each([
      ["an error response", () => Promise.resolve(jsonResponse({}, { status: 500 }))],
      ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
    ])("says so after %s instead of claiming no bot is connected", async (_label, respond) => {
      global.fetch = vi.fn().mockImplementation(respond);

      render(<AgentTelegramSettings agentId="agent-1" isAdmin />);

      expect(await screen.findByRole("alert")).toHaveTextContent(/couldn't load/i);
      expect(screen.queryByLabelText(/Bot Token/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/isn't connected/i)).not.toBeInTheDocument();
    });

    it("recovers with Try again", async () => {
      let calls = 0;
      global.fetch = vi.fn().mockImplementation(() => {
        calls++;
        return Promise.resolve(
          calls === 1
            ? jsonResponse({}, { status: 500 })
            : jsonResponse({ configured: false, mainBotConfigured: true })
        );
      });

      render(<AgentTelegramSettings agentId="agent-1" isAdmin />);
      await userEvent.click(await screen.findByRole("button", { name: /try again/i }));

      expect(await screen.findByLabelText(/Bot Token/i)).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });
});
