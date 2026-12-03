// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/lib/auth-client", () => ({
  authClient: { useSession: () => ({ data: { user: { id: "u1", role: "admin" } } }) },
}));
vi.mock("next/navigation", () => ({
  useParams: () => ({ agentId: "agent-1" }),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/chat/agent-1/settings",
}));
vi.mock("@/components/restart-provider", () => ({
  useRestart: () => ({ triggerRestart: vi.fn() }),
}));

// Each editing tab is stubbed down to buttons that report a draft.
vi.mock("@/components/agent-settings-general", () => ({
  AgentSettingsGeneral: () => <div />,
}));
vi.mock("@/components/agent-settings-file", () => ({
  AgentSettingsFile: ({ onChange }: { onChange: (c: string, dirty: boolean) => void }) => (
    <>
      <button onClick={() => onChange("first", true)}>write first</button>
      <button onClick={() => onChange("second", true)}>write second</button>
    </>
  ),
}));
vi.mock("@/components/agent-settings-personality", () => ({
  AgentSettingsPersonality: ({
    onChange,
  }: {
    onChange: (v: Record<string, unknown>, dirty: boolean) => void;
  }) => (
    <button
      onClick={() => onChange({ avatarSeed: "s", presetId: null, soulContent: "soul" }, true)}
    >
      edit personality
    </button>
  ),
}));
vi.mock("@/components/agent-settings-permissions", () => ({
  AgentSettingsPermissions: () => <div />,
}));
vi.mock("@/components/agent-settings-access", () => ({ AgentSettingsAccess: () => <div /> }));
vi.mock("@/components/agent-settings-diagnostics", () => ({
  AgentSettingsDiagnostics: () => <div />,
}));
vi.mock("@/components/agent-telegram-settings", () => ({ AgentTelegramSettings: () => <div /> }));

import { jsonResponse } from "@/test-helpers/fetch";
import { AgentSettingsPageContent } from "@/components/agent-settings-page-content";

const agent = {
  id: "agent-1",
  name: "Penny",
  model: "ollama-cloud/deepseek-v4-pro",
  allowedTools: [],
  pluginConfig: null,
  tagline: null,
  avatarSeed: null,
  personalityPresetId: null,
  visibility: "restricted",
  groupIds: [],
  isPersonal: false,
};

let agentGets = 0;
/** Answers every write with `write(path)`; GETs always succeed. */
function mockFetch(write: (path: string) => Promise<Response>) {
  global.fetch = vi.fn().mockImplementation((url: unknown, init?: { method?: string }) => {
    const path = String(url);
    if (init?.method && init.method !== "GET") return write(path);
    if (path === "/api/agents/agent-1") agentGets++;
    return Promise.resolve(jsonResponse(path === "/api/agents/agent-1" ? agent : {}));
  });
}

/** A write that stays pending until `finish` is called. */
function heldWrite() {
  let finish = () => {};
  const done = new Promise<Response>((resolve) => {
    finish = () => resolve(jsonResponse({}));
  });
  return { write: () => done, finish: () => finish() };
}

const tab = (name: RegExp) => screen.getByRole("tab", { name });
const dot = (name: RegExp) => tab(name).querySelector('[aria-label="unsaved changes"]');
const realFetch = global.fetch;

describe("agent settings save state", () => {
  beforeEach(() => {
    agentGets = 0;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  async function startInstructionsSave() {
    const user = userEvent.setup();
    render(<AgentSettingsPageContent />);
    await user.click(await screen.findByText("write first"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    return user;
  }

  it("keeps a tab dirty that was edited while another tab was saving", async () => {
    const held = heldWrite();
    mockFetch(held.write);
    const user = await startInstructionsSave();

    await user.click(screen.getByText("edit personality"));
    held.finish();

    await waitFor(() => expect(dot(/Instructions/)).not.toBeInTheDocument());
    expect(dot(/Personality/)).toBeInTheDocument();
  });

  it("keeps the saved tab dirty when it was edited again during the save", async () => {
    const held = heldWrite();
    mockFetch(held.write);
    const user = await startInstructionsSave();

    await user.click(screen.getByText("write second"));
    held.finish();

    await waitFor(() => expect(agentGets).toBe(2));
    expect(dot(/Instructions/)).toBeInTheDocument();
  });

  // A reload would let the permission sections replace a grant that failed to
  // save with the stored one, and the edit would be gone.
  it("does not reload over the editors when only part of a save failed", async () => {
    mockFetch((path) =>
      Promise.resolve(
        path.endsWith("SOUL.md")
          ? jsonResponse({ error: "nope" }, { status: 500 })
          : jsonResponse({})
      )
    );
    const user = userEvent.setup();
    render(<AgentSettingsPageContent />);
    await user.click(await screen.findByText("write first"));
    await user.click(screen.getByText("edit personality"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("nope"));
    expect(agentGets).toBe(1);
    expect(dot(/Personality/)).toBeInTheDocument();
  });
});
