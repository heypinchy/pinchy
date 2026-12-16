// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TelegramLinkSettings } from "@/components/telegram-link-settings";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

function mockFetch(
  linkStatus: object,
  bots: object[],
  agents?: object[],
  mainBotConfigured?: boolean
) {
  return vi.fn().mockImplementation((url: string) => {
    if (url === "/api/settings/telegram") {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(linkStatus) });
    }
    if (url === "/api/settings/telegram/bots") {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ bots, mainBotConfigured }),
      });
    }
    if (url === "/api/agents" && agents) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(agents) });
    }
    // AgentTelegramSettings fetches /api/agents/<id>/channels/telegram
    if (typeof url === "string" && url.includes("/channels/telegram")) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ configured: false }) });
    }
    return Promise.resolve({ ok: false });
  });
}

describe("TelegramLinkSettings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function renderPairing() {
    global.fetch = mockFetch({ linked: false }, [
      { agentId: "a1", agentName: "Smithers", botUsername: "acme_smithers_bot" },
    ]);
    const view = render(<TelegramLinkSettings isAdmin={false} />);
    await screen.findByText(/Scan this code/i);
    return view;
  }

  it("shows setup button for admin when no bots configured", async () => {
    global.fetch = mockFetch(
      { linked: false },
      [],
      [{ id: "a1", name: "Smithers", isPersonal: false }]
    );

    render(<TelegramLinkSettings isAdmin={true} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Set up Telegram" })).toBeInTheDocument();
    });
  });

  it("shows 'not set up' message for members when no bots configured", async () => {
    global.fetch = mockFetch({ linked: false }, []);

    render(<TelegramLinkSettings isAdmin={false} />);

    await waitFor(() => {
      expect(screen.getByText(/isn't set up yet/i)).toBeInTheDocument();
    });
  });

  it("shows QR code in step 1, pairing input in step 2", async () => {
    await renderPairing();

    // Step 1: QR code
    const link = screen.getByRole("link", { name: /open in Telegram/i });
    expect(link).toHaveAttribute("href", "https://t.me/acme_smithers_bot");
    expect(screen.queryByPlaceholderText(/ABC123XY/i)).not.toBeInTheDocument();

    // Click to go to step 2
    await userEvent.click(screen.getByRole("button", { name: /I sent a message/i }));

    // Step 2: pairing code input + example message
    expect(screen.getByPlaceholderText(/ABC123XY/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Pairing Code/i)).toBeInTheDocument();
  });

  it("shows linked state when user is linked", async () => {
    global.fetch = mockFetch({ linked: true, channelUserId: "12345" }, []);

    render(<TelegramLinkSettings isAdmin={false} />);

    await waitFor(() => {
      expect(screen.getByText("Linked")).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: /Unlink/i })).toBeInTheDocument();
  });

  // The example bubble is white in both themes, so its text needs fixed colors:
  // the theme's orange is 1.94:1 on white in dark mode, gray-400 is 2.60:1.
  it("keeps the example bubble readable in both themes", async () => {
    await renderPairing();
    await userEvent.click(screen.getByRole("button", { name: /I sent a message/i }));

    const code = screen.getByText("ABC123XY", { selector: "span" });
    expect(code).toHaveClass("text-amber-800");
    // The "Pairing code:" label takes its color from the surrounding box.
    expect(code.parentElement).toHaveClass("text-gray-800");
    expect(code).not.toHaveClass("text-primary-accent");
    const bubble = screen.getByText(/access not configured/i).parentElement;
    expect(bubble).toHaveClass("bg-white", "text-gray-500");
  });

  // A filled step must reach 3:1 against the card; bg-primary is 2.78:1 on white.
  it("fills the step indicator with a color that stands out from the card", async () => {
    const { container } = await renderPairing();
    const bars = () => [...container.querySelectorAll(".h-1\\.5")];

    expect(bars()[0]).toHaveClass("bg-primary-accent");
    expect(bars()[1]).toHaveClass("bg-muted");
    await userEvent.click(screen.getByRole("button", { name: /I sent a message/i }));
    expect(bars()[1]).toHaveClass("bg-primary-accent");
  });

  // White 12px text needs 4.5:1. On green-600 it is 3.22:1, on green-700 4.95:1.
  it("keeps the 'Linked' badge readable", async () => {
    global.fetch = mockFetch({ linked: true, channelUserId: "12345" }, []);

    render(<TelegramLinkSettings isAdmin={false} />);

    expect(await screen.findByText("Linked")).toHaveClass("bg-green-700", "text-white");
  });

  it("shows AgentTelegramSettings when admin clicks setup button", async () => {
    global.fetch = mockFetch(
      { linked: false },
      [],
      [{ id: "a1", name: "Smithers", isPersonal: true, avatarSeed: "__smithers__" }]
    );

    render(<TelegramLinkSettings isAdmin={true} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Set up Telegram" })).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole("button", { name: "Set up Telegram" }));

    // AgentTelegramSettings is now embedded with the bot token form
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/bot token/i)).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "Connect" })).toBeInTheDocument();
  });

  describe("when only shared agents' bots are left", () => {
    const sharedBot = {
      agentId: "a-2",
      agentName: "Support Bot",
      botUsername: "support_bot",
      isPersonal: false,
    };
    // A shared agent listed first must not be taken for the admin's Smithers.
    const agents = [
      { id: "a-2", name: "Support Bot", isPersonal: false, avatarSeed: "__smithers__" },
      { id: "smithers-1", name: "Smithers", isPersonal: true, avatarSeed: "__smithers__" },
    ];

    it.each([
      ["linked", { linked: true }],
      ["not linked", { linked: false }],
    ])("lets a %s admin set up the main bot on their own Smithers", async (_label, status) => {
      global.fetch = mockFetch(status, [sharedBot], agents, false);

      render(<TelegramLinkSettings isAdmin={true} />);
      await userEvent.click(await screen.findByRole("button", { name: "Set up main bot" }));

      expect(await screen.findByPlaceholderText(/bot token/i)).toBeInTheDocument();
      expect(global.fetch).toHaveBeenCalledWith("/api/agents/smithers-1/channels/telegram");
    });

    it("keeps unlinking and removing available to a linked admin", async () => {
      global.fetch = mockFetch({ linked: true }, [sharedBot], agents, false);

      render(<TelegramLinkSettings isAdmin={true} />);

      expect(await screen.findByRole("button", { name: /Unlink/i })).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /Remove Telegram for everyone/i })
      ).toBeInTheDocument();
    });

    it("keeps linking through a shared agent's bot available to an admin", async () => {
      global.fetch = mockFetch({ linked: false }, [sharedBot], agents, false);

      render(<TelegramLinkSettings isAdmin={true} />);

      expect(await screen.findByText(/Scan this code/i)).toBeInTheDocument();
    });

    it.each([
      ["linked", { linked: true }],
      ["not linked", { linked: false }],
    ])("shows a %s member no setup button", async (_label, status) => {
      global.fetch = mockFetch(status, [sharedBot], undefined, false);

      render(<TelegramLinkSettings isAdmin={false} />);

      await screen.findByText(/support_bot|Scan this code/i);
      expect(screen.queryByRole("button", { name: /set up/i })).not.toBeInTheDocument();
    });

    it("drops the setup once the main bot is connected", async () => {
      const before = mockFetch({ linked: true }, [sharedBot], agents, false);
      const after = mockFetch({ linked: true }, [sharedBot], agents, true);
      let connected = false;
      global.fetch = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
        if (init?.method === "POST" && url === "/api/agents/smithers-1/channels/telegram") {
          connected = true;
          return Promise.resolve(Response.json({ botUsername: "main_bot" }));
        }
        return (connected ? after : before)(url);
      });

      render(<TelegramLinkSettings isAdmin={true} />);
      await userEvent.click(await screen.findByRole("button", { name: "Set up main bot" }));
      await userEvent.type(await screen.findByPlaceholderText(/bot token/i), "123:abc");
      await userEvent.click(screen.getByRole("button", { name: "Connect" }));

      await waitFor(() => {
        expect(connected).toBe(true);
        expect(screen.queryByPlaceholderText(/bot token/i)).not.toBeInTheDocument();
        expect(screen.queryByText(/main bot isn't set up/i)).not.toBeInTheDocument();
      });
      expect(screen.getByRole("button", { name: /Unlink/i })).toBeInTheDocument();
    });

    it("doesn't announce disconnecting a main bot that isn't there", async () => {
      global.fetch = mockFetch({ linked: true }, [sharedBot], agents, false);

      render(<TelegramLinkSettings isAdmin={true} />);
      await userEvent.click(
        await screen.findByRole("button", { name: /Remove Telegram for everyone/i })
      );

      expect(await screen.findByText(/unlink all users/i)).toBeInTheDocument();
      expect(screen.queryByText(/main Telegram bot/i)).not.toBeInTheDocument();
      expect(screen.getByText("Support Bot")).toBeInTheDocument();
    });

    it("shows no setup button while a main bot exists", async () => {
      // The main bot may be another admin's, so the list alone can't say.
      global.fetch = mockFetch({ linked: true }, [sharedBot], agents, true);

      render(<TelegramLinkSettings isAdmin={true} />);

      await screen.findByRole("button", { name: /Unlink/i });
      expect(screen.queryByRole("button", { name: /set up/i })).not.toBeInTheDocument();
    });
  });

  it("offers a linked admin the setup when no bot is left at all", async () => {
    global.fetch = mockFetch({ linked: true }, [], [], false);

    render(<TelegramLinkSettings isAdmin={true} />);

    expect(await screen.findByRole("button", { name: "Set up main bot" })).toBeInTheDocument();
  });

  it("confirmation dialog lists agent bot names when agent bots exist", async () => {
    global.fetch = mockFetch({ linked: true }, [
      { agentId: "smithers-1", agentName: "Smithers", botUsername: "pinchy_bot", isPersonal: true },
      { agentId: "a-2", agentName: "Support Bot", botUsername: "support_bot", isPersonal: false },
      { agentId: "a-3", agentName: "Sales Bot", botUsername: "sales_bot", isPersonal: false },
    ]);

    render(<TelegramLinkSettings isAdmin={true} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Remove Telegram for everyone/i })
      ).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole("button", { name: /Remove Telegram for everyone/i }));

    expect(screen.getByText(/these 2 agents/i)).toBeInTheDocument();
    expect(screen.getByText("Support Bot")).toBeInTheDocument();
    expect(screen.getByText("Sales Bot")).toBeInTheDocument();
  });

  it("confirmation dialog omits the agent-bot block when only the main bot exists", async () => {
    global.fetch = mockFetch({ linked: true }, [
      {
        agentId: "smithers-1",
        agentName: "Smithers",
        botUsername: "pinchy_bot",
        isPersonal: true,
      },
    ]);

    render(<TelegramLinkSettings isAdmin={true} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Remove Telegram for everyone/i })
      ).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole("button", { name: /Remove Telegram for everyone/i }));

    expect(screen.queryByText(/these \d+ agents?/i)).not.toBeInTheDocument();
    expect(screen.getByText(/You can set it up again later\./i)).toBeInTheDocument();
  });

  it("confirmation dialog shows singular 'this 1 agent' with one extra bot", async () => {
    global.fetch = mockFetch({ linked: true }, [
      {
        agentId: "smithers-1",
        agentName: "Smithers",
        botUsername: "pinchy_bot",
        isPersonal: true,
      },
      {
        agentId: "a-2",
        agentName: "Support Bot",
        botUsername: "support_bot",
        isPersonal: false,
      },
    ]);

    render(<TelegramLinkSettings isAdmin={true} />);

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Remove Telegram for everyone/i })
      ).toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole("button", { name: /Remove Telegram for everyone/i }));

    expect(screen.getByText(/this 1 agent:/i)).toBeInTheDocument();
    expect(screen.getByText("Support Bot")).toBeInTheDocument();
  });
});
